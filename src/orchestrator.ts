import type { EventEmitter } from 'node:events';
import { platform } from 'node:os';
import type { Config } from './config/schema.js';
import { AzureDevOpsHttp, type FetchFn } from './adapters/azure-devops/http.js';
import { AzureDevOpsWorkItemReader } from './adapters/azure-devops/workItemReader.js';
import { GhIdentity } from './adapters/github/ghIdentity.js';
import { warnIfHooksMissing } from './core/hooksCheck.js';
import { verifyOwnerIdentity } from './core/identity.js';
import { acquireLock } from './core/lock.js';
import { dataPaths, type DataPaths } from './core/ownerHash.js';
import { patExpiryStatus } from './core/patExpiry.js';
import { AssignmentPoller, type PollerHaltReason } from './core/poller.js';
import type { CodeHostIdentity, WorkItemReader } from './core/ports.js';
import { runProcess, scrubbedRunner, type ProcessRunner } from './core/process.js';
import { createJsonlLogger, errorFields, type Logger } from './logging/logger.js';
import { registerSecret } from './logging/redact.js';
import { DpapiSecretBackend } from './secrets/dpapi.js';
import { CompositeSecretStore, type SecretStore } from './secrets/secretStore.js';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './storage/db.js';
import { Inbox } from './storage/inbox.js';

export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupError';
  }
}

/** Every secret ref in the config. `env:` ones are removed from child process environments. */
export function secretRefs(config: Config): string[] {
  return [config.workItems.auth.secretRef, config.mailbox.auth.secretRef].filter(Boolean);
}

export function createSecretStore(paths: DataPaths, config: Config, run: ProcessRunner = runProcess): SecretStore {
  return new CompositeSecretStore({
    env: process.env,
    dpapi: platform() === 'win32' ? new DpapiSecretBackend(paths.secrets, scrubbedRunner(run, secretRefs(config))) : undefined,
  });
}

export interface Adapters {
  workItems: WorkItemReader;
  codeHost: CodeHostIdentity;
}

export async function buildAdapters(
  config: Config,
  secrets: SecretStore,
  logger: Logger,
  io: { fetchFn?: FetchFn; run?: ProcessRunner } = {},
): Promise<Adapters> {
  const pat = await secrets.resolve(config.workItems.auth.secretRef);
  // Logs, and the CLI's top-level error output, never show the PAT or its Basic header.
  registerSecret(pat);
  logger.redact(pat);
  const http = new AzureDevOpsHttp(config.workItems.organizationUrl, pat, io.fetchFn);
  return {
    workItems: new AzureDevOpsWorkItemReader(http, config.workItems, config.owner.email, logger),
    // Children never inherit env: secrets (e.g. the PAT); see scrubbedRunner.
    codeHost: new GhIdentity(scrubbedRunner(io.run ?? runProcess, secretRefs(config))),
  };
}

/**
 * Startup checks, in order. Any failure throws and the orchestrator does not start:
 * 1. PAT not expired (warns inside `auth.expiryWarnDays`).
 * 2. Every credential authenticates as the owner.
 * 3. Every configured field reference name exists in the project.
 */
export async function preflight(config: Config, adapters: Adapters, logger: Logger, now = new Date()): Promise<void> {
  const expiry = patExpiryStatus(config.workItems.auth.expiresAt, config.auth.expiryWarnDays, now);
  if (expiry.status === 'expired') {
    throw new StartupError(
      `The DevOps PAT expired (workItems.auth.expiresAt = ${config.workItems.auth.expiresAt}). Create a new one, store it with "secret set", and update expiresAt.`,
    );
  }
  if (expiry.status === 'expiring') {
    logger.warn('auth.pat-expiring', { daysLeft: expiry.daysLeft, expiresAt: config.workItems.auth.expiresAt });
  }

  await verifyOwnerIdentity(config.owner, adapters);
  logger.info('identity.verified');

  const fieldNames = Object.values(config.workItems.fields);
  const missing = await adapters.workItems.missingFields(fieldNames);
  if (missing.length) {
    throw new StartupError(
      `These workItems.fields reference names do not exist in the project: ${missing.join(', ')}. Fix them in config.local.json.`,
    );
  }
  logger.info('fields.verified', { count: fieldNames.length });
}

