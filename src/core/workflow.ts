import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import { errorFields } from '../logging/logger.js';
import { excerpt } from '../logging/redact.js';
import { transaction } from '../storage/db.js';
import { GATE_REPLY, type Inbox, type InboxEvent, NEW_ASSIGNMENT } from '../storage/inbox.js';
import { TERMINAL_STATES, type TicketRow, type TicketStore } from '../storage/ticketStore.js';
import { MINUTE_MS } from './time.js';
import { type Analysis, analysisSchema, analyzePrompt, analyzeRequest, analyzeWithAnswersPrompt, reanalyzePrompt } from './analyze.js';
import type { ClaudeRunRequest, ClaudeRunResult } from './claude.js';
import { blockEmail, gate1Email } from './gateEmail.js';
import { escapeHtml } from './html.js';
import { allocate, nextFreeStart } from './planner.js';
import type {
  ApprovalMailbox,
  IncomingReply,
  NotificationKind,
  Notifier,
  TimeRange,
  WorkItemDetail,
  WorkItemDetailReader,
  WorkItemSummary,
  WorkItemWriter,
} from './ports.js';
import { type Keyword, keywordsFor, parseReply, validateReply } from './replies.js';

/** Where an analysis runs: the agent's clone brought to the base branch. */
export interface PreparedRepo {
  cwd: string;
  /** "<remote>/<branch>" of the base. */
  base: string;
  commit: string;
}

export interface WorkflowDeps {
  config: Pick<Config, 'sandbox' | 'timezone' | 'owner' | 'language' | 'workItems' | 'mailbox' | 'schedule' | 'stack' | 'workflow' | 'agent'>;
  db: DatabaseSync;
  store: TicketStore;
  inbox: Pick<Inbox, 'recordGateReply' | 'recordRetry'>;
  reader: WorkItemDetailReader;
  writer: WorkItemWriter;
  mailbox: ApprovalMailbox;
  notifier: Notifier;
  /** Runs one `claude -p` phase (see runClaude); injected so tests never spawn. */
  runModel: (req: ClaudeRunRequest) => Promise<ClaudeRunResult>;
  /**
   * Brings the agent's own clone to the base branch (fetch, detached checkout) and returns where
   * analyze runs work. Called before every analysis. Never the owner's checkout.
   */
  prepareRepo: () => Promise<PreparedRepo>;
  /** Appends one line per run to the ticket's log. */
  runLog?: (ticketId: string, record: Record<string, unknown>) => void;
  logger: Logger;
  now?: () => Date;
  nonce?: () => string;
}

/** Payload of a gate-reply inbox event. */
export interface GateReplyPayload {
  nonce: string;
  reply: IncomingReply;
}

const same = (a: string | null | undefined, b: string) => !!a && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The step of a PhaseError raised when the agent's clone cannot be brought to
 * the base branch. The worker treats it as an outage of a shared dependency,
 * not as a failure of the event: see Worker.
 */
export const SYNC_REPO_STEP = 'sync-repo';

/**
 * Inside a transaction: throws, rolling it back, when a guarded update matched
 * nothing (the gate was consumed or the ticket moved meanwhile). Nothing of a
 * lost race is committed; the replay re-reads the state and decides again.
 */
function mustHold(ok: boolean, what: string): void {
  if (!ok) throw new Error(`${what}: the ticket or its gate changed meanwhile; nothing was committed.`);
}

/** Thrown when a phase fails; the worker retries the event and blocks the ticket on the last attempt. */
export class PhaseError extends Error {
  constructor(
    message: string,
    readonly step: string,
  ) {
    super(message);
    this.name = 'PhaseError';
  }
}

/**
 * M1 ticket workflow: NEW → ANALYZING → AWAITING_ESTIMATE, and Gate 1
 * replies (APPROVE → IMPLEMENTING with the first ticket writes; REJECT →
 * REJECTED; answers → re-analysis). REASSIGNED whenever the owner check
 * fails. Every handler is idempotent: a replayed event checks the ticket and
 * gate state before acting, and resumes a gate that was opened but not sent.
 */
