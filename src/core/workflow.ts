import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import { errorFields } from '../logging/logger.js';
import { excerpt } from '../logging/redact.js';
import { transaction } from '../storage/db.js';
import { mustHold, PhaseError, same } from './workflowShared.js';
import { type CodeHostDeps, hasSandboxOnlyProgress, MergeWorkflow, OWNER_CHANGES_LIMIT_STEP, SANDBOX_CARRYOVER_STEP } from './mergeWorkflow.js';
import type { z } from 'zod';
import { GATE_REPLY, type Inbox, type InboxEvent, NEW_ASSIGNMENT, PHASE } from '../storage/inbox.js';
import { type ReviewRecord, TERMINAL_STATES, type TestRun, type TicketRow, type TicketState, type TicketStore, type WorkState } from '../storage/ticketStore.js';
import { branchName, configKeysChanged } from '../adapters/git/worktrees.js';
import type { BaseMergeResult, VerifyResult, WorkSnapshot } from '../adapters/git/worktrees.js';
import { MINUTE_MS } from './time.js';
import { unisolatedShellState } from './unisolatedShell.js';
import { type Analysis, type AnalyzeContext, analysisSchema, analyzePrompt, analyzeRequest, analyzeWithAnswersPrompt, reanalyzePrompt } from './analyze.js';
import type { ClaudeRunRequest, ClaudeRunResult } from './claude.js';
import { blockEmail, gate1Email } from './gateEmail.js';
import {
  acceptanceCriteria,
  APP_OUTPUT_EXCERPT_CHARS,
  boundResult,
  boundText,
  copyScreenshots,
  type CopiedScreenshots,
  CRASH_ISSUE_PREFIX,
  CRASH_OUTPUT_CHARS,
  describeStop,
  smokeAccepted,
  type SmokeRecord,
  type SmokeResult,
  smokePrompt,
  smokeRequest,
  smokeResultSchema,
  smokeVerdict,
  storedVerdict,
  writeSmokeArtifacts,
} from './smoke.js';
import { safeId } from './pathUtil.js';
import { type LeftoverDeps, plausibleSpawn, type RecordedProcess, stopProvenLeftovers } from './leftovers.js';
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
import { type CalibrationEntry, calibrationEntry, computeTimings, type LocStats, parseNumstat, snapshotTitle } from './metrics.js';
import { MetricsStore } from '../storage/metricsStore.js';
import { deployNoteText } from './codeHostText.js';
import { fieldsFor, STATE_FIELD_TOKEN_TEXT, stateFieldsFor, statesFor } from './workItemTypes.js';
import {
  type AppOutput,
  type AppRunner,
  type AppSession,
  AppStartError,
  type ApprovalMailbox,
  IncomingReply,
  NotificationKind,
  Notifier,
  WorkItemDetail,
  WorkItemDetailReader,
  WorkItemSummary,
  WorkItemWriter,
} from './ports.js';
import { type Keyword, keywordsFor, parseReply, RETRY_BASE_WORD, RETRY_UNVERIFIED_WORD, validateReply } from './replies.js';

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
  /** `git diff --numstat -z --no-renames <base>...HEAD`, raw: the ticket metrics' lines of code. */
  numstat(dir: string, baseCommit: string): Promise<string>;
  /** M4: the branch's commits since the base, oldest first, with subject and body (PR body and squash body). */
  messages(dir: string, baseCommit: string): Promise<Array<{ subject: string; body: string }>>;
  /** M4: whether `ancestor` is in the history of `descendant` (false for a commit the clone does not have). */
  isAncestor(dir: string, ancestor: string, descendant: string): Promise<boolean>;
  /** M4, at RESOLVED: removes the ticket's worktree and its local branch from the clone. */
  remove(ticketId: string, branch: string): Promise<void>;
  snapshot(): Promise<WorkSnapshot>;
  isolation(trusted: WorkSnapshot, ownBranch: string | null): Promise<{ current: WorkSnapshot; problems: string[] }>;
  verify(dir: string, branch: string, baseCommit: string, trusted: WorkSnapshot, mustMoveFrom: string | null): Promise<VerifyResult>;
  /** `RETRY base`: merges a base commit into the ticket branch (see TicketWorktrees.mergeBase). */
  mergeBase(dir: string, branch: string, base: string, message: string, committer: { name: string; email: string }): Promise<BaseMergeResult>;
}

/** What the work phases (M2: implement, review, fix; M3: smoke) need besides the M1 dependencies. */
export interface WorkDeps {
  worktrees: Worktrees;
  /** Runs `stack.testCommands` in a worktree (orchestrator, not model). */
  runTests: (cwd: string, baseCommit: string) => Promise<TestRun[]>;
  /** Proves the guard hook denies before a shell run (see checkGuard in claude.ts); throws otherwise. */
  checkGuard: () => Promise<void>;
  /** M3: the smoke phase. Absent: smoke events are logged and dropped, and tickets wait in SMOKE_TESTING. */
  smoke?: SmokeDeps;
}

/** What the smoke phase needs (design: Smoke test (M3)). */
export interface SmokeDeps {
  app: AppRunner;
  /** Environment of the app's processes: the model environment (they run model-written code). */
  env: NodeJS.ProcessEnv;
  /** `data/<owner-hash>/artifacts`: one folder per ticket, `smoke-<n>` per run. */
  artifactsRoot: string;
  /** Shutdown: stops the app's processes. */
  signal?: AbortSignal;
  /**
   * Issue #1: reads each app process's start time when it is spawned, and at
   * the next start stops a recorded leftover proven to be the agent's own.
   * Absent: leftovers are only suspected (the port check blocks).
   */
  leftovers?: LeftoverDeps;
}

export { FINISH_DATE_STEP, PhaseError } from './workflowShared.js';

/** M4 (open item 37): the states whose code-host progress a live startup checks for sandbox-only records. */
const CARRYOVER_STATES: ReadonlySet<TicketState> = new Set(['SMOKE_PASSED', 'OPENING_PR', 'AWAITING_MERGE', 'MERGING']);
export {
  type CodeHostDeps,
  CODE_HOST_IDENTITY_STEP,
  MERGING_REASSIGNED_STEP,
  OWNER_CHANGES_LIMIT_STEP,
  PR_CLOSED_STEP,
  PR_HEAD_MISMATCH_STEP,
  PROTECTED_REMOTE_STEP,
  SANDBOX_CARRYOVER_STEP,
} from './mergeWorkflow.js';

/** The phases the workflow enqueues for itself, and the state each one runs in. */
export const PHASE_STATES = {
  implement: 'IMPLEMENTING',
  review: 'REVIEWING',
  fix: 'FIXING',
  smoke: 'SMOKE_TESTING',
  pr: 'OPENING_PR',
  merge: 'MERGING',
} as const satisfies Record<string, TicketState>;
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

/** The step of a git failure during `RETRY base`: retried like any failed event, or blocked again at once when the merge itself was refused. */
const BASE_UPDATE_STEP = 'base-update';

/** Why a ticket whose branch disappeared with a re-created clone is blocked. */
export const BRANCH_LOST =
  'The ticket branch was lost when the clone was re-created; RETRY starts the implementation again from the current base.';

/** Why a shell phase is refused outside sandbox mode. */
export const SHELL_NEEDS_SANDBOX =
  'Implement and fix runs (Bash) are refused with "sandbox": false: their isolation stops accidental pushes, not a hostile model, until model runs execute as a separate OS user (design open item 28). Set "sandbox": true, then reply RETRY.';

/** Added to SHELL_NEEDS_SANDBOX when the owner's time-boxed exception (agent.unisolatedShell) has ended. */
export function unisolatedShellExpired(until: string): string {
  return `The owner's time-boxed exception (agent.unisolatedShell) ended on ${until}.`;
}

/** The step of a block raised when reviews keep finding problems; RETRY gives the ticket a fresh budget of rounds. */
export const REVIEW_LIMIT_STEP = 'review-limit';

/** The step of a block raised when `RETRY base` met a conflict merging the latest base branch into the ticket branch (merge aborted). */
export const BASE_UPDATE_CONFLICT_STEP = 'base-update-conflict';
/** Conflicted paths listed in a base-update-conflict block (and its log line). */
const MAX_CONFLICT_PATHS = 20;
/** Longest base-update-conflict reason: room for the instructions and the listed paths (other block reasons keep the default excerpt). */
const CONFLICT_REASON_CHARS = 4_000;
/** Author and committer name of the merge commit `RETRY base` makes (the email is owner.email): the orchestrator's, never a person's. */
export const BASE_MERGE_COMMITTER = 'Ticket Agent';

/** M3: the step of a block raised when smoke tests keep failing; RETRY gives the ticket a fresh budget of fix cycles. */
export const SMOKE_LIMIT_STEP = 'smoke-limit';
/** The step of a block raised when the acceptance test verified no criterion; `RETRY unverified` accepts the stored result (v0.16). */
export const SMOKE_UNVERIFIED_STEP = 'smoke-unverified';

/** Smoke stops that need the owner: their block steps and messages (blocked at once: a retry cannot help). */
const SMOKE_STOP_STEPS = {
  'login-required': {
    step: 'smoke-login',
    message: (baseUrl: string) => `The app at ${baseUrl} asked for a login. Log in to it in the Chrome profile the agent uses, then reply RETRY.`,
  },
  'browser-unavailable': {
    step: 'smoke-browser',
    message: () => 'The browser tools were not available: open Chrome in the profile the agent uses, with the Claude extension connected, then reply RETRY.',
  },
} as const;

/** A recorded model run: the raw result, the validated data, or why there is none. */
type RecordedRun<T> = { result: ClaudeRunResult; data: T | null; error: string | null };

/** What a smoke run left after the model run and the app stop. */
interface SmokeRunOutcome {
  run: RecordedRun<SmokeResult> | null;
  runError: unknown;
  exited: Array<{ name: string; code: number | null }>;
  outputs: AppOutput[];
  aborted: boolean;
}

