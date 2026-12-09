import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './db.js';
import type { WorkItemSummary } from '../core/ports.js';

export interface InboxEvent {
  id: number;
  source: string;
  sourceId: string;
  kind: string;
  payload: unknown;
  receivedAt: string;
  claimedAt: string | null;
  leaseUntil: string | null;
  attempts: number;
  processedAt: string | null;
  deadAt: string | null;
  lastError: string | null;
}

interface NewEvent {
  source: string;
  sourceId: string;
  kind: string;
  payload: unknown;
}

interface InboxRow {
  id: number;
  source: string;
  source_id: string;
  kind: string;
  payload: string;
  received_at: string;
  claimed_at: string | null;
  lease_until: string | null;
  attempts: number;
  processed_at: string | null;
  dead_at: string | null;
  last_error: string | null;
}

const toEvent = (r: InboxRow): InboxEvent => ({
  id: r.id,
  source: r.source,
  sourceId: r.source_id,
  kind: r.kind,
  payload: JSON.parse(r.payload),
  receivedAt: r.received_at,
  claimedAt: r.claimed_at,
  leaseUntil: r.lease_until,
  attempts: Number(r.attempts),
  processedAt: r.processed_at,
  deadAt: r.dead_at ?? null,
  lastError: r.last_error ?? null,
});

export const WORK_ITEMS_SOURCE = 'work-items';
export const NEW_ASSIGNMENT = 'new-assignment';
export const MAILBOX_SOURCE = 'mailbox';
export const GATE_REPLY = 'gate-reply';
/** Source of the events the workflow enqueues itself (the next phase of a ticket); source ids are "<ticket>:<phase>:<nonce>". */
export const WORKFLOW_SOURCE = 'workflow';
/** A phase to run for a ticket (implement, review, fix); payload `{ ticketId, phase }`. */
export const PHASE = 'phase';
/** Source of events re-enqueued by a RETRY reply; source ids are "<ticket>:<block-gate nonce>", unique per RETRY. */
export const RETRY_SOURCE = 'retry';
/** Source of the new-assignment events `reset` enqueues (sandbox only); source ids are "<ticket>:<nonce>", unique per reset. */
export const RESET_SOURCE = 'reset';

/** Longest error message kept in `last_error`. */
export const MAX_ERROR_CHARS = 2000;

/** Claims an event gets before it is dead-lettered instead of handed out again. */
export const DEFAULT_MAX_ATTEMPTS = 5;

/** The claim a worker holds: `complete` and `fail` only act while it is still the latest claim. */
export type Claim = Pick<InboxEvent, 'id' | 'claimedAt'>;

/** How long a claim lasts before the event is handed out again. */
export const DEFAULT_LEASE_MS = 30 * 60 * 1000;

/**
 * Durable event inbox.
 *
 * Contract: **at-least-once delivery**. Events are deduped on arrival by
 * (source, source_id), so a trigger seen twice is stored once. A worker takes
 * an event with `claimNext`, which leases it for `leaseMs`, and must call
 * `complete(claim)` once its effects are durable. An event that is never
 * completed (the process crashed, the handler threw) is handed out again when
 * its lease expires, or at startup via `releaseClaims`. Handlers must
 * therefore be idempotent, keyed by the event's source id: replaying a
 * half-done event must check what is already done before acting again.
 *
 * A poison event does not replay forever: once it has been claimed
 * `maxAttempts` times without completing, the next `claimNext` dead-letters it
 * (`dead_at`) instead of handing it out. `complete` and `fail` take the claim,
 * so a worker whose lease expired and was re-claimed by another worker can no
 * longer complete or fail the event.
 */