export class TicketWorkflow {
  private readonly now: () => Date;
  private readonly nonce: () => string;
  /** Reply ids already logged as ignored, so a bad reply is not logged every tick. */
  private readonly ignored = new Set<string>();
  /** Why each block gate was opened, for its email; a resend after a restart says less. */
  private readonly blockReasons = new Map<string, { step: string; reason: string }>();
  private repoSyncs = 0;

  constructor(private readonly deps: WorkflowDeps) {
    this.now = deps.now ?? (() => new Date());
    this.nonce = deps.nonce ?? (() => randomBytes(6).toString('hex'));
  }

  /** How many times the agent's clone reached the base branch; the worker ends a repo outage when it grows. */
  get repoSyncCount(): number {
    return this.repoSyncs;
  }

  /** The ticket an event is about, for blocking it when the event keeps failing. */
  ticketIdOf(event: InboxEvent): string | null {
    if (event.kind === NEW_ASSIGNMENT) return String((event.payload as WorkItemSummary).id);
    if (event.kind === GATE_REPLY) return this.deps.store.gateByNonce((event.payload as GateReplyPayload).nonce)?.ticketId ?? null;
    return null;
  }

  async handle(event: InboxEvent): Promise<void> {
    switch (event.kind) {
      case NEW_ASSIGNMENT:
        return this.onNewAssignment(event.payload as WorkItemSummary);
      case GATE_REPLY:
        return this.onGateReply(event.payload as GateReplyPayload);
      default:
        this.deps.logger.warn('workflow.unknown-event', { kind: event.kind, source: event.source });
    }
  }

  /**
   * Sends block gates a failed send left behind, then reads replies to every
   * open gate and enqueues the valid ones. Invalid ones are logged once and
   * dropped. One bad gate or reply never stops the others.
   */
  async pollReplies(): Promise<number> {
    const { store, mailbox, inbox, config, logger } = this.deps;
    for (const gate of store.unsentGates('block')) {
      const ticket = store.get(gate.ticketId);
      if (ticket?.state === 'BLOCKED') await this.sendBlockGate(ticket, gate.nonce);
    }
    let added = 0;
    for (const gate of store.openGates()) {
      let replies: IncomingReply[];
      try {
        replies = await mailbox.listReplies(gate.conversationId!, gate.sentAt);
      } catch (err) {
        logger.error('gate.replies-read-failed', { ticketId: gate.ticketId, gate: gate.gate, ...errorFields(err) });
        continue;
      }
      for (const reply of replies) {
        try {
          const problem = validateReply(reply, gate, config.owner.email);
          if (problem) {
            if (!this.ignored.has(reply.internetMessageId) && reply.internetMessageId !== gate.gateMessageId) {
              this.ignored.add(reply.internetMessageId);
              logger.warn('gate.reply-ignored', { ticketId: gate.ticketId, gate: gate.gate, reason: problem });
            }
            continue;
          }
          const payload: GateReplyPayload = { nonce: gate.nonce, reply };
          if (inbox.recordGateReply(reply.internetMessageId, payload)) {
            added++;
            logger.info('gate.reply-received', { ticketId: gate.ticketId, gate: gate.gate });
          }
        } catch (err) {
          logger.error('gate.reply-failed', { ticketId: gate.ticketId, gate: gate.gate, ...errorFields(err) });
        }
      }
    }
    return added;
  }

  // ------------------------------------------------------------ new ticket

  private async onNewAssignment(item: WorkItemSummary): Promise<void> {
    const { store, logger } = this.deps;
    const id = String(item.id);
    const ticket = store.get(id);
    if (!ticket) return;
    if (await this.resumePendingGate(ticket)) return;
    if (ticket.state !== 'NEW' && ticket.state !== 'ANALYZING') {
      logger.debug('workflow.skip', { ticketId: id, state: ticket.state, event: NEW_ASSIGNMENT });
      return;
    }
    if (ticket.state === 'NEW') {
      // A new round: no stored analysis may be taken for this round's result.
      transaction(this.deps.db, () => {
        store.setState(id, 'ANALYZING', 'NEW');
        store.clearAnalysis(id);
      });
    }
    const detail = await this.ownedDetail(ticket);
    if (!detail) return;
    store.saveDetail(id, detail.title, detail);
    const analysis =
      this.storedAnalysis(id) ?? (await this.analyze(id, (base) => analyzePrompt(detail, this.analyzeContext(base))));
    await this.proposeAndSendGate1(id, detail, analysis);
  }

