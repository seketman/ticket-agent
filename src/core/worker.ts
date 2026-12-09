import type { Logger } from '../logging/logger.js';
import { errorFields } from '../logging/logger.js';
import { GATE_REPLY, type Inbox } from '../storage/inbox.js';
import { isInsideRunWindow, localDayAndTime, type RunWindow } from './runWindow.js';
import { DAY_MS, HOUR_MS, MINUTE_MS } from './time.js';
import type { Notifier, WorkerPauseReason } from './ports.js';
import { SYNC_REPO_STEP, type TicketWorkflow } from './workflow.js';

export interface WorkerDeps {
  /** `maxAttempts` is the single source of the attempt cap. */
  inbox: Pick<Inbox, 'claimNext' | 'complete' | 'fail' | 'postpone' | 'unhandledDeadLetters' | 'markDeadLetterHandled' | 'maxAttempts'>;
  workflow: Pick<TicketWorkflow, 'handle' | 'pollReplies' | 'ticketIdOf' | 'blockTicket' | 'repoSyncCount'>;
  logger: Logger;
  timezone: string;
  runWindow: RunWindow;
  /** "HH:mm": no new event is started at or after this local time. */
  noNewPhaseAfter: string;
  /**
   * Why model runs cannot work right now (e.g. the Claude login expired), or
   * null. While set, no event is claimed: they would only burn attempts.
   */
  modelUnavailable?: () => string | null;
  tickMs?: number;
  /** Wait before a failed event is handed out again, by attempt (the last value repeats). */
  retryDelaysMs?: readonly number[];
  /** Pause after each consecutive repo-sync failure (the last value repeats). */
  repoPauseDelaysMs?: readonly number[];
  /**
   * After a repo outage has lasted this long, sync failures stop being
   * refunded: the events fail normally and block their tickets on their last
   * attempt, so a permanent cause (wrong base branch, revoked credential)
   * reaches the owner as a RETRY gate. Default: `REPO_OUTAGE_GIVE_UP_MS`.
   */
  repoOutageGiveUpMs?: number;
  /** Where the owner hears of a long repo outage; absent: only the log. */
  notifier?: Pick<Notifier, 'notify'>;
  subjectPrefix?: string;
  /** Upper bound for stop() to wait for the event in progress. */
  stopTimeoutMs?: number;
  /**
   * Called by stop() when the event in progress outlives `stopTimeoutMs`: it
   * must kill the running child processes (model run, git) so the event ends.
   */
  abortRunning?: () => void;
  now?: () => Date;
}

/** The worker's part of the heartbeat. */
export interface WorkerSnapshot {
  pausedFor: WorkerPauseReason | null;
  /** ISO 8601: when the last event finished being handled (done or failed). */
  lastHandledAt: string | null;
}

export const DEFAULT_TICK_MS = 15_000;

/** Capped exponential backoff for failed events: 1 min, 5 min, 15 min, then hourly. */
export const RETRY_DELAYS_MS = [MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS, HOUR_MS] as const;

/** The same capped backoff for pauses while the code host cannot be reached. */
export const REPO_PAUSE_DELAYS_MS = RETRY_DELAYS_MS;

/** A repo outage longer than this is reported to the owner... */
export const REPO_OUTAGE_NOTICE_AFTER_MS = HOUR_MS;

/** ...and again this often while it lasts. */
export const REPO_OUTAGE_RENOTICE_MS = DAY_MS;

/** Default for `repoOutageGiveUpMs`. */
export const REPO_OUTAGE_GIVE_UP_MS = DAY_MS;

/**
 * Kinds whose handling never starts with an analysis sync, so they are still
 * claimed while sync-needing events are held during a repo outage. RETRY
 * re-enqueues keep the kind of the event they repeat, so a retried gate reply
 * is one of these too. An `answers` reply does sync; if that fails it is just
 * postponed again.
 */
export const NO_SYNC_KINDS: readonly string[] = [GATE_REPLY];

/** Default bound for stop() to wait for the event in progress. */
export const DEFAULT_STOP_TIMEOUT_MS = 2 * MINUTE_MS;

/**
 * After the running children were killed, how long stop() still waits for the
 * event to unwind. Sized for the slowest unwind, a smoke run's: the app stop
 * (all trees killed at once, ≤ 5 s grace for the exits, ≤ 5 s more for the
 * ports to free, plus one 1 s probe: ≤ 11 s), then the clone checks after the
 * app (a few git reads and a clean, a few seconds), with margin.
 */
export const ABORT_UNWIND_MS = 30_000;

/** The wait before attempt `attempts + 1`. */
export function retryDelay(attempts: number, delays: readonly number[] = RETRY_DELAYS_MS): number {
  return delays[Math.min(Math.max(attempts, 1), delays.length) - 1]!;
}

