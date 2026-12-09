import type { DatabaseSync } from 'node:sqlite';
import { type GateSpan, type RunSpan, snapshotTitle, type TicketMetrics } from '../core/metrics.js';

interface RawMetrics {
  ticket_id: string;
  title: string;
  estimate_hours: number | null;
  started_at: string | null;
  completed_at: string;
  elapsed_ms: number | null;
  analyze_ms: number | null;
  gate_wait_ms: number | null;
  implement_loop_ms: number | null;
  implement_window_ms: number | null;
  smoke_ms: number | null;
  prod_added: number | null;
  prod_deleted: number | null;
  test_added: number | null;
  test_deleted: number | null;
  files_changed: number | null;
}

const num = (v: number | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));

function toMetrics(r: RawMetrics): TicketMetrics {
  return {
    ticketId: r.ticket_id,
    title: r.title,
    estimateHours: num(r.estimate_hours),
    startedAt: r.started_at,
    completedAt: r.completed_at,
    elapsedMs: num(r.elapsed_ms),
    analyzeMs: num(r.analyze_ms),
    gateWaitMs: num(r.gate_wait_ms),
    implementLoopMs: num(r.implement_loop_ms),
    implementWindowMs: num(r.implement_window_ms),
    smokeMs: num(r.smoke_ms),
    loc:
      r.files_changed === null
        ? null
        : {
            prodAdded: Number(r.prod_added ?? 0),
            prodDeleted: Number(r.prod_deleted ?? 0),
            testAdded: Number(r.test_added ?? 0),
            testDeleted: Number(r.test_deleted ?? 0),
            filesChanged: Number(r.files_changed),
          },
  };
}

const LOC_COLUMNS = ['prod_added', 'prod_deleted', 'test_added', 'test_deleted', 'files_changed'] as const;

/** The `ticket_metrics` table and the run and gate records the metrics are derived from. */
export class MetricsStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The ticket's model runs, oldest first; runs from before a `reset` are left out. */
  runs(ticketId: string): RunSpan[] {
    const rows = this.db
      .prepare('SELECT phase, started_at, finished_at FROM runs WHERE ticket_id = ? AND reset_at IS NULL ORDER BY started_at, id')
      .all(ticketId) as Array<{ phase: string; started_at: string; finished_at: string | null }>;
    return rows.map((r) => ({ phase: r.phase, startedAt: r.started_at, finishedAt: r.finished_at }));
  }

  /** The ticket's gates with when each was answered and how. */
  gates(ticketId: string): GateSpan[] {
    const rows = this.db
      .prepare("SELECT sent_at, consumed_at, json_extract(reply, '$.kind') AS kind FROM approvals WHERE ticket_id = ? ORDER BY id")
      .all(ticketId) as Array<{ sent_at: string; consumed_at: string | null; kind: string | null }>;
    return rows.map((r) => ({ sentAt: r.sent_at, consumedAt: r.consumed_at, replyKind: typeof r.kind === 'string' ? r.kind : null }));
  }

  /**
   * Inserts or replaces the metrics of a ticket. The title is stored as
   * `snapshotTitle` leaves it. A replay whose diff could not be read (loc
   * null) keeps the line counts already stored.
   */
  upsert(m: TicketMetrics): void {
    const loc = m.loc;
    this.db
      .prepare(
        `INSERT INTO ticket_metrics (ticket_id, title, estimate_hours, started_at, completed_at, elapsed_ms, analyze_ms, gate_wait_ms, implement_loop_ms,
           implement_window_ms, smoke_ms, prod_added, prod_deleted, test_added, test_deleted, files_changed, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (ticket_id) DO UPDATE SET
           title = excluded.title, estimate_hours = excluded.estimate_hours, started_at = excluded.started_at, completed_at = excluded.completed_at,
           elapsed_ms = excluded.elapsed_ms, analyze_ms = excluded.analyze_ms, gate_wait_ms = excluded.gate_wait_ms,
           implement_loop_ms = excluded.implement_loop_ms, implement_window_ms = excluded.implement_window_ms, smoke_ms = excluded.smoke_ms,
           ${LOC_COLUMNS.map((c) => `${c} = COALESCE(excluded.${c}, ticket_metrics.${c})`).join(', ')},
           recorded_at = excluded.recorded_at`,
      )
      .run(
        m.ticketId,
        snapshotTitle(m.title),
        m.estimateHours,
        m.startedAt,
        m.completedAt,
        m.elapsedMs,
        m.analyzeMs,
        m.gateWaitMs,
        m.implementLoopMs,
        m.implementWindowMs,
        m.smokeMs,
        loc?.prodAdded ?? null,
        loc?.prodDeleted ?? null,
        loc?.testAdded ?? null,
        loc?.testDeleted ?? null,
        loc?.filesChanged ?? null,
        this.now().toISOString(),
      );
  }

  /** `reset`: forgets a ticket's metrics, so a ticket taken back to the start never calibrates estimates. True when a row was deleted. */
  delete(ticketId: string): boolean {
    return Number(this.db.prepare('DELETE FROM ticket_metrics WHERE ticket_id = ?').run(ticketId).changes) === 1;
  }

  get(ticketId: string): TicketMetrics | null {
    const r = this.db.prepare('SELECT * FROM ticket_metrics WHERE ticket_id = ?').get(ticketId) as RawMetrics | undefined;
    return r ? toMetrics(r) : null;
  }

  /** The `limit` most recently completed tickets, newest first, except `exceptTicketId`. */
  recent(limit: number, exceptTicketId?: string): TicketMetrics[] {
    if (limit <= 0) return [];
    const rows = this.db
      .prepare('SELECT * FROM ticket_metrics WHERE ticket_id <> ? ORDER BY completed_at DESC, ticket_id LIMIT ?')
      .all(exceptTicketId ?? '', limit) as unknown as RawMetrics[];
    return rows.map(toMetrics);
  }
}
