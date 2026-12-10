import type { DatabaseSync } from 'node:sqlite';
import { hasColumn } from './db.js';
import type { TimeRange } from '../core/ports.js';
import type { SmokeRecord } from '../core/smoke.js';
import type { EvidenceProgress } from '../core/evidenceComment.js';

/** Ticket state machine states (see the design). */
export const TICKET_STATES = [
  'NEW',
  'ANALYZING',
  'AWAITING_ESTIMATE',
  'IMPLEMENTING',
  'REVIEWING',
  'FIXING',
  'SMOKE_TESTING',
  'SMOKE_PASSED',
  'OPENING_PR',
  'AWAITING_MERGE',
  'MERGING',
  'BLOCKED',
  'RESOLVED',
  'REJECTED',
  'REASSIGNED',
] as const;
export type TicketState = (typeof TICKET_STATES)[number];

export const TERMINAL_STATES: ReadonlySet<TicketState> = new Set(['RESOLVED', 'REJECTED', 'REASSIGNED']);

export interface TicketRow {
  id: string;
  title: string;
  state: TicketState;
  previousState: TicketState | null;
  failedStep: string | null;
  /** The event that blocked the ticket, re-enqueued on RETRY. */
  failedEvent: { kind: string; payload: unknown } | null;
  sessionId: string | null;
  analysis: unknown;
  detail: unknown;
  /** The ticket branch in the agent's clone, once the worktree was created. */
  branch: string | null;
  /** The base commit the branch was created from. */
  baseCommit: string | null;
  /** Phase bookkeeping for replays (implement, review, fix). */
  work: WorkState;
  /** Review rounds that returned findings since the last reset. */
  reviewRounds: number;
  /** Failed smoke tests (each sent to a fix) since the last reset (M3). */
  fixCycles: number;
  /** CHANGES replies at Gate 2 (each sent to a fix) since the last reset (M4). */
  ownerChanges: number;
  updatedAt: string;
}

/** One test command run by the orchestrator in the worktree. */
export interface TestRun {
  command: string;
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  durationMs: number;
  /** Tail of stdout+stderr, redacted. */
  output: string;
  /**
   * Issue #2, a command with `results`: its failing tests compared with the
   * same command on the base commit. `passed` is then "no new failure".
   */
  comparison?: TestComparison;
  /** Issue #2: the command has `results`, but the verdict came from the exit code, and why. */
  fallback?: TestFallback;
}

/** The failing tests of a command at HEAD against the base commit. Id lists are capped; the counts are not. */
export interface TestComparison {
  baseCommit: string;
  /** Failing at HEAD (on the retry too) and not on the base. */
  newFailures: string[];
  newFailureCount: number;
  /** Failing on HEAD's first run, not on the retry: not counted as new failures. */
  flaky: string[];
  /** Failing on the base and passing at HEAD. */
  fixed: string[];
  fixedCount: number;
  /** Failing at HEAD and on the base: expected, reported as a count only. */
  preExisting: number;
}

export interface TestFallback {
  /**
   * results-unparsed: no result file, or one that does not parse; baseline-unavailable: the base run
   * gave no results; exit-without-failures: a non-zero exit with no failing test in the results (a build
   * error); results-inconsistent: the results disagree with their own summary counts; results-incomplete:
   * tests passing on the base are missing from the results (a crashed test host, a forged file).
   */
  reason: 'results-unparsed' | 'baseline-unavailable' | 'exit-without-failures' | 'results-inconsistent' | 'results-incomplete';
  detail: string;
}

export interface ReviewFinding {
  severity: 'blocker' | 'major' | 'minor' | 'nit';
  file: string;
  line: number | null;
  summary: string;
}

/** A finished review of one commit. */
export interface ReviewRecord {
  /** HEAD of the ticket branch the review looked at. */
  head: string;
  findings: ReviewFinding[];
  tests: TestRun[];
  /** No finding at or above the threshold, and every test command passed. */
  clean: boolean;
}

/**
 * What the work phases recorded, so a replay continues instead of paying for
 * a run again. M2: the verified result of implement, the review of the
 * current HEAD, and where the running fix started. M3: the smoke verdict of
 * the current HEAD, the smoke run counter, what the fix fixes, and the app's
 * pids while it runs.
 */