  // ----------------------------------------------------------- gate replies

  private async onGateReply(payload: GateReplyPayload): Promise<void> {
    const { store, config, logger } = this.deps;
    const gate = store.gateByNonce(payload.nonce);
    if (!gate) return;
    const ticket = store.get(gate.ticketId);
    if (!ticket) return;
    if (gate.consumedAt !== null) {
      // Answered already; a replay may still need to finish sending the next gate.
      await this.resumePendingGate(ticket);
      return;
    }
    const problem = validateReply(payload.reply, gate, config.owner.email);
    if (problem) {
      logger.warn('gate.reply-ignored', { ticketId: gate.ticketId, gate: gate.gate, reason: problem });
      return;
    }
    const keywords = this.ownerKeywords();
    if (gate.gate === 'block') {
      const parsed = parseReply(payload.reply.uniqueBody, 'block', keywords);
      if (parsed.kind !== 'retry') {
        await this.tellOwner(ticket, `Reply not understood: ${parsed.kind === 'invalid' ? parsed.reason : parsed.kind}. The ticket is still blocked; reply RETRY.`);
        return;
      }
      return this.retryBlocked(ticket, payload.nonce);
    }
    if (gate.gate !== 'estimate') {
      logger.warn('gate.unsupported', { ticketId: gate.ticketId, gate: gate.gate });
      return;
    }
    const parsed = parseReply(payload.reply.uniqueBody, 'estimate', keywords);
    if (parsed.kind !== 'invalid' && ticket.state !== 'AWAITING_ESTIMATE' && !(parsed.kind === 'answers' && ticket.state === 'ANALYZING')) {
      // A valid reply the ticket cannot take now: say so instead of dropping it silently.
      await this.tellOwner(
        ticket,
        ticket.state === 'BLOCKED'
          ? 'The ticket is blocked: reply RETRY to the "Blocked" email first, then answer the estimate again.'
          : `The ticket is ${ticket.state}, so this reply to the estimate gate was not applied.`,
      );
      return;
    }
    switch (parsed.kind) {
      case 'invalid':
        await this.tellOwner(ticket, `Reply not understood: ${parsed.reason}. The estimate gate is still open; reply again.`);
        return;
      case 'approve':
        if (parsed.slot) {
          // slot= pins: design open item 20 (see the TODO in planner.ts). Refused rather than silently ignored.
          await this.tellOwner(ticket, 'slot= is not supported yet. The estimate gate is still open; reply APPROVE without slot=.');
          return;
        }
        return this.approveEstimate(ticket, payload.nonce);
      case 'reject':
        return this.rejectEstimate(ticket, payload.nonce, parsed.reason);
      case 'answers':
        return this.answerQuestions(ticket, payload.nonce, parsed.text);
      default:
        await this.tellOwner(ticket, `"${parsed.kind}" is not accepted at the estimate gate.`);
    }
  }

  private async approveEstimate(ticket: TicketRow, nonce: string): Promise<void> {
    const { store, writer, config, logger } = this.deps;
    if (ticket.state !== 'AWAITING_ESTIMATE') return;
    const detail = await this.ownedDetail(ticket);
    if (!detail) return;
    const analysis = analysisSchema.parse(ticket.analysis);
    const slot = store.slot(ticket.id);
    let range: TimeRange = slot ? { start: slot.start, finish: slot.finish } : this.allocateFor(ticket.id, analysis.estimateHours);
    if (new Date(range.start).getTime() < this.now().getTime()) {
      // The proposed start has passed: allocate again before writing.
      range = this.allocateFor(ticket.id, analysis.estimateHours);
      store.propose(ticket.id, analysis.estimateHours, range);
    }
    const id = Number(ticket.id);
    // Writes first, state last: a replay after a crash repeats the same writes, never skips them.
    await writer.setState(id, config.workItems.states.active);
    await writer.writeEstimate(id, analysis.estimateHours, range);
    transaction(this.deps.db, () => {
      mustHold(store.consumeGate(nonce, { kind: 'approve' }), 'APPROVE');
      store.reserve(ticket.id, range);
      mustHold(store.setState(ticket.id, 'IMPLEMENTING', 'AWAITING_ESTIMATE'), 'APPROVE');
    });
    logger.info('ticket.approved', { ticketId: ticket.id, hours: analysis.estimateHours, ...range, sandbox: config.sandbox });
  }