export interface WorkflowDeps {
  config: Pick<Config, 'sandbox' | 'timezone' | 'owner' | 'language' | 'workItems' | 'mailbox' | 'schedule' | 'stack' | 'workflow' | 'agent' | 'codeHost' | 'app'>;
  db: DatabaseSync;
  store: TicketStore;
  inbox: Pick<Inbox, 'recordGateReply' | 'recordRetry' | 'recordPhase' | 'hasPendingPhase'>;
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
  /** M4: PR, Gate 2 and merge. Absent: tickets wait in OPENING_PR (the pr phase event is logged and dropped). */
  codeHost?: CodeHostDeps;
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

/**
 * The step of a PhaseError raised when the agent's clone cannot be brought to
 * the base branch. The worker treats it as an outage of a shared dependency,
 * not as a failure of the event: see Worker.
 */
export const SYNC_REPO_STEP = 'sync-repo';

/** The steps a blocked ticket was blocked at: its failed step, and the one before a `RETRY base` blocked it again. */
function blockSteps(ticket: TicketRow): Set<string> {
  return new Set([ticket.failedStep, ticket.work.blockedStepBeforeBaseUpdate].filter((s): s is string => !!s));
}

/** One line on a review for a block reason: counts by severity and failing tests. */
function reviewSummaryText(review: ReviewRecord, threshold: string): string {
  const failing = review.tests.filter((t) => !t.passed).map((t) => t.command);
  const counts = ['blocker', 'major', 'minor', 'nit'].map((s) => `${review.findings.filter((f) => f.severity === s).length} ${s}`).join(', ');
  return `Last review: ${counts} (threshold ${threshold})${failing.length ? `; failing tests: ${failing.join(', ')}` : ''}.`;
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
  private readonly metrics: MetricsStore;
  /** M4: PR, Gate 2 and merge. */
  private readonly mergeFlow: MergeWorkflow;

  constructor(private readonly deps: WorkflowDeps) {
    this.now = deps.now ?? (() => new Date());
    this.nonce = deps.nonce ?? (() => randomBytes(6).toString('hex'));
    this.metrics = new MetricsStore(deps.db, this.now);
    this.mergeFlow = new MergeWorkflow(
      deps,
      {
        worktreeFor: (t, d, w) => this.worktreeFor(t, d, w),
        trustedState: (t, w, b, when) => this.trustedState(t, w, b, when),
        gitStep: (fn, step) => this.gitStep(fn, step),
        enqueuePhase: (id, phase) => this.enqueuePhase(id, phase),
        blockTicket: (id, step, event, reason) => this.blockTicket(id, step, event, reason),
        tellOwner: (t, m) => this.tellOwner(t, m),
        ownerKeywords: () => this.ownerKeywords(),
        recordMetrics: (t, title, w, at, completedAt) => this.recordMetrics(t, title, w, at, completedAt),
        ownedDetail: (t) => this.ownedDetail(t),
      },
      this.now,
      this.nonce,
    );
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
      this.storedAnalysis(id) ?? (await this.analyze(id, (base) => analyzePrompt(detail, this.analyzeContext(id, base))));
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
      if (parsed.base) return this.retryWithBase(ticket, payload.nonce);
      if (parsed.unverified) return this.retryUnverified(ticket, payload.nonce);
      return this.retryBlocked(ticket, payload.nonce);
    }
    if (gate.gate === 'merge') return this.mergeFlow.onMergeGateReply(ticket, payload, keywords);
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
          // Range planning is retired for this profile: no range is proposed, so none can be pinned. Refused rather than silently ignored.
          await this.tellOwner(ticket, 'slot= is not supported: no date range is planned at Gate 1. The estimate gate is still open; reply APPROVE without slot=.');
          return;
        }
        return this.approveEstimate(ticket, payload.nonce, payload.reply.receivedAt, gate.sentAt);
      case 'reject':
        return this.rejectEstimate(ticket, payload.nonce, parsed.reason);
      case 'answers':
        return this.answerQuestions(ticket, payload.nonce, parsed.text);
      default:
        await this.tellOwner(ticket, `"${parsed.kind}" is not accepted at the estimate gate.`);
    }
  }

  /**
   * APPROVE: ticket → Active, Original Estimate and Start Date (the approval
   * time) written; no Finish Date (written at completion) and no range.
   * The approval time is the reply's receipt time, so a replay writes the same values when that
   * time is in range; the out-of-range fallback (now) can differ on a replay (rare, accepted).
   */
  private async approveEstimate(ticket: TicketRow, nonce: string, repliedAt: string, gateSentAt: string): Promise<void> {
    const { store, writer, config, logger } = this.deps;
    if (ticket.state !== 'AWAITING_ESTIMATE') return;
    const detail = await this.ownedDetail(ticket);
    if (!detail) return;
    const analysis = analysisSchema.parse(ticket.analysis);
    const startDate = this.approvalTime(ticket.id, repliedAt, gateSentAt);
    const id = Number(ticket.id);
    // Writes first, state last: a replay after a crash repeats the same writes, never skips them.
    // Live: the attempt is recorded before anything is sent, so a crash before trackerMode is saved still leaves a trace.
    if (!config.sandbox) store.markLiveWrites(ticket.id);
    await writer.setState(id, statesFor(config.workItems, detail.type).active, fieldsFor(config.workItems, detail.type, 'active', { '{approvalDate}': startDate }));
    await writer.writeEstimate(id, analysis.estimateHours, startDate);
    transaction(this.deps.db, () => {
      // The Start Date is kept with the reply: Gate 2 measures the hours to log from it.
      mustHold(store.consumeGate(nonce, { kind: 'approve', startDate }), 'APPROVE');
      // A range proposed before range planning was retired is dropped, not reserved.
      store.release(ticket.id);
      mustHold(store.setState(ticket.id, 'IMPLEMENTING', 'AWAITING_ESTIMATE'), 'APPROVE');
      store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, trackerMode: config.sandbox ? 'sandbox' : 'live' });
      this.enqueuePhase(ticket.id, 'implement');
    });
    logger.info('ticket.approved', { ticketId: ticket.id, hours: analysis.estimateHours, startDate, sandbox: config.sandbox });
  }

  /**
   * The Start Date written at APPROVE: the reply's receipt time when it lies
   * between the gate's opening and now (a mail header can be wrong or
   * forged); otherwise now, with a warning. Only an in-range receipt time
   * makes a replay write the same value; the fallback (now) can differ on a
   * replay (rare, accepted).
   */
  private approvalTime(ticketId: string, repliedAt: string, gateSentAt: string): string {
    const now = this.now();
    const replied = Date.parse(repliedAt);
    const opened = Date.parse(gateSentAt);
    if (Number.isFinite(replied) && (!Number.isFinite(opened) || replied >= opened) && replied <= now.getTime()) return new Date(replied).toISOString();
    this.deps.logger.warn('gate.reply-time-out-of-range', { ticketId, repliedAt: excerpt(String(repliedAt), 40), gateSentAt, now: now.toISOString() });
    return now.toISOString();
  }

  private async rejectEstimate(ticket: TicketRow, nonce: string, reason: string): Promise<void> {
    const { store, logger } = this.deps;
    if (ticket.state !== 'AWAITING_ESTIMATE') return;
    transaction(this.deps.db, () => {
      mustHold(store.consumeGate(nonce, { kind: 'reject', reason }), 'REJECT');
      store.release(ticket.id);
      mustHold(store.setState(ticket.id, 'REJECTED', 'AWAITING_ESTIMATE'), 'REJECT');
    });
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
    // The questions the answered gate asked, numbered as its email showed them: kept on the gate, so a replay sees them too.
    const asked = store.gateQuestions(nonce);
    const analysis =
      this.storedAnalysis(ticket.id) ??
      (await this.analyze(
        ticket.id,
        (base) =>
          fresh.sessionId
            ? reanalyzePrompt(answers, config.language.work, asked)
            : analyzeWithAnswersPrompt(detail, this.analyzeContext(ticket.id, base), answers, asked),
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
    if (payload.phase === 'pr' || payload.phase === 'merge') {
      const ch = this.deps.codeHost;
      if (!ch) {
        logger.warn('workflow.phase-unavailable', { ticketId: ticket.id, phase: payload.phase });
        return;
      }
      if (payload.phase === 'merge') return this.mergeFlow.merge(ticket, work, ch);
      const owned = await this.ownedDetail(ticket);
      if (!owned) return;
      return this.mergeFlow.openPullRequest(ticket, owned, work, ch);
    }
    // The owner check runs before each phase.
    const detail = await this.ownedDetail(ticket);
    if (!detail) return;
    if (payload.phase === 'implement') return this.implement(ticket, detail, work);
    if (payload.phase === 'review') return this.review(ticket, detail, work, payload);
    if (payload.phase === 'smoke') return this.smoke(ticket, detail, work, payload);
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
        name = branchName(config.codeHost.git.branchPattern, ticket.id, detail.title, config.codeHost.git.slugSeparator);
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
   * killed blocks at once (orphan). No new commit (unless `mustMoveFrom` is
   * null), uncommitted changes or untracked files fail the attempt like any
   * run failure.
   */
  /**
   * Before any run of model-written code (a shell phase, or the smoke phase's
   * app): the shell's isolation stops accidents, not a hostile model (design:
   * Shell runs), so until model runs execute as a separate OS user (open item
   * 28) these run only in sandbox mode, or in live mode while the owner's
   * time-boxed exception (`agent.unisolatedShell`) is active when the run
   * starts (returned, for the run's log); the guard hook must be working; and
   * a RETRY of an isolation-type block re-syncs the clone first.
   */
  private async codeRunGate(ticket: TicketRow, work: WorkDeps, what: string): Promise<{ unisolatedShellUntil?: string }> {
    const { config, store, logger } = this.deps;
    let unisolatedShellUntil: string | undefined;
    if (!config.sandbox) {
      // The owner's time-boxed exception (agent.unisolatedShell), checked when the run starts.
      const exception = unisolatedShellState(config, this.now());
      if (exception.status === 'absent') throw new PhaseError(SHELL_NEEDS_SANDBOX, 'shell-isolation', { blockNow: true });
      if (exception.status === 'expired') {
        throw new PhaseError(`${SHELL_NEEDS_SANDBOX} ${unisolatedShellExpired(exception.until)}`, 'shell-isolation', { blockNow: true });
      }
      unisolatedShellUntil = exception.until;
    }
    try {
      await work.checkGuard();
    } catch (err) {
      throw new PhaseError(`The guard hook is not working, so no ${what} starts: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'guard', { blockNow: true });
    }
    if (store.get(ticket.id)!.work.resync) {
      await this.syncClone();
      store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, resync: undefined });
      logger.info('clone.resynced-after-retry', { ticketId: ticket.id });
    }
    if (unisolatedShellUntil) logger.warn('security.unisolated-shell-in-use', { ticketId: ticket.id, what, until: unisolatedShellUntil });
    return unisolatedShellUntil ? { unisolatedShellUntil } : {};
  }

  private async shellRun(
    ticket: TicketRow,
    phase: 'implement' | 'fix',
    work: WorkDeps,
    at: { dir: string; branch: string; baseCommit: string },
    prompt: string,
    mustMoveFrom: string | null,
  ): Promise<{ head: string; removed: string[]; deployNote: string | undefined }> {
    const { config, store, logger } = this.deps;
    const exception = await this.codeRunGate(ticket, work, 'shell run');
    const trusted = await this.trustedState(ticket, work, at.branch, `before the ${phase} run`);
    const req = shellRequest(prompt, {
      cwd: at.dir,
      branch: at.branch,
      maxTurns: config.workflow.maxTurns.implement,
      timeoutMs: config.agent.implementTimeoutMinutes * MINUTE_MS,
      model: config.agent.model,
    });
    const run = await this.runRecorded(ticket.id, phase, req, workResultSchema, { branch: at.branch, ...exception });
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
    // Untrusted model text on its way to the code host. Each run reports the note for the whole branch, so a run that reports none clears the previous one.
    return { head: verdict.head, removed, deployNote: deployNoteText(run.data?.deployNote) };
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
  private async checkedTests(ticket: TicketRow, work: WorkDeps, at: { dir: string; branch: string; baseCommit: string }, head: string): Promise<{ tests: TestRun[]; removed: string[] }> {
    const trusted = await this.trustedState(ticket, work, at.branch, 'before the test commands');
    let tests: TestRun[];
    try {
      tests = await work.runTests(at.dir, at.baseCommit);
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
      const { head: implementedHead, removed, deployNote } = await this.shellRun(ticket, 'implement', work, at, prompt, at.baseCommit);
      // A new HEAD: an unverified acceptance test result of the old one can no longer be accepted.
      state = { ...store.get(ticket.id)!.work, implementedHead, removedUntracked: removed, deployNote, smokeUnverified: undefined };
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
    // Reused for a replay on the same HEAD, but not after a fix that left HEAD
    // unchanged (fixedHead is cleared by every new review): the tests run again.
    let review = state.review?.head === head && state.fixedHead !== head ? state.review : undefined;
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
      state = { ...state, review, fixFrom: undefined, fixedHead: undefined, fixSource: undefined, smokeFixCycle: undefined, ownerChange: undefined };
      store.saveWork(ticket.id, state);
      logger.info('review.finished', { ticketId: ticket.id, head, findings: findings.length, testsPassed: tests.every((t) => t.passed), clean: review.clean });
    }
    if (review.clean) return this.reviewClean(ticket, at, review);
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
   * A clean review moves the ticket to SMOKE_TESTING and enqueues the smoke
   * phase in the same transaction. No notice: the review reaches the owner in
   * Gate 2, so a ticket looping through smoke failures does not mail the
   * owner after every clean review.
   */
  private async reviewClean(ticket: TicketRow, at: { branch: string }, review: ReviewRecord): Promise<void> {
    const { store, logger } = this.deps;
    // A replay after another path moved the ticket (blocked, reassigned) must not move it again.
    const current = store.get(ticket.id)?.state;
    if (current !== 'REVIEWING') {
      logger.debug('workflow.skip', { ticketId: ticket.id, state: current, event: 'review-clean' });
      return;
    }
    transaction(this.deps.db, () => {
      mustHold(store.setState(ticket.id, 'SMOKE_TESTING', 'REVIEWING'), 'Review');
      this.enqueuePhase(ticket.id, 'smoke');
    });
    logger.info('ticket.review-clean', { ticketId: ticket.id, branch: at.branch, head: review.head });
  }

  /**
   * FIXING: the model fixes the review's findings and failing tests, and
   * commits; then REVIEWING again. A review fix with no blocking finding (only
   * failing tests) may leave no commit: the tests may have failed for a cause
   * outside the code, so the ticket goes back to REVIEWING and the review
   * re-runs them on the same HEAD (see `review`); review rounds still count.
   */
  private async fix(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps): Promise<void> {
    const { store, config, logger } = this.deps;
    const at = await this.worktreeFor(ticket, detail, work);
    let state: WorkState = store.get(ticket.id)!.work;
    const review = state.review;
    if (!review) throw new PhaseError('No stored review to fix.', 'fix');
    const smoke = state.fixSource === 'smoke' ? state.smoke : undefined;
    if (state.fixSource === 'smoke' && !smoke) throw new PhaseError('No stored acceptance test result to fix.', 'fix');
    const owner = state.fixSource === 'owner' ? state.ownerChange : undefined;
    if (state.fixSource === 'owner' && !owner) throw new PhaseError('No stored change request to apply.', 'fix');
    if (smoke && !state.fixedHead && storedVerdict(smoke) === 'unverified') return this.unverifiedBackToSmoke(ticket, smoke);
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
      const findings = review.findings.filter((f) => isBlocking(f, threshold));
      // Only failing tests to fix: a run that changes nothing is accepted (an environmental failure).
      const mayStay = !smoke && !owner && findings.length === 0;
      const prompt = fixPrompt({
        ...this.workContext(ticket, detail, at.branch, at.baseCommit, []),
        round: ticket.reviewRounds,
        findings,
        failingTests: review.tests.filter((t) => !t.passed),
        fixCommits,
        ...(owner ? { owner } : {}),
        ...(smoke
          ? {
              smoke: {
                cycle: state.smokeFixCycle ?? store.get(ticket.id)!.fixCycles,
                failedCriteria: smoke.criteria.filter((c) => c.status === 'fail').map((c) => ({ id: c.id, text: c.text, evidence: c.evidence })),
                blockingIssues: smoke.issues.filter((i) => i.blocking).map((i) => i.summary),
              },
            }
          : {}),
      });
      const { head: fixedHead, removed, deployNote } = await this.shellRun(ticket, 'fix', work, at, prompt, mayStay ? null : fixFrom);
      if (fixedHead === fixFrom) logger.info('fix.no-change', { ticketId: ticket.id, round: ticket.reviewRounds });
      state = { ...store.get(ticket.id)!.work, fixedHead, removedUntracked: removed, deployNote, smokeUnverified: undefined };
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

  /**
   * A smoke fix whose stored result reads as unverified under the current rule
   * (a failed record from before it: nothing passed or failed, only blocking
   * issues): there is nothing for a fix to change. Back to SMOKE_TESTING with
   * the smoke phase enqueued, in one transaction; the smoke phase reuses the
   * record on the same HEAD and blocks with step smoke-unverified, so the owner
   * can reply RETRY unverified. The fix cycle counted for it stays counted.
   */
  private unverifiedBackToSmoke(ticket: TicketRow, record: SmokeRecord): void {
    const { store, logger } = this.deps;
    transaction(this.deps.db, () => {
      mustHold(store.setState(ticket.id, 'SMOKE_TESTING', 'FIXING'), 'Fix');
      store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, fixSource: undefined, smokeFixCycle: undefined, fixFrom: undefined, fixedHead: undefined });
      this.enqueuePhase(ticket.id, 'smoke');
    });
    logger.info('fix.smoke-unverified', { ticketId: ticket.id, head: record.head, n: record.n });
  }

  // ------------------------------------------------------------- smoke (M3)

  /**
   * Startup (open item 29): every ticket waiting in SMOKE_TESTING without a
   * pending phase event gets a smoke event: the ones M2 parked there, and any
   * a crash left without one. Returns how many were enqueued.
   */
  resumeSmokeTesting(): number {
    const { store, inbox, logger } = this.deps;
    let n = 0;
    for (const t of store.list()) {
      if (t.state !== 'SMOKE_TESTING' || inbox.hasPendingPhase(t.id)) continue;
      this.enqueuePhase(t.id, 'smoke');
      logger.info('ticket.smoke-resumed', { ticketId: t.id });
      n++;
    }
    return n;
  }

  /**
   * Startup (M4): tickets M3 parked in SMOKE_PASSED move to OPENING_PR and
   * get a pr event; M3 already wrote their Finish Date and metrics, so they
   * are marked `finishDateWritten` and keep their completion time (no second
   * Finish Date at RESOLVED). Tickets waiting in OPENING_PR without a pending
   * event (a build without the code host) get one too. Returns how many.
   */
  resumeParked(): number {
    const { store, inbox, logger } = this.deps;
    let n = 0;
    for (const t of store.list()) {
      if ((t.state !== 'SMOKE_PASSED' && t.state !== 'OPENING_PR') || inbox.hasPendingPhase(t.id)) continue;
      transaction(this.deps.db, () => {
        if (t.state === 'SMOKE_PASSED') {
          mustHold(store.setState(t.id, 'OPENING_PR', 'SMOKE_PASSED'), 'Resume');
          if (t.work.completedAt) store.saveWork(t.id, { ...t.work, finishDateWritten: true });
        }
        this.enqueuePhase(t.id, 'pr');
      });
      logger.info('ticket.pr-resumed', { ticketId: t.id, from: t.state });
      n++;
    }
    return n;
  }

  /**
   * SMOKE_TESTING: the app is started from the worktree, one `claude -p
   * --chrome` run checks the acceptance criteria, the app is stopped, and the
   * orchestrator decides: passed → OPENING_PR (no notice; see smokePassed);
   * failed → FIXING (bounded by maxFixCycles, then BLOCKED smoke-limit). A verdict is
   * stored with its HEAD and reused by a replay; so is an unverified result the
   * owner accepted with `RETRY unverified`, which goes on as a passed one.
   */
  private async smoke(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps, payload: PhasePayload): Promise<void> {
    const { store, config, logger } = this.deps;
    const deps = work.smoke;
    if (!deps) {
      logger.warn('workflow.phase-unavailable', { ticketId: ticket.id, phase: 'smoke' });
      return;
    }
    const at = await this.worktreeFor(ticket, detail, work);
    const head = await this.gitStep(() => work.worktrees.head(at.dir), 'smoke');
    const state = store.get(ticket.id)!.work;
    const review = state.review;
    if (!review || !review.clean || review.head !== head) {
      // Only reviewed code is smoke-tested.
      logger.warn('smoke.not-reviewed', { ticketId: ticket.id, head, reviewed: review?.head ?? null });
      transaction(this.deps.db, () => {
        mustHold(store.setState(ticket.id, 'REVIEWING', 'SMOKE_TESTING'), 'Acceptance test');
        this.enqueuePhase(ticket.id, 'review');
      });
      return;
    }
    let record = state.smoke?.head === head ? state.smoke : undefined;
    if (record) {
      logger.info('smoke.reused', { ticketId: ticket.id, head, n: record.n, verdict: record.verdict, ...(record.acceptedByOwner ? { acceptedByOwner: true } : {}) });
      if (storedVerdict(record) === 'unverified' && !smokeAccepted(record)) {
        // A failed record from before the unverified rule: blocks as a fresh unverified run would.
        logger.info('smoke.reclassified', { ticketId: ticket.id, head, n: record.n, from: record.verdict, to: 'unverified' });
        this.blockUnverified(ticket, record);
      }
    } else record = await this.runSmoke(ticket, detail, work, deps, at, head, review);
    if (smokeAccepted(record)) return this.smokePassed(ticket, record);
    const fresh = store.get(ticket.id)!;
    if (fresh.state !== 'SMOKE_TESTING') return;
    const failed = record.criteria.filter((c) => c.status === 'fail').map((c) => c.id);
    if (fresh.fixCycles >= config.workflow.maxFixCycles) {
      await this.blockTicket(
        ticket.id,
        SMOKE_LIMIT_STEP,
        { kind: PHASE, payload },
        `The acceptance test still fails after ${fresh.fixCycles} fix cycle(s) (workflow.maxFixCycles = ${config.workflow.maxFixCycles}). Failed criteria: ${boundText(failed.join(', ')) || 'none'}; blocking issues: ${boundText(record.issues.filter((i) => i.blocking).map((i) => i.summary).join(' | ')) || 'none'}. Artifacts: ${record.artifactsDir}. Reply RETRY to allow another ${config.workflow.maxFixCycles} cycle(s).`,
      );
      return;
    }
    transaction(this.deps.db, () => {
      mustHold(store.setState(ticket.id, 'FIXING', 'SMOKE_TESTING'), 'Acceptance test');
      store.addFixCycle(ticket.id);
      store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, fixSource: 'smoke', smokeFixCycle: fresh.fixCycles + 1, fixFrom: undefined, fixedHead: undefined });
      this.enqueuePhase(ticket.id, 'fix');
    });
    logger.info('ticket.smoke-failed', { ticketId: ticket.id, cycle: fresh.fixCycles + 1, failed });
  }

  /**
   * One smoke run: the code-run gate, the trusted-state check, app start, the
   * model run, app stop (always), isolation check, then the verdict. Stops,
   * an unverified run and app failures throw PhaseError (a RETRY runs again;
   * an unverified result is kept in `work.smokeUnverified` for `RETRY
   * unverified`); passed and failed verdicts are stored with the HEAD and
   * returned.
   */
  private async runSmoke(
    ticket: TicketRow,
    detail: WorkItemDetail,
    work: WorkDeps,
    deps: SmokeDeps,
    at: { dir: string; branch: string; baseCommit: string },
    head: string,
    review: ReviewRecord,
  ): Promise<SmokeRecord> {
    const { store, logger } = this.deps;
    // The setup and start commands run model-written code: gated like a shell run.
    await this.codeRunGate(ticket, work, 'app start');
    const n = (store.get(ticket.id)!.work.smokeRuns ?? 0) + 1;
    // A new run: an older unverified result is no longer the one the owner would accept.
    store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, smokeRuns: n, smokeUnverified: undefined });
    const dir = path.join(deps.artifactsRoot, safeId(ticket.id), `smoke-${n}`);
    // Wall clock (file mtimes are), floored to the second for file systems that store whole seconds.
    const startedAtMs = Math.floor(Date.now() / 1000) * 1000;
    const trusted = await this.trustedState(ticket, work, at.branch, 'before the app starts');
    logger.info('smoke.started', { ticketId: ticket.id, head, n });
    const session = await this.startApp(ticket, work, deps, at, head, n, dir, trusted);
    const outcome = await this.runModelWithApp(ticket, detail, work, deps, session, at, head, n, review);
    await this.stopAndVerify(ticket, work, deps, session, at, head, n, dir, trusted, outcome);
    return this.recordFromRun(ticket, detail, outcome, head, n, dir, startedAtMs);
  }

  /** Writes a run's artifacts; a failure is logged, never fatal. */
  private writeArtifacts(ticketId: string, dir: string, result: unknown, outputs: AppOutput[], shots: CopiedScreenshots | null): void {
    try {
      writeSmokeArtifacts(dir, { result, outputs, screenshots: shots });
    } catch (err) {
      this.deps.logger.warn('smoke.artifacts-failed', { ticketId, ...errorFields(err) });
    }
  }

  /**
   * Starts the app, recording each pid in `work.app` as soon as it exists. A
   * failed start (already stopped by the runner) is checked like a finished
   * run, unless nothing ran (a busy port), and becomes PhaseError(step).
   */
  private async startApp(
    ticket: TicketRow,
    work: WorkDeps,
    deps: SmokeDeps,
    at: { dir: string; branch: string },
    head: string,
    n: number,
    dir: string,
    trusted: WorkSnapshot,
  ): Promise<AppSession> {
    const { store, logger } = this.deps;
    const { remaining: leftovers, gone } = await this.stopOwnLeftovers(ticket.id, deps);
    if (leftovers.length) logger.warn('app.leftover-suspected', { ticketId: ticket.id, processes: leftovers });
    try {
      return await deps.app.start(at.dir, {
        env: deps.env,
        ...(deps.signal ? { signal: deps.signal } : {}),
        onSpawn: ({ program, ...proc }) => {
          const w = store.get(ticket.id)!.work;
          store.saveWork(ticket.id, { ...w, app: [...(w.app ?? []), proc] });
          if (deps.leftovers) void this.recordStartTime(ticket.id, proc, program, deps.leftovers);
        },
      });
    } catch (err) {
      const startError = err instanceof AppStartError ? err : null;
      const raw = err instanceof Error ? err.message : String(err);
      this.writeArtifacts(ticket.id, dir, { head, n, error: excerpt(raw, APP_OUTPUT_EXCERPT_CHARS) }, startError?.output ?? [], null);
      // Stopped and verified by the runner (anything but app-orphan; a busy port started nothing): forget the pids first.
      if (startError?.step !== 'app-orphan' && startError?.step !== 'app-port-busy') this.clearAppProcesses(ticket.id);
      // The setup or start ran model-written code: the clone is checked even when it failed.
      if (startError?.step !== 'app-port-busy') await this.afterApp(ticket, work, at, head, trusted, () => deps.signal?.aborted === true);
      if (deps.signal?.aborted) throw new PhaseError('The app start was aborted (shutdown).', 'smoke');
      if (!startError) throw new PhaseError(`Could not start the app: ${excerpt(raw)}`, 'app-start');
      let message = startError.message;
      if (startError.step === 'app-port-busy' && leftovers.length) {
        message += ` The agent's own app processes from an interrupted run may still be running (${leftovers.map((p) => `${p.name} pid ${p.pid}`).join(', ')}): end them, then reply RETRY.`;
      } else if (startError.step === 'app-port-busy' && gone.length) {
        message += ` The agent's app from an interrupted run (${gone.map((p) => `${p.name} pid ${p.pid}`).join(', ')}) has exited, but a process it started may still hold the port: end it, then reply RETRY.`;
      }
      throw new PhaseError(excerpt(message, APP_OUTPUT_EXCERPT_CHARS), startError.step, { blockNow: startError.step === 'app-orphan' });
    }
  }

  /** The smoke model run against the running app, then which app processes exited meanwhile. Never throws: an error is returned. */
  private async runModelWithApp(
    ticket: TicketRow,
    detail: WorkItemDetail,
    work: WorkDeps,
    deps: SmokeDeps,
    session: AppSession,
    at: { dir: string; branch: string; baseCommit: string },
    head: string,
    n: number,
    review: ReviewRecord,
  ): Promise<SmokeRunOutcome> {
    const { config, logger } = this.deps;
    let run: RecordedRun<SmokeResult> | null = null;
    let runError: unknown = null;
    let exited: SmokeRunOutcome['exited'] = [];
    try {
      const commits = await this.gitStep(() => work.worktrees.log(at.dir, at.baseCommit), 'smoke');
      const prompt = smokePrompt({ item: detail, analysis: analysisSchema.parse(ticket.analysis), review, commits, baseUrl: config.app.smoke.baseUrl, workLanguage: config.language.work });
      const req = smokeRequest(prompt, {
        cwd: at.dir,
        branch: at.branch,
        baseUrl: config.app.smoke.baseUrl,
        maxTurns: config.workflow.maxTurns.smoke,
        timeoutMs: config.agent.smokeTimeoutMinutes * MINUTE_MS,
        model: config.agent.model,
      });
      run = await this.runRecorded(ticket.id, 'smoke', req, smokeResultSchema, { branch: at.branch, head, n });
      exited = session.exited();
      for (const e of exited) logger.error('app.exited', { ticketId: ticket.id, name: e.name, code: e.code });
    } catch (err) {
      runError = err;
    }
    return { run, runError, exited, outputs: [], aborted: deps.signal?.aborted === true || run?.result.aborted === true };
  }

  /**
   * Stops the app (always) and checks what it and the model run left: a stop
   * that cannot be verified blocks at once (app-orphan, pids kept); a changed
   * clone blocks (isolation); then the run's own errors are raised.
   */
  private async stopAndVerify(
    ticket: TicketRow,
    work: WorkDeps,
    deps: SmokeDeps,
    session: AppSession,
    at: { dir: string; branch: string },
    head: string,
    n: number,
    dir: string,
    trusted: WorkSnapshot,
    outcome: SmokeRunOutcome,
  ): Promise<void> {
    const report = await session.stop();
    outcome.outputs = session.output();
    // Read again after the stop (up to ~11 s): a shutdown during it must take the aborted path below.
    outcome.aborted = outcome.aborted || deps.signal?.aborted === true;
    const { run, runError } = outcome;
    let aborted = outcome.aborted;
    if (!report.ok) {
      this.writeArtifacts(ticket.id, dir, { head, n, error: 'the app could not be stopped', report }, outcome.outputs, null);
      const msg = `The app could not be stopped after the acceptance test (${describeStop(report)}). Model-written code may still be running: end those processes, then reply RETRY.`;
      throw await this.blockingError(ticket, 'smoke', aborted, 'app-orphan', msg);
    }
    this.clearAppProcesses(ticket.id);
    await this.afterApp(ticket, work, at, head, trusted, () => aborted || deps.signal?.aborted === true);
    // And after the clone checks.
    aborted = aborted || deps.signal?.aborted === true;
    if (runError) throw runError;
    if (run!.result.killFailed) {
      throw await this.blockingError(ticket, 'smoke', aborted, ORPHAN_STEP, 'The acceptance test\'s model process could not be killed and may still be driving the browser. Make sure no model process of this ticket is still running, then reply RETRY.');
    }
    if (aborted) throw new PhaseError(run!.error ?? 'acceptance test run was aborted', 'smoke');
    if (run!.error !== null) {
      this.writeArtifacts(ticket.id, dir, { head, n, error: run!.error }, outcome.outputs, null);
      throw new PhaseError(run!.error, 'smoke');
    }
  }

  /**
   * The verdict of a finished run: its model text bounded (boundResult),
   * screenshots copied (only this run's), artifacts written; stopped and
   * unverified runs block at once (an unverified one stored first in
   * `work.smokeUnverified`, for `RETRY unverified`); passed and failed become
   * the stored record.
   */
  private recordFromRun(ticket: TicketRow, detail: WorkItemDetail, outcome: SmokeRunOutcome, head: string, n: number, dir: string, startedAtMs: number): SmokeRecord {
    const { store, config, logger } = this.deps;
    const { exited, outputs } = outcome;
    // The verdict reads the whole result: bounding caps the lists, and a failed criterion past the cap must still fail.
    const verdict = smokeVerdict(outcome.run!.data!, exited.length);
    const data = boundResult(outcome.run!.data!);
    if (data.passed !== (verdict === 'passed')) logger.warn('smoke.verdict-mismatch', { ticketId: ticket.id, model: data.passed, verdict });
    const shots = copyScreenshots(data.screenshots, config.app.smoke.screenshotDirs, dir, startedAtMs);
    for (const c of shots.copied) logger.info('smoke.screenshot-copied', { ticketId: ticket.id, file: c.file });
    for (const k of shots.skipped) logger.warn('smoke.screenshot-skipped', { ticketId: ticket.id, reason: k.reason });
    const crashed = exited.map((e) => ({
      summary: `${CRASH_ISSUE_PREFIX}${e.name}" exited (code ${e.code}) during the acceptance test: ${excerpt(outputs.find((o) => o.kind === 'start' && o.name === e.name)?.tail ?? '', CRASH_OUTPUT_CHARS)}`,
      blocking: true,
      criterionId: null,
    }));
    const counts = { pass: 0, fail: 0, notVerified: 0 };
    for (const c of data.criteria) {
      if (c.status === 'pass') counts.pass++;
      else if (c.status === 'fail') counts.fail++;
      else counts.notVerified++;
    }
    this.writeArtifacts(ticket.id, dir, { head, n, verdict, result: data, appExited: exited }, outputs, shots);
    logger.info('smoke.finished', { ticketId: ticket.id, head, n, verdict, ...counts, stopped: data.stopped, screenshots: shots.copied.length });
    if (verdict === 'stopped') {
      const stop = SMOKE_STOP_STEPS[data.stopped!];
      throw new PhaseError(stop.message(config.app.smoke.baseUrl), stop.step, { blockNow: true });
    }
    const ac = acceptanceCriteria(detail);
    const record: SmokeRecord = {
      head,
      n,
      verdict,
      criteria: data.criteria,
      issues: [...data.issues, ...crashed],
      crashedProcesses: exited.length,
      screenshots: shots.copied.map((c) => ({ file: c.file, criterionId: c.criterionId, caption: c.caption })),
      screenshotsSkipped: shots.skipped.length,
      derived: !ac.ticket && !ac.parent,
      artifactsDir: dir,
    };
    if (verdict === 'unverified') this.blockUnverified(ticket, record);
    store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, smoke: record, smokeUnverified: undefined });
    return record;
  }

  /**
   * An unverified result blocks at once with step smoke-unverified. It is kept
   * in `work.smokeUnverified` (never as the ticket's record; a stored record
   * being reclassified is moved, not copied) so the owner can accept it with
   * RETRY unverified, without a new run.
   */
  private blockUnverified(ticket: TicketRow, record: SmokeRecord): never {
    const { store } = this.deps;
    const work = store.get(ticket.id)!.work;
    const moved = work.smoke?.head === record.head && work.smoke.n === record.n;
    store.saveWork(ticket.id, { ...work, ...(moved ? { smoke: undefined } : {}), smokeUnverified: { ...record, verdict: 'unverified' } });
    const why = record.criteria.map((c) => `${c.id}: ${c.evidence}`).join(' | ');
    const issues = record.issues.filter((i) => i.blocking).map((i) => i.summary).join(' | ');
    throw new PhaseError(
      excerpt(
        `The acceptance test could not verify any criterion (${why || 'no criteria returned'})${issues ? `; it reported: ${issues}` : ''}. Prepare what is missing (e.g. data in the development database), then reply RETRY; or, when a browser cannot verify these criteria, check them by hand and reply RETRY ${RETRY_UNVERIFIED_WORD}.`,
        APP_OUTPUT_EXCERPT_CHARS,
      ),
      SMOKE_UNVERIFIED_STEP,
      { blockNow: true },
    );
  }

  /**
   * Issue #1: the app processes an interrupted run recorded are stopped when
   * proven to be the agent's own (stopProvenLeftovers), and forgotten. The
   * rest stay recorded until a verified stop: those still running (suspected)
   * and those found gone (a child of theirs may still hold a port, and the
   * port check is retried), both returned for the block reason.
   */
  private async stopOwnLeftovers(ticketId: string, deps: SmokeDeps): Promise<{ remaining: RecordedProcess[]; gone: RecordedProcess[] }> {
    const { store, logger } = this.deps;
    const recorded = store.get(ticketId)!.work.app ?? [];
    if (!recorded.length || !deps.leftovers) return { remaining: recorded, gone: [] };
    const outcome = await stopProvenLeftovers(recorded, deps.leftovers, logger, { context: { ticketId }, ...(deps.signal ? { signal: deps.signal } : {}) });
    if (outcome.stopped.length) {
      const kept = recorded.filter((p) => !outcome.stopped.some((s) => s.pid === p.pid && s.name === p.name));
      const w = store.get(ticketId)!.work;
      store.saveWork(ticketId, { ...w, app: kept.length ? kept : undefined });
    }
    return { remaining: outcome.remaining, gone: outcome.gone };
  }

  /** Records the OS start time of a just-spawned app process (best effort), so a leftover can later be proven ours. */
  private async recordStartTime(ticketId: string, proc: { name: string; pid: number }, program: string | undefined, leftovers: LeftoverDeps): Promise<void> {
    const { store, logger } = this.deps;
    try {
      const seen = await leftovers.inspect(proc.pid);
      if (seen.status !== 'running' || !seen.info.startedAt) return;
      // The pid may already belong to another process (ours exited at once): never record that one's start time.
      if (!plausibleSpawn(seen.info, program, leftovers.platform)) {
        logger.warn('app.start-time-implausible', { ticketId, pid: proc.pid, name: proc.name });
        return;
      }
      const startedAt = seen.info.startedAt;
      const w = store.get(ticketId)!.work;
      // Already stopped and forgotten: nothing to add.
      if (!w.app?.some((p) => p.pid === proc.pid && p.name === proc.name)) return;
      store.saveWork(ticketId, { ...w, app: w.app.map((p) => (p.pid === proc.pid && p.name === proc.name ? { ...p, startedAt } : p)) });
    } catch (err) {
      logger.warn('app.start-time-unrecorded', { ticketId, pid: proc.pid, ...errorFields(err) });
    }
  }

  /** Forgets the app's recorded processes after a verified stop. */
  private clearAppProcesses(ticketId: string): void {
    const { store } = this.deps;
    const w = store.get(ticketId)!.work;
    if (w.app) store.saveWork(ticketId, { ...w, app: undefined });
  }

  /**
   * After the app ran (model-written code): the clone must still match its
   * trusted state and the ticket branch its tested HEAD, else the ticket is
   * blocked at once (isolation). Untracked files are then removed.
   */
  private async afterApp(ticket: TicketRow, work: WorkDeps, at: { dir: string; branch: string }, head: string, trusted: Awaited<ReturnType<Worktrees['snapshot']>>, isAborted: () => boolean): Promise<void> {
    let problems: string[];
    try {
      ({ problems } = await work.worktrees.isolation(trusted, at.branch));
      if ((await work.worktrees.head(at.dir)) !== head) problems.push(`the ticket branch ${at.branch} moved`);
    } catch (err) {
      throw new PhaseError(`Could not read the clone's state after the app ran: ${excerpt(err instanceof Error ? err.message : String(err))}`, 'smoke');
    }
    if (problems.length) {
      this.deps.logger.error('worktree.isolation-violated', { ticketId: ticket.id, when: 'after the app ran', problems });
      // Read when blocking: a shutdown may have come during the git reads.
      throw await this.blockingError(ticket, 'smoke', isAborted(), ISOLATION_STEP, `The app changed things outside the worktree: ${problems.join('; ')}. ${INSPECT_CLONE}`);
    }
    await this.removeUntracked(ticket, work, at.dir, 'the app', 'smoke');
  }

  /**
   * A passed smoke (M4): SMOKE_TESTING → OPENING_PR, with the pr phase
   * enqueued in the same transaction. Nothing is written or sent here: the
   * smoke result reaches the owner in Gate 2 (M3's separate "Smoke passed"
   * notice is gone), and the Finish Date and the metrics are recorded at the
   * RESOLVED point.
   */
  private async smokePassed(ticket: TicketRow, record: SmokeRecord): Promise<void> {
    const { store, logger } = this.deps;
    const fresh = store.get(ticket.id)!;
    if (fresh.state !== 'SMOKE_TESTING') {
      logger.debug('workflow.skip', { ticketId: ticket.id, state: fresh.state, event: 'smoke-passed' });
      return;
    }
    transaction(this.deps.db, () => {
      mustHold(store.setState(ticket.id, 'OPENING_PR', 'SMOKE_TESTING'), 'Acceptance test');
      this.enqueuePhase(ticket.id, 'pr');
    });
    logger.info('ticket.smoke-passed', { ticketId: ticket.id, head: record.head, n: record.n });
  }

  /**
   * Records the ticket's metrics at completion: lines of code from the diff
   * against its base (split by `stack.testPathPatterns`) and the phase
   * durations derived from its runs and gates. Never throws: a failure is
   * logged and the workflow goes on; a diff that cannot be read leaves the
   * line counts null.
   */
  private async recordMetrics(ticket: TicketRow, title: string, work: WorkDeps, at: { dir: string; baseCommit: string } | null, completedAt: string): Promise<void> {
    const { config, logger } = this.deps;
    try {
      let loc: LocStats | null = null;
      try {
        if (!at) throw new Error('the ticket worktree is not available');
        loc = parseNumstat(await work.worktrees.numstat(at.dir, at.baseCommit), config.stack.testPathPatterns, config.stack.locExcludePatterns);
      } catch (err) {
        logger.warn('metrics.loc-failed', { ticketId: ticket.id, ...errorFields(err) });
      }
      const timings = computeTimings(this.metrics.runs(ticket.id), this.metrics.gates(ticket.id), completedAt);
      const estimate = analysisSchema.safeParse(ticket.analysis);
      this.metrics.upsert({ ticketId: ticket.id, title: snapshotTitle(title), estimateHours: estimate.success ? estimate.data.estimateHours : null, completedAt, ...timings, loc });
      logger.info('metrics.recorded', { ticketId: ticket.id, ...timings, ...(loc ?? {}) });
    } catch (err) {
      logger.warn('metrics.failed', { ticketId: ticket.id, ...errorFields(err) });
    }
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
  /** Blocks the ticket and sends the block gate; returns whether it was blocked (false: unknown, finished or already blocked). */
  async blockTicket(ticketId: string | null, step: string, event: { kind: string; payload: unknown } | null, reason: string): Promise<boolean> {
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
      return false;
    }
    logger.error('ticket.blocked', { ticketId: ticket.id, step, reason: why });
    this.blockReasons.set(nonce, { step, reason: why });
    await this.sendBlockGate(store.get(ticket.id)!, nonce);
    return true;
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
      ...(this.retryBaseRefusal(ticket) === null ? { retryBase: { baseBranch: config.codeHost.git.baseBranch } } : {}),
      ...(this.retryUnverifiedRefusal(ticket) === null ? { retryUnverified: true } : {}),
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
    // Open item 37: a ticket blocked with sandbox-only code-host progress (at a live startup, or blocked earlier in one of
    // those states and retried live) redoes that progress for real instead of continuing from it.
    const sandboxOnly = !this.deps.config.sandbox && !!ticket.previousState && CARRYOVER_STATES.has(ticket.previousState) && hasSandboxOnlyProgress(ticket);
    if (ticket.failedStep === SANDBOX_CARRYOVER_STEP || sandboxOnly) return this.retrySandboxCarryover(ticket, nonce);
    const branchLost = ticket.work.branchLost === true;
    const event = branchLost
      ? { kind: PHASE, payload: { ticketId: ticket.id, phase: 'implement' } satisfies PhasePayload }
      : (ticket.failedEvent ?? { kind: NEW_ASSIGNMENT, payload: { id: Number(ticket.id), title: ticket.title } });
    // The step it was blocked at, and the one before a `RETRY base` blocked it again (a conflict): both steps' side effects apply.
    const steps = blockSteps(ticket);
    transaction(this.deps.db, () => {
      store.consumeGate(nonce, { kind: 'retry' });
      if (steps.has(REVIEW_LIMIT_STEP)) store.resetReviewRounds(ticket.id);
      if (steps.has(SMOKE_LIMIT_STEP)) store.resetFixCycles(ticket.id);
      const w: WorkState = { ...ticket.work, blockedStepBeforeBaseUpdate: undefined };
      if (steps.has(OWNER_CHANGES_LIMIT_STEP)) {
        // The replayed CHANGES reply is applied even with workflow.maxOwnerChanges = 0; the count starts again.
        store.resetOwnerChanges(ticket.id);
        w.ownerChangeWaived = true;
      }
      // The clone may have been tampered with or left mid-write: synced and checked again before the next shell run.
      if ([...steps].some((s) => RESYNC_STEPS.has(s))) w.resync = true;
      store.saveWork(ticket.id, w);
      store.unblock(ticket.id);
      if (branchLost) {
        // The branch went with the old clone: implement again from the current base, on a new branch.
        store.resetWork(ticket.id);
        // What was pushed stays known: a history that no longer contains it goes to a new remote branch and PR (open item 38).
        // The modes always stay: without trackerMode a live ticket would read as sandbox-only (hasSandboxOnlyProgress).
        const w = ticket.work;
        store.saveWork(ticket.id, {
          hostMode: w.hostMode,
          trackerMode: w.trackerMode,
          liveWrites: w.liveWrites,
          ...(w.pushedHead || w.pr || w.supersededPrs?.length
            ? { pushedHead: w.pushedHead, pr: w.pr, pushBranch: w.pushBranch, branchGeneration: w.branchGeneration, supersededPrs: w.supersededPrs }
            : {}),
        });
        store.setState(ticket.id, 'IMPLEMENTING');
      }
      inbox.recordRetry(`${ticket.id}:${nonce}`, event.kind, event.payload);
    });
    logger.info('ticket.retry', { ticketId: ticket.id, step: ticket.failedStep, state: ticket.previousState });
  }

  /**
   * Why `RETRY base` cannot be applied to this blocked ticket, or null when it
   * can: it needs the work phases, a ticket branch that still exists, and a
   * ticket that was not blocked while merging (the merge may already be done).
   * A sandbox-carryover block, a change request of the owner's that waits to
   * be applied (an owner-changes-limit block, or a block during that fix) and
   * an implementation that never finished take a plain RETRY first.
   */
  private retryBaseRefusal(ticket: TicketRow): string | null {
    if (!this.deps.work) return 'the work phases are not available';
    if (!ticket.branch || !ticket.baseCommit) return 'the ticket has no branch yet';
    if (ticket.work.branchLost) return 'the ticket branch was lost when the clone was re-created';
    if (ticket.previousState === 'MERGING') return 'the ticket was blocked while merging, and the merge may already be done';
    if (!ticket.previousState || TERMINAL_STATES.has(ticket.previousState)) return 'the ticket is not in a work state';
    const sandboxOnly = !this.deps.config.sandbox && CARRYOVER_STATES.has(ticket.previousState) && hasSandboxOnlyProgress(ticket);
    if (ticket.failedStep === SANDBOX_CARRYOVER_STEP || sandboxOnly) return 'its sandbox progress must be redone for real first';
    // Blocked during the fix of an owner's CHANGES (or at its limit): RETRY applies the request; RETRY base would drop it.
    if (blockSteps(ticket).has(OWNER_CHANGES_LIMIT_STEP) || (ticket.work.fixSource === 'owner' && !ticket.work.fixedHead)) {
      return 'a change request is waiting, and RETRY applies it';
    }
    // With no verified implementation, a merge commit would count as the implement run's work: implement first.
    if (!ticket.work.implementedHead) return 'the implementation never finished; reply RETRY first';
    return null;
  }

  /**
   * `RETRY base` (owner decision v0.14): the base branch moved on (e.g. a fix
   * of a broken build landed) and the ticket's branch should have it. The
   * orchestrator, never a model, syncs its clone to the current
   * `<remote>/<baseBranch>` through the trusted sync, checks the clone
   * against its trusted state, and merges that commit into the ticket branch
   * (`--no-ff`, never a rebase or a force-push, so the old HEAD and anything
   * pushed before stay ancestors). Already contained: a plain RETRY. A
   * conflict is aborted and blocks again (base-update-conflict, the paths
   * listed). Merged: the new base is recorded, the ticket branch's ref goes
   * into the trusted state, review and acceptance-test records of the old
   * HEAD are dropped, the review rounds and fix cycles start again, and the
   * ticket goes to REVIEWING with the review enqueued.
   */
  private async retryWithBase(ticket: TicketRow, nonce: string): Promise<void> {
    const { store, config, logger } = this.deps;
    if (ticket.state !== 'BLOCKED') {
      await this.tellOwner(ticket, `The ticket is ${ticket.state}, not blocked, so RETRY ${RETRY_BASE_WORD} was not applied.`);
      return;
    }
    const refusal = this.retryBaseRefusal(ticket);
    if (refusal) {
      await this.tellOwner(ticket, `RETRY ${RETRY_BASE_WORD} was not applied: ${refusal}. The ticket is still blocked; reply RETRY to run the failed step again.`);
      return;
    }
    const work = this.deps.work!;
    const branch = ticket.branch!;
    const oldBase = ticket.baseCommit!;
    const baseName = `${config.codeHost.git.remote}/${config.codeHost.git.baseBranch}`;
    logger.info('base.update-started', { ticketId: ticket.id, branch, oldBase });
    let newBase: string;
    let mergeCommit: string;
    let mergeMs: number | null = null;
    try {
      newBase = (await this.syncClone()).commit;
      // The branch is recorded, so the detail is not read (no title is needed for its name).
      const at = await this.worktreeFor(ticket, (ticket.detail ?? { title: ticket.title }) as WorkItemDetail, work);
      await this.trustedState(ticket, work, branch, 'before the base update');
      if (await this.gitStep(() => work.worktrees.isAncestor(at.dir, newBase, oldBase), BASE_UPDATE_STEP)) {
        logger.info('base.up-to-date', { ticketId: ticket.id, branch, base: newBase });
        return this.retryBlocked(ticket, nonce);
      }
      const head = await this.gitStep(() => work.worktrees.head(at.dir), BASE_UPDATE_STEP);
      if (await this.gitStep(() => work.worktrees.isAncestor(at.dir, newBase, head), BASE_UPDATE_STEP)) {
        // A replay after the merge commit was made (or the owner merged it by hand): only the bookkeeping is left.
        mergeCommit = head;
      } else {
        const started = Date.now();
        const result = await this.gitStep(
          () =>
            work.worktrees.mergeBase(at.dir, branch, newBase, `Merge ${baseName} (${newBase.slice(0, 12)}) into ${branch}`, {
              name: BASE_MERGE_COMMITTER,
              email: config.owner.email,
            }),
          BASE_UPDATE_STEP,
        );
        mergeMs = Date.now() - started;
        if (result.status === 'dirty') {
          logger.warn('base.update-dirty', { ticketId: ticket.id, branch, files: result.files.slice(0, MAX_CONFLICT_PATHS) });
          await this.tellOwner(
            ticket,
            `RETRY ${RETRY_BASE_WORD} was not applied: the worktree ${at.dir} has uncommitted changes to tracked files (${excerpt(result.files.slice(0, MAX_CONFLICT_PATHS).join(', '))}). Nothing was merged; the ticket is still blocked.`,
          );
          return;
        }
        if (result.status === 'conflict') {
          const listed = result.paths.slice(0, MAX_CONFLICT_PATHS);
          const more = result.paths.length - listed.length;
          logger.warn('base.update-conflict', { ticketId: ticket.id, branch, oldBase, newBase, count: result.paths.length, paths: listed });
          return this.reblock(
            ticket,
            nonce,
            BASE_UPDATE_CONFLICT_STEP,
            `Merging ${baseName} (${newBase.slice(0, 12)}) into ${branch} conflicts. The merge was aborted: nothing changed. Merge it by hand in the worktree ${at.dir} and commit, then reply RETRY ${RETRY_BASE_WORD} to record the new base and review the branch again; or reply RETRY to continue on the old base. Conflicted paths (${result.paths.length}): ${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
            CONFLICT_REASON_CHARS,
          );
        }
        if (result.status === 'failed') {
          // Untracked files in the way, a lock, a path too long: the same merge would fail again, so the owner decides.
          logger.warn('base.update-failed', { ticketId: ticket.id, branch, newBase, error: result.error });
          return this.reblock(
            ticket,
            nonce,
            BASE_UPDATE_STEP,
            `Merging ${baseName} (${newBase.slice(0, 12)}) into ${branch} failed, and was aborted: nothing changed. Fix the cause in the worktree ${at.dir}, then reply RETRY ${RETRY_BASE_WORD} again; or reply RETRY to continue on the old base. ${result.error}`,
          );
        }
        mergeCommit = result.head;
      }
    } catch (err) {
      // A check that needs the owner (isolation, a lost branch): blocked again with its own reason; the rest is retried.
      if (err instanceof PhaseError && err.blockNow) return this.reblock(ticket, nonce, err.step, err.message);
      throw err;
    }
    // The orchestrator moved the ticket branch: its new head joins the trusted state, as after a verified run.
    const trust = store.trustedClone();
    if (trust) store.setTrustedClone({ ...trust, refs: { ...trust.refs, [`refs/heads/${branch}`]: mergeCommit } });
    transaction(this.deps.db, () => {
      mustHold(store.consumeGate(nonce, { kind: 'retry', base: true, oldBase, newBase, mergeCommit }), `RETRY ${RETRY_BASE_WORD}`);
      // A Gate 2 still open was for the old HEAD: a new one follows the review and the acceptance test.
      const merge = store.openGateForTicket(ticket.id, 'merge');
      if (merge) store.consumeGate(merge.nonce, { kind: 'superseded' });
      mustHold(store.unblock(ticket.id), `RETRY ${RETRY_BASE_WORD}`);
      mustHold(store.updateBaseCommit(ticket.id, newBase), `RETRY ${RETRY_BASE_WORD}`);
      // A fresh budget, as a RETRY of a limit block gives.
      store.resetReviewRounds(ticket.id);
      store.resetFixCycles(ticket.id);
      const w = store.get(ticket.id)!.work;
      store.saveWork(ticket.id, {
        ...w,
        // Records of the old HEAD: never reused for the merged one.
        review: undefined,
        smoke: undefined,
        smokeUnverified: undefined,
        fixFrom: undefined,
        fixedHead: undefined,
        fixSource: undefined,
        ownerChange: undefined,
        smokeFixCycle: undefined,
        removedUntracked: undefined,
        // Back to work: completed again at the next merge, with a new Finish Date (as after CHANGES).
        completedAt: undefined,
        finishDateWritten: undefined,
        blockedStepBeforeBaseUpdate: undefined,
        ...([...blockSteps(ticket)].some((s) => RESYNC_STEPS.has(s)) ? { resync: true } : {}),
      });
      store.setState(ticket.id, 'REVIEWING');
      this.enqueuePhase(ticket.id, 'review');
    });
    logger.info('base.updated', { ticketId: ticket.id, branch, oldBase, newBase, mergeCommit, mergeMs, state: 'REVIEWING', blockedStep: ticket.failedStep });
  }

  /**
   * Why `RETRY unverified` cannot be applied to this blocked ticket, or null
   * when it can: it needs a `smoke-unverified` block of the acceptance test,
   * a stored unverified result, and that result's HEAD must be the ticket
   * branch's HEAD in the trusted clone state (what the next phases push).
   */
  private retryUnverifiedRefusal(ticket: TicketRow): string | null {
    if (ticket.failedStep !== SMOKE_UNVERIFIED_STEP) return `the ticket is blocked at ${ticket.failedStep ?? 'an unknown step'}, not at ${SMOKE_UNVERIFIED_STEP}`;
    if (ticket.previousState !== 'SMOKE_TESTING') return 'the ticket was not blocked in the acceptance test';
    const stored = ticket.work.smokeUnverified;
    if (!stored || stored.verdict !== 'unverified') return 'no unverified acceptance test result is stored for this ticket';
    const branchHead = ticket.branch ? this.deps.store.trustedClone()?.refs[`refs/heads/${ticket.branch}`] : undefined;
    if (!branchHead) return 'the ticket branch has no trusted HEAD';
    if (stored.head !== branchHead) return `the stored result tested ${stored.head.slice(0, 12)}, but the ticket branch is now at ${branchHead.slice(0, 12)}`;
    return null;
  }

  /**
   * `RETRY unverified` (owner decision v0.16): the acceptance test verified
   * no criterion (a backend-only ticket a browser cannot check) and the owner
   * checks the criteria by hand. The stored unverified result becomes the
   * ticket's smoke record (`acceptedByOwner`), the block gate is consumed and
   * the acceptance test phase is enqueued again: it reuses the record on the
   * same HEAD (`smoke.reused`) and goes on as after a passed run (OPENING_PR,
   * the PR, Gate 2). The merge still needs APPROVE at Gate 2.
   */
  private async retryUnverified(ticket: TicketRow, nonce: string): Promise<void> {
    const { store, inbox, logger } = this.deps;
    const what = `RETRY ${RETRY_UNVERIFIED_WORD}`;
    if (ticket.state !== 'BLOCKED') {
      await this.tellOwner(ticket, `The ticket is ${ticket.state}, not blocked, so ${what} was not applied.`);
      return;
    }
    const refusal = this.retryUnverifiedRefusal(ticket);
    if (refusal) {
      await this.tellOwner(ticket, `${what} was not applied: ${refusal}. The ticket is still blocked; reply RETRY to run the failed step again.`);
      return;
    }
    const record: SmokeRecord = { ...ticket.work.smokeUnverified!, verdict: 'unverified', acceptedByOwner: true };
    const event = { kind: PHASE, payload: { ticketId: ticket.id, phase: 'smoke' } satisfies PhasePayload };
    transaction(this.deps.db, () => {
      mustHold(store.consumeGate(nonce, { kind: 'retry', unverified: true, head: record.head, n: record.n }), what);
      mustHold(store.unblock(ticket.id), what);
      store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, smoke: record, smokeUnverified: undefined, blockedStepBeforeBaseUpdate: undefined });
      inbox.recordRetry(`${ticket.id}:${nonce}`, event.kind, event.payload);
    });
    logger.info('smoke.unverified-accepted', { ticketId: ticket.id, head: record.head, n: record.n });
  }

  /**
   * A blocked ticket blocked again by its own `RETRY base` (a conflict, or a
   * check that needs the owner): the reply's gate is consumed and a new block
   * gate opens with the new step and reason. The state it was blocked in and
   * the event a plain RETRY replays stay as they were.
   */
  private async reblock(ticket: TicketRow, nonce: string, step: string, reason: string, maxChars?: number): Promise<void> {
    const { store, logger } = this.deps;
    const why = excerpt(reason, maxChars);
    const next = this.nonce();
    transaction(this.deps.db, () => {
      mustHold(store.consumeGate(nonce, { kind: 'retry', base: true, blocked: step }), `RETRY ${RETRY_BASE_WORD}`);
      mustHold(store.reblock(ticket.id, step), `RETRY ${RETRY_BASE_WORD}`);
      // The first step stays known: a later plain RETRY still applies its side effects (budget resets, re-sync).
      const w = store.get(ticket.id)!.work;
      if (!w.blockedStepBeforeBaseUpdate && ticket.failedStep) store.saveWork(ticket.id, { ...w, blockedStepBeforeBaseUpdate: ticket.failedStep });
      store.openGate(ticket.id, 'block', next);
    });
    logger.error('ticket.blocked', { ticketId: ticket.id, step, reason: why });
    this.blockReasons.set(next, { step, reason: why });
    await this.sendBlockGate(store.get(ticket.id)!, next);
  }

  /**
   * Startup in live mode (open item 37, owner decision): a ticket in
   * SMOKE_PASSED, OPENING_PR, AWAITING_MERGE or MERGING whose progress exists
   * only in the sandbox (see hasSandboxOnlyProgress) has nothing real on the
   * tracker or the code host. It is blocked at once (`sandbox-carryover`);
   * RETRY redoes it for real. Returns how many were blocked.
   */
  async blockSandboxCarryover(): Promise<number> {
    const { store, config } = this.deps;
    if (config.sandbox) return 0;
    let n = 0;
    // A ticket already BLOCKED keeps its block gate: its RETRY takes the same path (retryBlocked).
    for (const t of store.list()) {
      if (!CARRYOVER_STATES.has(t.state) || !hasSandboxOnlyProgress(t)) continue;
      const blocked = await this.blockTicket(
        t.id,
        SANDBOX_CARRYOVER_STEP,
        { kind: PHASE, payload: { ticketId: t.id, phase: 'pr' } satisfies PhasePayload },
        `#${t.id} was worked in sandbox mode: its Gate 1 tracker writes${t.work.pushedHead ? ', push' : ''}${t.work.pr ? `, pull request #${t.work.pr.number}` : ''}${t.work.merge?.mergeSha ? ' and merge' : ''} existed only in the sandbox, and nothing exists on GitHub. Reply RETRY to redo them for real: the tracker writes of Gate 1 (if they were only recorded), the push of the reviewed and acceptance-tested commit, a real pull request and a new Gate 2.`,
      );
      if (blocked) n++;
    }
    return n;
  }

  /**
   * RETRY of `sandbox-carryover`: the sandbox code-host progress (push, PR,
   * merge, the open merge gate) is dropped, the Gate 1 tracker writes are made
   * for real if they were only recorded (the original Start Date kept), and
   * the ticket goes to OPENING_PR with the pr phase enqueued.
   */
  private async retrySandboxCarryover(ticket: TicketRow, nonce: string): Promise<void> {
    const { store, writer, config, logger } = this.deps;
    if (config.sandbox) {
      // Redone in sandbox mode it would only be recorded again: the block (and its gate) stays.
      await this.tellOwner(ticket, 'This ticket waits to be redone for real: restart the agent in live mode ("sandbox": false) first, then reply RETRY.');
      return;
    }
    const detail = await this.ownedDetail(ticket);
    if (!detail) return;
    if (ticket.work.trackerMode !== 'live') {
      const id = Number(ticket.id);
      const startDate = store.approvalStart(ticket.id);
      if (!startDate) throw new PhaseError('No Start Date is recorded for this ticket, so the Gate 1 writes cannot be redone.', SANDBOX_CARRYOVER_STEP, { blockNow: true });
      // Idempotent writes, before the state change: a replay repeats them. The attempt is recorded first (live mode only here).
      store.markLiveWrites(ticket.id);
      await writer.setState(id, statesFor(config.workItems, detail.type).active, fieldsFor(config.workItems, detail.type, 'active', { '{approvalDate}': startDate }));
      await writer.writeEstimate(id, analysisSchema.parse(ticket.analysis).estimateHours, startDate);
    }
    transaction(this.deps.db, () => {
      store.consumeGate(nonce, { kind: 'retry' });
      const merge = store.openGateForTicket(ticket.id, 'merge');
      if (merge) store.consumeGate(merge.nonce, { kind: 'superseded' });
      store.unblock(ticket.id);
      store.saveWork(ticket.id, {
        ...store.get(ticket.id)!.work,
        pushedHead: undefined,
        pr: undefined,
        pushBranch: undefined,
        branchGeneration: undefined,
        supersededPrs: undefined,
        merge: undefined,
        completedAt: undefined,
        finishDateWritten: undefined,
        hostMode: undefined,
        trackerMode: 'live',
        sandboxCarryover: true,
      });
      store.setState(ticket.id, 'OPENING_PR');
      this.enqueuePhase(ticket.id, 'pr');
    });
    logger.info('ticket.sandbox-carryover-retried', { ticketId: ticket.id });
  }

  /** Startup: RESOLVED tickets whose worktree removal failed get another try (best effort). */
  async sweepResolvedWorktrees(): Promise<number> {
    const work = this.deps.work;
    if (!work) return 0;
    try {
      return await this.mergeFlow.sweepResolvedWorktrees(work);
    } catch (err) {
      this.deps.logger.warn('worktree.sweep-failed', errorFields(err));
      return 0;
    }
  }

  // ------------------------------------------------------------ the gate

  /**
   * Opens and sends Gate 1 (the estimate; no range is planned). Opening the
   * new gate consumes the previous one (recording `answered`) in the same
   * transaction; the email is sent after, and `resumePendingGate` finishes a
   * send a crash interrupted.
   */
  private async proposeAndSendGate1(
    ticketId: string,
    detail: WorkItemDetail,
    analysis: Analysis,
    answered?: { nonce: string; reply: unknown },
  ): Promise<void> {
    const { store } = this.deps;
    const nonce = this.nonce();
    transaction(this.deps.db, () => {
      if (answered) mustHold(store.consumeGate(answered.nonce, answered.reply), 'Answers');
      store.openGate(ticketId, 'estimate', nonce, analysis.questions);
    });
    await this.sendGate1(ticketId, detail, analysis, nonce);
  }

  private async sendGate1(ticketId: string, detail: WorkItemDetail, analysis: Analysis, nonce: string): Promise<void> {
    const { store, mailbox, config, logger } = this.deps;
    const mail = gate1Email({
      subjectPrefix: config.mailbox.subjectPrefix,
      ticket: { id: detail.id, title: detail.title, url: detail.url },
      analysis,
      activeState: statesFor(config.workItems, detail.type).active,
      activeFields: stateFieldsFor(config.workItems, detail.type, 'active').map((f) => ({ name: f.name, value: STATE_FIELD_TOKEN_TEXT[f.token] })),
      nonce,
      keywords: this.ownerKeywords(),
      sandbox: config.sandbox,
    });
    const sent = await mailbox.sendToOwner(mail);
    transaction(this.deps.db, () => {
      store.markGateSent(nonce, sent.internetMessageId, sent.conversationId, mail.subject);
      store.setState(ticketId, 'AWAITING_ESTIMATE');
    });
    logger.info('gate.sent', { ticketId, gate: 'estimate', hours: analysis.estimateHours });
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

  private analyzeContext(ticketId: string, repoBase: string): AnalyzeContext {
    const { config } = this.deps;
    return { stackSummary: config.stack.summary, workLanguage: config.language.work, repoBase, history: this.calibrationHistory(ticketId) };
  }

  /**
   * The last `workflow.calibrationTickets` completed tickets' metrics, for the
   * analyze prompt. A failure to read them only loses the calibration: logged, never thrown.
   */
  private calibrationHistory(ticketId: string): CalibrationEntry[] {
    const limit = this.deps.config.workflow.calibrationTickets;
    if (limit <= 0) return [];
    try {
      return this.metrics.recent(limit, ticketId).map(calibrationEntry);
    } catch (err) {
      this.deps.logger.warn('metrics.history-failed', { ticketId, ...errorFields(err) });
      return [];
    }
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
  ): Promise<RecordedRun<T>> {
    const { store, runModel, logger } = this.deps;
    const label = phase.charAt(0).toUpperCase() + phase.slice(1);
    const timeoutMinutes = Math.round(req.timeoutMs / MINUTE_MS);
    const runId = store.startRun(ticketId, phase);
    logger.info('run.started', { ticketId, phase, resume, ...extra });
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
    logger.warn('ticket.reassigned', { ticketId: ticket.id });
    await this.safeNotify(
      'reassigned',
      `${config.mailbox.subjectPrefix} #${ticket.id} Reassigned — ${ticket.title}`,
      `<p>#${ticket.id} is no longer assigned to you. The agent stopped working on it.</p>`,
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