export interface WorkState {
  /** HEAD after a verified implement run. */
  implementedHead?: string;
  /** The latest review. Reused when HEAD has not moved. */
  review?: ReviewRecord;
  /** HEAD when the current fix started; the fix must add commits on top. */
  fixFrom?: string;
  /** HEAD after a verified fix run, until the review that follows it. */
  fixedHead?: string;
  /** Set by RETRY of an isolation, guard, shell-isolation or orphan block: the next shell phase re-syncs the clone first. */
  resync?: boolean;
  /** Untracked files (not ignored) the last implement or fix run left, removed before the tests and the review. */
  removedUntracked?: string[];
  /**
   * v0.14: the step a ticket was blocked at before its `RETRY base` blocked it again (a conflict, an
   * isolation difference): a later plain RETRY still applies that step's side effects (budget resets,
   * re-sync). Kept from the first re-block; cleared when the ticket is unblocked.
   */
  blockedStepBeforeBaseUpdate?: string;
  /** Set when the ticket's branch no longer exists in the clone (re-created): RETRY starts the implementation again. */
  branchLost?: boolean;
  /** M3: the latest smoke verdict (passed or failed; v0.16: or unverified, accepted by the owner) with the HEAD it tested. Reused when HEAD has not moved. */
  smoke?: SmokeRecord;
  /**
   * v0.16: the last smoke run that verified no criterion (verdict `unverified`), stored when the ticket is
   * blocked with `smoke-unverified`, so `RETRY unverified` can accept it without a new run. Cleared when a
   * new smoke run starts or the branch HEAD changes (implement, fix, `RETRY base`).
   */
  smokeUnverified?: SmokeRecord;
  /** M3: smoke runs started for this ticket; numbers the artifacts folders `smoke-<n>`. */
  smokeRuns?: number;
  /** What the current fix fixes: review findings (default), a failed smoke test (M3) or the owner's CHANGES at Gate 2 (M4). */
  fixSource?: 'review' | 'smoke' | 'owner';
  /** M4: the owner's CHANGES text and its number, set with fixSource 'owner'. */
  ownerChange?: { n: number; text: string };
  /** M4: a RETRY after the owner-changes limit: the replayed CHANGES reply is applied once past the limit. */
  ownerChangeWaived?: boolean;
  /** M3: the fix cycle a smoke fix belongs to, set with fixSource 'smoke' (the fix prompt names it). */
  smokeFixCycle?: number;
  /**
   * M3: app processes started and not yet stopped (cleared after a verified stop); a crash leaves them here.
   * v0.17 (issue #1): with the OS start time read right after the spawn, when it could be read.
   */
  app?: Array<{ name: string; pid: number; startedAt?: string }>;
  /**
   * When the ticket was completed: its Finish Date and the metrics' end, stored once for replays. M4: set
   * when the PR is merged; cleared when the owner's CHANGES send it back to work. A ticket M3 completed at
   * SMOKE_PASSED keeps the value M3 set (see finishDateWritten).
   */
  completedAt?: string;
  /** The Finish Date was already written with completedAt (M3 wrote it at SMOKE_PASSED): not written again at RESOLVED. */
  finishDateWritten?: boolean;
  /** M4: a manual deployment step the implement or fix run reported (untrusted model text, bounded); feeds the tracking block. */
  deployNote?: string;
  /** M4: the HEAD last pushed to the ticket branch on the code host. */
  pushedHead?: string;
  /** M4: the code-host mode that recorded pushedHead, pr and merge (open item 37: sandbox progress is never taken for real). */
  hostMode?: 'sandbox' | 'live';
  /** M4: the mode the Gate 1 tracker writes were made in (absent: before M4, treated as sandbox when it matters). */
  trackerMode?: 'sandbox' | 'live';
  /**
   * Set before the first live tracker or code-host write of the ticket is attempted (never in sandbox
   * mode), in its own statement, so a crash or a failed write between the real write and the record of
   * its mode (trackerMode, hostMode) still leaves a trace. Sticky: `saveWork` never drops it. `reset`
   * refuses a ticket that carries it.
   */
  liveWrites?: boolean;
  /** M4: the ticket's progress came from sandbox mode and was redone live: Gate 2 says the measured hours include the in-window sandbox time. */
  sandboxCarryover?: boolean;
  /**
   * M4 (v0.9): the hours measured when the Gate 2 with this `nonce` was opened (Start Date `start` to the
   * gate's open time `end`, run-window time `ms`, rounded `hours`). Frozen: a reused unsent gate shows the
   * same value and APPROVE logs it, whatever the run window or holidays say by then.
   */
  gate2Hours?: { nonce: string; hours: number; ms: number; start: string; end: string };
  /**
   * M4 (open item 38): the branch pushed to on the code host when it is not the local branch: after the
   * history diverged from what was pushed (a re-created clone), the work goes to `<branch>-<n>`, never by
   * force-push. `branchGeneration` is that n.
   */
  pushBranch?: string;
  branchGeneration?: number;
  /** M4: the PRs of abandoned remote branches, each closed with a pointer once the new PR is open. */
  supersededPrs?: Array<{ number: number; url: string }>;
  /** M4: the ticket's pull request. */
  pr?: { number: number; url: string };
  /**
   * M4: the approved merge and how far it got. Each step is recorded when done, so a replay (or a
   * RETRY after a block in MERGING) continues from the first step not done and never merges twice.
   */
  merge?: {
    /** The HEAD reviewed and smoke-tested: the PR's head must be exactly this commit. */
    head: string;
    /** Completed Work: the measured hours shown at Gate 2, or the owner's `hours=`. */
    hours: number;
    hoursOverridden: boolean;
    mergeSha?: string;
    /**
     * When the merge was recorded (ISO 8601 UTC), saved with mergeSha: the `{mergeDate}` of the resolved
     * state's fields, the same on a replay. Absent on a merge recorded before v0.21 (then set at the write).
     */
    mergedAt?: string;
    /** The tracking-issue block was appended (or no tracking issue is configured); runs after the tracker writes. */
    issueDone?: boolean;
    /** Completed Work, Remaining Work, Finish Date and the Resolved state were written. */
    trackerDone?: boolean;
    /**
     * The acceptance test evidence comment on the work item (v0.13): what was uploaded, linked and posted
     * (EvidenceProgress), and the outcome once the step is over. One attempt: `failed` is not retried.
     */
    evidence?: EvidenceProgress & { outcome?: 'posted' | 'unconfirmed' | 'failed' | 'skipped'; error?: string };
    /** The ticket's metrics were recorded (they read the worktree, so before the removal). */
    metricsDone?: boolean;
    /** The worktree and local branch were removed. */
    cleanup?: boolean;
    /** The removal failed after its retries; the startup sweep tries again. */
    cleanupFailed?: boolean;
    /** When the last removal failed; the startup sweep tries the oldest failures first. */
    cleanupFailedAt?: string;
  };
}