export class Inbox {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
    /** The single source of the attempt cap: the worker reads it from here. */
    readonly maxAttempts = DEFAULT_MAX_ATTEMPTS,
  ) {}

  /** Internal: inserts the event unless one with the same source id exists. Returns true if inserted. */
  private enqueue(event: NewEvent): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO inbox (source, source_id, kind, payload, received_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (source, source_id) DO NOTHING`,
      )
      .run(event.source, event.sourceId, event.kind, JSON.stringify(event.payload), this.now().toISOString());
    return Number(result.changes) === 1;
  }

  /**
   * Records a newly found assignment: one inbox event plus a `tickets` row in
   * state NEW, atomically. Returns true only the first time an id is seen.
   */
  recordNewAssignment(item: WorkItemSummary): boolean {
    return transaction(this.db, () => {
      const inserted = this.enqueue({
        source: WORK_ITEMS_SOURCE,
        sourceId: String(item.id),
        kind: NEW_ASSIGNMENT,
        payload: item,
      });
      if (inserted) {
        const ts = this.now().toISOString();
        this.db
          .prepare(
            `INSERT INTO tickets (id, title, state, created_at, updated_at)
             VALUES (?, ?, 'NEW', ?, ?)
             ON CONFLICT (id) DO NOTHING`,
          )
          .run(String(item.id), item.title, ts, ts);
      }
      return inserted;
    });
  }

  /**
   * Leases the oldest event that is neither processed nor under a live lease.
   * Expired leases are reclaimed here. Null when nothing is available.
   * `onlyKinds` restricts the claim to those kinds (the worker uses it during
   * a repo outage to keep handling events that need no git); other events stay
   * where they are. Dead-lettering still applies to every kind.
   */
  claimNext(leaseMs = DEFAULT_LEASE_MS, opts: { onlyKinds?: readonly string[] } = {}): InboxEvent | null {
    const now = this.now();
    const nowIso = now.toISOString();
    const kinds = opts.onlyKinds;
    const kindFilter = kinds ? `AND kind IN (${kinds.map(() => '?').join(', ') || 'NULL'})` : '';
    return transaction(this.db, () => {
      // Available events that already used every attempt are dead-lettered, not handed out again.
      this.db
        .prepare(
          `UPDATE inbox SET dead_at = ?, lease_until = NULL
           WHERE processed_at IS NULL AND dead_at IS NULL AND attempts >= ?
             AND (lease_until IS NULL OR lease_until <= ?)`,
        )
        .run(nowIso, this.maxAttempts, nowIso);
      const row = this.db
        .prepare(
          `UPDATE inbox SET claimed_at = ?, lease_until = ?, attempts = attempts + 1
           WHERE id = (
             SELECT id FROM inbox
             WHERE processed_at IS NULL AND dead_at IS NULL AND (lease_until IS NULL OR lease_until <= ?) ${kindFilter}
             ORDER BY id LIMIT 1
           )
           RETURNING *`,
        )
        .get(nowIso, new Date(now.getTime() + leaseMs).toISOString(), nowIso, ...(kinds ?? [])) as InboxRow | undefined;
      return row ? toEvent(row) : null;
    });
  }

  /**
   * Marks a claimed event done; it is never handed out again. Returns false if
   * it was already done, is unknown, or was re-claimed since `claim` was taken.
   */
  complete(claim: Claim): boolean {
    const result = this.db
      .prepare(
        'UPDATE inbox SET processed_at = ?, lease_until = NULL WHERE id = ? AND processed_at IS NULL AND claimed_at IS ?',
      )
      .run(this.now().toISOString(), claim.id, claim.claimedAt);
    return Number(result.changes) === 1;
  }

  /**
   * Records a failed attempt and keeps the event leased for `retryAfterMs`, so
   * a failing handler is not retried in a tight loop. Returns false when the
   * claim is no longer the latest one.
   */
  fail(claim: Claim, error: string, retryAfterMs = 60_000): boolean {
    const result = this.db
      .prepare(
        'UPDATE inbox SET last_error = ?, lease_until = ? WHERE id = ? AND processed_at IS NULL AND claimed_at IS ?',
      )
      .run(error.slice(0, MAX_ERROR_CHARS), new Date(this.now().getTime() + retryAfterMs).toISOString(), claim.id, claim.claimedAt);
    return Number(result.changes) === 1;
  }

  /**
   * Gives a claimed event back without spending an attempt: the claim's
   * attempt is returned and the event is held for `retryAfterMs`. For
   * failures of a shared dependency (the code host unreachable), which say
   * nothing about the event and would otherwise dead-letter it during an
   * outage. Claim-checked like `fail`; returns false when the claim is stale.
   */
  postpone(claim: Claim, error: string, retryAfterMs: number): boolean {
    const result = this.db
      .prepare(
        'UPDATE inbox SET attempts = MAX(attempts - 1, 0), last_error = ?, lease_until = ? WHERE id = ? AND processed_at IS NULL AND dead_at IS NULL AND claimed_at IS ?',
      )
      .run(error.slice(0, MAX_ERROR_CHARS), new Date(this.now().getTime() + retryAfterMs).toISOString(), claim.id, claim.claimedAt);
    return Number(result.changes) === 1;
  }

  /** Enqueues a validated gate reply, deduped by the reply's message id. Returns true if inserted. */
  recordGateReply(messageId: string, payload: unknown): boolean {
    return transaction(this.db, () =>
      this.enqueue({ source: MAILBOX_SOURCE, sourceId: messageId, kind: GATE_REPLY, payload }),
    );
  }

  /**
   * Re-enqueues an event a RETRY reply asked for. `sourceId` must be unique
   * per RETRY (the block gate's nonce), so dedupe never swallows it, while a
   * replayed RETRY still inserts it once. One statement, so callers may run
   * it inside their own transaction.
   */
  recordRetry(sourceId: string, kind: string, payload: unknown): boolean {
    return this.enqueue({ source: RETRY_SOURCE, sourceId, kind, payload });
  }

  /**
   * Enqueues the next phase of a ticket. `sourceId` must be unique per
   * transition (it carries a nonce). One statement, so callers run it inside
   * the transaction that moves the ticket.
   */
  recordPhase(sourceId: string, payload: unknown): boolean {
    return this.enqueue({ source: WORKFLOW_SOURCE, sourceId, kind: PHASE, payload });
  }

  /**
   * `reset`: enqueues a new assignment of a ticket taken back to the start. The work-items
   * row (source id = the ticket id) stays processed, so the poller's dedupe is untouched;
   * `sourceId` must be unique per reset. One statement, so callers run it in their transaction.
   */
  recordReset(sourceId: string, payload: unknown): boolean {
    return this.enqueue({ source: RESET_SOURCE, sourceId, kind: NEW_ASSIGNMENT, payload });
  }

  /** The payload the work-items poller recorded for a ticket's assignment, or null. */
  assignmentPayload(ticketId: string): unknown {
    const row = this.db.prepare('SELECT payload FROM inbox WHERE source = ? AND source_id = ?').get(WORK_ITEMS_SOURCE, ticketId) as
      | { payload: string }
      | undefined;
    return row ? JSON.parse(row.payload) : null;
  }

  /**
   * Every event about a ticket not processed yet (waiting, leased or dead-lettered), whatever
   * its source (RETRY and reset re-enqueues included): its new assignment, its phases, and the
   * replies to its gates (read from `approvals`, so call it before the gates are deleted).
   */
  unprocessedForTicket(ticketId: string): InboxEvent[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM inbox WHERE processed_at IS NULL AND (
             (kind = ? AND CAST(json_extract(payload, '$.id') AS TEXT) = ?)
             OR (kind = ? AND CAST(json_extract(payload, '$.ticketId') AS TEXT) = ?)
             OR (kind = ? AND json_extract(payload, '$.nonce') IN (SELECT nonce FROM approvals WHERE ticket_id = ?))
           ) ORDER BY id`,
        )
        .all(NEW_ASSIGNMENT, ticketId, PHASE, ticketId, GATE_REPLY, ticketId) as unknown as InboxRow[]
    ).map(toEvent);
  }

  /**
   * `reset`: marks events done without handling them. The rows stay, as dedupe keys and for
   * audit, and are never handed out again; a dead letter among them counts as reported, so
   * it never blocks the ticket later. Returns how many were discarded.
   */
  discard(ids: readonly number[]): number {
    const ts = this.now().toISOString();
    const stmt = this.db.prepare(
      `UPDATE inbox SET processed_at = ?, lease_until = NULL,
         dead_handled_at = CASE WHEN dead_at IS NOT NULL THEN COALESCE(dead_handled_at, ?) ELSE dead_handled_at END
       WHERE id = ? AND processed_at IS NULL`,
    );
    let n = 0;
    for (const id of ids) n += Number(stmt.run(ts, ts, id).changes);
    return n;
  }

  /** True when a phase event for the ticket is still to be handled (claimed or not, not dead). */
  hasPendingPhase(ticketId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS x FROM inbox WHERE kind = ? AND processed_at IS NULL AND dead_at IS NULL AND json_extract(payload, '$.ticketId') = ? LIMIT 1",
      )
      .get(PHASE, ticketId);
    return row !== undefined;
  }

  /** Dead letters whose ticket was not blocked and reported yet. */
  unhandledDeadLetters(): InboxEvent[] {
    return (
      this.db.prepare('SELECT * FROM inbox WHERE dead_at IS NOT NULL AND dead_handled_at IS NULL ORDER BY id').all() as unknown as InboxRow[]
    ).map(toEvent);
  }

  /** Records that a dead letter was reported. */
  markDeadLetterHandled(id: number): void {
    this.db.prepare('UPDATE inbox SET dead_handled_at = ? WHERE id = ?').run(this.now().toISOString(), id);
  }

  /** Events dead-lettered after `maxAttempts` claims. */
  deadLetters(): InboxEvent[] {
    return (this.db.prepare('SELECT * FROM inbox WHERE dead_at IS NOT NULL ORDER BY id').all() as unknown as InboxRow[]).map(
      toEvent,
    );
  }

  /**
   * Drops every live lease on unprocessed events. Call at startup only, while
   * holding the owner lock: no other worker can be running, so any claim left
   * in the table belongs to a process that died. Returns the number released.
   */
  releaseClaims(): number {
    const result = this.db
      .prepare('UPDATE inbox SET lease_until = NULL WHERE processed_at IS NULL AND dead_at IS NULL AND lease_until IS NOT NULL')
      .run();
    return Number(result.changes);
  }

  list(): InboxEvent[] {
    return (this.db.prepare('SELECT * FROM inbox ORDER BY id').all() as unknown as InboxRow[]).map(toEvent);
  }

  /** How many events were ever dead-lettered, for the heartbeat. */
  deadLetterCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE dead_at IS NOT NULL').get() as { n: number };
    return Number(row.n);
  }

  /** Events not yet completed, claimed or not. Dead letters do not count. */
  pendingCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE processed_at IS NULL AND dead_at IS NULL').get() as {
      n: number;
    };
    return Number(row.n);
  }
}
