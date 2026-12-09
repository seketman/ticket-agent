import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../../logging/logger.js';
import type { WorkItemWriter } from '../../core/ports.js';

export interface SandboxWrite {
  id: number;
  ticketId: string;
  operation: string;
  payload: unknown;
  recordedAt: string;
}

/**
 * Sandbox write side: nothing leaves the machine. Each write is stored in
 * `sandbox_writes` and logged as `sandbox.write`, so a debugging run shows
 * exactly what live mode would have sent.
 */
export class SandboxWorkItemWriter implements WorkItemWriter {
  constructor(
    private readonly db: DatabaseSync,
    private readonly logger: Pick<Logger, 'info'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async setState(id: number, state: string): Promise<void> {
    this.record(id, 'setState', { state });
  }

  async writeEstimate(id: number, hours: number, startDate: string): Promise<void> {
    this.record(id, 'writeEstimate', { hours, startDate });
  }

  async writeFinishDate(id: number, finishDate: string): Promise<void> {
    this.record(id, 'writeFinishDate', { finishDate });
  }

  async logCompletedWork(id: number, hours: number): Promise<void> {
    this.record(id, 'logCompletedWork', { hours, remainingWork: 0 });
  }

  async addComment(id: number, markdown: string): Promise<void> {
    this.record(id, 'addComment', { markdown });
  }

  list(ticketId?: string): SandboxWrite[] {
    const rows = (
      ticketId === undefined
        ? this.db.prepare('SELECT * FROM sandbox_writes ORDER BY id').all()
        : this.db.prepare('SELECT * FROM sandbox_writes WHERE ticket_id = ? ORDER BY id').all(ticketId)
    ) as Array<{ id: number; ticket_id: string; operation: string; payload: string; recorded_at: string }>;
    return rows.map((r) => ({
      id: Number(r.id),
      ticketId: r.ticket_id,
      operation: r.operation,
      payload: JSON.parse(r.payload),
      recordedAt: r.recorded_at,
    }));
  }

  /** `reset`: deletes a ticket's recorded writes, so `status` shows only those of the new run. Returns how many. */
  forget(ticketId: string): number {
    return Number(this.db.prepare('DELETE FROM sandbox_writes WHERE ticket_id = ?').run(ticketId).changes);
  }

  private record(id: number, operation: string, payload: Record<string, unknown>): void {
    this.db
      .prepare('INSERT INTO sandbox_writes (ticket_id, operation, payload, recorded_at) VALUES (?, ?, ?, ?)')
      .run(String(id), operation, JSON.stringify(payload), this.now().toISOString());
    // Comment bodies can carry ticket text: stored, not logged.
    this.logger.info('sandbox.write', { workItemId: id, operation, ...(operation === 'addComment' ? {} : payload) });
  }
}