/**
 * The trusted state of the agent's clone: taken after a sync and after every
 * verified run, compared before every shell run and around the test commands.
 */
export interface CloneTrust {
  /** Every ref and its sha. */
  refs: Record<string, string>;
  /** HEAD of the clone's own checkout. */
  cloneHead: string;
  /** The whole `git config --local --list`, sorted. */
  config: string[];
}

export type Gate = 'estimate' | 'merge' | 'block';

export interface ApprovalRow {
  id: number;
  ticketId: string;
  gate: Gate;
  nonce: string;
  gateMessageId: string | null;
  conversationId: string | null;
  subject: string | null;
  sentAt: string;
  consumedAt: string | null;
}

export type SlotStatus = 'proposed' | 'reserved' | 'logged';

export interface SlotRow extends TimeRange {
  ticketId: string;
  hours: number;
  status: SlotStatus;
  pinned: boolean;
  writtenStart: string | null;
  writtenFinish: string | null;
}

interface RawTicket {
  id: string;
  title: string;
  state: string;
  previous_state: string | null;
  failed_step: string | null;
  failed_event: string | null;
  session_id: string | null;
  analysis: string | null;
  detail: string | null;
  branch: string | null;
  base_commit: string | null;
  work: string | null;
  review_rounds: number;
  fix_cycles: number;
  owner_changes: number;
  updated_at: string;
}

interface RawApproval {
  id: number;
  ticket_id: string;
  gate: string;
  nonce: string;
  gate_message_id: string | null;
  conversation_id: string | null;
  subject: string | null;
  reply: string | null;
  sent_at: string;
  consumed_at: string | null;
}

interface RawSlot {
  ticket_id: string;
  start: string;
  finish: string;
  hours: number;
  status: string;
  pinned: number;
  written_start: string | null;
  written_finish: string | null;
}

const parse = (s: string | null): unknown => (s === null ? null : JSON.parse(s));

/**
 * Tickets, gate approvals, the time-slot ledger and run records. Thin SQL
 * over the tables from the design; the workflow decides what to write.
 */
