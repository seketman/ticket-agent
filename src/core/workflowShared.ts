/** What the ticket workflow and its M4 part (mergeWorkflow.ts) share. */

/** Case-insensitive, trimmed equality of two identities (emails, logins). */
export const same = (a: string | null | undefined, b: string): boolean => !!a && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Inside a transaction: throws, rolling it back, when a guarded update matched
 * nothing (the gate was consumed or the ticket moved meanwhile). Nothing of a
 * lost race is committed; the replay re-reads the state and decides again.
 */
export function mustHold(ok: boolean, what: string): void {
  if (!ok) throw new Error(`${what}: the ticket or its gate changed meanwhile; nothing was committed.`);
}

/** A phase failure with the step it failed at; the worker retries it, or blocks the ticket (at once when `blockNow`). */
export class PhaseError extends Error {
  /** Block the ticket on this attempt instead of retrying (e.g. a shell run reached outside its worktree). */
  readonly blockNow: boolean;
  /** At least this long before the next attempt (a rate limit's Retry-After); the worker keeps its own delay when longer. */
  readonly retryAfterMs: number | undefined;
  /** The HTTP status of the code-host answer behind it, when there was one. */
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    readonly step: string,
    options: { blockNow?: boolean; retryAfterMs?: number; httpStatus?: number } = {},
  ) {
    super(message);
    this.name = 'PhaseError';
    this.blockNow = options.blockNow === true;
    this.retryAfterMs = options.retryAfterMs;
    this.httpStatus = options.httpStatus;
  }
}

/** The step of a failed Finish Date write at completion; RETRY replays the merge phase, which continues from the first step not done (never merging again). */
export const FINISH_DATE_STEP = 'finish-date';