export interface RunningOrchestrator {
  /** Stops polling, closes the database and frees the owner lock. Idempotent; never skips the release. */
  stop(): Promise<void>;
  /** Settles when the orchestrator stops by itself (e.g. the PAT expired while running). Never settles after stop(). */
  halted: Promise<PollerHaltReason>;
}

/** Exit code when the orchestrator halted by itself, so Task Scheduler's restart-on-failure applies. */
export const EXIT_HALTED = 2;

export const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const; // SIGBREAK: Windows console close / Ctrl+Break

/**
 * Waits for a shutdown signal or a halt, whichever comes first, then stops the
 * orchestrator. Returns the process exit code: 0 after a signal,
 * EXIT_HALTED after a halt.
 */
export async function runUntilStopped(
  orchestrator: RunningOrchestrator,
  signals: Pick<EventEmitter, 'once' | 'off'> = process,
): Promise<number> {
  let onSignal!: () => void;
  const signalled = new Promise<'signal'>((resolve) => {
    onSignal = () => resolve('signal');
    for (const s of SHUTDOWN_SIGNALS) signals.once(s, onSignal);
  });
  const outcome = await Promise.race([signalled, orchestrator.halted.then(() => 'halted' as const)]);
  for (const s of SHUTDOWN_SIGNALS) signals.off(s, onSignal);
  await orchestrator.stop();
  return outcome === 'halted' ? EXIT_HALTED : 0;
}

/** Seams for tests; production uses the defaults. */
export interface OrchestratorDeps {
  logger?: Logger;
  secrets?: SecretStore;
  fetchFn?: FetchFn;
  run?: ProcessRunner;
  openDb?: (file: string) => DatabaseSync;
  /** This package's directory; when given, a missing git-hooks install is logged as a warning. */
  packageDir?: string;
}

/** Full startup: lock, database, secrets, preflight, poller. On any failure everything acquired is released. */
export async function startOrchestrator(config: Config, baseDir: string, deps: OrchestratorDeps = {}): Promise<RunningOrchestrator> {
  const paths = dataPaths(baseDir, config.owner.email);
  const logger =
    deps.logger ?? createJsonlLogger({ dir: paths.logs, level: process.env.TICKET_AGENT_LOG_LEVEL === 'debug' ? 'debug' : 'info' });
  let release: () => void;
  try {
    release = acquireLock(paths.lockFile);
  } catch (err) {
    logger.error('orchestrator.start-failed', errorFields(err));
    throw err;
  }
  let db: DatabaseSync | undefined;
  try {
    logger.info('orchestrator.starting', { profile: config.profile, pid: process.pid });
    if (deps.packageDir) warnIfHooksMissing(deps.packageDir, logger);
    db = (deps.openDb ?? openDatabase)(paths.stateDb);
    const inbox = new Inbox(db);
    // We hold the owner lock, so any live claim belongs to a process that died: hand those events out again.
    const released = inbox.releaseClaims();
    if (released) logger.warn('inbox.claims-released', { count: released });

    const adapters = await buildAdapters(config, deps.secrets ?? createSecretStore(paths, config), logger, {
      fetchFn: deps.fetchFn,
      run: deps.run,
    });
    await preflight(config, adapters, logger);

    const poller = new AssignmentPoller({
      reader: adapters.workItems,
      inbox,
      logger,
      timezone: config.timezone,
      runWindow: config.schedule.runWindow,
      intervalSeconds: config.polling.intervalSeconds,
      patExpiry: { expiresAt: config.workItems.auth.expiresAt, warnDays: config.auth.expiryWarnDays },
    });
    poller.start();
    logger.info('orchestrator.started', { intervalSeconds: config.polling.intervalSeconds });

    const openDb = db;
    const releaseLock = release;
    let stopping: Promise<void> | undefined;
    const shutdown = async () => {
      try {
        await poller.stop();
      } finally {
        try {
          openDb.close();
        } finally {
          try {
            releaseLock();
          } finally {
            logger.info('orchestrator.stopped');
          }
        }
      }
    };
    return {
      halted: poller.halted,
      stop: () => (stopping ??= shutdown()),
    };
  } catch (err) {
    logger.error('orchestrator.start-failed', errorFields(err));
    try {
      db?.close();
    } finally {
      release();
    }
    throw err;
  }
}
