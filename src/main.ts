#!/usr/bin/env node
import { platform } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultConfigPath, loadConfig } from './config/load.js';
import { warnIfHooksMissing } from './core/hooksCheck.js';
import { dataPaths } from './core/ownerHash.js';
import { createJsonlLogger } from './logging/logger.js';
import { printable, redactText } from './logging/redact.js';
import type { Config } from './config/schema.js';
import { heartbeatTarget } from './core/heartbeat.js';
import { unisolatedShellModeLine } from './core/unisolatedShell.js';
import { patExpiryStatus } from './core/patExpiry.js';
import { assertNoApiKey, describeClaudeAuth, readClaudeAuth } from './core/claudeAuth.js';
import { runProcess } from './core/process.js';
import {
  type Adapters,
  assertAgentCommand,
  buildAdapters,
  createSecretStore,
  EXIT_HALTED,
  killChildrenOnExit,
  preflight,
  runUntilStopped,
  startOrchestrator,
} from './orchestrator.js';
import { localMailboxPaths, writeLocalReply } from './adapters/local/mailbox.js';
import { SandboxWorkItemWriter } from './adapters/sandbox/workItemWriter.js';
import { SandboxCodeHost } from './adapters/sandbox/codeHost.js';
import { DpapiSecretBackend } from './secrets/dpapi.js';
import { runResetCommand } from './resetCommand.js';
import { openDatabase, openDatabaseReadOnly } from './storage/db.js';
import { Inbox } from './storage/inbox.js';
import { MetricsStore } from './storage/metricsStore.js';
import { TicketStore } from './storage/ticketStore.js';
import { formatMetrics } from './core/metrics.js';
import { isIncludedType } from './core/workItemTypes.js';
import { SECRET_NAME, secretValueProblem } from './secrets/secretStore.js';

/** The package root, from dist/main.js or src/main.ts alike. */
const PACKAGE_DIR = path.resolve(import.meta.dirname, '..');

