/**
 * The `reset <work-item-id> [--yes]` command (sandbox only); the reset itself
 * is in core/reset.ts. Kept out of main.ts so tests can run it.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Config } from './config/schema.js';
import { acquireLock, LockHeldError } from './core/lock.js';
import { dataPaths } from './core/ownerHash.js';
import { runProcess } from './core/process.js';
import { applyReset, describeResetPlan, planReset, ResetError, type ResetDeps } from './core/reset.js';
import { createJsonlLogger, type Logger } from './logging/logger.js';
import { ticketWorktrees } from './orchestrator.js';
import { openDatabase, openDatabaseReadOnly } from './storage/db.js';

export interface ResetCommandIo {
  out: (text: string) => void;
  err: (text: string) => void;
  /** The ticket worktrees (tests inject them); default: those of the agent's clone. */
  worktrees?: ResetDeps['worktrees'];
  logger?: Logger;
  sleep?: ResetDeps['sleep'];
}

/**
 * The `reset <id> [--yes]` command. Refuses outside sandbox mode, while the
 * agent runs (the owner lock is taken for the whole command, so no running
 * orchestrator can touch the database meanwhile), for an unknown ticket and
 * for a ticket with live progress. Prints the plan; applies it only with
 * `apply` (--yes). The dry run opens the database read-only (an older schema
 * too: the plan says --yes will migrate it) and writes no log; only the lock
 * file is touched. Returns the exit code.
 */
export async function runResetCommand(config: Config, baseDir: string, ticketId: string, apply: boolean, io: ResetCommandIo): Promise<number> {
  if (!config.sandbox) {
    io.err(
      'reset works only in sandbox mode ("sandbox": true). In live mode a ticket\'s writes reached the tracker and the code host, and forgetting them locally would leave them behind. Nothing was changed.\n',
    );
    return 1;
  }
  const paths = dataPaths(baseDir, config.owner.email);
  if (!existsSync(paths.stateDb)) {
    io.err(`No state database at "${paths.stateDb}": the agent has not run, so there is nothing to reset.\n`);
    return 1;
  }
  let release: () => void;
  try {
    release = acquireLock(paths.lockFile);
  } catch (err) {
    if (!(err instanceof LockHeldError)) throw err;
    io.err(`${err.message}\nreset changes the state database, so the agent must be stopped first. Stop it (Ctrl+C, or end the scheduled task), then run reset again. Nothing was changed.\n`);
    return 1;
  }
  try {
    // Dry run: read-only, no migration, and no log directory (a logger that writes nothing).
    // --yes: read-write, migrated first (as start would), and logged to orchestrator.jsonl.
    const logger = io.logger ?? createJsonlLogger(apply ? { dir: paths.logs, console: false } : { console: false });
    const db = apply ? openDatabase(paths.stateDb) : openDatabaseReadOnly(paths.stateDb, { allowOlder: true });
    try {
      const deps: ResetDeps = {
        config,
        db,
        worktrees: io.worktrees ?? ticketWorktrees(config, paths, runProcess, logger),
        artifactsRoot: path.join(paths.root, 'artifacts'),
        logger,
        ...(io.sleep ? { sleep: io.sleep } : {}),
      };
      const plan = planReset(deps, ticketId);
      if (!plan) {
        io.err(`Work item ${ticketId} is not known to the agent; nothing to reset.\n`);
        return 1;
      }
      if (plan.refusal) {
        io.err(`#${ticketId} cannot be reset: ${plan.refusal}. reset is only for tickets worked entirely in sandbox mode. Nothing was changed.\n`);
        return 1;
      }
      io.out(`${apply ? 'Resetting' : 'Would reset'}:\n${describeResetPlan(plan).join('\n')}\n`);
      if (!apply) {
        io.out('Dry run: the state database (opened read-only), the clone and the artifacts were not changed. Run it again with --yes to reset.\n');
        return 0;
      }
      try {
        await applyReset(deps, plan);
      } catch (err) {
        if (!(err instanceof ResetError)) throw err;
        io.err(`${err.message}\n`);
        return 1;
      }
      io.out(`#${ticketId} is back to NEW. At the next start the agent checks it is still assigned to you, analyzes it again and sends a new Gate 1.\n`);
      return 0;
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}
