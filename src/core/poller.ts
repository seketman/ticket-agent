import type { Logger } from '../logging/logger.js';
import { errorFields } from '../logging/logger.js';
import type { Inbox } from '../storage/inbox.js';
import { patExpiryStatus } from './patExpiry.js';
import { isAuthFailure, type WorkItemReader } from './ports.js';
import { isInsideRunWindow, type RunWindow } from './runWindow.js';
import { DAY_MS, HOUR_MS } from './time.js';
import { isIncludedType } from './workItemTypes.js';

/** Every reason the loop can stop by itself. Also the allowlist for the heartbeat's published `reason`. */
export const POLLER_HALT_REASONS = ['pat-expired'] as const;

/** Why the loop stopped by itself. */
export type PollerHaltReason = (typeof POLLER_HALT_REASONS)[number];

export interface PollResult {
  skipped: boolean;
  found: number;
  added: number[];
}

export interface PollerDeps {
  reader: Pick<WorkItemReader, 'findNewAssignments'>;
  inbox: Pick<Inbox, 'recordNewAssignment'>;
  logger: Logger;
  timezone: string;
  runWindow: RunWindow;
  intervalSeconds: number;
  /**
   * The ingested types (`workItems.includeTypes`), re-checked here on each item
   * the reader returns, as the adapter's query already filters on them. Unset: every type.
   */
  includeTypes?: readonly string[];
  /** PAT expiry to re-check while running. Omit to skip the check. */
  patExpiry?: { expiresAt: string; warnDays: number };
  now?: () => Date;
}

/** Read-only view of the loop, for the heartbeat. */
export interface PollerSnapshot {
  /** ISO 8601 time of the last query to the tracker (skipped polls do not count); null before the first. */
  lastPollAt: string | null;
  /** Whether the tracker answered that query; local inbox errors do not count. Null before the first. */
  lastPollOk: boolean | null;
  consecutiveAuthFailures: number;
  insideRunWindow: boolean;
  /** Days until the PAT expiry date; null when no expiry is configured. */
  patExpiresInDays: number | null;
}

/** Longest wait between polls while the tracker keeps refusing the credential. */
export const MAX_AUTH_BACKOFF_MS = HOUR_MS;

/** Longest Retry-After honored; a larger value is capped, so a bad header can't park polling for days. */
export const MAX_RETRY_AFTER_MS = HOUR_MS;


/**
 * For a rate-limit error (adapters mark it `kind: 'rate-limited'`), the
 * seconds the service asked to wait, or null when it did not say. Undefined
 * for any other error.
 */
