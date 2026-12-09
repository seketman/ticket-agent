/**
 * `reset <work-item-id>` (sandbox only): takes a ticket worked in sandbox mode
 * back to the start, as if newly assigned, so the next `start` analyzes it
 * again and sends a new Gate 1. It runs only while the agent is stopped (the
 * caller holds the owner lock) and only when nothing of the ticket reached
 * the tracker or the code host for real. See the design's Sandbox mode.
 *
 * What goes: the ticket's analysis, session, branch, work state, counters and
 * block; its gates, open and answered; its unprocessed inbox events (phases,
 * gate replies, RETRY and reset re-enqueues, dead letters); its recorded
 * tracker writes; its simulated branches, PRs and their writes in the sandbox
 * code host; its metrics row; its worktree and local branch in the agent's
 * clone (and the branch's entry in the clone's trusted state).
 * What stays: its runs (marked `reset_at`, skipped by the metrics), its JSONL
 * log, its smoke artifacts (moved aside), the mailbox files, the processed
 * inbox rows (dedupe keys), and sandbox issue edits (the tracking issue is
 * shared by every ticket).
 */
import { existsSync, renameSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import { excerpt, printable, redactText } from '../logging/redact.js';
import { branchName } from '../adapters/git/worktrees.js';
import { SandboxCodeHost, type SandboxTicketRecords } from '../adapters/sandbox/codeHost.js';
import { SandboxWorkItemWriter } from '../adapters/sandbox/workItemWriter.js';
import { hasColumn, transaction } from '../storage/db.js';
import { Inbox } from '../storage/inbox.js';
import { MetricsStore } from '../storage/metricsStore.js';
import { TicketStore, type TicketRow, type TicketState } from '../storage/ticketStore.js';
import { removeTicketWorktree } from './mergeWorkflow.js';
import { safeId } from './pathUtil.js';
import { abortableSleep, SECOND_MS } from './time.js';

export interface ResetDeps {
  config: Pick<Config, 'sandbox' | 'codeHost'>;
  db: DatabaseSync;
  /** The ticket worktrees of the agent's clone; `remove` is the same safe removal RESOLVED uses. */
  worktrees: {
    dirFor(ticketId: string): string;
    branchExists(branch: string): Promise<boolean>;
    /** The commit the branch points at (null: no such branch), read for the audit line before the branch is deleted. */
    branchHead(branch: string): Promise<string | null>;
    remove(ticketId: string, branch: string): Promise<void>;
  };
  /** `data/<owner-hash>/artifacts`. */
  artifactsRoot: string;
  logger: Logger;
  now?: () => Date;
  nonce?: () => string;
  /** Waits between removal and rename attempts (tests pass a no-op). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** One unprocessed inbox event a reset discards. */
export interface DiscardedEvent {
  id: number;
  kind: string;
  source: string;
  deadLetter: boolean;
  /** For a dead letter: its last error, redacted and cut. */
  lastError: string | null;
}

/** What a reset of one ticket removes, moves or keeps; printed before anything is done. */
export interface ResetPlan {
  ticketId: string;
  title: string;
  state: TicketState;
  previousState: TicketState | null;
  /** Why the ticket may not be reset (live progress), or null. */
  refusal: string | null;
  gates: { total: number; open: number };
  /** The gates deleted: kind, answered or not, reply kind (for the audit line). */
  gateList: Array<{ gate: string; consumed: boolean; reply: string | null }>;
  /** Unprocessed inbox events about the ticket, discarded. */
  events: DiscardedEvent[];
  trackerWrites: number;
  codeHost: SandboxTicketRecords;
  runs: number;
  metrics: boolean;
  /** The local ticket branch to delete (with its worktree), or null when none was recorded. */
  branch: string | null;
  worktreeDir: string;
  worktreeExists: boolean;
  /** The artifacts folder and where it is moved, or null when there is none. */
  artifacts: { from: string; to: string } | null;
  /** A tracking-issue block was appended for the ticket (sandbox): it stays, and a later merge appends another. */
  trackingBlockKept: boolean;
  /** The database predates `runs.reset_at`: `--yes` migrates it first. */
  needsMigration: boolean;
}

export class ResetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResetError';
  }
}

/** States from which the ticket's Gate 1 was not approved yet (nothing was written for it). */
const BEFORE_APPROVAL: ReadonlySet<TicketState> = new Set(['NEW', 'ANALYZING', 'AWAITING_ESTIMATE', 'REJECTED']);

/** Most entries of each list in the `ticket.reset` line, and the longest error excerpt. */
const AUDIT_MAX_ITEMS = 50;
const AUDIT_ERROR_CHARS = 200;

