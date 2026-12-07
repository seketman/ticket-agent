import type { DatabaseSync } from 'node:sqlite';
import type { TimeRange } from '../core/ports.js';

/** Ticket state machine states (see the design). */
export const TICKET_STATES = [
  'NEW',
  'ANALYZING',
  'AWAITING_ESTIMATE',
  'IMPLEMENTING',
  'REVIEWING',
  'FIXING',
  'SMOKE_TESTING',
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
  updatedAt: string;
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

  saveDetail(id: string, title: string, detail: unknown): void {
    this.db
      .prepare('UPDATE tickets SET title = ?, detail = ?, updated_at = ? WHERE id = ?')
      .run(title, JSON.stringify(detail), this.now().toISOString(), id);
  }

  // -------------------------------------------------------------- approvals

  /**
   * Opens a gate. Any gate of the same ticket still open is consumed first: only the newest is answerable.
   * A `block` gate is the exception: it leaves the others open, so RETRY can replay a reply to them.
   */
  openGate(ticketId: string, gate: Gate, nonce: string): void {
    const ts = this.now().toISOString();
    if (gate !== 'block') this.db.prepare('UPDATE approvals SET consumed_at = ? WHERE ticket_id = ? AND consumed_at IS NULL').run(ts, ticketId);
    this.db.prepare('INSERT INTO approvals (ticket_id, gate, nonce, sent_at) VALUES (?, ?, ?, ?)').run(ticketId, gate, nonce, ts);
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

  /** Every occupied range (proposed, reserved, logged or pinned), except `exceptTicketId`'s own. */
  occupied(exceptTicketId?: string): SlotRow[] {
    return (this.db.prepare('SELECT * FROM time_slots ORDER BY start').all() as unknown as RawSlot[])
      .map(toSlot)
      .filter((s) => s.ticketId !== exceptTicketId);
  }

  /** Inserts or replaces a ticket's range as `proposed`. */
  propose(ticketId: string, hours: number, range: TimeRange): void {
    this.db
      .prepare(
        `INSERT INTO time_slots (ticket_id, start, finish, hours, status) VALUES (?, ?, ?, ?, 'proposed')
         ON CONFLICT (ticket_id) DO UPDATE SET start = excluded.start, finish = excluded.finish, hours = excluded.hours, status = 'proposed'`,
      )
      .run(ticketId, range.start, range.finish, hours);
  }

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
