#!/usr/bin/env node
import { platform } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultConfigPath, loadConfig } from './config/load.js';
import { warnIfHooksMissing } from './core/hooksCheck.js';
import { dataPaths } from './core/ownerHash.js';
import { createJsonlLogger } from './logging/logger.js';
import { redactText } from './logging/redact.js';
import type { Config } from './config/schema.js';
import { heartbeatTarget } from './core/heartbeat.js';
import { patExpiryStatus } from './core/patExpiry.js';
import { type Adapters, buildAdapters, createSecretStore, EXIT_HALTED, preflight, runUntilStopped, startOrchestrator } from './orchestrator.js';
import { DpapiSecretBackend } from './secrets/dpapi.js';
import { SECRET_NAME, secretValueProblem } from './secrets/secretStore.js';

/** The package root, from dist/main.js or src/main.ts alike. */
const PACKAGE_DIR = path.resolve(import.meta.dirname, '..');

const USAGE = `Usage: ticket-agent <command> [--config <path>]

Commands:
  start               Run the orchestrator (startup checks, then poll until stopped)
  check               Run the startup checks, list current new assignments and, when the heartbeat is
                      enabled, check that its token can read the status repo; writes nothing
  secret set <name>   Store a secret for "dpapi:<name>" refs (Windows only); reads the value from a hidden prompt or stdin

Options:
  --config <path>     Config file (default: $TICKET_AGENT_CONFIG or ./config.local.json)
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return command ? 0 : 1;
  }
  const configPath = values.config ?? defaultConfigPath();

  switch (command) {
    case 'start':
      return start(configPath);
    case 'check':
      return check(configPath);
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
  const orchestrator = await startOrchestrator(config, baseDir, { packageDir: PACKAGE_DIR });
  const code = await runUntilStopped(orchestrator);
  if (code === EXIT_HALTED) {
    process.stderr.write('The orchestrator halted by itself (see the log, e.g. auth.pat-expired); exiting with a failure.\n');
  }
  return code;
}

async function check(configPath: string): Promise<number> {
  const { config, baseDir } = loadConfig(configPath);
  const paths = dataPaths(baseDir, config.owner.email);
  const logger = createJsonlLogger({ console: true });
  warnIfHooksMissing(PACKAGE_DIR, logger);
  const adapters = await buildAdapters(config, createSecretStore(paths), logger);
  await preflight(config, adapters, logger);
  const items = await adapters.workItems.findNewAssignments();
  process.stdout.write(`Checks passed. ${items.length} new assignment(s) for the owner right now:\n`);
  for (const i of items) process.stdout.write(`  #${i.id} [${i.type}] ${i.title}\n`);
  return (await checkHeartbeat(config, adapters)) ? 0 : 1;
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
  if (!stdin.isTTY) {
    let data = '';
    for await (const chunk of stdin) data += chunk;
    return data;
  }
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
