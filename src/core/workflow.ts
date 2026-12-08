import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import { errorFields } from '../logging/logger.js';
import { excerpt } from '../logging/redact.js';
import { transaction } from '../storage/db.js';
import type { z } from 'zod';
import { GATE_REPLY, type Inbox, type InboxEvent, NEW_ASSIGNMENT, PHASE } from '../storage/inbox.js';
import { type ReviewRecord, TERMINAL_STATES, type TestRun, type TicketRow, type TicketState, type TicketStore, type WorkState } from '../storage/ticketStore.js';
import { branchName, configKeysChanged } from '../adapters/git/worktrees.js';
import type { VerifyResult, WorkSnapshot } from '../adapters/git/worktrees.js';
import { MINUTE_MS } from './time.js';
import { type Analysis, analysisSchema, analyzePrompt, analyzeRequest, analyzeWithAnswersPrompt, reanalyzePrompt } from './analyze.js';
import type { ClaudeRunRequest, ClaudeRunResult } from './claude.js';
import { blockEmail, gate1Email, reviewCleanEmail } from './gateEmail.js';
import {
  fixPrompt,
  implementPrompt,
  isBlocking,
  reviewPrompt,
  reviewRequest,
  reviewSchema,
  shellRequest,
  type WorkContext,
  workResultSchema,
} from './workPhases.js';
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

/** The ticket worktrees (see TicketWorktrees); a port so tests can drive them. */
export interface Worktrees {
  ensure(ticketId: string, branch: string, baseCommit: string): Promise<string>;
  branchExists(branch: string): Promise<boolean>;
  cloneMissingOrHalfMade(): Promise<boolean>;
  removeUntracked(dir: string): Promise<string[]>;
  head(dir: string): Promise<string>;
  log(dir: string, baseCommit: string): Promise<string[]>;
  diff(dir: string, baseCommit: string): Promise<{ stat: string; diff: string; truncated: boolean }>;
  snapshot(): Promise<WorkSnapshot>;
  isolation(trusted: WorkSnapshot, ownBranch: string | null): Promise<{ current: WorkSnapshot; problems: string[] }>;
  verify(dir: string, branch: string, baseCommit: string, trusted: WorkSnapshot, mustMoveFrom: string): Promise<VerifyResult>;
}

/** What the M2 phases (implement, review, fix) need besides the M1 dependencies. */
export interface WorkDeps {
  worktrees: Worktrees;
  /** Runs `stack.testCommands` in a worktree (orchestrator, not model). */
  runTests: (cwd: string) => Promise<TestRun[]>;
  /** Proves the guard hook denies before a shell run (see checkGuard in claude.ts); throws otherwise. */
  checkGuard: () => Promise<void>;
}

/** The phases the workflow enqueues for itself, and the state each one runs in. */
export const PHASE_STATES = { implement: 'IMPLEMENTING', review: 'REVIEWING', fix: 'FIXING' } as const satisfies Record<string, TicketState>;
export type WorkPhase = keyof typeof PHASE_STATES;

/** Payload of a phase inbox event. */
export interface PhasePayload {
  ticketId: string;
  phase: WorkPhase;
}

/** The step of a block raised when the clone differs from its trusted state (a run reached outside its worktree). */
export const ISOLATION_STEP = 'isolation';
/** The step of a block raised when a shell run's process could not be killed. */
export const ORPHAN_STEP = 'orphan';
/** Blocks whose RETRY re-syncs the clone (fetch and push block) before the next shell run. */
const RESYNC_STEPS: ReadonlySet<string> = new Set([ISOLATION_STEP, ORPHAN_STEP, 'guard', 'shell-isolation']);
/** What the owner is told to do about an isolation block. */
const INSPECT_CLONE =
  "Inspect the agent's clone (workspace/<owner-hash>/clone: `git config --local --list`, `git for-each-ref`, `git status`), restore what changed, then reply RETRY. Before the next run the clone is synced and compared with its last trusted state again; any difference keeps the ticket blocked.";

/** Why a ticket whose branch disappeared with a re-created clone is blocked. */
export const BRANCH_LOST =
  'The ticket branch was lost when the clone was re-created; RETRY starts the implementation again from the current base.';

/** Why a shell phase is refused outside sandbox mode. */
export const SHELL_NEEDS_SANDBOX =
  'Implement and fix runs (Bash) are refused with "sandbox": false: their isolation stops accidental pushes, not a hostile model, until model runs execute as a separate OS user (design open item 28). Set "sandbox": true, then reply RETRY.';