const USAGE = `Usage: ticket-agent <command> [--config <path>]

Commands:
  start               Run the orchestrator (startup checks, then poll until stopped)
  check               Run the startup checks, list current new assignments and, when the heartbeat is
                      enabled, check that its token can read the status repo; writes nothing
  secret set <name>   Store a secret for "dpapi:<name>" refs (Windows only); reads the value from a hidden prompt or stdin
  reply <id> <text>   Answer the open gate of work item <id> (local mailbox only), e.g. "reply 123 APPROVE";
                      use "-" as the text to read a multi-line reply from stdin
  status              List the tickets the agent knows, their open gates, metrics and sandbox writes; changes nothing
  reset <id> [--yes]  Sandbox mode only, with the agent stopped: take work item <id> back to the start, as if newly
                      assigned, so the next start analyzes it again and sends a new Gate 1. Without --yes it only
                      prints what would be removed (dry run)

Options:
  --config <path>     Config file (default: $TICKET_AGENT_CONFIG or ./config.local.json)
  --yes               With reset: do it (default: dry run)
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' }, yes: { type: 'boolean' } },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return command ? 0 : 1;
  }
  const configPath = values.config ?? defaultConfigPath();

  switch (command) {
    case 'start':
      // On Windows this is the console title, which Windows Terminal shows on the tab.
      process.title = 'Ticket Agent';
      return start(configPath);
    case 'check':
      return check(configPath);
    case 'reply':
      return reply(configPath, rest);
    case 'status':
      return status(configPath);
    case 'reset':
      return reset(configPath, rest, values.yes === true);
    case 'secret':
      if (rest[0] === 'set' && rest[1]) return setSecret(configPath, rest[1]);
      process.stderr.write('Usage: ticket-agent secret set <name>\n');
      return 1;
    default:
      process.stderr.write(`Unknown command "${command}".\n\n${USAGE}`);
      return 1;
  }
}

async function start(configPath: string): Promise<number> {
  const { config, baseDir } = loadConfig(configPath);
  // Issue #1: however the process ends, no child tree it started outlives it.
  killChildrenOnExit();
  const orchestrator = await startOrchestrator(config, baseDir, { packageDir: PACKAGE_DIR, configFile: path.resolve(configPath) });
  const code = await runUntilStopped(orchestrator);
  if (code === EXIT_HALTED) {
    process.stderr.write('The orchestrator halted by itself (see the log, e.g. auth.pat-expired); exiting with a failure.\n');
  }
  return code;
}

/** Writes the owner's reply to a ticket's open gate into the local mailbox. */
async function reply(configPath: string, args: string[]): Promise<number> {
  const [id, ...words] = args;
  if (!id || !/^\d+$/.test(id) || !words.length) {
    process.stderr.write('Usage: ticket-agent reply <work-item-id> <text>   (use "-" to read the text from stdin)\n');
    return 1;
  }
  const { config, baseDir } = loadConfig(configPath);
  if (config.mailbox.adapter !== 'local') {
    process.stderr.write('"reply" only works with mailbox.adapter = "local"; answer the gate email instead.\n');
    return 1;
  }
  const text = words.length === 1 && words[0] === '-' ? await readStdin() : words.join(' ');
  if (!text.trim()) throw new Error('Empty reply; nothing was written.');
  const paths = dataPaths(baseDir, config.owner.email);
  const db = openDatabase(paths.stateDb);
  try {
    const gate = new TicketStore(db).openGateForTicket(id);
    if (!gate || !gate.gateMessageId || !gate.conversationId || !gate.subject) {
      process.stderr.write(`Work item ${id} has no open gate waiting for a reply.\n`);
      return 1;
    }
    writeLocalReply(
      localMailboxPaths(paths.root),
      { gateMessageId: gate.gateMessageId, conversationId: gate.conversationId, subject: gate.subject },
      config.owner.email,
      text,
    );
    process.stdout.write(`Reply to the ${gate.gate} gate of #${id} written; the running agent picks it up on its next tick.\n`);
    return 0;
  } finally {
    db.close();
  }
}

