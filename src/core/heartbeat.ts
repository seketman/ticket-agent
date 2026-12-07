import { DAY_MS, HOUR_MS } from './time.js';
import { CLAUDE_AUTH_PROBLEMS, CLAUDE_AUTH_WARNINGS, type ClaudeAuthProblem, type ClaudeAuthWarning } from './claudeAuth.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Config, HeartbeatConfig } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import { ownerHash } from './ownerHash.js';
import { patExpiryStatus } from './patExpiry.js';
import { POLLER_HALT_REASONS, type PollerSnapshot } from './poller.js';
import {
  isAuthFailure,
  type HeartbeatHaltReason,
  type HeartbeatState,
  type HeartbeatStatus,
  type StatusPublisher,
  type StatusPublisherAccess,
  WORKER_PAUSE_REASONS,
  type WorkerHeartbeat,
} from './ports.js';

/** Longest wait between publishes while the status repo keeps refusing the token. */
export const MAX_HEARTBEAT_BACKOFF_MS = HOUR_MS;

/** Upper bound for the final 'stopped' publish during stop(). */
export const DEFAULT_STOP_TIMEOUT_MS = 5_000;


export interface HeartbeatTarget {
  repo: string;
  path: string;
  intervalSeconds: number;
  auth: HeartbeatConfig['auth'];
}

/** The resolved heartbeat settings, or null when the heartbeat is disabled or absent. */
export function heartbeatTarget(config: Config): HeartbeatTarget | null {
  const hb = config.heartbeat;
  if (!hb?.enabled) return null;
  return {
    repo: hb.repo,
    path: hb.path ?? `status/${ownerHash(config.owner.email)}.json`,
    intervalSeconds: hb.intervalSeconds,
    auth: hb.auth,
  };
}

/** This package's version from package.json (src/core and dist/core alike sit two levels below it). */
export function appVersion(packageDir = path.resolve(import.meta.dirname, '..', '..')): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface StatusInputs {
  state: HeartbeatState;
  reason?: HeartbeatHaltReason;
  now: Date;
  startedAt: string;
  version: string;
  poller: PollerSnapshot;
  pendingCount: number | null;
  heartbeatPatExpiresInDays: number | null;
  claudeAuth?: { ok: boolean; problem: ClaudeAuthProblem | null; warning: ClaudeAuthWarning | null; daysLeft: number | null } | null;
  worker?: WorkerHeartbeat | null;
}

function isKnownHaltReason(reason: unknown): reason is HeartbeatHaltReason {
  return (POLLER_HALT_REASONS as readonly unknown[]).includes(reason);
}

/**
 * Builds the published payload field by field, so nothing else can slip in:
 * no work item ids or titles, emails, URLs or host names. `reason` is typed,
 * and also checked against an allowlist at runtime, so free text never leaves.
 */
export function buildHeartbeatStatus(input: StatusInputs): HeartbeatStatus {
  const { poller } = input;
  return {
    schemaVersion: 1,
    state: input.state,
    ...(input.state === 'halted' && isKnownHaltReason(input.reason) ? { reason: input.reason } : {}),
    updatedAt: input.now.toISOString(),
    startedAt: input.startedAt,
    pid: process.pid,
    app: { version: input.version },
    node: process.version,
    platform: process.platform,
    poller: {
      lastPollAt: poller.lastPollAt,
      lastPollOk: poller.lastPollOk,
      consecutiveAuthFailures: poller.consecutiveAuthFailures,
      insideRunWindow: poller.insideRunWindow,
      patExpiresInDays: poller.patExpiresInDays,
    },
    inbox: { pendingCount: input.pendingCount },
    heartbeat: { patExpiresInDays: input.heartbeatPatExpiresInDays },
    // Only known problems, so nothing free-text reaches the status file.
    claudeAuth: input.claudeAuth
      ? {
          ok: input.claudeAuth.ok,
          problem: (CLAUDE_AUTH_PROBLEMS as readonly string[]).includes(input.claudeAuth.problem ?? '') ? input.claudeAuth.problem : null,
          warning: (CLAUDE_AUTH_WARNINGS as readonly string[]).includes(input.claudeAuth.warning ?? '') ? input.claudeAuth.warning : null,
          daysLeft: input.claudeAuth.daysLeft,
        }
      : null,
    worker: input.worker
      ? {
          // Only a known code, so nothing free-text reaches the status file.
          pausedFor: (WORKER_PAUSE_REASONS as readonly string[]).includes(input.worker.pausedFor ?? '') ? input.worker.pausedFor : null,
          blockedCount: input.worker.blockedCount,
          deadLetterCount: input.worker.deadLetterCount,
          lastHandledAt: input.worker.lastHandledAt,
        }
      : null,
  };
}