  private async rejectEstimate(ticket: TicketRow, nonce: string, reason: string): Promise<void> {
    const { store, logger } = this.deps;
    if (ticket.state !== 'AWAITING_ESTIMATE') return;
    transaction(this.deps.db, () => {
      mustHold(store.consumeGate(nonce, { kind: 'reject', reason }), 'REJECT');
      store.release(ticket.id);
      mustHold(store.setState(ticket.id, 'REJECTED', 'AWAITING_ESTIMATE'), 'REJECT');
    });
    // Re-packing the remaining ranges: design open item 20.
    logger.info('ticket.rejected', { ticketId: ticket.id });
  }

  private async answerQuestions(ticket: TicketRow, nonce: string, answers: string): Promise<void> {
    const { store, config, logger } = this.deps;
    if (ticket.state !== 'AWAITING_ESTIMATE' && ticket.state !== 'ANALYZING') return;
    if (ticket.state === 'AWAITING_ESTIMATE') {
      const used = store.answerRounds(ticket.id);
      if (used >= config.workflow.maxAnswerRounds) {
        logger.warn('gate.answer-rounds-exhausted', { ticketId: ticket.id, used });
        await this.tellOwner(
          ticket,
          `This ticket already had ${used} answer round(s), the limit. Reply APPROVE to accept the current estimate or REJECT <reason>.`,
        );
        return;
      }
      // A new round: the previous analysis must not be reused for it.
      transaction(this.deps.db, () => {
        mustHold(store.setState(ticket.id, 'ANALYZING', 'AWAITING_ESTIMATE'), 'Answers');
        store.clearAnalysis(ticket.id);
      });
    }
    const detail = await this.ownedDetail(ticket);
    if (!detail) return;
    const fresh = store.get(ticket.id)!;
    const analysis =
      this.storedAnalysis(ticket.id) ??
      (await this.analyze(
        ticket.id,
        (base) =>
          fresh.sessionId
            ? reanalyzePrompt(answers, config.language.work)
            : analyzeWithAnswersPrompt(detail, this.analyzeContext(base), answers),
        fresh.sessionId ?? undefined,
      ));
    await this.proposeAndSendGate1(ticket.id, detail, analysis, { nonce, reply: { kind: 'answers' } });
  }

  // ---------------------------------------------------------------- blocks

  /**
   * Blocks a ticket whose event kept failing (or was dead-lettered), opens a
   * `block` gate and tells the owner. RETRY on that gate re-enqueues `event`.
   * A failed send does not throw: `pollReplies` sends the gate again. Only a database error propagates.
   */
  async blockTicket(ticketId: string | null, step: string, event: { kind: string; payload: unknown } | null, reason: string): Promise<void> {
    const { store, config, logger } = this.deps;
    const why = excerpt(reason);
    const nonce = this.nonce();
    const ticket = ticketId ? store.get(ticketId) : null;
    const opened =
      !!ticket &&
      !TERMINAL_STATES.has(ticket.state) &&
      transaction(this.deps.db, () => {
        if (!store.block(ticket.id, step, event)) return false;
        store.openGate(ticket.id, 'block', nonce);
        return true;
      });
    if (!opened) {
      // Unknown, finished or already blocked ticket: no new gate, but the owner still hears of it.
      logger.error('event.abandoned', { ticketId, step, reason: why });
      await this.safeNotify(
        'blocked',
        `${config.mailbox.subjectPrefix} ${ticketId ? `#${ticketId} ` : ''}Event abandoned`,
        `<p>The agent gave up on an event (${escapeHtml(step)}).</p><pre>${escapeHtml(why)}</pre>`,
        { ticketId },
      );
      return;
    }
    logger.error('ticket.blocked', { ticketId: ticket.id, step, reason: why });
    this.blockReasons.set(nonce, { step, reason: why });
    await this.sendBlockGate(store.get(ticket.id)!, nonce);
  }

