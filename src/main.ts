#!/usr/bin/env node
import { platform } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultConfigPath, loadConfig } from './config/load.js';
import { warnIfHooksMissing } from './core/hooksCheck.js';
import { dataPaths } from './core/ownerHash.js';
import { runProcess } from './core/process.js';
import { createJsonlLogger } from './logging/logger.js';
import { redactText } from './logging/redact.js';
import type { Config } from './config/schema.js';
import { heartbeatTarget } from './core/heartbeat.js';
import { patExpiryStatus } from './core/patExpiry.js';
import { type Adapters, buildAdapters, createSecretStore, EXIT_HALTED, preflight, runUntilStopped, startOrchestrator } from './orchestrator.js';
import { DpapiSecretBackend } from './secrets/dpapi.js';
import { SECRET_NAME } from './secrets/secretStore.js';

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
  const adapters = await buildAdapters(config, createSecretStore(paths, config), logger);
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
  await new DpapiSecretBackend(paths.secrets, runProcess).set(name, value);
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
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('Cancelled.'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    const done = (err?: Error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    stdin.on('data', onData);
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