export interface HeartbeatDeps {
  publisher: StatusPublisher;
  logger: Logger;
  intervalSeconds: number;
  /** Builds the payload for a state; called right before each publish. */
  status: (state: HeartbeatState, reason?: HeartbeatHaltReason) => HeartbeatStatus;
  /**
   * Privacy probe. When given, nothing is published until it reports a private
   * repository: a public one stops the heartbeat for good (`heartbeat.repo-public`),
   * and a failed probe counts as a failed publish (logged, backed off, retried).
   */
  access?: StatusPublisherAccess;
  /** Heartbeat token expiry to warn about, at most once a day. */
  patExpiry?: { expiresAt: string; warnDays: number };
  stopTimeoutMs?: number;
  now?: () => Date;
}

/**
 * Publishes 'running' at start() and then every `intervalSeconds` (start to
 * start, never overlapping, on an unref'd timer so it never keeps the process
 * alive). halt() publishes 'halted' with its reason; stop() publishes
 * 'stopped' unless halted, bounded by `stopTimeoutMs`.
 *
 * Publishing is best effort: a failure logs `heartbeat.failed` once per
 * failure streak and `heartbeat.recovered` when it works again, and never
 * throws. A refused token backs off exponentially (interval × 2^failures),
 * up to an hour.
 *
 * Once stop() returns (done or timed out) the heartbeat is closed: a publish
 * still queued is dropped, so a late 'stopped' cannot overwrite a newer
 * process's 'running' and the status callback never reads a closed database.
 */
export class Heartbeat {
  private timer: NodeJS.Timeout | undefined;
  /** The publish in progress, if any. Never rejects. */
  private inFlight: Promise<void> | undefined;
  private active = false;
  private haltReason: HeartbeatHaltReason | undefined;
  /** Set when stop() returns: queued publishes that have not started are dropped. */
  private closed = false;
  /** Set when the privacy probe found a public repository: nothing is ever published. */
  private refused = false;
  private privacyConfirmed = false;
  private failures = 0;
  private lastFailureWasAuth = false;
  private lastExpiryWarningAt = Number.NEGATIVE_INFINITY;
  private readonly now: () => Date;

  constructor(private readonly deps: HeartbeatDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  start(): void {
    if (this.active || this.haltReason !== undefined || this.closed || this.refused) return;
    this.active = true;
    void this.tick();
  }

  /** Stops the periodic publish and publishes 'halted'. Resolves when that publish settles; never rejects. */
  halt(reason: HeartbeatHaltReason): Promise<void> {
    if (this.haltReason !== undefined) return this.inFlight ?? Promise.resolve();
    this.haltReason = reason;
    this.cancelTimer();
    const wasActive = this.active;
    this.active = false;
    if (!wasActive) return this.inFlight ?? Promise.resolve();
    return this.enqueue('halted', reason);
  }

  /**
   * Stops the periodic publish and publishes 'stopped', or waits for the
   * 'halted' publish after halt(). Bounded by `stopTimeoutMs`; never rejects.
   */
  async stop(): Promise<void> {
    const wasActive = this.active;
    this.active = false;
    this.cancelTimer();
    const final = wasActive ? this.enqueue('stopped') : (this.inFlight ?? Promise.resolve());
    let timeout: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timeout = setTimeout(() => resolve('timeout'), this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
      timeout.unref();
    });
    const outcome = await Promise.race([final.then(() => 'done' as const), timedOut]);
    clearTimeout(timeout);
    // Drops anything still queued. A publish already on the network may still
    // land after this; that window is bounded by the publisher's request timeout.
    this.closed = true;
    if (outcome === 'timeout') {
      this.deps.logger.warn('heartbeat.stop-timeout', { timeoutMs: this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS });
    }
  }