  private async sendBlockGate(ticket: TicketRow, nonce: string): Promise<void> {
    const { store, mailbox, config, logger } = this.deps;
    const known = this.blockReasons.get(nonce);
    const mail = blockEmail({
      subjectPrefix: config.mailbox.subjectPrefix,
      ticket: { id: ticket.id, title: ticket.title },
      step: known?.step ?? ticket.failedStep ?? 'unknown',
      reason: known?.reason ?? 'See the agent log for details.',
      nonce,
      keywords: this.ownerKeywords(),
    });
    try {
      const sent = await mailbox.sendToOwner(mail);
      store.markGateSent(nonce, sent.internetMessageId, sent.conversationId, mail.subject);
      this.blockReasons.delete(nonce);
      logger.info('gate.sent', { ticketId: ticket.id, gate: 'block' });
    } catch (err) {
      logger.error('gate.send-failed', { ticketId: ticket.id, gate: 'block', ...errorFields(err) });
    }
  }

  /** RETRY: back to the state the ticket was blocked in, and the failed event enqueued again. */
  private async retryBlocked(ticket: TicketRow, nonce: string): Promise<void> {
    const { store, inbox, logger } = this.deps;
    if (ticket.state !== 'BLOCKED') {
      await this.tellOwner(ticket, `The ticket is ${ticket.state}, not blocked, so RETRY was not applied.`);
      return;
    }
    const event = ticket.failedEvent ?? { kind: NEW_ASSIGNMENT, payload: { id: Number(ticket.id), title: ticket.title } };
    transaction(this.deps.db, () => {
      store.consumeGate(nonce, { kind: 'retry' });
      store.unblock(ticket.id);
      inbox.recordRetry(`${ticket.id}:${nonce}`, event.kind, event.payload);
    });
    logger.info('ticket.retry', { ticketId: ticket.id, step: ticket.failedStep, state: ticket.previousState });
  }

  // ------------------------------------------------------------ the gate

  /**
   * Proposes a range and sends Gate 1. Opening the new gate consumes the
   * previous one (recording `answered`) in the same transaction; the email is
   * sent after, and `resumePendingGate` finishes a send a crash interrupted.
   */
  private async proposeAndSendGate1(
    ticketId: string,
    detail: WorkItemDetail,
    analysis: Analysis,
    answered?: { nonce: string; reply: unknown },
  ): Promise<void> {
    const { store } = this.deps;
    const range = this.allocateFor(ticketId, analysis.estimateHours);
    const nonce = this.nonce();
    transaction(this.deps.db, () => {
      if (answered) mustHold(store.consumeGate(answered.nonce, answered.reply), 'Answers');
      store.propose(ticketId, analysis.estimateHours, range);
      store.openGate(ticketId, 'estimate', nonce);
    });
    await this.sendGate1(ticketId, detail, analysis, nonce);
  }

  private async sendGate1(ticketId: string, detail: WorkItemDetail, analysis: Analysis, nonce: string): Promise<void> {
    const { store, mailbox, config, reader, logger } = this.deps;
    const slot = store.slot(ticketId);
    if (!slot) throw new PhaseError(`No proposed range for ticket ${ticketId}`, 'gate1');
    let existingRange: TimeRange | null = null;
    if (!slot.writtenStart) {
      try {
        existingRange = await reader.getRange(Number(ticketId));
      } catch (err) {
        logger.warn('workitem.range-read-failed', { ticketId, ...errorFields(err) });
      }
    }
    const mail = gate1Email({
      subjectPrefix: config.mailbox.subjectPrefix,
      ticket: { id: detail.id, title: detail.title, url: detail.url },
      analysis,
      range: { start: slot.start, finish: slot.finish },
      existingRange,
      nonce,
      timeZone: config.timezone,
      dateFormat: config.language.dateFormat,
      keywords: this.ownerKeywords(),
      sandbox: config.sandbox,
    });
    const sent = await mailbox.sendToOwner(mail);
    transaction(this.deps.db, () => {
      store.markGateSent(nonce, sent.internetMessageId, sent.conversationId, mail.subject);
      store.setState(ticketId, 'AWAITING_ESTIMATE');
    });
    logger.info('gate.sent', { ticketId, gate: 'estimate', hours: analysis.estimateHours, start: slot.start, finish: slot.finish });
  }