export class TicketStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
  ) {}

  // ---------------------------------------------------------------- tickets

  get(id: string): TicketRow | null {
    const r = this.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as RawTicket | undefined;
    return r ? toTicket(r) : null;
  }

  list(): TicketRow[] {
    return (this.db.prepare('SELECT * FROM tickets ORDER BY id').all() as unknown as RawTicket[]).map(toTicket);
  }

  /** How many tickets are in `state`, for the heartbeat. */
  countInState(state: TicketState): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE state = ?').get(state) as { n: number };
    return Number(row.n);
  }

  /** Moves a ticket to `state`. With `from`, only if it is still in that state; returns false otherwise. */
  setState(id: string, state: TicketState, from?: TicketState): boolean {
    const ts = this.now().toISOString();
    const result =
      from === undefined
        ? this.db.prepare('UPDATE tickets SET state = ?, updated_at = ? WHERE id = ?').run(state, ts, id)
        : this.db.prepare('UPDATE tickets SET state = ?, updated_at = ? WHERE id = ? AND state = ?').run(state, ts, id, from);
    return Number(result.changes) === 1;
  }

  /**
   * Records a block: the state it was blocked in, the step that failed and the
   * event to re-enqueue on RETRY. False when the ticket is unknown or already blocked.
   */
  block(id: string, failedStep: string, failedEvent: { kind: string; payload: unknown } | null = null): boolean {
    const result = this.db
      .prepare(
        "UPDATE tickets SET previous_state = state, state = 'BLOCKED', failed_step = ?, failed_event = ?, updated_at = ? WHERE id = ? AND state <> 'BLOCKED'",
      )
      .run(failedStep, failedEvent ? JSON.stringify(failedEvent) : null, this.now().toISOString(), id);
    return Number(result.changes) === 1;
  }

  /** Undoes a block: back to the state it was blocked in, failure cleared. False when the ticket was not blocked. */
  unblock(id: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE tickets SET state = COALESCE(previous_state, 'NEW'), previous_state = NULL, failed_step = NULL, failed_event = NULL, updated_at = ? WHERE id = ? AND state = 'BLOCKED'",
      )
      .run(this.now().toISOString(), id);
    return Number(result.changes) === 1;
  }

  /** Forgets the stored analysis (keeps the session): a new round starts, so a stored result is never mistaken for its own. */
  clearAnalysis(id: string): void {
    this.db.prepare('UPDATE tickets SET analysis = NULL, updated_at = ? WHERE id = ?').run(this.now().toISOString(), id);
  }

  saveAnalysis(id: string, sessionId: string | null, analysis: unknown): void {
    this.db
      .prepare('UPDATE tickets SET session_id = COALESCE(?, session_id), analysis = ?, updated_at = ? WHERE id = ?')
      .run(sessionId, JSON.stringify(analysis), this.now().toISOString(), id);
  }

  /**
   * Records the ticket branch and its base commit, once: a replay keeps the
   * first values (the branch already exists at that base). Returns the values in force.
   */
  setWorkBase(id: string, branch: string, baseCommit: string): { branch: string; baseCommit: string } {
    this.db
      .prepare('UPDATE tickets SET branch = COALESCE(branch, ?), base_commit = COALESCE(base_commit, ?), updated_at = ? WHERE id = ?')
      .run(branch, baseCommit, this.now().toISOString(), id);
    const row = this.get(id);
    return { branch: row?.branch ?? branch, baseCommit: row?.baseCommit ?? baseCommit };
  }

  /**
   * `RETRY base`: the ticket branch now contains a newer base commit (merged
   * in by the orchestrator); later phases diff against it. Returns false when
   * the ticket has no branch.
   */
  updateBaseCommit(id: string, baseCommit: string): boolean {
    const result = this.db
      .prepare('UPDATE tickets SET base_commit = ?, updated_at = ? WHERE id = ? AND branch IS NOT NULL')
      .run(baseCommit, this.now().toISOString(), id);
    return Number(result.changes) === 1;
  }

  /**
   * A blocked ticket blocked again for another reason (a `RETRY base` whose
   * merge conflicts): only the failed step changes; the state it was blocked
   * in and the event a plain RETRY re-enqueues stay. False when not blocked.
   */
  reblock(id: string, failedStep: string): boolean {
    const result = this.db
      .prepare("UPDATE tickets SET failed_step = ?, updated_at = ? WHERE id = ? AND state = 'BLOCKED'")
      .run(failedStep, this.now().toISOString(), id);
    return Number(result.changes) === 1;
  }

  /** Replaces the ticket's work state; a `liveWrites` marker already stored is kept whatever `work` says. */
  saveWork(id: string, work: WorkState): void {
    const json = JSON.stringify(work);
    this.db
      .prepare(
        "UPDATE tickets SET work = CASE WHEN json_extract(work, '$.liveWrites') = 1 THEN json_set(?, '$.liveWrites', json('true')) ELSE ? END, updated_at = ? WHERE id = ?",
      )
      .run(json, json, this.now().toISOString(), id);
  }

  /**
   * Records that a live tracker or code-host write is about to be attempted (see `WorkState.liveWrites`).
   * One statement, outside any transaction of the caller's, so it is durable before the write is sent.
   */
  markLiveWrites(id: string): void {
    this.db
      .prepare("UPDATE tickets SET work = json_set(COALESCE(work, '{}'), '$.liveWrites', json('true')), updated_at = ? WHERE id = ?")
      .run(this.now().toISOString(), id);
  }

  /** Counts a review round that returned findings; returns the new count. */
  addReviewRound(id: string): number {
    this.db.prepare('UPDATE tickets SET review_rounds = review_rounds + 1, updated_at = ? WHERE id = ?').run(this.now().toISOString(), id);
    return this.get(id)?.reviewRounds ?? 0;
  }

  /** A RETRY after the review limit gives the ticket a fresh budget of rounds. */
  /** The trusted clone state, or null before the first one is taken. */
  trustedClone(): CloneTrust | null {
    const row = this.db.prepare('SELECT snapshot FROM clone_trust WHERE id = 1').get() as { snapshot: string } | undefined;
    return row ? (JSON.parse(row.snapshot) as CloneTrust) : null;
  }

  /** Forgets the trusted clone state: the next sync takes a new baseline. */
  clearTrustedClone(): void {
    this.db.prepare('DELETE FROM clone_trust').run();
  }

  /** Forgets the ticket's branch, base and work state (a `liveWrites` marker stays): the implementation starts again from the current base. */
  resetWork(id: string): void {
    this.db
      .prepare(
        "UPDATE tickets SET branch = NULL, base_commit = NULL, work = CASE WHEN json_extract(work, '$.liveWrites') = 1 THEN '{\"liveWrites\":true}' ELSE NULL END, review_rounds = 0, fix_cycles = 0, owner_changes = 0, updated_at = ? WHERE id = ?",
      )
      .run(this.now().toISOString(), id);
  }

  /**
   * `reset` (sandbox only): the ticket back to NEW as if newly assigned. Its analysis, session,
   * branch, base, work state, counters and block are cleared; its gates (open and answered) and
   * any legacy range are deleted, so no old gate can be answered and no old answer or approval
   * is read again; its runs stay for audit and cost, marked `reset_at` so the metrics skip them.
   * The title and the last-read detail stay (the analysis reads the work item again).
   * Returns what was cleared. Run it inside the reset's transaction.
   */
  resetToStart(id: string): { gates: number; slots: number; runs: number } {
    const ts = this.now().toISOString();
    const gates = Number(this.db.prepare('DELETE FROM approvals WHERE ticket_id = ?').run(id).changes);
    const slots = Number(this.db.prepare('DELETE FROM time_slots WHERE ticket_id = ?').run(id).changes);
    const runs = Number(this.db.prepare('UPDATE runs SET reset_at = ? WHERE ticket_id = ? AND reset_at IS NULL').run(ts, id).changes);
    this.db
      .prepare(
        `UPDATE tickets SET state = 'NEW', previous_state = NULL, failed_step = NULL, failed_event = NULL, session_id = NULL, analysis = NULL,
           branch = NULL, base_commit = NULL, work = NULL, review_rounds = 0, fix_cycles = 0, owner_changes = 0, updated_at = ? WHERE id = ?`,
      )
      .run(ts, id);
    return { gates, slots, runs };
  }

  /** The ticket's gates: how many there are and how many are still open (for `reset`'s summary). */
  gateCounts(ticketId: string): { total: number; open: number } {
    const row = this.db
      .prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN consumed_at IS NULL THEN 1 ELSE 0 END) AS open FROM approvals WHERE ticket_id = ?')
      .get(ticketId) as { total: number; open: number | null };
    return { total: Number(row.total), open: Number(row.open ?? 0) };
  }

  /** The ticket's runs not yet marked by a `reset` (every run, on a schema from before `runs.reset_at`). */
  runsSinceReset(ticketId: string): number {
    const sql = hasColumn(this.db, 'runs', 'reset_at')
      ? 'SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND reset_at IS NULL'
      : 'SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ?';
    return Number((this.db.prepare(sql).get(ticketId) as { n: number }).n);
  }

  /** The ticket's gates, oldest first: kind, whether answered, and the reply kind (for `reset`'s audit line). */
  gateSummary(ticketId: string): Array<{ gate: string; consumed: boolean; reply: string | null }> {
    const rows = this.db
      .prepare("SELECT gate, consumed_at, json_extract(reply, '$.kind') AS kind FROM approvals WHERE ticket_id = ? ORDER BY id")
      .all(ticketId) as Array<{ gate: string; consumed_at: string | null; kind: unknown }>;
    return rows.map((r) => ({ gate: r.gate, consumed: r.consumed_at !== null, reply: typeof r.kind === 'string' ? r.kind : null }));
  }

  setTrustedClone(trust: CloneTrust): void {
    this.db
      .prepare('INSERT INTO clone_trust (id, snapshot, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot, updated_at = excluded.updated_at')
      .run(JSON.stringify(trust), this.now().toISOString());
  }

  /** Counts a failed smoke test sent to a fix (M3); returns the new count. */
  addFixCycle(id: string): number {
    this.db.prepare('UPDATE tickets SET fix_cycles = fix_cycles + 1, updated_at = ? WHERE id = ?').run(this.now().toISOString(), id);
    return this.get(id)?.fixCycles ?? 0;
  }

  /** A RETRY after the smoke limit gives the ticket a fresh budget of fix cycles. */
  resetFixCycles(id: string): void {
    this.db.prepare('UPDATE tickets SET fix_cycles = 0, updated_at = ? WHERE id = ?').run(this.now().toISOString(), id);
  }

  /** Counts a CHANGES reply at Gate 2 sent to a fix (M4); returns the new count. */
  addOwnerChange(id: string): number {
    this.db.prepare('UPDATE tickets SET owner_changes = owner_changes + 1, updated_at = ? WHERE id = ?').run(this.now().toISOString(), id);
    return this.get(id)?.ownerChanges ?? 0;
  }

  /** A RETRY after the owner-changes limit gives the ticket a fresh budget of CHANGES replies. */
  resetOwnerChanges(id: string): void {
    this.db.prepare('UPDATE tickets SET owner_changes = 0, updated_at = ? WHERE id = ?').run(this.now().toISOString(), id);
  }

  resetReviewRounds(id: string): void {
    this.db.prepare('UPDATE tickets SET review_rounds = 0, updated_at = ? WHERE id = ?').run(this.now().toISOString(), id);
  }

  saveDetail(id: string, title: string, detail: unknown): void {
    this.db
      .prepare('UPDATE tickets SET title = ?, detail = ?, updated_at = ? WHERE id = ?')
      .run(title, JSON.stringify(detail), this.now().toISOString(), id);
  }

  // -------------------------------------------------------------- approvals

  /**
   * Opens a gate. Any gate of the same ticket still open is consumed first: only the newest is answerable.
   * A `block` gate is the exception: it leaves the others open, so RETRY can replay a reply to them.
   * `questions`: the open questions an estimate gate asks, in the order the email numbers them.
   */
  openGate(ticketId: string, gate: Gate, nonce: string, questions?: string[]): void {
    const ts = this.now().toISOString();
    if (gate !== 'block') this.db.prepare('UPDATE approvals SET consumed_at = ? WHERE ticket_id = ? AND consumed_at IS NULL').run(ts, ticketId);
    this.db
      .prepare('INSERT INTO approvals (ticket_id, gate, nonce, sent_at, questions) VALUES (?, ?, ?, ?, ?)')
      .run(ticketId, gate, nonce, ts, questions ? JSON.stringify(questions) : null);
  }

  /** The open questions a gate asked, numbered from 1 in that order; empty when none were recorded (gates opened before they were kept). */
  gateQuestions(nonce: string): string[] {
    const row = this.db.prepare('SELECT questions FROM approvals WHERE nonce = ?').get(nonce) as { questions: string | null } | undefined;
    if (!row?.questions) return [];
    const parsed: unknown = JSON.parse(row.questions);
    return Array.isArray(parsed) ? parsed.filter((q): q is string => typeof q === 'string') : [];
  }

  /**
   * Stores where the gate email went, once it was sent. A gate already marked
   * keeps its values: a later mark never moves it to another conversation. (A
   * crash between the send and this call leaves the gate unmarked, so the
   * replay's resend is the one recorded; see design open item 25.)
   * Returns false when the gate was already marked (or is unknown).
   */
  markGateSent(nonce: string, gateMessageId: string, conversationId: string, subject: string): boolean {
    const result = this.db
      .prepare('UPDATE approvals SET gate_message_id = ?, conversation_id = ?, subject = ? WHERE nonce = ? AND gate_message_id IS NULL')
      .run(gateMessageId, conversationId, subject, nonce);
    return Number(result.changes) === 1;
  }

  /** Open gates whose email went out: the ones whose replies are polled. */
  openGates(): ApprovalRow[] {
    return (
      this.db
        .prepare('SELECT * FROM approvals WHERE consumed_at IS NULL AND gate_message_id IS NOT NULL ORDER BY id')
        .all() as unknown as RawApproval[]
    ).map(toApproval);
  }

  gateByNonce(nonce: string): ApprovalRow | null {
    const r = this.db.prepare('SELECT * FROM approvals WHERE nonce = ?').get(nonce) as RawApproval | undefined;
    return r ? toApproval(r) : null;
  }

  /** The newest open gate of a ticket; with `gate`, the newest open gate of that kind. */
  openGateForTicket(ticketId: string, gate?: Gate): ApprovalRow | null {
    const r = (
      gate
        ? this.db
            .prepare('SELECT * FROM approvals WHERE ticket_id = ? AND gate = ? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1')
            .get(ticketId, gate)
        : this.db.prepare('SELECT * FROM approvals WHERE ticket_id = ? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1').get(ticketId)
    ) as RawApproval | undefined;
    return r ? toApproval(r) : null;
  }

  /** Open gates of a kind whose email was never sent (a send failed), to send again. */
  unsentGates(gate: Gate): ApprovalRow[] {
    return (
      this.db
        .prepare('SELECT * FROM approvals WHERE gate = ? AND consumed_at IS NULL AND gate_message_id IS NULL ORDER BY id')
        .all(gate) as unknown as RawApproval[]
    ).map(toApproval);
  }

  /** Estimate gates of a ticket answered with free text: the answer rounds used so far. */
  answerRounds(ticketId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM approvals WHERE ticket_id = ? AND gate = 'estimate' AND json_extract(reply, '$.kind') = 'answers'")
      .get(ticketId) as { n: number };
    return Number(row.n);
  }

  /** The owner's free-text answers at Gate 1, oldest first (replies recorded before M2 kept no text). */
  answers(ticketId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT json_extract(reply, '$.text') AS text FROM approvals WHERE ticket_id = ? AND gate = 'estimate' AND json_extract(reply, '$.kind') = 'answers' ORDER BY id",
      )
      .all(ticketId) as Array<{ text: string | null }>;
    return rows.map((r) => r.text).filter((t): t is string => typeof t === 'string' && t.length > 0);
  }

  /**
   * The ticket's Start Date: the approval time APPROVE wrote at Gate 1 (stored in the reply from M4 on),
   * else, for a ticket approved before M4, when the estimate gate's APPROVE was consumed (the same moment,
   * to within the reply's processing). Null when the ticket was never approved.
   */
  approvalStart(ticketId: string): string | null {
    const row = this.db
      .prepare(
        "SELECT json_extract(reply, '$.startDate') AS start, consumed_at FROM approvals WHERE ticket_id = ? AND gate = 'estimate' AND json_extract(reply, '$.kind') = 'approve' ORDER BY id DESC LIMIT 1",
      )
      .get(ticketId) as { start: string | null; consumed_at: string | null } | undefined;
    return row ? (row.start ?? row.consumed_at) : null;
  }

  /** Consumes a gate's nonce. False when it was already consumed: each nonce is answered once. */
  consumeGate(nonce: string, reply: unknown): boolean {
    const result = this.db
      .prepare('UPDATE approvals SET consumed_at = ?, reply = ? WHERE nonce = ? AND consumed_at IS NULL')
      .run(this.now().toISOString(), JSON.stringify(reply ?? null), nonce);
    return Number(result.changes) === 1;
  }

  // ------------------------------------------------------------- time slots

  slot(ticketId: string): SlotRow | null {
    const r = this.db.prepare('SELECT * FROM time_slots WHERE ticket_id = ?').get(ticketId) as RawSlot | undefined;
    return r ? toSlot(r) : null;
  }

  // Retired for this profile (no range is planned); see docs/design.md#time-slot-planner.
  /** Every occupied range (proposed, reserved, logged or pinned), except `exceptTicketId`'s own. */
  occupied(exceptTicketId?: string): SlotRow[] {
    return (this.db.prepare('SELECT * FROM time_slots ORDER BY start').all() as unknown as RawSlot[])
      .map(toSlot)
      .filter((s) => s.ticketId !== exceptTicketId);
  }

  // Retired for this profile (no range is planned); see docs/design.md#time-slot-planner.
  /** Inserts or replaces a ticket's range as `proposed`. */
  propose(ticketId: string, hours: number, range: TimeRange): void {
    this.db
      .prepare(
        `INSERT INTO time_slots (ticket_id, start, finish, hours, status) VALUES (?, ?, ?, ?, 'proposed')
         ON CONFLICT (ticket_id) DO UPDATE SET start = excluded.start, finish = excluded.finish, hours = excluded.hours, status = 'proposed'`,
      )
      .run(ticketId, range.start, range.finish, hours);
  }

  // Retired for this profile (no range is planned); see docs/design.md#time-slot-planner.
  /** Marks the range reserved and records what was written to the ticket. */
  reserve(ticketId: string, range: TimeRange): void {
    this.db
      .prepare(
        `UPDATE time_slots SET status = 'reserved', start = ?, finish = ?, written_start = ?, written_finish = ? WHERE ticket_id = ?`,
      )
      .run(range.start, range.finish, range.start, range.finish, ticketId);
  }

  release(ticketId: string): void {
    this.db.prepare('DELETE FROM time_slots WHERE ticket_id = ?').run(ticketId);
  }

  // ------------------------------------------------------------------- runs

  startRun(ticketId: string, phase: string): number {
    const r = this.db
      .prepare('INSERT INTO runs (ticket_id, phase, started_at) VALUES (?, ?, ?) RETURNING id')
      .get(ticketId, phase, this.now().toISOString()) as { id: number };
    return Number(r.id);
  }

  finishRun(
    runId: number,
    outcome: { sessionId?: string | null; exitCode: number | null; turns?: number | null; costUsd?: number | null; result: unknown },
  ): void {
    this.db
      .prepare('UPDATE runs SET finished_at = ?, session_id = ?, exit_code = ?, turns = ?, cost_usd = ?, result = ? WHERE id = ?')
      .run(
        this.now().toISOString(),
        outcome.sessionId ?? null,
        outcome.exitCode,
        outcome.turns ?? null,
        outcome.costUsd ?? null,
        JSON.stringify(outcome.result ?? null),
        runId,
      );
  }
}