  private cancelTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async tick(): Promise<void> {
    if (!this.active) return;
    const startedAt = Date.now();
    this.warnIfTokenExpiring();
    await this.enqueue('running');
    if (!this.active) return;
    const intervalMs = this.deps.intervalSeconds * 1000;
    const delayMs = this.lastFailureWasAuth ? Math.min(intervalMs * 2 ** this.failures, MAX_HEARTBEAT_BACKOFF_MS) : intervalMs;
    this.timer = setTimeout(() => void this.tick(), Math.max(0, delayMs - (Date.now() - startedAt)));
    this.timer.unref();
  }

  /** Runs one publish after the one in flight, so two never overlap. */
  private enqueue(state: HeartbeatState, reason?: HeartbeatHaltReason): Promise<void> {
    const previous = this.inFlight ?? Promise.resolve();
    const next = previous.then(() => this.publishOnce(state, reason));
    this.inFlight = next;
    void next.then(() => {
      if (this.inFlight === next) this.inFlight = undefined;
    });
    return next;
  }

  /** Never rejects. */
  private async publishOnce(state: HeartbeatState, reason?: HeartbeatHaltReason): Promise<void> {
    const { logger } = this.deps;
    if (this.closed || this.refused) return;
    try {
      if (!(await this.confirmPrivate())) return;
      if (this.closed) return; // stop() returned while the probe was on the network
      await this.deps.publisher.publish(this.deps.status(state, reason));
      if (this.failures > 0) logger.info('heartbeat.recovered', { failures: this.failures });
      this.failures = 0;
      this.lastFailureWasAuth = false;
      logger.debug('heartbeat.published', { state });
    } catch (err) {
      this.failures++;
      this.lastFailureWasAuth = isAuthFailure(err);
      const fields = {
        state,
        errorKind: errorKind(err),
        error: err instanceof Error ? err.message : String(err),
        consecutiveFailures: this.failures,
      };
      if (this.failures === 1) logger.warn('heartbeat.failed', fields);
      else logger.debug('heartbeat.failed', fields);
    }
  }

  /** True once the probe has reported a private repository (or there is no probe). Throws when the probe fails. */
  private async confirmPrivate(): Promise<boolean> {
    const { access } = this.deps;
    if (!access || this.privacyConfirmed) return true;
    const { private: isPrivate } = await access.checkAccess();
    if (isPrivate) {
      this.privacyConfirmed = true;
      return true;
    }
    this.refused = true;
    this.active = false;
    this.cancelTimer();
    this.deps.logger.error('heartbeat.repo-public', {
      hint: 'The status repository is public; nothing will be published. Make it private and restart.',
    });
    return false;
  }

  private warnIfTokenExpiring(): void {
    const { patExpiry, logger } = this.deps;
    if (!patExpiry) return;
    const now = this.now();
    if (now.getTime() - this.lastExpiryWarningAt < DAY_MS) return;
    const expiry = patExpiryStatus(patExpiry.expiresAt, patExpiry.warnDays, now);
    if (expiry.status === 'ok') return;
    this.lastExpiryWarningAt = now.getTime();
    logger.warn(expiry.status === 'expired' ? 'heartbeat.pat-expired' : 'heartbeat.pat-expiring', {
      daysLeft: expiry.daysLeft,
      expiresAt: patExpiry.expiresAt,
    });
  }
}

function errorKind(err: unknown): string {
  const kind = typeof err === 'object' && err !== null ? (err as { kind?: unknown }).kind : undefined;
  if (typeof kind === 'string') return kind;
  return err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'other';
}