/** Rename attempts for the artifacts folder (Windows: an indexer or antivirus may hold a file), and the first wait, doubling. */
const RENAME_ATTEMPTS = 3;
const RENAME_RETRY_MS = SECOND_MS;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Why a ticket has progress that reached the tracker or the code host for
 * real, or may have (a mode the database cannot tell), or null when all of it
 * was sandbox-only. Reset refuses such a ticket: forgetting it locally would
 * leave real writes (an Active state, an estimate, a branch, a PR) the agent
 * no longer knows about.
 */
export function liveProgress(ticket: TicketRow, trackerWriteOps: readonly string[], approved: boolean): string | null {
  const w = ticket.work;
  if (w.liveWrites) return 'a live tracker or code-host write was attempted for it, so it may have reached the tracker or GitHub';
  if (w.hostMode === 'live') return 'its push, pull request or merge was made in live mode, on GitHub';
  if (w.trackerMode === 'live') return 'its Gate 1 writes (Active, Original Estimate, Start Date) were sent to the tracker in live mode';
  if (w.sandboxCarryover) return 'its sandbox progress was already redone in live mode';
  if ((w.pushedHead || w.pr || w.merge || w.supersededPrs?.length) && w.hostMode !== 'sandbox') {
    return 'it has code-host progress with no recorded mode, so it may exist on GitHub';
  }
  if (approved && w.trackerMode === undefined && !trackerWriteOps.includes('writeEstimate')) {
    return 'it was approved at Gate 1 with no recorded mode and no recorded sandbox write, so the tracker writes may have been sent';
  }
  return null;
}

const sinceApproval = (t: TicketRow): boolean =>
  !BEFORE_APPROVAL.has(t.state === 'BLOCKED' ? (t.previousState ?? 'NEW') : t.state) || !!t.branch || !!t.work.implementedHead;

/**
 * Branch names that belong to the ticket: the names it recorded (local and push branch) and their
 * `-<n>` push generations, and the name the pattern gives now, exactly. A name another ticket
 * recorded is never the ticket's, whatever the pattern makes of it (e.g. `{slug}-{id}` with a
 * title that ends in a number).
 */
export function branchOwner(ticket: TicketRow, others: readonly TicketRow[], config: ResetDeps['config']): (branch: string) => boolean {
  const recorded = [ticket.branch, ticket.work.pushBranch].filter((b): b is string => !!b);
  let derived: string | null = null;
  try {
    derived = branchName(config.codeHost.git.branchPattern, ticket.id, ticket.title, config.codeHost.git.slugSeparator);
  } catch {
    // A title the pattern cannot turn into a branch name: only the recorded names count.
  }
  const foreign = new Set(others.filter((t) => t.id !== ticket.id).flatMap((t) => [t.branch, t.work.pushBranch]).filter((b): b is string => !!b));
  return (b) =>
    !foreign.has(b) && (b === derived || recorded.includes(b) || recorded.some((n) => b.startsWith(`${n}-`) && /^\d+$/.test(b.slice(n.length + 1))));
}

/** A folder name stamp safe on every file system. */
const stamp = (d: Date) => d.toISOString().replace(/[:.]/g, '-');

/**
 * What a reset of `ticketId` would do, or null for a ticket the agent does not know. Reads only,
 * and works on a database opened read-only at an older schema (before `runs.reset_at`).
 */
export function planReset(deps: ResetDeps, ticketId: string): ResetPlan | null {
  const { db, config } = deps;
  const now = deps.now ?? (() => new Date());
  const store = new TicketStore(db, now);
  const ticket = store.get(ticketId);
  if (!ticket) return null;
  const writer = new SandboxWorkItemWriter(db, deps.logger, now);
  const writes = writer.list(ticketId);
  const approved = sinceApproval(ticket) || store.approvalStart(ticketId) !== null;
  const prNumbers = [...(ticket.work.pr ? [ticket.work.pr.number] : []), ...(ticket.work.supersededPrs ?? []).map((p) => p.number)];
  const codeHost = new SandboxCodeHost(db, config.codeHost.repo, deps.logger, now).recordsFor(branchOwner(ticket, store.list(), config), prNumbers);
  const worktreeDir = deps.worktrees.dirFor(ticketId);
  const artifactsDir = path.join(deps.artifactsRoot, safeId(ticketId));
  let artifacts: ResetPlan['artifacts'] = null;
  if (existsSync(artifactsDir)) {
    let to = `${artifactsDir}.reset-${stamp(now())}`;
    for (let i = 2; existsSync(to); i++) to = `${artifactsDir}.reset-${stamp(now())}-${i}`;
    artifacts = { from: artifactsDir, to };
  }
  const gateList = store.gateSummary(ticketId);
  return {
    ticketId,
    title: ticket.title,
    state: ticket.state,
    previousState: ticket.previousState,
    refusal: liveProgress(
      ticket,
      writes.map((w) => w.operation),
      approved,
    ),
    gates: { total: gateList.length, open: gateList.filter((g) => !g.consumed).length },
    gateList,
    events: new Inbox(db, now).unprocessedForTicket(ticketId).map((e) => ({
      id: e.id,
      kind: e.kind,
      source: e.source,
      deadLetter: e.deadAt !== null,
      lastError: e.deadAt !== null && e.lastError ? excerpt(redactText(e.lastError), AUDIT_ERROR_CHARS) : null,
    })),
    trackerWrites: writes.length,
    codeHost,
    runs: store.runsSinceReset(ticketId),
    metrics: new MetricsStore(db, now).get(ticketId) !== null,
    branch: ticket.branch,
    worktreeDir,
    worktreeExists: existsSync(worktreeDir),
    artifacts,
    trackingBlockKept: !!config.codeHost.trackingIssue && ticket.work.merge?.issueDone === true,
    needsMigration: !hasColumn(db, 'runs', 'reset_at'),
  };
}

