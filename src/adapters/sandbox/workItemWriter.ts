import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../../logging/logger.js';
import type { UploadedAttachment, WorkItemWriter } from '../../core/ports.js';

/** Operations whose payload is ticket text: stored, not logged. */
const TEXT_OPERATIONS: ReadonlySet<string> = new Set(['addComment', 'addHtmlComment']);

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

  async setState(id: number, state: string, fields: Readonly<Record<string, string>> = {}): Promise<void> {
    this.record(id, 'setState', Object.keys(fields).length ? { state, fields: { ...fields } } : { state });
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

  async addHtmlComment(id: number, html: string): Promise<void> {
    this.record(id, 'addHtmlComment', { html });
  }

  /**
   * Records the upload's name and size (not the bytes) and returns a reference
   * on a reserved domain (`.invalid`), so nothing could ever resolve it.
   */
  async uploadAttachment(id: number, fileName: string, bytes: Uint8Array): Promise<UploadedAttachment> {
    const rowId = this.record(id, 'uploadAttachment', { fileName, size: bytes.length });
    const attachmentId = `sandbox-${rowId}`;
    return { id: attachmentId, url: `https://sandbox.invalid/_apis/wit/attachments/${attachmentId}?fileName=${encodeURIComponent(fileName)}` };
  }

  async addAttachmentRelations(id: number, attachments: ReadonlyArray<{ url: string; comment: string }>): Promise<void> {
    this.record(id, 'addAttachmentRelations', { attachments: attachments.map((a) => ({ url: a.url, comment: a.comment })) });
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

  /** Returns the recorded row's id. */
  private record(id: number, operation: string, payload: Record<string, unknown>): number {
    const res = this.db
      .prepare('INSERT INTO sandbox_writes (ticket_id, operation, payload, recorded_at) VALUES (?, ?, ?, ?)')
      .run(String(id), operation, JSON.stringify(payload), this.now().toISOString());
    // Comment bodies can carry ticket text: stored, not logged.
    this.logger.info('sandbox.write', { workItemId: id, operation, ...(TEXT_OPERATIONS.has(operation) ? {} : payload) });
    return Number(res.lastInsertRowid);
  }
}