/**
 * The single worker: one event at a time, so at most one `claude -p` run is
 * active. Every tick, inside the run window and before `noNewPhaseAfter`, it
 * reads gate replies into the inbox, reports dead letters, then drains the inbox.
 *
 * Shared-dependency outages do not burn the attempts of the events that hit
 * them: while the Claude login is broken nothing is claimed, and an event
 * whose analysis could not sync the clone gets its attempt back while
 * claiming of sync-needing events pauses with a capped backoff (gate replies
 * are still handled), until a sync works again or no event waits for one.
 * After `repoOutageGiveUpMs` the refunds stop, so a permanent cause blocks
 * the ticket instead of looping.
 */
export class Worker {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private stopped = true;
  /** Set by stop(): the drain loop ends after the event in progress. */
  private stopRequested = false;
  /** Set when stop() gave up waiting and killed the running children: the event is postponed, its attempt given back. */
  private abandoning = false;
  /** Set by abortNow(): stop() does not wait for the event in progress. */
  private hurried = false;
  /** Ends a stop() that is waiting for the event in progress. */
  private hurry: (() => void) | undefined;
  /** The last reason work was paused for, so it is logged once, not every tick. */
  private pausedFor: WorkerPauseReason | null = null;
  /** The code host could not be reached; null while it can. */
  private repoOutage: RepoOutage | null = null;
  private lastHandledAt: string | null = null;
  private readonly now: () => Date;

  constructor(private readonly deps: WorkerDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.stopRequested = false;
    this.schedule(0);
  }

  /**
   * Stops scheduling and waits for the event in progress, at most
   * `stopTimeoutMs`. Past that bound the running children are killed
   * (`abortRunning`) and the event is neither completed nor failed: it is
   * postponed with its attempt given back (or, if the database is already
   * gone, left to its lease / `releaseClaims` at the next start), and handlers
   * are idempotent. Waits at most `ABORT_UNWIND_MS` more for it to unwind.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopRequested = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const inFlight = this.inFlight;
    if (!inFlight) return;
    const timeoutMs = this.hurried ? 0 : (this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
    const hurried = new Promise<false>((resolve) => (this.hurry = () => resolve(false)));
    const finished = await Promise.race([settlesWithin(inFlight, timeoutMs), hurried]);
    this.hurry = undefined;
    if (finished) return;
    this.abandoning = true;
    this.deps.logger.warn('worker.stop-timeout', { timeoutMs });
    this.deps.abortRunning?.();
    if (!(await settlesWithin(inFlight, ABORT_UNWIND_MS))) this.deps.logger.error('worker.stop-abandoned', { waitedMs: timeoutMs + ABORT_UNWIND_MS });
  }

  /**
   * Shutdown cannot wait (the console is closing, or a second signal came):
   * stop() — running or still to come — gives up on the event in progress at
   * once and kills its children, as when its bound passes (issue #1).
   */
  abortNow(): void {
    this.hurried = true;
    this.hurry?.();
  }

  /** For the heartbeat: fixed codes and a timestamp, never ticket data. */
  snapshot(): WorkerSnapshot {
    return { pausedFor: this.pauseReason().reason, lastHandledAt: this.lastHandledAt };
  }

  /** True when new work may start now. */
  canStartWork(): boolean {
    const { runWindow, timezone, noNewPhaseAfter } = this.deps;
    const now = this.now();
    return isInsideRunWindow(runWindow, now, timezone) && localDayAndTime(now, timezone).time < noNewPhaseAfter;
  }

  /** One tick: replies, dead letters, then every available event. Never throws. */
  async tick(): Promise<number> {
    const { logger, workflow } = this.deps;
    if (!this.canStartWork()) return 0;
    try {
      await workflow.pollReplies();
    } catch (err) {
      logger.error('replies.poll-failed', errorFields(err));
    }
    let handled = 0;
    while (!this.stopRequested && this.canStartWork()) {
      const scope = this.claimScope();
      if (!scope) break;
      let event: ReturnType<Inbox['claimNext']>;
      try {
        event = this.deps.inbox.claimNext(undefined, scope);
      } catch (err) {
        logger.error('inbox.claim-failed', errorFields(err));
        break;
      }
      if (!event) break;
      handled++;
      await this.handleOne(event);
    }
    // After the drain: claimNext is what dead-letters an event.
    await this.reportDeadLetters();
    return handled;
  }

  /** Why claiming is held right now, without logging: the model login first, then a repo outage still inside its backoff. */
  private pauseReason(): { reason: WorkerPauseReason | null; problem: string | null } {
    const problem = this.deps.modelUnavailable?.() ?? null;
    if (problem) return { reason: 'claude-auth', problem };
    const holding = this.repoOutage !== null && this.now().getTime() < this.repoOutage.until;
    return { reason: holding ? 'repo-unavailable' : null, problem: null };
  }