function rateLimitRetryAfter(err: unknown): number | null | undefined {
  if (typeof err !== 'object' || err === null || (err as { kind?: unknown }).kind !== 'rate-limited') return undefined;
  const seconds = (err as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : null;
}

/**
 * Read-only work-item poller. Every `intervalSeconds` (start to start, never
 * overlapping) it asks the tracker for new assignments and records the ones
 * the inbox has not seen. Outside the run window it does nothing.
 *
 * Every tick, in or out of the run window, it also re-checks the PAT expiry:
 * a warning at most once a day while expiring, and when expired it logs
 * `auth.pat-expired`, stops polling instead of failing every interval, and
 * settles `halted` so the process can exit with a failure.
 * A refused credential (401/403) logs `auth.failed` and backs off
 * exponentially, up to an hour, until a poll succeeds.
 */
export class AssignmentPoller {
  private timer: NodeJS.Timeout | undefined;
  /** The tick in progress, if any. Never rejects. */
  private inFlight: Promise<void> | undefined;
  private stopped = true;
  /** Bumped by every start(); a tick from an older start never reschedules. */
  private generation = 0;
  private authFailures = 0;
  private lastPollAt: string | null = null;
  private lastPollOk: boolean | null = null;
  private lastExpiryWarningAt = Number.NEGATIVE_INFINITY;
  /** Work item ids already logged as of a type not included. */
  private readonly notIncludedLogged = new Set<number>();
  private readonly now: () => Date;
  private signalHalted!: (reason: PollerHaltReason) => void;
  /**
   * Settles when the loop stops by itself (an expired PAT), never on stop().
   * The process must treat this as a failure: polling will not resume until
   * someone rotates the PAT and restarts.
   */
  readonly halted: Promise<PollerHaltReason>;

  constructor(private readonly deps: PollerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.halted = new Promise((resolve) => (this.signalHalted = resolve));
  }

  async pollOnce(): Promise<PollResult> {
    const { reader, inbox, logger, timezone, runWindow } = this.deps;
    if (!isInsideRunWindow(runWindow, this.now(), timezone)) {
      logger.debug('poll.skipped', { reason: 'outside-run-window' });
      return { skipped: true, found: 0, added: [] };
    }
    const startedAt = this.now();
    let items: Awaited<ReturnType<typeof reader.findNewAssignments>>;
    try {
      items = await reader.findNewAssignments();
    } catch (err) {
      this.recordPoll(startedAt, false);
      throw err;
    }
    // Stamped here, before the inbox writes: lastPollOk is about the tracker, not the local database.
    this.recordPoll(startedAt, true);
    const added: number[] = [];
    for (const item of items) {
      if (!isIncludedType(this.deps, item.type)) {
        // Once per item and process: the item stays in every poll's results until it changes.
        if (!this.notIncludedLogged.has(item.id)) {
          this.notIncludedLogged.add(item.id);
          logger.warn('inbox.type-not-included', { workItemId: item.id, type: item.type });
        }
        continue;
      }
      if (inbox.recordNewAssignment(item)) {
        added.push(item.id);
        logger.info('inbox.new-assignment', { workItemId: item.id, type: item.type, state: item.state });
      }
    }
    logger.debug('poll.done', { found: items.length, added: added.length });
    return { skipped: false, found: items.length, added };
  }

  snapshot(): PollerSnapshot {
    const now = this.now();
    const { patExpiry, runWindow, timezone } = this.deps;
    return {
      lastPollAt: this.lastPollAt,
      lastPollOk: this.lastPollOk,
      consecutiveAuthFailures: this.authFailures,
      insideRunWindow: isInsideRunWindow(runWindow, now, timezone),
      patExpiresInDays: patExpiry ? patExpiryStatus(patExpiry.expiresAt, patExpiry.warnDays, now).daysLeft : null,
    };
  }

  /** True while the loop is scheduled or running. False after stop() or after it halted on an expired PAT. */
  get running(): boolean {
    return !this.stopped;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const generation = ++this.generation;
    // A tick from before a stop() may still be in flight: wait for it, so two polls never overlap.
    const previous = this.inFlight ?? Promise.resolve();
    void previous.then(() => this.tick(generation));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  private current(generation: number): boolean {
    return !this.stopped && generation === this.generation;
  }

  private async tick(generation: number): Promise<void> {
    if (!this.current(generation)) return;
    const startedAt = Date.now();
    const run = this.runTick();
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight = settled;
    const delayMs = await run.catch(() => this.deps.intervalSeconds * 1000);
    if (this.inFlight === settled) this.inFlight = undefined;
    if (!this.current(generation)) return;
    if (delayMs === null) {
      this.stopped = true;
      this.signalHalted('pat-expired');
      return;
    }
    this.timer = setTimeout(() => void this.tick(generation), Math.max(0, delayMs - (Date.now() - startedAt)));
  }

  /** One loop iteration. Returns the delay until the next one (start to start), or null to halt. */
  private async runTick(): Promise<number | null> {
    const { logger } = this.deps;
    if (!this.checkPatExpiry()) return null;
    const intervalMs = this.deps.intervalSeconds * 1000;
    try {
      const result = await this.pollOnce();
      // A skipped poll never reached the tracker, so it proves nothing about the credential.
      if (!result.skipped) {
        if (this.authFailures > 0) logger.info('auth.recovered', { failures: this.authFailures });
        this.authFailures = 0;
      }
      return intervalMs;
    } catch (err) {
      const retryAfterSeconds = rateLimitRetryAfter(err);
      if (retryAfterSeconds !== undefined) {
        // Throttled: wait what the service asked for (at least a second), not the normal interval.
        const delayMs = retryAfterSeconds === null ? intervalMs : Math.min(Math.max(1, retryAfterSeconds) * 1000, MAX_RETRY_AFTER_MS);
        logger.warn('poll.rate-limited', { ...errorFields(err), nextPollInSeconds: Math.round(delayMs / 1000) });
        return delayMs;
      }
      if (!isAuthFailure(err)) {
        logger.error('poll.failed', errorFields(err));
        return intervalMs;
      }
      this.authFailures++;
      const backoffMs = Math.min(intervalMs * 2 ** this.authFailures, MAX_AUTH_BACKOFF_MS);
      logger.error('auth.failed', {
        ...errorFields(err),
        consecutiveFailures: this.authFailures,
        nextPollInSeconds: Math.round(backoffMs / 1000),
        hint: 'The work-item tracker refused the PAT. Rotate it with "secret set", update workItems.auth.expiresAt, and restart.',
      });
      return backoffMs;
    }
  }

  private recordPoll(at: Date, ok: boolean): void {
    this.lastPollAt = at.toISOString();
    this.lastPollOk = ok;
  }

  /** False when the PAT has expired: polling stops. Warns at most once a day while expiring. */
  private checkPatExpiry(): boolean {
    const { patExpiry, logger } = this.deps;
    if (!patExpiry) return true;
    const now = this.now();
    const expiry = patExpiryStatus(patExpiry.expiresAt, patExpiry.warnDays, now);
    if (expiry.status === 'expired') {
      logger.error('auth.pat-expired', {
        expiresAt: patExpiry.expiresAt,
        error: `The DevOps PAT expired (workItems.auth.expiresAt = ${patExpiry.expiresAt}); polling stopped. Create a new PAT, store it with "secret set", update expiresAt, and restart.`,
      });
      return false;
    }
    if (expiry.status === 'expiring' && now.getTime() - this.lastExpiryWarningAt >= DAY_MS) {
      this.lastExpiryWarningAt = now.getTime();
      logger.warn('auth.pat-expiring', { daysLeft: expiry.daysLeft, expiresAt: patExpiry.expiresAt });
    }
    return true;
  }
}