  /**
   * A gate opened but never sent (crash between the two), or sent while the
   * ticket is still ANALYZING: finish it. True when it handled the ticket.
   */
  private async resumePendingGate(ticket: TicketRow): Promise<boolean> {
    if (ticket.state !== 'ANALYZING') return false;
    const gate = this.deps.store.openGateForTicket(ticket.id, 'estimate');
    if (!gate) return false;
    const analysis = analysisSchema.safeParse(ticket.analysis);
    if (gate.gateMessageId) {
      // Sent, but this round's analysis is not stored (an answer round cleared it and its run
      // did not finish): the open gate is the previous round's. Analyze again instead of
      // waiting on a gate whose estimate is not this round's.
      if (!analysis.success) return false;
      this.deps.store.setState(ticket.id, 'AWAITING_ESTIMATE', 'ANALYZING');
      return true;
    }
    if (!analysis.success || !ticket.detail) return false;
    await this.sendGate1(ticket.id, ticket.detail as WorkItemDetail, analysis.data, gate.nonce);
    return true;
  }

  // -------------------------------------------------------------- helpers

  /**
   * This round's analysis, when a replay finds it stored (the run finished,
   * the gate was not opened yet): reused instead of paying for another run.
   * Rounds clear the stored analysis when they start.
   */
  private storedAnalysis(ticketId: string): Analysis | null {
    const parsed = analysisSchema.safeParse(this.deps.store.get(ticketId)?.analysis);
    if (!parsed.success) return null;
    this.deps.logger.info('analysis.reused', { ticketId });
    return parsed.data;
  }

  private analyzeContext(repoBase: string) {
    const { config } = this.deps;
    return { stackSummary: config.stack.summary, workLanguage: config.language.work, repoBase };
  }

  private allocateFor(ticketId: string, hours: number): TimeRange {
    const { store, config } = this.deps;
    const occupied = store.occupied(ticketId);
    return allocate(hours, nextFreeStart(this.now(), occupied), config.schedule, config.timezone);
  }