/** The step of a block raised when reviews keep finding problems; RETRY gives the ticket a fresh budget of rounds. */
export const REVIEW_LIMIT_STEP = 'review-limit';

export interface WorkflowDeps {
  config: Pick<Config, 'sandbox' | 'timezone' | 'owner' | 'language' | 'workItems' | 'mailbox' | 'schedule' | 'stack' | 'workflow' | 'agent' | 'codeHost'>;
  db: DatabaseSync;
  store: TicketStore;
  inbox: Pick<Inbox, 'recordGateReply' | 'recordRetry' | 'recordPhase'>;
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
  /** Implement, review and fix. Absent: phase events are logged and dropped (the M1 harness). */
  work?: WorkDeps;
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

/** One line on a review for a block reason: counts by severity and failing tests. */
function reviewSummaryText(review: ReviewRecord, threshold: string): string {
  const failing = review.tests.filter((t) => !t.passed).map((t) => t.command);
  const counts = ['blocker', 'major', 'minor', 'nit'].map((s) => `${review.findings.filter((f) => f.severity === s).length} ${s}`).join(', ');
  return `Last review: ${counts} (threshold ${threshold})${failing.length ? `; failing tests: ${failing.join(', ')}` : ''}.`;
}

/** Thrown when a phase fails; the worker retries the event and blocks the ticket on the last attempt. */
export class PhaseError extends Error {
  /** Block the ticket on this attempt instead of retrying (e.g. a shell run reached outside its worktree). */
  readonly blockNow: boolean;

  constructor(
    message: string,
    readonly step: string,
    options: { blockNow?: boolean } = {},
  ) {
    super(message);
    this.name = 'PhaseError';
    this.blockNow = options.blockNow === true;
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
    if (event.kind === PHASE) return (event.payload as PhasePayload).ticketId ?? null;
    return null;
  }