  /**
   * What may be claimed now: null for nothing (the login is broken), only
   * `NO_SYNC_KINDS` while a repo outage holds sync-needing events, else
   * anything. A change of reason is logged once. When the outage's backoff
   * passes, everything is claimable again so the sync is retried; the outage
   * itself ends when a sync works or no event waits for one any more.
   */
  private claimScope(): { onlyKinds?: readonly string[] } | null {
    const { reason, problem } = this.pauseReason();
    if (reason !== this.pausedFor) {
      if (reason) this.deps.logger.warn('worker.paused', { reason, ...(problem ? { problem } : {}) });
      else this.deps.logger.info('worker.resumed', { after: this.pausedFor });
      this.pausedFor = reason;
    }
    if (reason === 'claude-auth') return null;
    return reason === 'repo-unavailable' ? { onlyKinds: NO_SYNC_KINDS } : {};
  }

  /**
   * A sync failed. Within `repoOutageGiveUpMs` of the outage's start the event
   * gets its attempt back (returns true); later it fails like any event
   * (returns false). Either way claiming of sync-needing events is held for
   * the next backoff step, and the owner hears of the outage after an hour,
   * then once a day.
   */
  private async onRepoUnavailable(event: NonNullable<ReturnType<Inbox['claimNext']>>, message: string): Promise<boolean> {
    const { inbox, logger } = this.deps;
    const now = this.now().getTime();
    const failures = (this.repoOutage?.failures ?? 0) + 1;
    const delay = retryDelay(failures, this.deps.repoPauseDelaysMs ?? REPO_PAUSE_DELAYS_MS);
    const outage: RepoOutage = {
      since: this.repoOutage?.since ?? now,
      failures,
      until: now + delay,
      lastNoticeAt: this.repoOutage?.lastNoticeAt ?? null,
      syncsAtStart: this.repoOutage?.syncsAtStart ?? this.deps.workflow.repoSyncCount,
      waiting: this.repoOutage?.waiting ?? new Set(),
    };
    this.repoOutage = outage;
    // It still needs a sync, refunded or not: the outage lasts while such an event remains.
    outage.waiting.add(event.id);
    const givenUp = now - outage.since >= (this.deps.repoOutageGiveUpMs ?? REPO_OUTAGE_GIVE_UP_MS);
    logger.warn('worker.repo-unavailable', { eventId: event.id, failures, retryInMs: delay, ...(givenUp ? { givenUp } : {}) });
    if (!givenUp && !inbox.postpone(event, message, delay)) logger.warn('inbox.postpone-lost', { eventId: event.id, kind: event.kind });
    const due = outage.lastNoticeAt === null ? now - outage.since >= REPO_OUTAGE_NOTICE_AFTER_MS : now - outage.lastNoticeAt >= REPO_OUTAGE_RENOTICE_MS;
    if (due) {
      outage.lastNoticeAt = now;
      const hours = Math.round((now - outage.since) / HOUR_MS);
      const minutes = Math.round((now - outage.since) / MINUTE_MS);
      const howLong = minutes >= 120 ? `${hours} hours` : `${minutes} minutes`;
      const what = givenUp
        ? 'Events that need the clone no longer wait: they fail, and a ticket is blocked behind a RETRY gate after its last attempt. Fix the cause (base branch, credential, network), then reply RETRY.'
        : 'Work that needs the clone is paused and resumes by itself once a fetch works.';
      await this.deps.notifier
        ?.notify(
          'error',
          `${this.deps.subjectPrefix ?? ''} Code host unreachable`.trim(),
          `<p>The agent has not been able to fetch the base branch into its clone for ${howLong}. ${what} The agent log has the git error.</p>`,
        )
        .catch((err: unknown) => logger.error('notify.failed', errorFields(err)));
    }
    return !givenUp;
  }

  /**
   * After an event was handled. Unless it failed on a sync, it no longer
   * waits for one. The outage ends when a sync worked since it began, or when
   * no event waits for a sync any more (each was completed, failed for another
   * reason, blocked or dead-lettered), so a later outage starts afresh.
   */
  private settleRepoOutage(eventId: number, stillNeedsSync: boolean): void {
    const outage = this.repoOutage;
    if (!outage) return;
    if (!stillNeedsSync) outage.waiting.delete(eventId);
    const synced = this.deps.workflow.repoSyncCount > outage.syncsAtStart;
    if (synced || outage.waiting.size === 0) {
      this.deps.logger.info('worker.repo-available', { failures: outage.failures, ended: synced ? 'synced' : 'nothing-waiting' });
      this.repoOutage = null;
    }
  }

