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
});

export const WORK_ITEMS_SOURCE = 'work-items';
export const NEW_ASSIGNMENT = 'new-assignment';

/** How long a claim lasts before the event is handed out again. */
export const DEFAULT_LEASE_MS = 30 * 60 * 1000;

/**
 * Durable event inbox.
 *
 * Contract: **at-least-once delivery**. Events are deduped on arrival by
 * (source, source_id), so a trigger seen twice is stored once. A worker takes
 * an event with `claimNext`, which leases it for `leaseMs`, and must call
 * `complete(id)` once its effects are durable. An event that is never
 * completed (the process crashed, the handler threw) is handed out again when
 * its lease expires, or at startup via `releaseClaims`. Handlers must
 * therefore be idempotent, keyed by the event's source id: replaying a
 * half-done event must check what is already done before acting again.
 */
export class Inbox {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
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
   */
  claimNext(leaseMs = DEFAULT_LEASE_MS): InboxEvent | null {
    const now = this.now();
    const nowIso = now.toISOString();
    const row = this.db
      .prepare(
        `UPDATE inbox SET claimed_at = ?, lease_until = ?, attempts = attempts + 1
         WHERE id = (
           SELECT id FROM inbox
           WHERE processed_at IS NULL AND (lease_until IS NULL OR lease_until <= ?)
           ORDER BY id LIMIT 1
         )
         RETURNING *`,
      )
      .get(nowIso, new Date(now.getTime() + leaseMs).toISOString(), nowIso) as InboxRow | undefined;
    return row ? toEvent(row) : null;
  }

  /** Marks a claimed event done; it is never handed out again. Returns false if it was already done or unknown. */
  complete(id: number): boolean {
    const result = this.db
      .prepare('UPDATE inbox SET processed_at = ?, lease_until = NULL WHERE id = ? AND processed_at IS NULL')
      .run(this.now().toISOString(), id);
    return Number(result.changes) === 1;
  }

  /**
   * Drops every live lease on unprocessed events. Call at startup only, while
   * holding the owner lock: no other worker can be running, so any claim left
   * in the table belongs to a process that died. Returns the number released.
   */
  releaseClaims(): number {
    const result = this.db
      .prepare('UPDATE inbox SET lease_until = NULL WHERE processed_at IS NULL AND lease_until IS NOT NULL')
      .run();
    return Number(result.changes);
  }

  list(): InboxEvent[] {
    return (this.db.prepare('SELECT * FROM inbox ORDER BY id').all() as unknown as InboxRow[]).map(toEvent);
  }

  /** Events not yet completed, claimed or not. */
  pendingCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE processed_at IS NULL').get() as { n: number };
    return Number(row.n);
  }
}