/** Sandbox only, with the agent stopped: a ticket back to the start (dry run unless `apply`). */
async function reset(configPath: string, args: string[], apply: boolean): Promise<number> {
  const [id, ...extra] = args;
  if (!id || !/^\d+$/.test(id) || extra.length) {
    process.stderr.write('Usage: ticket-agent reset <work-item-id> [--yes]   (without --yes: dry run)\n');
    return 1;
  }
  const { config, baseDir } = loadConfig(configPath);
  return runResetCommand(config, baseDir, id, apply, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}

const describeMode = (config: Config, now = new Date()) => {
  const security = unisolatedShellModeLine(config, now);
  return (
    `Mode: ${config.sandbox ? 'sandbox (tracker and code-host writes recorded locally, never sent)' : 'live (tracker and code-host writes are sent)'}; mailbox: ${config.mailbox.adapter}\n` +
    (security ? `${security}\n` : '')
  );
};

/** Read-only view of the state database: opened read-only, never migrated. */
async function status(configPath: string): Promise<number> {
  const { config, baseDir } = loadConfig(configPath);
  const paths = dataPaths(baseDir, config.owner.email);
  const db = openDatabaseReadOnly(paths.stateDb);
  try {
    const store = new TicketStore(db);
    const writes = new SandboxWorkItemWriter(db, { info: () => {} });
    const metrics = new MetricsStore(db);
    process.stdout.write(describeMode(config));
    const tickets = store.list();
    if (!tickets.length) process.stdout.write('No tickets yet.\n');
    for (const t of tickets) {
      const slot = store.slot(t.id);
      const gate = store.openGateForTicket(t.id);
      process.stdout.write(`#${t.id} ${t.state}${t.state === 'BLOCKED' ? ` (was ${t.previousState}, step ${t.failedStep})` : ''} — ${printable(t.title)}\n`);
      // Legacy: only a range a pre-v0.7 Gate 1 proposed and APPROVE has not dropped yet (range planning is retired).
      if (slot) process.stdout.write(`    range ${slot.status}: ${slot.start} → ${slot.finish} (${slot.hours} h)\n`);
      if (gate) process.stdout.write(`    open ${gate.gate} gate${gate.gateMessageId ? '' : ' (not sent yet)'}\n`);
      const m = metrics.get(t.id);
      if (m) process.stdout.write(`    ${formatMetrics(m)}\n`);
      for (const w of writes.list(t.id)) process.stdout.write(`    sandbox ${w.operation} ${printable(JSON.stringify(w.payload))}\n`);
    }
    // M4: what the sandbox code host recorded (pushes, PRs, merges, issue edits); bodies stay in the database.
    for (const w of new SandboxCodeHost(db, config.codeHost.repo, { info: () => {} }).list()) {
      const p = w.payload as Record<string, unknown>;
      const detail = ['sha', 'title', 'mergeSha'].filter((k) => typeof p[k] === 'string').map((k) => `${k}=${printable(String(p[k])).slice(0, 80)}`);
      process.stdout.write(`sandbox code host: ${w.operation} ${printable(w.target)}${detail.length ? ` (${detail.join(', ')})` : ''}\n`);
    }
    const dead = new Inbox(db).deadLetters();
    if (dead.length) process.stdout.write(`${dead.length} dead-lettered inbox event(s): ${dead.map((e) => `${e.kind}:${e.sourceId}`).join(', ')}\n`);
    return 0;
  } finally {
    db.close();
  }
}

/** The whole of stdin, as text. */
async function readStdin(): Promise<string> {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

async function check(configPath: string): Promise<number> {
  const { config, baseDir } = loadConfig(configPath);
  const paths = dataPaths(baseDir, config.owner.email);
  const logger = createJsonlLogger({ console: true });
  warnIfHooksMissing(PACKAGE_DIR, logger);
  process.stdout.write(describeMode(config));
  assertNoApiKey(process.env);
  const adapters = await buildAdapters(config, createSecretStore(paths), logger);
  await preflight(config, adapters, logger);
  const items = (await adapters.workItems.findNewAssignments()).filter((i) => isIncludedType(config.workItems, i.type));
  process.stdout.write(`Checks passed. ${items.length} new assignment(s) for the owner right now:\n`);
  for (const i of items) process.stdout.write(`  #${i.id} [${i.type}] ${i.title}\n`);
  const heartbeatOk = await checkHeartbeat(config, adapters);
  return heartbeatOk && (await checkClaudeLogin(config)) ? 0 : 1;
}

/** Read-only: never publishes. True when the heartbeat is disabled or its token can read a private status repo. */
async function checkHeartbeat(config: Config, adapters: Adapters): Promise<boolean> {
  const target = heartbeatTarget(config);
  if (!target || !adapters.statusPublisher) {
    process.stdout.write('Heartbeat: disabled.\n');
    return true;
  }
  const expiry = patExpiryStatus(target.auth.expiresAt, config.auth.expiryWarnDays, new Date());
  if (expiry.status === 'expired') {
    process.stdout.write(`Heartbeat: failed. Its token expired (heartbeat.auth.expiresAt = ${target.auth.expiresAt}).\n`);
    return false;
  }
  try {
    const access = await adapters.statusPublisher.checkAccess();
    if (!access.private) {
      process.stdout.write(`Heartbeat: failed. ${target.repo} is public; the status repo must be private.\n`);
      return false;
    }
  } catch (err) {
    const kind = (err as { kind?: unknown }).kind;
    const message = redactText(err instanceof Error ? err.message : String(err));
    process.stdout.write(`Heartbeat: failed${typeof kind === 'string' ? ` (${kind})` : ''}. ${message}\n`);
    return false;
  }
  const warning = expiry.status === 'expiring' ? ` Its token expires in ${expiry.daysLeft} day(s).` : '';
  process.stdout.write(`Heartbeat: ok. The token can read ${target.repo}; status file ${target.path}.${warning}\n`);
  return true;
}

/**
 * Reads the Claude login the model runs will use. A problem fails `check` only
 * when the workflow is enabled (local mailbox); an expiring login only warns.
 */
async function checkClaudeLogin(config: Config): Promise<boolean> {
  const workflowOn = config.mailbox.adapter === 'local';
  try {
    assertAgentCommand(config.agent.command);
  } catch (err) {
    process.stdout.write(`Claude login: failed. ${(err as Error).message}\n`);
    return !workflowOn;
  }
  const status = await readClaudeAuth(runProcess, config.agent.command, new Date(), config.agent.loginWarnDays);
  if (!status) {
    process.stdout.write('Claude login: failed. The check was aborted.\n');
    return false;
  }
  process.stdout.write(`Claude login: ${status.ok ? (status.warning ? 'warning. ' : '') : 'failed. '}${describeClaudeAuth(status)}.\n`);
  // A command that cannot run at all fails `check` whatever the mailbox: startup refuses it too.
  return status.ok || (!workflowOn && status.problem !== 'not-runnable');
}

async function setSecret(configPath: string, name: string): Promise<number> {
  if (!SECRET_NAME.test(name)) throw new Error(`Invalid secret name "${name}": use letters, digits, "-" or "_".`);
  if (platform() !== 'win32') {
    process.stderr.write('DPAPI secrets are Windows-only. On other systems use an "env:<VAR>" secretRef.\n');
    return 1;
  }
  const { config, baseDir } = loadConfig(configPath);
  const paths = dataPaths(baseDir, config.owner.email);
  const value = (await readSecretValue(`Value for "${name}": `)).trim();
  if (!value) throw new Error('No value entered.');
  const problem = secretValueProblem(value);
  if (problem) {
    process.stderr.write(
      `Nothing was stored: ${problem}.\n` +
        `Enter it through PowerShell instead:\n` +
        `  $s = Read-Host 'Value' -AsSecureString; [Net.NetworkCredential]::new('', $s).Password | node dist\\main.js secret set ${name}; Remove-Variable s\n`,
    );
    return 1;
  }
  const backend = new DpapiSecretBackend(paths.secrets);
  await backend.set(name, value);
  // Read it back through the same backend so a broken store can never look like success.
  if ((await backend.get(name)) !== value) {
    process.stderr.write(`Stored "dpapi:${name}" but reading it back returned a different value. Run "secret set ${name}" again.\n`);
    return 1;
  }
  process.stdout.write(`Stored "dpapi:${name}" for the current Windows user.\n`);
  return 0;
}

/** Hidden prompt on a TTY; otherwise the whole of stdin. */
async function readSecretValue(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return readStdin();
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    let settled = false;
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('Cancelled.'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    // Without these the promise never settles when stdin goes away, and the process exits silently with nothing stored.
    const onClosed = () => done(new Error('Input closed before Enter; nothing was stored.'));
    const onError = (err: Error) => done(new Error(`Could not read input (${err.message}); nothing was stored.`));
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      stdin.off('data', onData);
      stdin.off('end', onClosed);
      stdin.off('close', onClosed);
      stdin.off('error', onError);
      try {
        stdin.setRawMode(false);
      } catch {
        // The stream may already be closed; nothing left to restore.
      }
      stdin.pause();
      process.stdout.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    stdin.on('data', onData);
    stdin.once('end', onClosed);
    stdin.once('close', onClosed);
    stdin.once('error', onError);
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // Error messages can quote request details; never let a registered secret reach the console.
    process.stderr.write(`${redactText(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
  },
);