  /** Every dead letter blocks its ticket and reaches the owner; none is ever silent. */
  private async reportDeadLetters(): Promise<void> {
    const { inbox, workflow, logger } = this.deps;
    try {
      for (const dead of inbox.unhandledDeadLetters()) {
        logger.error('inbox.dead-letter', { eventId: dead.id, kind: dead.kind, attempts: dead.attempts });
        await workflow.blockTicket(
          safeTicketId(workflow, dead),
          'dead-letter',
          { kind: dead.kind, payload: dead.payload },
          dead.lastError ?? `The event was claimed ${dead.attempts} times without finishing (the process stopped while handling it).`,
        );
        inbox.markDeadLetterHandled(dead.id);
        this.settleRepoOutage(dead.id, false);
      }
    } catch (err) {
      logger.error('inbox.dead-letter-report-failed', errorFields(err));
    }
  }

  private async handleOne(event: NonNullable<ReturnType<Inbox['claimNext']>>): Promise<void> {
    try {
      await this.handleEvent(event);
    } finally {
      this.lastHandledAt = this.now().toISOString();
    }
  }

  private async handleEvent(event: NonNullable<ReturnType<Inbox['claimNext']>>): Promise<void> {
    const { inbox, workflow, logger } = this.deps;
    try {
      await workflow.handle(event);
      this.settleRepoOutage(event.id, false);
      if (!inbox.complete(event)) logger.warn('inbox.complete-lost', { eventId: event.id, kind: event.kind });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const ticketId = safeTicketId(workflow, event);
      const step = (err as { step?: unknown }).step;
      if (this.abandoning) {
        // stop() killed the run: not the event's fault. Its attempt is given back, so restarts during a long phase never burn attempts.
        logger.warn('event.abandoned-at-stop', { eventId: event.id, kind: event.kind, ticketId });
        try {
          if (!inbox.postpone(event, 'abandoned at stop', 0)) logger.warn('inbox.postpone-lost', { eventId: event.id, kind: event.kind });
        } catch (inner) {
          // The database may be closing; the lease or releaseClaims still hands the event out again.
          logger.warn('event.abandon-record-failed', { eventId: event.id, ...errorFields(inner) });
        }
        return;
      }
      logger.error('event.failed', { eventId: event.id, kind: event.kind, ticketId, attempt: event.attempts, ...errorFields(err) });
      try {
        const syncFailed = step === SYNC_REPO_STEP;
        if (syncFailed && (await this.onRepoUnavailable(event, message))) return;
        // A failure that retrying cannot help (e.g. a shell run reached outside its worktree) blocks at once.
        const blockNow = (err as { blockNow?: unknown }).blockNow === true;
        if (event.attempts >= inbox.maxAttempts || blockNow) {
          // Last attempt: block the ticket behind a RETRY gate, instead of dead-lettering silently.
          await workflow.blockTicket(ticketId, typeof step === 'string' ? step : event.kind, { kind: event.kind, payload: event.payload }, message);
          inbox.complete(event);
          this.settleRepoOutage(event.id, false);
          return;
        }
        this.settleRepoOutage(event.id, syncFailed);
        // A rate limit's Retry-After (PhaseError.retryAfterMs) is a floor on the usual backoff.
        const retryAfterMs = (err as { retryAfterMs?: unknown }).retryAfterMs;
        const delay = retryDelay(event.attempts, this.deps.retryDelaysMs);
        inbox.fail(event, message, typeof retryAfterMs === 'number' && retryAfterMs > delay ? retryAfterMs : delay);
      } catch (inner) {
        // The lease still expires, so the event comes back; the failure is not lost.
        logger.error('event.fail-record-failed', { eventId: event.id, ...errorFields(inner) });
      }
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      const run = this.tick().then(
        () => undefined,
        (err: unknown) => this.deps.logger.error('worker.tick-failed', errorFields(err)),
      );
      this.inFlight = run;
      void run.then(() => {
        if (this.inFlight === run) this.inFlight = undefined;
        this.schedule(this.deps.tickMs ?? DEFAULT_TICK_MS);
      });
    }, delayMs);
  }
}

interface RepoOutage {
  since: number;
  failures: number;
  /** Sync-needing events are not claimed before this. */
  until: number;
  lastNoticeAt: number | null;
  /** `workflow.repoSyncCount` when the outage began: any growth means a sync worked. */
  syncsAtStart: number;
  /** Events whose last attempt failed on the sync; the outage lasts while one remains. */
  waiting: Set<number>;
}

/** True when `p` settles within `ms`. Never rejects. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([p.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function safeTicketId(workflow: WorkerDeps['workflow'], event: Parameters<WorkerDeps['workflow']['ticketIdOf']>[0]): string | null {
  try {
    return workflow.ticketIdOf(event);
  } catch {
    return null;
  }
}