/** The plan as lines for the owner: what goes, what moves, what stays. */
export function describeResetPlan(plan: ResetPlan): string[] {
  const state = plan.state === 'BLOCKED' ? `BLOCKED (was ${plan.previousState})` : plan.state;
  const ch = plan.codeHost;
  const labels = plan.events.map((e) => `${e.kind} (${e.source}${e.deadLetter ? ', dead letter' : ''})`);
  return [
    `#${plan.ticketId} ${state} — ${printable(plan.title)}`,
    `  ticket: back to NEW; analysis, session, branch, work state, counters and block cleared`,
    `  gates: ${plan.gates.total} deleted (${plan.gates.open} open); a new Gate 1 is sent after the new analysis`,
    `  inbox: ${plan.events.length} unprocessed event(s) discarded${labels.length ? ` (${labels.join(', ')})` : ''}; a new assignment event is enqueued`,
    `  sandbox tracker writes: ${plan.trackerWrites} deleted`,
    `  sandbox code host: ${ch.prs.length ? `PR ${ch.prs.map((n) => `#${n}`).join(', ')}` : 'no PR'}, ${ch.branches.length ? `branch ${ch.branches.join(', ')}` : 'no branch'}, ${ch.writeIds.length} recorded write(s) deleted (tracking-issue edits are kept)`,
    ...(plan.trackingBlockKept
      ? ['  warning: the sandbox tracking-issue block of this ticket stays in the simulated issue; a later merge appends another one']
      : []),
    `  metrics: ${plan.metrics ? 'deleted (never used for calibration)' : 'none recorded'}`,
    `  runs: ${plan.runs} kept for audit and cost, marked as before the reset (the metrics skip them)`,
    `  worktree: ${plan.branch ? `${plan.worktreeDir}${plan.worktreeExists ? '' : ' (folder already gone)'} and local branch ${plan.branch} removed` : plan.worktreeExists ? `${plan.worktreeDir} exists but no branch is recorded: left as is` : 'none'}`,
    `  artifacts: ${plan.artifacts ? `moved to ${plan.artifacts.to}` : 'none'}`,
    ...(plan.needsMigration ? ['  schema: the state database predates this build; --yes migrates it first (as start would)'] : []),
  ];
}

export interface ResetOutcome {
  plan: ResetPlan;
  /** Source id of the enqueued new-assignment event. */
  sourceId: string;
}

const errorText = (err: unknown) => excerpt(redactText(err instanceof Error ? err.message : String(err)), 300);

/**
 * Applies a plan. The caller holds the owner lock (the agent is not running),
 * opened the database read-write (migrated) and checked `config.sandbox`.
 * Order, irreversible steps last and each logged (`ticket.reset-step`):
 * (1) the worktree and the local branch are removed; a failure stops here
 * with nothing changed (the branch keeps its trusted ref). (2) The artifacts
 * folder is moved aside (retried on transient file locks). (3) One
 * transaction clears the records and enqueues the new assignment. A failure
 * after (1) says what was already done and that the database was NOT reset:
 * run reset again before starting the agent (every step is idempotent).
 */