  /** Runs the analyze phase and stores its result. Throws PhaseError on a failed or malformed run. */
  private async analyze(ticketId: string, prompt: (repoBase: string) => string, resumeSessionId?: string): Promise<Analysis> {
    const { store, config, runModel, logger } = this.deps;
    let repo: PreparedRepo;
    try {
      repo = await this.deps.prepareRepo();
    } catch (err) {
      throw new PhaseError(`Could not bring the agent's clone to the base branch: ${excerpt(err instanceof Error ? err.message : String(err))}`, SYNC_REPO_STEP);
    }
    this.repoSyncs++;
    const repoBase = `${repo.base} @ ${repo.commit.slice(0, 12)}`;
    const timeoutMinutes = config.agent.runTimeoutMinutes;
    const runId = store.startRun(ticketId, 'analyze');
    logger.info('run.started', { ticketId, phase: 'analyze', resume: !!resumeSessionId });
    let result: ClaudeRunResult | undefined;
    let parsed: ReturnType<typeof analysisSchema.safeParse> | undefined;
    try {
      result = await runModel(
        analyzeRequest(prompt(repoBase), {
          cwd: repo.cwd,
          maxTurns: config.workflow.maxTurns.analyze,
          timeoutMs: timeoutMinutes * MINUTE_MS,
          resumeSessionId,
          model: config.agent.model,
        }),
      );
      parsed = analysisSchema.safeParse(result.structured);
    } catch (err) {
      throw new PhaseError(`Analyze run could not run: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'analyze');
    } finally {
      // Every started run is finished, even when the runner itself threw.
      store.finishRun(runId, {
        sessionId: result?.sessionId ?? null,
        exitCode: result?.exitCode ?? null,
        turns: result?.turns ?? null,
        costUsd: result?.costUsd ?? null,
        result: !result
          ? { error: 'runner failed' }
          : parsed?.success
            ? parsed.data
            : {
                error: result.isError ? 'run failed' : 'malformed result',
                subtype: result.subtype,
                timedOut: result.timedOut,
                ...(result.aborted ? { aborted: true } : {}),
                ...(result.killFailed ? { killFailed: true } : {}),
                text: excerpt(result.resultText),
              },
      });
    }
    const record = {
      phase: 'analyze',
      runId,
      base: repoBase,
      exitCode: result.exitCode,
      isError: result.isError,
      subtype: result.subtype,
      timedOut: result.timedOut,
      ...(result.aborted ? { aborted: true } : {}),
      ...(result.killFailed ? { killFailed: true } : {}),
      turns: result.turns,
      costUsd: result.costUsd,
      ok: parsed.success,
    };
    this.deps.runLog?.(ticketId, record);
    logger.info('run.finished', { ticketId, ...record });
    // The kill did not end the model's process: it may still run as an orphan, so say so loudly.
    if (result.killFailed) logger.error('run.kill-failed', { ticketId, phase: 'analyze', runId });
    if (result.isError) {
      const what = result.aborted
        ? 'was aborted (shutdown)'
        : result.timedOut
          ? `timed out after ${timeoutMinutes} min`
          : `failed (exit ${result.exitCode}${result.subtype ? `, ${result.subtype}` : ''})`;
      const orphan = result.killFailed ? ' Its process could not be killed and may still be running.' : '';
      throw new PhaseError(`Analyze run ${what}: ${excerpt(result.stderrTail || result.resultText)}${orphan}`, 'analyze');
    }
    if (!parsed.success) throw new PhaseError(`Analyze run returned a malformed result: ${excerpt(parsed.error.message)}`, 'analyze');
    store.saveAnalysis(ticketId, result.sessionId, parsed.data);
    return parsed.data;
  }

  /**
   * Reads the ticket and checks it is still assigned to the owner. If not,
   * moves the ticket to REASSIGNED (range released, gates closed, owner told)
   * and returns null.
   */
  private async ownedDetail(ticket: TicketRow): Promise<WorkItemDetail | null> {
    const { reader, store, config, logger } = this.deps;
    const detail = await reader.getWorkItem(Number(ticket.id));
    if (same(detail.assignedTo, config.owner.email)) return detail;
    transaction(this.deps.db, () => {
      for (let gate = store.openGateForTicket(ticket.id); gate; gate = store.openGateForTicket(ticket.id)) {
        store.consumeGate(gate.nonce, { kind: 'reassigned' });
      }
      store.release(ticket.id);
      store.setState(ticket.id, 'REASSIGNED');
    });
    // Re-packing the remaining ranges: design open item 20.
    logger.warn('ticket.reassigned', { ticketId: ticket.id });
    await this.safeNotify(
      'reassigned',
      `${config.mailbox.subjectPrefix} #${ticket.id} Reassigned — ${ticket.title}`,
      `<p>#${ticket.id} is no longer assigned to you. The agent stopped working on it and released its range.</p>`,
      { ticketId: ticket.id },
    );
    return null;
  }

  /** Tells the owner a reply was not applied. A failed notice is logged; the reply stays answered. */
  private async tellOwner(ticket: TicketRow, message: string): Promise<void> {
    const { config, logger } = this.deps;
    logger.warn('gate.reply-rejected', { ticketId: ticket.id, message });
    await this.safeNotify('error', `${config.mailbox.subjectPrefix} #${ticket.id} Reply not applied — ${ticket.title}`, `<p>${escapeHtml(message)}</p>`, {
      ticketId: ticket.id,
    });
  }

  /**
   * Sends a notice after a state change was committed (or none is pending). A
   * failure is logged, never thrown: failing the event would replay a change
   * that is already done just to retry a notice.
   */
  private async safeNotify(kind: NotificationKind, subject: string, body: string, ctx: { ticketId: string | null }): Promise<void> {
    const { notifier, logger } = this.deps;
    await notifier.notify(kind, subject, body).catch((err: unknown) => logger.error('notify.failed', { ...ctx, kind, ...errorFields(err) }));
  }

  /** Reply keywords the owner may use: English plus the owner's language. */
  private ownerKeywords(): Array<Record<Keyword, string>> {
    const { language } = this.deps.config;
    return keywordsFor(language.owner ?? language.work);
  }
}