function toTicket(r: RawTicket): TicketRow {
  return {
    id: r.id,
    title: r.title,
    state: r.state as TicketState,
    previousState: r.previous_state as TicketState | null,
    failedStep: r.failed_step,
    failedEvent: parse(r.failed_event ?? null) as TicketRow['failedEvent'],
    sessionId: r.session_id,
    analysis: parse(r.analysis),
    detail: parse(r.detail),
    branch: r.branch ?? null,
    baseCommit: r.base_commit ?? null,
    work: (parse(r.work ?? null) as WorkState | null) ?? {},
    reviewRounds: Number(r.review_rounds ?? 0),
    fixCycles: Number(r.fix_cycles ?? 0),
    ownerChanges: Number(r.owner_changes ?? 0),
    updatedAt: r.updated_at,
  };
}

function toApproval(r: RawApproval): ApprovalRow {
  return {
    id: Number(r.id),
    ticketId: r.ticket_id,
    gate: r.gate as Gate,
    nonce: r.nonce,
    gateMessageId: r.gate_message_id,
    conversationId: r.conversation_id,
    subject: r.subject,
    sentAt: r.sent_at,
    consumedAt: r.consumed_at,
  };
}

function toSlot(r: RawSlot): SlotRow {
  return {
    ticketId: r.ticket_id,
    start: r.start,
    finish: r.finish,
    hours: Number(r.hours),
    status: r.status as SlotStatus,
    pinned: Number(r.pinned) === 1,
    writtenStart: r.written_start,
    writtenFinish: r.written_finish,
  };
}