export async function applyReset(deps: ResetDeps, plan: ResetPlan): Promise<ResetOutcome> {
  const { db, config, logger } = deps;
  if (!config.sandbox) throw new ResetError('reset works only in sandbox mode ("sandbox": true).');
  if (plan.refusal) throw new ResetError(`#${plan.ticketId} cannot be reset: ${plan.refusal}.`);
  const now = deps.now ?? (() => new Date());
  const nonce = deps.nonce ?? (() => randomBytes(6).toString('hex'));
  const sleep = deps.sleep ?? abortableSleep;
  const store = new TicketStore(db, now);
  const inbox = new Inbox(db, now);
  const again = 'The database was NOT reset: run reset again (with --yes) and do not start the agent before it succeeds.';

  // (1) Worktree and local branch. Nothing to remove when the branch is gone (a re-created or missing clone) and so is the folder.
  let branchHead: string | null = null;
  if (plan.branch) {
    let gone = false;
    try {
      branchHead = await deps.worktrees.branchHead(plan.branch);
      gone = !existsSync(plan.worktreeDir) && !(await deps.worktrees.branchExists(plan.branch));
    } catch {
      // Unreadable clone: the removal below reports what fails.
    }
    branchHead ??= store.trustedClone()?.refs[`refs/heads/${plan.branch}`] ?? null;
    // Either way the branch leaves the clone's trusted state (restored if the removal fails).
    const removed = await removeTicketWorktree(store, gone ? { remove: async () => {} } : deps.worktrees, plan.ticketId, plan.branch, logger, { sleep });
    if (!removed.ok) {
      throw new ResetError(
        `The worktree ${plan.worktreeDir} or the local branch ${plan.branch} could not be removed (${excerpt(redactText(removed.reason), 300)}). The database was not reset and the artifacts were not moved. Fix the cause (e.g. close a program holding files in the worktree) and run reset again.`,
      );
    }
    logger.info('ticket.reset-step', { ticketId: plan.ticketId, step: 'worktree-removed', branch: plan.branch, head: branchHead, alreadyGone: gone });
  }
  const done = plan.branch ? `The worktree and the local branch ${plan.branch}${branchHead ? ` (at ${branchHead})` : ''} were already removed.` : '';

  // (2) Artifacts moved aside: the new run numbers its smoke runs from 1 again.
  if (plan.artifacts) {
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(plan.artifacts.from, plan.artifacts.to);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= RENAME_ATTEMPTS || !code || !TRANSIENT_FS_CODES.has(code)) {
          throw new ResetError(`The artifacts folder ${plan.artifacts.from} could not be moved to ${plan.artifacts.to} (${errorText(err)}). ${done} ${again}`.replace(/ {2,}/g, ' '));
        }
        await sleep(RENAME_RETRY_MS * 2 ** (attempt - 1));
      }
    }
    logger.info('ticket.reset-step', { ticketId: plan.ticketId, step: 'artifacts-moved', from: plan.artifacts.from, to: plan.artifacts.to });
  }
  const moved = plan.artifacts ? `The artifacts were already moved to ${plan.artifacts.to}.` : '';

  // (3) The records, in one transaction.
  const ticket = store.get(plan.ticketId)!;
  const payload = inbox.assignmentPayload(plan.ticketId) ?? { id: Number(plan.ticketId), title: ticket.title };
  const sourceId = `${plan.ticketId}:${nonce()}`;
  let cleared: { discarded: number; trackerWrites: number; metrics: boolean; gates: number; slots: number; runs: number };
  try {
    cleared = transaction(db, () => {
      // Read again inside the transaction: the gate replies are found through the gates, deleted below.
      const discarded = inbox.discard(inbox.unprocessedForTicket(plan.ticketId).map((e) => e.id));
      const trackerWrites = new SandboxWorkItemWriter(db, logger, now).forget(plan.ticketId);
      new SandboxCodeHost(db, config.codeHost.repo, logger, now).forget(plan.codeHost);
      const metrics = new MetricsStore(db, now).delete(plan.ticketId);
      const ticketCleared = store.resetToStart(plan.ticketId);
      inbox.recordReset(sourceId, payload);
      return { discarded, trackerWrites, metrics, ...ticketCleared };
    });
  } catch (err) {
    logger.error('ticket.reset-failed', { ticketId: plan.ticketId, step: 'database', error: errorText(err) });
    throw new ResetError(`The database could not be reset (${errorText(err)}). ${done} ${moved} ${again}`.replace(/ {2,}/g, ' '));
  }
  const bounded = <T>(list: readonly T[]) => ({ items: list.slice(0, AUDIT_MAX_ITEMS), more: Math.max(0, list.length - AUDIT_MAX_ITEMS) });
  logger.info('ticket.reset', {
    ticketId: plan.ticketId,
    from: plan.state,
    ...(plan.previousState ? { previousState: plan.previousState } : {}),
    gates: cleared.gates,
    gateList: bounded(plan.gateList),
    events: cleared.discarded,
    eventList: bounded(plan.events),
    trackerWrites: cleared.trackerWrites,
    prs: plan.codeHost.prs.slice(0, AUDIT_MAX_ITEMS),
    branches: plan.codeHost.branches.slice(0, AUDIT_MAX_ITEMS),
    codeHostWrites: plan.codeHost.writeIds.length,
    metrics: cleared.metrics,
    runsMarked: cleared.runs,
    slots: cleared.slots,
    ...(plan.branch ? { worktreeRemoved: plan.branch, branchHead } : {}),
    ...(plan.artifacts ? { artifactsMovedTo: plan.artifacts.to } : {}),
    sourceId,
  });
  return { plan, sourceId };
}