  async handle(event: InboxEvent): Promise<void> {
    switch (event.kind) {
      case NEW_ASSIGNMENT:
        return this.onNewAssignment(event.payload as WorkItemSummary);
      case GATE_REPLY:
        return this.onGateReply(event.payload as GateReplyPayload);
      case PHASE:
        return this.onPhase(event.payload as PhasePayload);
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
      this.enqueuePhase(ticket.id, 'implement');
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
    // The text is kept: the implement phase hands the owner's answers to the model.
    await this.proposeAndSendGate1(ticket.id, detail, analysis, { nonce, reply: { kind: 'answers', text: answers } });
  }

  // ------------------------------------------------- implement, review, fix

  /** Enqueues the next phase of a ticket; call inside the transaction that moves it. */
  private enqueuePhase(ticketId: string, phase: WorkPhase): void {
    const payload: PhasePayload = { ticketId, phase };
    this.deps.inbox.recordPhase(`${ticketId}:${phase}:${this.nonce()}`, payload);
  }

  private async onPhase(payload: PhasePayload): Promise<void> {
    const { store, logger } = this.deps;
    const ticket = store.get(String(payload.ticketId));
    if (!ticket) return;
    const expected = PHASE_STATES[payload.phase];
    if (!expected || ticket.state !== expected) {
      logger.debug('workflow.skip', { ticketId: ticket.id, state: ticket.state, event: `${PHASE}:${payload.phase}` });
      return;
    }
    const work = this.deps.work;
    if (!work) {
      logger.warn('workflow.phase-unavailable', { ticketId: ticket.id, phase: payload.phase });
      return;
    }
    // The owner check runs before each phase.
    const detail = await this.ownedDetail(ticket);
    if (!detail) return;
    if (payload.phase === 'implement') return this.implement(ticket, detail, work);
    if (payload.phase === 'review') return this.review(ticket, detail, work, payload);
    return this.fix(ticket, detail, work);
  }

  /**
   * The ticket's worktree. The first time, the clone is synced (a failure is
   * a repo outage, step sync-repo) and the branch is recorded with the base
   * commit it starts from: the current `<remote>/<baseBranch>`, not the commit
   * the analysis read, so the branch does not start behind. Replays reuse the
   * recorded branch and base and need no fetch.
   */
  private async worktreeFor(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps): Promise<{ dir: string; branch: string; baseCommit: string }> {
    const { store, config } = this.deps;
    let branch = ticket.branch;
    let baseCommit = ticket.baseCommit;
    if (!branch || !baseCommit) {
      const repo = await this.syncClone();
      let name: string;
      try {
        name = branchName(config.codeHost.git.branchPattern, ticket.id, detail.title);
      } catch (err) {
        throw new PhaseError(excerpt(err instanceof Error ? err.message : String(err)), 'worktree', { blockNow: true });
      }
      ({ branch, baseCommit } = store.setWorkBase(ticket.id, name, repo.commit));
    } else {
      // A recorded branch that is gone (the clone was re-created) must not be silently re-made from the old base.
      let exists: boolean;
      try {
        exists = await work.worktrees.branchExists(branch);
      } catch (err) {
        throw new PhaseError(`Could not read the ticket branch: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'worktree');
      }
      if (!exists) {
        store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, branchLost: true });
        this.deps.logger.error('worktree.branch-lost', { ticketId: ticket.id, branch });
        throw new PhaseError(BRANCH_LOST, 'worktree', { blockNow: true });
      }
    }
    try {
      return { dir: await work.worktrees.ensure(ticket.id, branch, baseCommit), branch, baseCommit };
    } catch (err) {
      throw new PhaseError(`Could not create the ticket's worktree: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'worktree');
    }
  }

  private workContext(ticket: TicketRow, detail: WorkItemDetail, branch: string, baseCommit: string, existingCommits: string[]): WorkContext {
    const { config, store } = this.deps;
    return {
      item: detail,
      analysis: analysisSchema.parse(ticket.analysis),
      answers: store.answers(ticket.id),
      stackSummary: config.stack.summary,
      testCommands: config.stack.testCommands,
      branch,
      base: `${config.codeHost.git.remote}/${config.codeHost.git.baseBranch} @ ${baseCommit.slice(0, 12)}`,
      workLanguage: config.language.work,
      existingCommits,
    };
  }

  /**
   * Brings the agent's clone to the base branch (fetch, push block, checkout).
   * With M2's work deps, the clone's local config is first compared with its
   * trusted state, because the fetch runs with the owner's credentials and
   * git config can run programs (a difference blocks: isolation); after the
   * sync the trusted state takes the new base ref and checkout, and nothing
   * else. The first sync takes the first trusted state.
   */
  private async syncClone(): Promise<PreparedRepo> {
    const { store, config, logger } = this.deps;
    const work = this.deps.work;
    const trusted = work ? store.trustedClone() : null;
    if (work && trusted) {
      let changed: string[] = [];
      try {
        changed = configKeysChanged(trusted.config, (await work.worktrees.snapshot()).config);
      } catch (err) {
        // Fails closed: only a missing or half-made clone (which the sync clones again, starting a new trusted
        // baseline) goes on to the sync. Any other unreadable clone (e.g. a HEAD pointing nowhere) could hide
        // planted config that the fetch and checkout would run with the owner's credentials.
        const error = excerpt(err instanceof Error ? err.message : String(err));
        let recreate = false;
        try {
          recreate = await work.worktrees.cloneMissingOrHalfMade();
        } catch {
          recreate = false;
        }
        if (!recreate) {
          logger.error('worktree.isolation-violated', { when: 'before-sync', problems: ['unreadable clone'], error });
          throw new PhaseError(`The agent's clone cannot be read before the sync (${error}), so it is not fetched. ${INSPECT_CLONE}`, ISOLATION_STEP, { blockNow: true });
        }
        logger.warn('clone.missing-before-sync', { error });
      }
      if (changed.length) {
        logger.error('worktree.isolation-violated', { when: 'before-sync', problems: changed });
        throw new PhaseError(`The agent's clone's local git config differs from its trusted state (${changed.slice(0, 10).join(', ')}), so it is not fetched. ${INSPECT_CLONE}`, ISOLATION_STEP, { blockNow: true });
      }
    }
    let repo: PreparedRepo;
    try {
      repo = await this.deps.prepareRepo();
    } catch (err) {
      throw new PhaseError(`Could not bring the agent's clone to the base branch: ${excerpt(err instanceof Error ? err.message : String(err))}`, SYNC_REPO_STEP);
    }
    this.repoSyncs++;
    if (work) {
      // Read again: a clone created by this sync cleared it (onCreated).
      const trusted = store.trustedClone();
      try {
        const current = await work.worktrees.snapshot();
        const baseRef = `refs/remotes/${config.codeHost.git.remote}/${config.codeHost.git.baseBranch}`;
        const base = current.refs[baseRef];
        store.setTrustedClone(trusted ? { ...trusted, refs: { ...trusted.refs, ...(base ? { [baseRef]: base } : {}) }, cloneHead: current.cloneHead } : current);
        if (!trusted) logger.info('clone.trust-initialized', { refs: Object.keys(current.refs).length });
      } catch (err) {
        // Local, not a network outage.
        throw new PhaseError(`Could not read the agent's clone after the sync: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'worktree');
      }
    }
    return repo;
  }

  /**
   * The clone's trusted state, after checking the clone still matches it
   * (refs except the ticket's own branch, checkout, whole local config, push
   * block). A difference blocks the ticket at once (isolation): a RETRY must
   * never make a tampered clone the new baseline.
   */
  private async trustedState(ticket: TicketRow, work: WorkDeps, ownBranch: string, when: string): Promise<WorkSnapshot> {
    const { store, logger } = this.deps;
    let problems: string[];
    let trusted = store.trustedClone();
    try {
      if (!trusted) {
        trusted = await work.worktrees.snapshot();
        store.setTrustedClone(trusted);
        logger.info('clone.trust-initialized', { refs: Object.keys(trusted.refs).length });
        return trusted;
      }
      ({ problems } = await work.worktrees.isolation(trusted, ownBranch));
    } catch (err) {
      throw new PhaseError(`Could not read the clone's state ${when}: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'worktree');
    }
    if (problems.length) {
      logger.error('worktree.isolation-violated', { ticketId: ticket.id, when, problems });
      throw new PhaseError(`The agent's clone differs from its last trusted state ${when}: ${problems.join('; ')}. ${INSPECT_CLONE}`, ISOLATION_STEP, { blockNow: true });
    }
    return trusted;
  }

  /**
   * Blocks the ticket now when a shell run was aborted (shutdown): the
   * worker gives an aborted attempt back instead of blocking, but an
   * isolation problem or an orphan must block whatever stopped the run.
   * Returns the PhaseError to throw.
   */
  private async blockingError(ticket: TicketRow, phase: WorkPhase, aborted: boolean, step: string, message: string): Promise<PhaseError> {
    if (!aborted) return new PhaseError(message, step, { blockNow: true });
    await this.blockTicket(ticket.id, step, { kind: PHASE, payload: { ticketId: ticket.id, phase } satisfies PhasePayload }, message);
    // Already blocked: a replay of the event is skipped (the state is no longer the phase's).
    return new PhaseError(message, step);
  }

  /**
   * A shell run (implement or fix). Refused outside sandbox mode; the guard
   * is proven; a RETRY of an isolation-type block re-syncs the clone first;
   * the clone must match its trusted state. After the run (failed, or
   * aborted, best effort) the worktree is verified against that trusted
   * state: reaching outside the worktree blocks at once; otherwise the state
   * after the run becomes the trusted one. A process that could not be
   * killed blocks at once (orphan). No new commit, uncommitted changes or
   * untracked files fail the attempt like any run failure.
   */
  private async shellRun(
    ticket: TicketRow,
    phase: 'implement' | 'fix',
    work: WorkDeps,
    at: { dir: string; branch: string; baseCommit: string },
    prompt: string,
    mustMoveFrom: string,
  ): Promise<{ head: string; removed: string[] }> {
    const { config, store, logger } = this.deps;
    // The shell's isolation stops accidents, not a hostile model (design: Shell runs). Until model runs
    // execute as a separate OS user (open item 28), shell phases run only in sandbox mode.
    if (!config.sandbox) throw new PhaseError(SHELL_NEEDS_SANDBOX, 'shell-isolation', { blockNow: true });
    try {
      await work.checkGuard();
    } catch (err) {
      throw new PhaseError(`The guard hook is not working, so no shell run starts: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'guard', { blockNow: true });
    }
    const workState = store.get(ticket.id)!.work;
    if (workState.resync) {
      await this.syncClone();
      store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, resync: undefined });
      logger.info('clone.resynced-after-retry', { ticketId: ticket.id });
    }
    const trusted = await this.trustedState(ticket, work, at.branch, `before the ${phase} run`);
    const req = shellRequest(prompt, {
      cwd: at.dir,
      branch: at.branch,
      maxTurns: config.workflow.maxTurns.implement,
      timeoutMs: config.agent.implementTimeoutMinutes * MINUTE_MS,
      model: config.agent.model,
    });
    const run = await this.runRecorded(ticket.id, phase, req, workResultSchema, { branch: at.branch });
    const aborted = run.result.aborted === true;
    if (run.result.killFailed) {
      throw await this.blockingError(
        ticket,
        phase,
        aborted,
        ORPHAN_STEP,
        `The ${phase} run's process could not be killed and may still be writing in the worktree ${at.dir}. Make sure no model process of this ticket is still running, then reply RETRY.`,
      );
    }
    let verdict: VerifyResult;
    try {
      verdict = await work.worktrees.verify(at.dir, at.branch, at.baseCommit, trusted, mustMoveFrom);
    } catch (err) {
      if (aborted) throw new PhaseError(run.error ?? `${phase} run was aborted`, phase);
      throw new PhaseError(`Could not verify the worktree after the ${phase} run: ${excerpt(err instanceof Error ? err.message : String(err))}`, phase);
    }
    if (verdict.isolation.length) {
      logger.error('worktree.isolation-violated', { ticketId: ticket.id, phase, problems: verdict.isolation });
      throw await this.blockingError(ticket, phase, aborted, ISOLATION_STEP, `The ${phase} run changed things outside its worktree: ${verdict.isolation.join('; ')}. ${INSPECT_CLONE}`);
    }
    store.setTrustedClone(verdict.current);
    const removed = await this.removeUntracked(ticket, work, at.dir, `the ${phase} run`, phase);
    if (aborted) throw new PhaseError(run.error ?? `${phase} run was aborted`, phase);
    if (run.error !== null) throw new PhaseError(run.error, phase);
    if (verdict.work.length) throw new PhaseError(`The ${phase} run did not leave usable work: ${verdict.work.join('; ')}.`, phase);
    if (run.data?.unresolved.length) logger.warn('run.unresolved', { ticketId: ticket.id, phase, count: run.data.unresolved.length });
    return { head: verdict.head, removed };
  }

  /** Removes untracked, not ignored files from the worktree (see TicketWorktrees.removeUntracked) and logs them. */
  private async removeUntracked(ticket: TicketRow, work: WorkDeps, dir: string, after: string, step: string): Promise<string[]> {
    let removed: string[];
    try {
      removed = await work.worktrees.removeUntracked(dir);
    } catch (err) {
      throw new PhaseError(`Could not clean the worktree after ${after}: ${excerpt(err instanceof Error ? err.message : String(err))}`, step);
    }
    if (removed.length) this.deps.logger.warn('worktree.untracked-removed', { ticketId: ticket.id, after, count: removed.length, files: removed.slice(0, 20) });
    return removed;
  }

  /**
   * Runs `stack.testCommands` (model-written code) between two clone checks:
   * the clone must match its trusted state before, and nothing outside the
   * worktree may change during them, the ticket branch included.
   */
  private async checkedTests(ticket: TicketRow, work: WorkDeps, at: { dir: string; branch: string }, head: string): Promise<{ tests: TestRun[]; removed: string[] }> {
    const trusted = await this.trustedState(ticket, work, at.branch, 'before the test commands');
    let tests: TestRun[];
    try {
      tests = await work.runTests(at.dir);
    } catch (err) {
      throw new PhaseError(`Could not run the test commands: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'review');
    }
    let problems: string[];
    try {
      ({ problems } = await work.worktrees.isolation(trusted, at.branch));
      if ((await work.worktrees.head(at.dir)) !== head) problems.push(`the ticket branch ${at.branch} moved`);
    } catch (err) {
      throw new PhaseError(`Could not read the clone's state after the test commands: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'review');
    }
    if (problems.length) {
      this.deps.logger.error('worktree.isolation-violated', { ticketId: ticket.id, when: 'after the test commands', problems });
      throw new PhaseError(`The test commands changed things outside the worktree: ${problems.join('; ')}. ${INSPECT_CLONE}`, ISOLATION_STEP, { blockNow: true });
    }
    return { tests, removed: await this.removeUntracked(ticket, work, at.dir, 'the test commands', 'review') };
  }

  /** IMPLEMENTING: the model implements and commits on the ticket branch; then REVIEWING. */
  private async implement(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps): Promise<void> {
    const { store, logger } = this.deps;
    const at = await this.worktreeFor(ticket, detail, work);
    let state: WorkState = store.get(ticket.id)!.work;
    if (!state.implementedHead) {
      const head = await this.gitStep(() => work.worktrees.head(at.dir), 'implement');
      // Commits left by an interrupted earlier attempt: the prompt says to continue from them.
      const earlier = head === at.baseCommit ? [] : await this.gitStep(() => work.worktrees.log(at.dir, at.baseCommit), 'implement');
      const prompt = implementPrompt(this.workContext(ticket, detail, at.branch, at.baseCommit, earlier));
      const { head: implementedHead, removed } = await this.shellRun(ticket, 'implement', work, at, prompt, at.baseCommit);
      state = { ...store.get(ticket.id)!.work, implementedHead, removedUntracked: removed };
      store.saveWork(ticket.id, state);
    } else {
      logger.info('implement.reused', { ticketId: ticket.id });
    }
    transaction(this.deps.db, () => {
      mustHold(store.setState(ticket.id, 'REVIEWING', 'IMPLEMENTING'), 'Implement');
      this.enqueuePhase(ticket.id, 'review');
    });
    logger.info('ticket.implemented', { ticketId: ticket.id, branch: at.branch, head: state.implementedHead });
  }

  /**
   * REVIEWING: the orchestrator runs the tests, then a shell-less review run
   * reads the diff and their results. The review of a HEAD is stored and
   * reused by a replay. Clean (no finding at or above the threshold, every
   * test passing) → SMOKE_TESTING and a notice to the owner; otherwise FIXING,
   * or BLOCKED once `maxReviewRounds` rounds have found problems.
   */
  private async review(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps, payload: PhasePayload): Promise<void> {
    const { store, config, logger } = this.deps;
    const at = await this.worktreeFor(ticket, detail, work);
    const head = await this.gitStep(() => work.worktrees.head(at.dir), 'review');
    let state: WorkState = store.get(ticket.id)!.work;
    let review = state.review?.head === head ? state.review : undefined;
    if (review) {
      logger.info('review.reused', { ticketId: ticket.id, head });
    } else {
      const { tests, removed } = await this.checkedTests(ticket, work, at, head);
      const removedUntracked = [...new Set([...(state.removedUntracked ?? []), ...removed])];
      const diff = await this.gitStep(() => work.worktrees.diff(at.dir, at.baseCommit), 'review');
      const prompt = reviewPrompt({
        item: detail,
        analysis: analysisSchema.parse(ticket.analysis),
        branch: at.branch,
        base: `${config.codeHost.git.remote}/${config.codeHost.git.baseBranch} @ ${at.baseCommit.slice(0, 12)}`,
        diffStat: diff.stat,
        diff: diff.diff,
        diffTruncated: diff.truncated,
        tests,
        removedUntracked,
        workLanguage: config.language.work,
      });
      const req = reviewRequest(prompt, {
        cwd: at.dir,
        branch: at.branch,
        maxTurns: config.workflow.maxTurns.review,
        timeoutMs: config.agent.runTimeoutMinutes * MINUTE_MS,
        model: config.agent.model,
      });
      const run = await this.runRecorded(ticket.id, 'review', req, reviewSchema, { branch: at.branch, head });
      if (run.error !== null) throw new PhaseError(run.error, 'review');
      const findings = run.data!.findings;
      const threshold = config.workflow.reviewBlockingSeverity;
      review = { head, findings, tests, clean: !findings.some((f) => isBlocking(f, threshold)) && tests.every((t) => t.passed) };
      // A new review: the previous fix's bookkeeping is done with.
      state = { ...state, review, fixFrom: undefined, fixedHead: undefined };
      store.saveWork(ticket.id, state);
      logger.info('review.finished', { ticketId: ticket.id, head, findings: findings.length, testsPassed: tests.every((t) => t.passed), clean: review.clean });
    }
    if (review.clean) return this.reviewClean(ticket, detail, work, at, review);
    if (ticket.reviewRounds >= config.workflow.maxReviewRounds) {
      await this.blockTicket(
        ticket.id,
        REVIEW_LIMIT_STEP,
        { kind: PHASE, payload },
        `The review still finds problems after ${ticket.reviewRounds} fix round(s) (workflow.maxReviewRounds = ${config.workflow.maxReviewRounds}). ${reviewSummaryText(review, config.workflow.reviewBlockingSeverity)} Reply RETRY to allow another ${config.workflow.maxReviewRounds} round(s).`,
      );
      return;
    }
    transaction(this.deps.db, () => {
      mustHold(store.setState(ticket.id, 'FIXING', 'REVIEWING'), 'Review');
      store.addReviewRound(ticket.id);
      this.enqueuePhase(ticket.id, 'fix');
    });
    logger.info('ticket.review-findings', { ticketId: ticket.id, round: ticket.reviewRounds + 1 });
  }

  /**
   * A clean review ends M2's work on the ticket: the owner is told (branch,
   * commits, review, tests), then the ticket moves to SMOKE_TESTING, where it
   * waits until the smoke phase exists (M3). Notice first, state last: a
   * crash in between sends it twice rather than not at all. A failed send is
   * logged (`notify.failed`), like every notice.
   */
  private async reviewClean(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps, at: { dir: string; branch: string; baseCommit: string }, review: ReviewRecord): Promise<void> {
    const { store, config, logger } = this.deps;
    // A replay after another path moved the ticket (blocked, reassigned) must not announce it.
    const current = store.get(ticket.id)?.state;
    if (current !== 'REVIEWING') {
      logger.debug('workflow.skip', { ticketId: ticket.id, state: current, event: 'review-clean' });
      return;
    }
    const commits = await this.gitStep(() => work.worktrees.log(at.dir, at.baseCommit), 'review');
    const mail = reviewCleanEmail({
      subjectPrefix: config.mailbox.subjectPrefix,
      ticket: { id: ticket.id, title: detail.title, url: detail.url },
      branch: at.branch,
      base: `${config.codeHost.git.remote}/${config.codeHost.git.baseBranch} @ ${at.baseCommit.slice(0, 12)}`,
      worktree: at.dir,
      commits,
      review,
      rounds: ticket.reviewRounds,
      threshold: config.workflow.reviewBlockingSeverity,
      sandbox: config.sandbox,
    });
    await this.safeNotify('review-clean', mail.subject, mail.body, { ticketId: ticket.id });
    mustHold(store.setState(ticket.id, 'SMOKE_TESTING', 'REVIEWING'), 'Review');
    logger.info('ticket.review-clean', { ticketId: ticket.id, branch: at.branch, head: review.head, commits: commits.length });
  }

  /** FIXING: the model fixes the review's findings and failing tests, and commits; then REVIEWING again. */
  private async fix(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps): Promise<void> {
    const { store, config, logger } = this.deps;
    const at = await this.worktreeFor(ticket, detail, work);
    let state: WorkState = store.get(ticket.id)!.work;
    const review = state.review;
    if (!review) throw new PhaseError('No stored review to fix.', 'fix');
    if (!state.fixedHead) {
      // Where this fix starts, recorded once: a replay of an interrupted fix compares against the same commit.
      const fixFrom = state.fixFrom ?? (await this.gitStep(() => work.worktrees.head(at.dir), 'fix'));
      if (!state.fixFrom) {
        state = { ...state, fixFrom };
        store.saveWork(ticket.id, state);
      }
      const head = await this.gitStep(() => work.worktrees.head(at.dir), 'fix');
      const fixCommits = head === fixFrom ? [] : await this.gitStep(() => work.worktrees.log(at.dir, fixFrom), 'fix');
      const threshold = config.workflow.reviewBlockingSeverity;
      const prompt = fixPrompt({
        ...this.workContext(ticket, detail, at.branch, at.baseCommit, []),
        round: ticket.reviewRounds,
        findings: review.findings.filter((f) => isBlocking(f, threshold)),
        failingTests: review.tests.filter((t) => !t.passed),
        fixCommits,
      });
      const { head: fixedHead, removed } = await this.shellRun(ticket, 'fix', work, at, prompt, fixFrom);
      state = { ...store.get(ticket.id)!.work, fixedHead, removedUntracked: removed };
      store.saveWork(ticket.id, state);
    } else {
      logger.info('fix.reused', { ticketId: ticket.id });
    }
    transaction(this.deps.db, () => {
      mustHold(store.setState(ticket.id, 'REVIEWING', 'FIXING'), 'Fix');
      this.enqueuePhase(ticket.id, 'review');
    });
    logger.info('ticket.fixed', { ticketId: ticket.id, round: ticket.reviewRounds, head: state.fixedHead });
  }

  /** A git read in a phase; a failure becomes PhaseError(step). */
  private async gitStep<T>(fn: () => Promise<T>, step: string): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw new PhaseError(`git failed in the ticket's worktree: ${excerpt(err instanceof Error ? err.message : String(err))}`, step);
    }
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
    const branchLost = ticket.work.branchLost === true;
    const event = branchLost
      ? { kind: PHASE, payload: { ticketId: ticket.id, phase: 'implement' } satisfies PhasePayload }
      : (ticket.failedEvent ?? { kind: NEW_ASSIGNMENT, payload: { id: Number(ticket.id), title: ticket.title } });
    transaction(this.deps.db, () => {
      store.consumeGate(nonce, { kind: 'retry' });
      if (ticket.failedStep === REVIEW_LIMIT_STEP) store.resetReviewRounds(ticket.id);
      // The clone may have been tampered with or left mid-write: synced and checked again before the next shell run.
      if (ticket.failedStep && RESYNC_STEPS.has(ticket.failedStep)) store.saveWork(ticket.id, { ...ticket.work, resync: true });
      store.unblock(ticket.id);
      if (branchLost) {
        // The branch went with the old clone: implement again from the current base, on a new branch.
        store.resetWork(ticket.id);
        store.setState(ticket.id, 'IMPLEMENTING');
      }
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
    const { store, config } = this.deps;
    const repo = await this.syncClone();
    const repoBase = `${repo.base} @ ${repo.commit.slice(0, 12)}`;
    const run = await this.runRecorded(
      ticketId,
      'analyze',
      analyzeRequest(prompt(repoBase), {
        cwd: repo.cwd,
        maxTurns: config.workflow.maxTurns.analyze,
        timeoutMs: config.agent.runTimeoutMinutes * MINUTE_MS,
        resumeSessionId,
        model: config.agent.model,
      }),
      analysisSchema,
      { base: repoBase },
      !!resumeSessionId,
    );
    if (run.error !== null) throw new PhaseError(run.error, 'analyze');
    store.saveAnalysis(ticketId, run.result.sessionId, run.data);
    return run.data!;
  }

  /**
   * Runs one model phase and records it: a `runs` row (finished even when the
   * runner throws), a line in the ticket's log, `run.started` / `run.finished`.
   * Returns the parsed result, or `error` (the message of the PhaseError the
   * caller throws) for a failed, timed-out or malformed run. A runner that
   * could not run at all throws PhaseError(phase) here.
   */
  private async runRecorded<T>(
    ticketId: string,
    phase: string,
    req: ClaudeRunRequest,
    schema: z.ZodType<T>,
    extra: Record<string, unknown> = {},
    resume = false,
  ): Promise<{ result: ClaudeRunResult; data: T | null; error: string | null }> {
    const { store, runModel, logger } = this.deps;
    const label = phase.charAt(0).toUpperCase() + phase.slice(1);
    const timeoutMinutes = Math.round(req.timeoutMs / MINUTE_MS);
    const runId = store.startRun(ticketId, phase);
    logger.info('run.started', { ticketId, phase, resume });
    let result: ClaudeRunResult | undefined;
    let parsed: ReturnType<typeof schema.safeParse> | undefined;
    try {
      result = await runModel(req);
      parsed = schema.safeParse(result.structured);
    } catch (err) {
      throw new PhaseError(`${label} run could not run: ${excerpt(err instanceof Error ? err.message : String(err))}`, phase);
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
      phase,
      runId,
      ...extra,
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
    if (result.killFailed) logger.error('run.kill-failed', { ticketId, phase, runId });
    if (result.isError) {
      const what = result.aborted
        ? 'was aborted (shutdown)'
        : result.timedOut
          ? `timed out after ${timeoutMinutes} min`
          : `failed (exit ${result.exitCode}${result.subtype ? `, ${result.subtype}` : ''})`;
      const orphan = result.killFailed ? ' Its process could not be killed and may still be running.' : '';
      return { result, data: null, error: `${label} run ${what}: ${excerpt(result.stderrTail || result.resultText)}${orphan}` };
    }
    if (!parsed.success) return { result, data: null, error: `${label} run returned a malformed result: ${excerpt(parsed.error.message)}` };
    return { result, data: parsed.data, error: null };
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
