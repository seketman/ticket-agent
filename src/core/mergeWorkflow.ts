/**
 * M4: from a passed smoke to RESOLVED. The `pr` phase (push, pull request,
 * title/body re-assert, Gate 2), the Gate 2 replies (APPROVE, APPROVE
 * hours=<n>, CHANGES <text>) and the `merge` phase (squash merge, tracker
 * writes, tracking issue, metrics, worktree removal). TicketWorkflow owns the
 * inbox events and delegates here; what this part needs from it comes through
 * `MergeHost`.
 */
import { transaction } from '../storage/db.js';
import type { TicketRow, TicketStore, WorkState } from '../storage/ticketStore.js';
import { errorFields, type Logger } from '../logging/logger.js';
import { excerpt } from '../logging/redact.js';
import { WorktreeRefusal } from '../adapters/git/worktrees.js';
import { abortableSleep, HOUR_MS, MINUTE_MS, SECOND_MS } from './time.js';
import { analysisSchema, MAX_ESTIMATE_HOURS } from './analyze.js';
import { gate2Email } from './gateEmail.js';
import {
  appendTrackingBlock,
  blockText,
  formatCommits,
  formatCriteria,
  measuredHours,
  type MeasuringWindow,
  PREVIEW_SHA,
  type PullRequestText,
  pullRequestText,
  isSafeBranchName,
  pushRefusal,
  squashText,
  ticketRefs,
  trackingBlock,
  trackingMarker,
} from './codeHostText.js';
import { CodeHostApiError, type CodeHostIdentity, type CodeHostOperations, type PullRequest, type WorkItemDetail } from './ports.js';
import { type Keyword, parseReply } from './replies.js';
import { GATE_REPLY } from '../storage/inbox.js';
import { FINISH_DATE_STEP, mustHold, PhaseError, same } from './workflowShared.js';
import { postEvidenceComment } from './evidenceComment.js';
import { smokeAccepted } from './smoke.js';
import type { GateReplyPayload, WorkDeps, WorkflowDeps } from './workflow.js';
import { fieldsFor, STATE_FIELD_TOKEN_TEXT, stateFieldsFor, statesFor } from './workItemTypes.js';

/**
 * M4: what the pull request, Gate 2 and the merge need: the code host (a
 * sandbox one records instead of sending), the identity re-checked before
 * every write, and where ticket branches are pushed.
 */
export interface CodeHostDeps {
  identity: CodeHostIdentity;
  host: CodeHostOperations;
  /** The explicit URL ticket branches are pushed to (codeHost.git.pushUrl, else codeHost.clone.url); never the clone's remote. */
  pushUrl: string;
  /** URLs the protected remotes resolve to (read from the reference clone at startup), refused as push targets. */
  protectedUrls?: string[];
  /** Waits between reads of the PR title and body (abortable); tests pass an instant one. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Shutdown: ends the title/body re-assert wait. */
  signal?: AbortSignal;
}

/** M4: the step of a block raised by a CHANGES reply past workflow.maxOwnerChanges; RETRY resets the count and applies it. */
export const OWNER_CHANGES_LIMIT_STEP = 'owner-changes-limit';
/** M4: the active gh account is not owner.githubAccount, or cannot be read: nothing is written to the code host (blocked at once). */
export const CODE_HOST_IDENTITY_STEP = 'code-host-identity';
/** M4: gh is not logged in or its token was refused (HTTP 401): blocked at once. */
export const CODE_HOST_AUTH_STEP = 'code-host-auth';
/** M4: a push target is protected (a protected remote, the base or a protected branch): refused at once. */
export const PROTECTED_REMOTE_STEP = 'protected-remote';
/** M4: the PR's head is not the commit that was reviewed and acceptance-tested: not merged (blocked at once). */
export const PR_HEAD_MISMATCH_STEP = 'pr-head-mismatch';
/** M4: the PR's head branch or base branch is not the ticket's: not merged (blocked at once). */
export const PR_TARGET_MISMATCH_STEP = 'pr-target-mismatch';
/** M4: the PR was closed without being merged: the owner decides (blocked at once). */
export const PR_CLOSED_STEP = 'pr-closed';
/** Open item 37: code-host progress that exists only in the sandbox, met in live mode; RETRY redoes it for real. */
export const SANDBOX_CARRYOVER_STEP = 'sandbox-carryover';
/** A merged PR whose merge commit is not reported yet: retried, never merged again. */
export const MERGE_SHA_PENDING_STEP = 'merge-sha-pending';

/**
 * Open item 37: whether a ticket's progress toward the PR exists only in the
 * sandbox: a push, PR or merge recorded in sandbox mode, or Gate 1 tracker
 * writes that were only recorded (tickets from before M4 carry no mode and
 * count as sandbox). Only meaningful in live mode.
 */
export function hasSandboxOnlyProgress(ticket: Pick<TicketRow, 'work'>): boolean {
  return ticket.work.hostMode === 'sandbox' || ticket.work.trackerMode !== 'live';
}
/** M4: the merge call failed without an answer and the PR does not read as merged: the owner checks it. */
export const MERGE_UNCONFIRMED_STEP = 'merge-unconfirmed';
/** M4: the ticket was reassigned during MERGING: blocked, not REASSIGNED, because the merge may already be done. */
export const MERGING_REASSIGNED_STEP = 'reassigned-while-merging';
/** M4: the tracking-issue block could not be appended (the tracker is already updated). */
export const TRACKING_ISSUE_STEP = 'tracking-issue';

/** Re-assert of the PR title and body: the first wait, and the cap of the doubling backoff. */
const REASSERT_FIRST_DELAY_MS = 10_000;
const REASSERT_MAX_DELAY_MS = 60_000;
/** Tracking issue: attempts when the body changes under the agent, and the base wait between them (plus up to as much jitter). */
const TRACKING_ATTEMPTS = 3;
const TRACKING_RETRY_MS = 2_000;
/** A little under GitHub's own limit on an issue or PR body. */
const ISSUE_BODY_MAX = 65_000;
/** RESOLVED tickets whose worktree removal failed, tried again per start. */
const SWEEP_MAX_TICKETS = 10;
/** Bounds of the commit list in the PR body and the squash body, and of a CHANGES request. */
const PR_COMMITS_MAX = 6_000;
const SQUASH_COMMITS_MAX = 20_000;
const CHANGE_REQUEST_MAX = 8_000;
/** Worktree removal at RESOLVED (Windows may hold files for a moment): attempts and the first wait, doubling. */
const REMOVE_ATTEMPTS = 3;
const REMOVE_RETRY_MS = SECOND_MS;

/**
 * Removes a ticket's worktree and its local branch from the agent's clone (at
 * RESOLVED, and by `reset`). The branch leaves the clone's trusted state
 * first, so its deletion is never taken for an isolation problem. Retried
 * with backoff (Windows may hold files for a moment); a refusal by the
 * removal's own safety check (an unsafe or protected branch, a path outside
 * the worktrees) is not retried. Never throws: a failure is logged and
 * returned with its reason, and the branch's trusted ref is restored (the
 * branch is still there). No branch recorded: nothing to remove.
 */
export async function removeTicketWorktree(
  store: Pick<TicketStore, 'trustedClone' | 'setTrustedClone'>,
  worktrees: Pick<WorkDeps['worktrees'], 'remove'>,
  ticketId: string,
  branch: string | null,
  logger: Pick<Logger, 'warn'>,
  ch?: Pick<CodeHostDeps, 'sleep' | 'signal'>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!branch) return { ok: true };
  const ref = `refs/heads/${branch}`;
  const trusted = store.trustedClone();
  const trustedSha = trusted?.refs[ref];
  if (trusted && trustedSha !== undefined) {
    const refs = { ...trusted.refs };
    delete refs[ref];
    store.setTrustedClone({ ...trusted, refs });
  }
  // A failed removal leaves the branch in the clone: its trusted ref comes back, so the next
  // comparison does not take the branch for a new ref nobody vouched for.
  const failed = (reason: string): { ok: false; reason: string } => {
    const now = store.trustedClone();
    if (trustedSha !== undefined && now && !(ref in now.refs)) store.setTrustedClone({ ...now, refs: { ...now.refs, [ref]: trustedSha } });
    return { ok: false, reason };
  };
  const sleep = ch?.sleep ?? abortableSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      await worktrees.remove(ticketId, branch);
      return { ok: true };
    } catch (err) {
      if (err instanceof WorktreeRefusal) {
        logger.warn('worktree.remove-refused', { ticketId, ...errorFields(err) });
        return failed(err.message);
      }
      if (attempt >= REMOVE_ATTEMPTS) {
        logger.warn('worktree.remove-failed', { ticketId, attempt, ...errorFields(err) });
        return failed(err instanceof Error ? err.message : String(err));
      }
      await sleep(REMOVE_RETRY_MS * 2 ** (attempt - 1), ch?.signal);
    }
  }
}
/** How much of an unexpected gh login is quoted in logs and emails. */
const LOGIN_EXCERPT_MAX = 60;

/** Refusals on a superseded PR that drop it from the list (logged) instead of blocking the ticket. */
const SUPERSEDED_DROP_STATUSES: ReadonlySet<number> = new Set([403, 404, 422]);

/** Longest Retry-After honored for a code-host rate limit (as for the tracker's 429s). */
const MAX_RETRY_AFTER_MS = HOUR_MS;

const message = (err: unknown) => excerpt(err instanceof Error ? err.message : String(err));

/** What the M4 part uses of TicketWorkflow (its private helpers, passed as functions). */
export interface MergeHost {
  worktreeFor(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps): Promise<{ dir: string; branch: string; baseCommit: string }>;
  trustedState(ticket: TicketRow, work: WorkDeps, ownBranch: string, when: string): Promise<unknown>;
  gitStep<T>(fn: () => Promise<T>, step: string): Promise<T>;
  enqueuePhase(ticketId: string, phase: 'review' | 'fix' | 'merge' | 'pr'): void;
  blockTicket(ticketId: string | null, step: string, event: { kind: string; payload: unknown } | null, reason: string): Promise<boolean>;
  tellOwner(ticket: TicketRow, message: string): Promise<void>;
  ownerKeywords(): Array<Record<Keyword, string>>;
  recordMetrics(ticket: TicketRow, title: string, work: WorkDeps, at: { dir: string; baseCommit: string } | null, completedAt: string): Promise<void>;
  /** The owner check outside MERGING: null when the ticket was reassigned (it is then moved to REASSIGNED). */
  ownedDetail(ticket: TicketRow): Promise<WorkItemDetail | null>;
}

export class MergeWorkflow {
  constructor(
    private readonly deps: WorkflowDeps,
    private readonly host: MergeHost,
    private readonly now: () => Date,
    private readonly nonce: () => string,
  ) {}

  /**
   * True when `head` is the commit whose review was clean and whose smoke test passed (or verified nothing and the
   * owner accepted it with RETRY unverified): the only commit pushed or merged.
   */
  private testedHead(state: WorkState, head: string): boolean {
    return state.review?.clean === true && state.review.head === head && smokeAccepted(state.smoke) && state.smoke!.head === head;
  }

  /**
   * OPENING_PR: pushes the reviewed and smoke-tested HEAD to the ticket branch
   * (an explicit URL, never the clone's remote), opens the pull request or
   * reuses the open one (after CHANGES the push updated it), re-asserts its
   * title and body against a repository workflow that rewrites them, then
   * opens and sends Gate 2 and waits in AWAITING_MERGE. Each step is recorded
   * or checked first, so a replay never pushes or opens twice.
   */
  async openPullRequest(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps, ch: CodeHostDeps): Promise<void> {
    const { store, config, logger } = this.deps;
    this.refuseSandboxProgress(ticket);
    const at = await this.host.worktreeFor(ticket, detail, work);
    const head = await this.host.gitStep(() => work.worktrees.head(at.dir), 'pr');
    let state = store.get(ticket.id)!.work;
    if (!this.testedHead(state, head)) {
      // Only reviewed and smoke-tested code is pushed.
      logger.warn('pr.not-tested', { ticketId: ticket.id, head, reviewed: state.review?.head ?? null, smokeTested: state.smoke?.head ?? null });
      transaction(this.deps.db, () => {
        mustHold(store.setState(ticket.id, 'REVIEWING', 'OPENING_PR'), 'PR');
        this.host.enqueuePhase(ticket.id, 'review');
      });
      return;
    }
    const mode = config.sandbox ? 'sandbox' : 'live';
    if (state.pushedHead && state.pushedHead !== head && !(await this.host.gitStep(() => work.worktrees.isAncestor(at.dir, state.pushedHead!, head), 'pr'))) {
      state = this.divergedBranch(ticket, at.branch, state);
    }
    // The branch on the code host: the local one, or `<branch>-<n>` after the history diverged (open item 38).
    const remote = state.pushBranch ?? at.branch;
    if (state.pushedHead !== head) {
      const refusal = pushRefusal(ch.pushUrl, remote, config.codeHost.git, ch.protectedUrls);
      if (refusal) {
        logger.error('push.refused', { ticketId: ticket.id, branch: remote, reason: refusal });
        throw new PhaseError(`The push was refused: ${refusal}. Fix codeHost.git in config.local.json, restart, then reply RETRY.`, PROTECTED_REMOTE_STEP, { blockNow: true });
      }
      // The push runs with the owner's credentials: only from a clone whose refs and whole local config match the trusted state.
      await this.host.trustedState(ticket, work, at.branch, 'before the push');
      // A replay after a crash here pushes the same commit again: a no-op on the code host.
      // Never forced: a push that would not fast-forward went to a new branch above.
      await this.codeHostWrite(ticket, ch, 'push', 'the push', () => ch.host.pushBranch({ dir: at.dir, url: ch.pushUrl, branch: remote, sha: head }));
      state = { ...store.get(ticket.id)!.work, pushedHead: head, hostMode: mode };
      store.saveWork(ticket.id, state);
      logger.info('pr.pushed', { ticketId: ticket.id, branch: remote, head });
    }
    const where = { ...at, branch: remote };
    const text = await this.prText(ticket, detail, work, where, state);
    // A PR opened before a crash is found again by its branch, so a replay never opens a second one.
    let pr = await this.currentPr(ch, state, remote);
    if (!pr) {
      pr = await this.codeHostWrite(ticket, ch, 'pr', 'opening the pull request', () =>
        ch.host.openPullRequest({ headBranch: remote, baseBranch: config.codeHost.git.baseBranch, ...text }),
      );
      logger.info('pr.opened', { ticketId: ticket.id, pr: pr.number });
    }
    state = { ...store.get(ticket.id)!.work, pr: { number: pr.number, url: pr.url }, hostMode: mode };
    store.saveWork(ticket.id, state);
    if (state.supersededPrs?.length) await this.closeSupersededPrs(ticket, ch, state.supersededPrs, { number: pr.number, url: pr.url }, remote);
    const settled = await this.reassertPrText(ticket, ch, pr.number, text);
    await this.openGate2(ticket, detail, work, where, { number: pr.number, url: pr.url, title: text.title }, !settled);
  }

  /** Live mode never continues from a push, PR or merge recorded in sandbox mode (open item 37): blocked at once. */
  private refuseSandboxProgress(ticket: TicketRow): void {
    const work = this.deps.store.get(ticket.id)?.work;
    if (this.deps.config.sandbox || !work || !hasSandboxOnlyProgress({ work })) return;
    throw new PhaseError(
      `This ticket was worked in sandbox mode: its Gate 1 tracker writes${work.pushedHead ? ', push' : ''}${work.pr ? `, pull request #${work.pr.number}` : ''}${work.merge?.mergeSha ? ' and merge' : ''} were only recorded; nothing of it exists on GitHub. Reply RETRY to redo them for real.`,
      SANDBOX_CARRYOVER_STEP,
      { blockNow: true },
    );
  }

  /**
   * Open item 38 (owner decision): the ticket's history no longer contains
   * what was pushed (its branch was lost with a re-created clone and
   * implemented again), so a push would not fast-forward. Never force-pushed:
   * the work moves to a new remote branch `<branch>-<n>` and a new PR, and
   * the old open PR is closed once the new one exists.
   */
  private divergedBranch(ticket: TicketRow, localBranch: string, state: WorkState): WorkState {
    const { store, logger } = this.deps;
    const generation = (state.branchGeneration ?? 1) + 1;
    const next = `${localBranch}-${generation}`;
    if (!isSafeBranchName(next)) throw new PhaseError(`"${next}" is not a safe branch name for the rebuilt work.`, 'pr', { blockNow: true });
    const fresh: WorkState = {
      ...store.get(ticket.id)!.work,
      branchGeneration: generation,
      pushBranch: next,
      // An older superseded PR not closed yet (a crash, a second rebuild) stays listed: all are closed once the new PR is open.
      supersededPrs: [...(state.supersededPrs ?? []), ...(state.pr ? [state.pr] : [])],
      pushedHead: undefined,
      pr: undefined,
    };
    store.saveWork(ticket.id, fresh);
    logger.warn('pr.branch-diverged', { ticketId: ticket.id, previous: state.pushBranch ?? localBranch, next, superseded: fresh.supersededPrs!.map((p) => p.number) });
    return fresh;
  }

  /**
   * Closes each superseded PR still open with a pointer to the new one; a
   * replay finds them closed and writes nothing. Only a PR from one of this
   * ticket's branches (the local one or a `<branch>-<n>` push branch) is
   * closed; another is dropped with a warning. A permanent refusal on an old
   * PR (403, 404, 422) is logged and dropped, never blocking the new one;
   * an auth or identity failure still blocks.
   */
  private async closeSupersededPrs(ticket: TicketRow, ch: CodeHostDeps, old: ReadonlyArray<{ number: number; url: string }>, pr: { number: number; url: string }, branch: string): Promise<void> {
    const { store, logger } = this.deps;
    const local = store.get(ticket.id)!.branch;
    const ownBranch = (b: string) => !!local && (b === local || (b.startsWith(`${local}-`) && /^\d+$/.test(b.slice(local.length + 1))));
    for (const o of old) {
      if (o.number === pr.number) continue;
      try {
        const current = await this.codeHostRead('pr', 'Reading the superseded pull request', () => ch.host.getPullRequest(o.number), ticket.id);
        if (current.state !== 'open') continue;
        if (!ownBranch(current.headBranch)) {
          logger.warn('pr.superseded-skipped', { ticketId: ticket.id, pr: o.number, headBranch: current.headBranch });
          continue;
        }
        const comment = `Superseded by #${pr.number} (${pr.url}): the ticket's branch was rebuilt, so the work continues on ${branch}.`;
        await this.codeHostWrite(ticket, ch, 'pr', 'closing the superseded pull request', () => ch.host.closePullRequest(o.number, comment));
        logger.info('pr.superseded-closed', { ticketId: ticket.id, pr: o.number, by: pr.number });
      } catch (err) {
        // codeHostFailure made it: a refusal blocks at once with its status; auth, identity and rate limits keep their own steps or retry.
        const refused = err instanceof PhaseError && err.step === 'pr' && err.blockNow && err.httpStatus !== undefined && SUPERSEDED_DROP_STATUSES.has(err.httpStatus);
        if (!refused) throw err;
        logger.warn('pr.superseded-close-failed', { ticketId: ticket.id, pr: o.number, status: err.httpStatus, error: message(err) });
      }
    }
    store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, supersededPrs: undefined });
  }

  /** The ticket's open pull request: the recorded one while it is open, else the open one for the branch, else null. */
  private async currentPr(ch: CodeHostDeps, state: WorkState, branch: string): Promise<PullRequest | null> {
    const base = this.deps.config.codeHost.git.baseBranch;
    if (state.pr) {
      const pr = await this.codeHostRead('pr', 'Reading the pull request', () => ch.host.getPullRequest(state.pr!.number));
      if (pr.state === 'open' && pr.headBranch === branch && pr.baseBranch === base) return pr;
    }
    return this.codeHostRead('pr', 'Looking for an open pull request', () => ch.host.findOpenPullRequest(branch, base));
  }

  /** The PR title and body from their templates (open item 4); untrusted values are sanitized by codeHostText. */
  private async prText(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps, at: { dir: string; branch: string; baseCommit: string }, state: WorkState): Promise<PullRequestText> {
    const { config } = this.deps;
    const commits = await this.host.gitStep(() => work.worktrees.messages(at.dir, at.baseCommit), 'pr');
    return pullRequestText(config.codeHost.pullRequest, {
      ...ticketRefs(detail),
      summary: analysisSchema.parse(ticket.analysis).summary,
      branch: at.branch,
      baseBranch: config.codeHost.git.baseBranch,
      commits: blockText(formatCommits(commits), PR_COMMITS_MAX),
      criteria: formatCriteria(state.smoke?.criteria ?? []),
    });
  }

  /** Sets the PR's title and body to `wanted` when they differ; returns the fields that differed. */
  private async assertPrText(ticket: TicketRow, ch: CodeHostDeps, pr: PullRequest, wanted: PullRequestText, step: string): Promise<string[]> {
    const differs = prTextDiffers(pr, wanted);
    if (differs.length) await this.codeHostWrite(ticket, ch, step, 'setting the pull request title and body', () => ch.host.editPullRequest(pr.number, wanted));
    return differs;
  }

  /**
   * A repository workflow may rewrite the PR's title and body on open,
   * reopen and every push. Reads the PR, sets the title and body again when
   * they differ (logged `pr.reasserted`), and waits with a doubling backoff
   * (REASSERT_FIRST_DELAY_MS up to REASSERT_MAX_DELAY_MS) until they are
   * seen unchanged `settleSeconds` after the last write, for at most
   * `reassertMinutes` (0: one check, no wait). Returns false when they never
   * settled; the merge re-checks them anyway.
   */
  private async reassertPrText(ticket: TicketRow, ch: CodeHostDeps, prNumber: number, wanted: PullRequestText): Promise<boolean> {
    const { config, logger } = this.deps;
    const budget = config.codeHost.pullRequest.reassertMinutes * MINUTE_MS;
    const settle = config.codeHost.pullRequest.settleSeconds * SECOND_MS;
    const sleep = ch.sleep ?? abortableSleep;
    let waited = 0;
    let sinceWrite = 0;
    let delay = REASSERT_FIRST_DELAY_MS;
    for (;;) {
      const pr = await this.codeHostRead('pr', 'Reading the pull request', () => ch.host.getPullRequest(prNumber));
      const differs = await this.assertPrText(ticket, ch, pr, wanted, 'pr');
      if (differs.length) {
        logger.info('pr.reasserted', { ticketId: ticket.id, pr: prNumber, fields: differs });
        sinceWrite = 0;
      } else if (budget === 0 || sinceWrite >= settle) {
        logger.info('pr.text-settled', { ticketId: ticket.id, pr: prNumber, waitedMs: waited });
        return true;
      }
      if (waited >= budget) {
        if (budget === 0) return true;
        logger.warn('pr.text-unsettled', { ticketId: ticket.id, pr: prNumber, waitedMs: waited });
        return false;
      }
      const step = Math.min(delay, budget - waited);
      await sleep(step, ch.signal);
      if (ch.signal?.aborted) throw new PhaseError('Waiting for the pull request title and body to settle was aborted (shutdown).', 'pr');
      waited += step;
      sinceWrite += step;
      delay = Math.min(delay * 2, REASSERT_MAX_DELAY_MS);
    }
  }

  /**
   * Opens Gate 2 (or reuses one opened and never sent, so a replay keeps the
   * same nonce and the same hours) and sends it.
   */
  private async openGate2(
    ticket: TicketRow,
    detail: WorkItemDetail,
    work: WorkDeps,
    at: { dir: string; branch: string; baseCommit: string },
    pr: { number: number; url: string; title: string },
    textUnsettled: boolean,
  ): Promise<void> {
    const { store, mailbox, config, logger } = this.deps;
    const pending = store.openGateForTicket(ticket.id, 'merge');
    const nonce = pending && !pending.gateMessageId ? pending.nonce : this.nonce();
    if (nonce !== pending?.nonce) transaction(this.deps.db, () => store.openGate(ticket.id, 'merge', nonce));
    const gate = store.gateByNonce(nonce)!;
    // Hours to log: Start Date → this gate (opened just before its email), run-window time only, owner waits inside
    // it included. Measured once per gate and stored with its nonce: a reused unsent gate and APPROVE use that value.
    let hours = store.get(ticket.id)!.work.gate2Hours;
    if (hours?.nonce !== nonce) {
      const start = store.approvalStart(ticket.id);
      if (!start) throw new PhaseError('No Start Date is recorded for this ticket (it was never approved at Gate 1).', 'gate-2', { blockNow: true });
      const frozen = { nonce, ...measuredHours(start, gate.sentAt, this.measuringWindow()), start, end: gate.sentAt };
      transaction(this.deps.db, () => store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, gate2Hours: frozen }));
      hours = frozen;
    }
    const fresh = store.get(ticket.id)!;
    const state = fresh.work;
    const commits = await this.host.gitStep(() => work.worktrees.log(at.dir, at.baseCommit), 'pr');
    const tracking = config.codeHost.trackingIssue
      ? {
          issue: `${config.codeHost.trackingIssue.repo ?? config.codeHost.repo}#${config.codeHost.trackingIssue.number}`,
          preview: this.trackingText(fresh, detail, { mergeSha: PREVIEW_SHA, pr: { number: pr.number, url: pr.url }, completedAt: this.now().toISOString() }),
        }
      : null;
    const mail = gate2Email({
      subjectPrefix: config.mailbox.subjectPrefix,
      ticket: { id: ticket.id, title: detail.title, url: detail.url },
      pr,
      hours: { hours: hours.hours, ms: hours.ms, start: hours.start, end: hours.end },
      resolvedState: statesFor(config.workItems, detail.type).resolved,
      resolvedFields: stateFieldsFor(config.workItems, detail.type, 'resolved').map((f) => ({ name: f.name, value: STATE_FIELD_TOKEN_TEXT[f.token] })),
      ownerChanges: { used: fresh.ownerChanges, max: config.workflow.maxOwnerChanges },
      tracking,
      textUnsettled,
      branch: at.branch,
      sandboxCarryover: fresh.work.sandboxCarryover === true,
      base: `${config.codeHost.git.remote}/${config.codeHost.git.baseBranch} @ ${at.baseCommit.slice(0, 12)}`,
      head: state.smoke!.head,
      worktree: at.dir,
      commits,
      review: state.review!,
      reviewRounds: fresh.reviewRounds,
      fixCycles: fresh.fixCycles,
      smoke: state.smoke!,
      screenshotsSkipped: state.smoke!.screenshotsSkipped,
      nonce,
      keywords: this.host.ownerKeywords(),
      sandbox: config.sandbox,
    });
    const sent = await mailbox.sendToOwner(mail);
    transaction(this.deps.db, () => {
      store.markGateSent(nonce, sent.internetMessageId, sent.conversationId, mail.subject);
      mustHold(store.setState(ticket.id, 'AWAITING_MERGE', 'OPENING_PR'), 'Gate 2');
      // The sandbox-wait note belongs to the first live Gate 2 only.
      if (fresh.work.sandboxCarryover) store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, sandboxCarryover: undefined });
    });
    logger.info('gate.sent', { ticketId: ticket.id, gate: 'merge', pr: pr.number, hours: hours.hours });
  }

  /**
   * The measured hours of the Gate 2 with `nonce`: the value stored when it was opened (the one its email
   * showed). A gate opened before v0.9 has none stored: computed now with the current run window and holidays
   * (logged). Null without a Start Date.
   */
  private gate2Measured(ticket: TicketRow, nonce: string, sentAt: string): number | null {
    const stored = this.deps.store.get(ticket.id)?.work.gate2Hours;
    if (stored?.nonce === nonce) return stored.hours;
    const start = this.deps.store.approvalStart(ticket.id);
    if (!start) return null;
    const hours = measuredHours(start, sentAt, this.measuringWindow()).hours;
    this.deps.logger.warn('gate.hours-recomputed', { ticketId: ticket.id, hours });
    return hours;
  }

  /** The run window Gate 2 hours count: `schedule.runWindow` with the holidays, in the config time zone. */
  private measuringWindow(): MeasuringWindow {
    const { config } = this.deps;
    return { window: { ...config.schedule.runWindow, holidays: config.schedule.holidays }, timeZone: config.timezone };
  }

  /** The tracking-issue block for this ticket (the preview at Gate 2 has no merge sha yet). */
  private trackingText(ticket: TicketRow, detail: WorkItemDetail, at: { mergeSha: string; pr: { number: number; url: string }; completedAt: string }): string {
    const { config } = this.deps;
    return trackingBlock(config.codeHost.trackingIssue!.template, {
      ...ticketRefs(detail),
      summary: analysisSchema.parse(ticket.analysis).summary,
      mergeSha: at.mergeSha,
      prNumber: at.pr.number,
      prUrl: at.pr.url,
      ...(ticket.work.deployNote ? { deployNote: ticket.work.deployNote } : {}),
      date: localDate(at.completedAt, config.timezone),
    });
  }

  /** A reply to Gate 2: APPROVE (optionally hours=<n>) → MERGING; CHANGES <text> → FIXING. A reply the ticket cannot take now leaves the gate open. */
  async onMergeGateReply(ticket: TicketRow, payload: GateReplyPayload, keywords: Array<Record<Keyword, string>>): Promise<void> {
    const parsed = parseReply(payload.reply.uniqueBody, 'merge', keywords);
    if (parsed.kind !== 'invalid' && ticket.state !== 'AWAITING_MERGE') {
      await this.host.tellOwner(
        ticket,
        ticket.state === 'BLOCKED'
          ? 'The ticket is blocked: reply RETRY to the "Blocked" email first, then answer the merge gate again.'
          : `The ticket is ${ticket.state}, so this reply to the merge gate was not applied.`,
      );
      return;
    }
    switch (parsed.kind) {
      case 'invalid':
        await this.host.tellOwner(ticket, `Reply not understood: ${parsed.reason}. The merge gate is still open; reply again.`);
        return;
      case 'approve':
        if (parsed.slot) {
          await this.host.tellOwner(ticket, 'slot= is not accepted at the merge gate. The merge gate is still open; reply APPROVE or APPROVE hours=<n>.');
          return;
        }
        if (parsed.hours !== undefined && parsed.hours > MAX_ESTIMATE_HOURS) {
          await this.host.tellOwner(ticket, `hours= must be at most ${MAX_ESTIMATE_HOURS}. The merge gate is still open; reply again.`);
          return;
        }
        return this.approveMerge(ticket, payload.nonce, parsed.hours);
      case 'changes':
        return this.requestChanges(ticket, payload, parsed.text);
      default:
        await this.host.tellOwner(ticket, `"${parsed.kind}" is not accepted at the merge gate.`);
    }
  }

  /**
   * APPROVE at Gate 2: the owner check first (a reassigned ticket goes to
   * REASSIGNED: nothing was merged); then the hours to log (the owner's
   * `hours=`, else the measured hours the email showed, as stored when the
   * gate was opened) and the HEAD to merge are recorded, and AWAITING_MERGE →
   * MERGING with the merge phase enqueued, in one transaction.
   */
  private async approveMerge(ticket: TicketRow, nonce: string, override: number | undefined): Promise<void> {
    const { store, logger } = this.deps;
    if (ticket.state !== 'AWAITING_MERGE') return;
    if (!(await this.host.ownedDetail(ticket))) return;
    const gate = store.gateByNonce(nonce)!;
    const head = ticket.work.smoke?.head;
    if (!ticket.work.pr || !head || !this.testedHead(ticket.work, head)) throw new PhaseError('No pull request or tested HEAD is recorded for this ticket.', 'gate-2', { blockNow: true });
    const measured = this.gate2Measured(ticket, nonce, gate.sentAt);
    const hours = override ?? measured;
    if (hours === null) throw new PhaseError('No Start Date is recorded for this ticket, so the hours cannot be measured; reply APPROVE hours=<n>.', 'gate-2');
    transaction(this.deps.db, () => {
      mustHold(store.consumeGate(nonce, { kind: 'approve', hours, measuredHours: measured, ...(override !== undefined ? { hoursOverride: override } : {}) }), 'APPROVE');
      mustHold(store.setState(ticket.id, 'MERGING', 'AWAITING_MERGE'), 'APPROVE');
      store.saveWork(ticket.id, { ...store.get(ticket.id)!.work, merge: { head, hours, hoursOverridden: override !== undefined } });
      this.host.enqueuePhase(ticket.id, 'merge');
    });
    logger.info('ticket.merge-approved', { ticketId: ticket.id, hours, measured, overridden: override !== undefined });
  }

  /**
   * CHANGES at Gate 2: AWAITING_MERGE → FIXING with the owner's text (fix
   * source "owner"), counted against `workflow.maxOwnerChanges` (past it the
   * ticket is blocked; RETRY resets the count and applies the reply). The
   * ticket re-enters work, so its completion time is cleared; the fix is
   * reviewed and smoke-tested again, and OPENING_PR updates the same PR.
   * Review rounds and fix cycles keep counting across CHANGES.
   */
  private async requestChanges(ticket: TicketRow, payload: GateReplyPayload, text: string): Promise<void> {
    const { store, config, logger } = this.deps;
    if (ticket.state !== 'AWAITING_MERGE') return;
    if (ticket.ownerChanges >= config.workflow.maxOwnerChanges && !ticket.work.ownerChangeWaived) {
      await this.host.blockTicket(
        ticket.id,
        OWNER_CHANGES_LIMIT_STEP,
        { kind: GATE_REPLY, payload },
        `Changes were already requested ${ticket.ownerChanges} time(s) at the merge gate (workflow.maxOwnerChanges = ${config.workflow.maxOwnerChanges}). Reply RETRY to apply this change request anyway (the count starts again); the merge gate stays open meanwhile.`,
      );
      return;
    }
    const request = blockText(text, CHANGE_REQUEST_MAX);
    transaction(this.deps.db, () => {
      mustHold(store.consumeGate(payload.nonce, { kind: 'changes', text: request }), 'CHANGES');
      mustHold(store.setState(ticket.id, 'FIXING', 'AWAITING_MERGE'), 'CHANGES');
      const n = store.addOwnerChange(ticket.id);
      const w = store.get(ticket.id)!.work;
      store.saveWork(ticket.id, {
        ...w,
        fixSource: 'owner',
        ownerChange: { n, text: request },
        ownerChangeWaived: undefined,
        fixFrom: undefined,
        fixedHead: undefined,
        smokeFixCycle: undefined,
        merge: undefined,
        // Back to work: completed again at the next merge, with a new Finish Date.
        completedAt: undefined,
        finishDateWritten: undefined,
      });
      this.host.enqueuePhase(ticket.id, 'fix');
    });
    logger.info('ticket.changes-requested', { ticketId: ticket.id, n: ticket.ownerChanges + 1 });
  }

  /**
   * MERGING: idempotent steps, each recorded when done, so a replay or a
   * RETRY continues from the first step not done and never merges twice:
   * the squash merge (or the merge sha of a PR already merged), the tracker
   * writes (Completed Work, Remaining Work 0, Finish Date, Resolved; the owner
   * check first), the tracking-issue block, the metrics, the worktree
   * removal, then RESOLVED. The tracker, the system of record, is updated
   * before the tracking issue, so a failing issue edit never holds it back.
   * A reassignment found here blocks the ticket instead of moving it to
   * REASSIGNED: the merge may be done. Every failure says whether the PR is
   * merged.
   */
  async merge(ticket: TicketRow, work: WorkDeps, ch: CodeHostDeps): Promise<void> {
    this.refuseSandboxProgress(ticket);
    try {
      await this.mergeSteps(ticket, work, ch);
    } catch (err) {
      throw this.mergeFailure(ticket.id, err);
    }
  }

  private async mergeSteps(ticket: TicketRow, work: WorkDeps, ch: CodeHostDeps): Promise<void> {
    const { store, config, writer, logger } = this.deps;
    let detail = await this.ownedWhileMerging(ticket);
    let state = store.get(ticket.id)!.work;
    if (!state.merge || !state.pr) throw new PhaseError('No approved merge is recorded for this ticket.', 'merge', { blockNow: true });
    const save = (patch: Partial<NonNullable<WorkState['merge']>>, more: Partial<WorkState> = {}) => {
      const w = store.get(ticket.id)!.work;
      state = { ...w, ...more, merge: { ...w.merge!, ...patch } };
      store.saveWork(ticket.id, state);
    };
    if (!state.merge.mergeSha) {
      const mergeSha = await this.squashMerge(ticket, detail, work, ch, state);
      const mergedAt = this.now().toISOString();
      // The completion time: kept when M3 already wrote it at SMOKE_PASSED.
      save({ mergeSha, mergedAt }, { completedAt: state.completedAt ?? mergedAt });
      logger.info('merge.merged', { ticketId: ticket.id, pr: state.pr!.number, mergeSha });
    }
    if (!state.merge!.trackerDone) {
      // The owner check runs before every tracker write; the merge may have taken a while.
      detail = await this.ownedWhileMerging(ticket);
      const id = Number(ticket.id);
      if (!config.sandbox) store.markLiveWrites(ticket.id);
      // The evidence comment goes first, so the ticket turns Resolved with its evidence on it; it never blocks.
      if (!state.merge!.evidence?.outcome) await this.postEvidence(ticket, id, state, save);
      try {
        await writer.logCompletedWork(id, state.merge!.hours);
      } catch (err) {
        throw new PhaseError(`Could not log the completed work: ${message(err)}`, 'resolve');
      }
      if (!state.finishDateWritten) {
        try {
          await writer.writeFinishDate(id, state.completedAt!);
        } catch (err) {
          throw new PhaseError(`Could not write the Finish Date: ${message(err)}`, FINISH_DATE_STEP);
        }
        save({}, { finishDateWritten: true });
      }
      const resolved = statesFor(config.workItems, detail.type).resolved;
      // The merge time as recorded, so a retry writes the same value; a merge recorded before v0.21 gets it now, once.
      if (!state.merge!.mergedAt) save({ mergedAt: this.now().toISOString() });
      const fields = fieldsFor(config.workItems, detail.type, 'resolved', { '{mergeDate}': state.merge!.mergedAt! });
      try {
        await writer.setState(id, resolved, fields);
      } catch (err) {
        throw new PhaseError(`Could not set the ticket to ${resolved}: ${message(err)}`, 'resolve');
      }
      save({ trackerDone: true });
    }
    if (!state.merge!.issueDone) {
      if (config.codeHost.trackingIssue) await this.appendToTrackingIssue(ticket, detail, ch, state);
      save({ issueDone: true });
    }
    if (!state.merge!.metricsDone) {
      let at: { dir: string; branch: string; baseCommit: string } | null = null;
      try {
        at = await this.host.worktreeFor(store.get(ticket.id)!, detail, work);
      } catch (err) {
        // The line counts need the worktree; the metrics are recorded without them.
        logger.warn('merge.worktree-unavailable', { ticketId: ticket.id, ...errorFields(err) });
      }
      await this.host.recordMetrics(store.get(ticket.id)!, detail.title, work, at, state.completedAt!);
      save({ metricsDone: true });
    }
    if (!state.merge!.cleanup && !state.merge!.cleanupFailed) {
      const removed = await this.removeWorktree(ticket.id, work, ch);
      save(removed ? { cleanup: true } : { cleanupFailed: true, cleanupFailedAt: this.now().toISOString() });
    }
    mustHold(store.setState(ticket.id, 'RESOLVED', 'MERGING'), 'Merge');
    logger.info('ticket.resolved', { ticketId: ticket.id, pr: state.pr!.number, mergeSha: state.merge!.mergeSha, hours: state.merge!.hours, sandbox: config.sandbox });
  }

  /**
   * The acceptance test evidence comment (owner decision 2026-12-09), right
   * after the merge and before the Completed Work, Finish Date and Resolved
   * writes, under the same owner check and live-write mark. One attempt: a
   * failure is logged (`evidence.comment-failed`), recorded, mentioned in a
   * block email of this merge if one follows, and never blocks the
   * resolution. A replay continues from what was recorded (no file uploaded
   * twice, never a second comment).
   */
  private async postEvidence(
    ticket: TicketRow,
    id: number,
    state: WorkState,
    save: (patch: Partial<NonNullable<WorkState['merge']>>) => void,
  ): Promise<void> {
    const { config, writer, logger } = this.deps;
    const record = state.smoke;
    if (!record || !smokeAccepted(record)) {
      logger.warn('evidence.skipped', { ticketId: ticket.id, reason: 'no passed or accepted acceptance test record' });
      save({ evidence: { uploads: [], outcome: 'skipped' } });
      return;
    }
    const progress = state.merge!.evidence ?? { uploads: [] };
    let latest = progress;
    try {
      const done = await postEvidenceComment({
        writer,
        workItemId: id,
        record,
        pr: state.pr!,
        head: state.merge!.head,
        progress,
        sandbox: config.sandbox,
        language: config.language.work,
        save: (p) => {
          latest = p;
          save({ evidence: p });
        },
      });
      save({ evidence: { ...latest, outcome: done.outcome } });
      const fields = { ticketId: ticket.id, uploaded: done.uploaded, skipped: done.skipped.map((s) => `${s.file}: ${s.reason}`) };
      if (done.outcome === 'posted') logger.info('evidence.comment-posted', fields);
      else logger.warn('evidence.comment-unconfirmed', fields);
    } catch (err) {
      logger.warn('evidence.comment-failed', { ticketId: ticket.id, ...errorFields(err) });
      save({ evidence: { ...latest, outcome: 'failed', error: message(err) } });
    }
  }

  /**
   * A failure in MERGING, said in the owner's terms: after the merge, the PR
   * is merged at <sha> and the code is on the base branch, and RETRY
   * continues from the failed step without merging again; before it, nothing
   * was merged (unless the merge's answer was lost: then check the PR).
   */
  private mergeFailure(ticketId: string, err: unknown): PhaseError {
    const { store, config } = this.deps;
    const work = store.get(ticketId)?.work;
    const pr = work?.pr ? `#${work.pr.number}` : '';
    const sha = work?.merge?.mergeSha;
    const phase = err instanceof PhaseError ? err : new PhaseError(message(err), 'merge');
    const context = sha
      ? `Pull request ${pr} is merged at ${sha.slice(0, 12)}: the code is on ${config.codeHost.git.baseBranch}. Reply RETRY to continue from the failed step; the merge is never repeated.`
      : phase.step === MERGE_SHA_PENDING_STEP
        ? `Pull request ${pr} is merged: the code is on ${config.codeHost.git.baseBranch}. Reply RETRY to pick up its merge commit and continue; the merge is never repeated.`
      : phase.step === MERGE_UNCONFIRMED_STEP
        ? `Check whether pull request ${pr} merged before replying RETRY; a merged pull request is detected and never merged again.`
        : `Nothing was merged: the agent did not merge pull request ${pr}.`;
    const evidence = work?.merge?.evidence?.outcome === 'failed' ? ' The acceptance test evidence comment could not be posted on the work item (log evidence.comment-failed); it is not retried.' : '';
    return new PhaseError(`${phase.message} ${context}${evidence}`, phase.step, { blockNow: phase.blockNow, ...(phase.retryAfterMs !== undefined ? { retryAfterMs: phase.retryAfterMs } : {}) });
  }

  /**
   * The squash merge of the ticket's PR, once. A PR already merged (a replay
   * after a crash) gives its merge sha, but only when its branch, base and
   * head are the ticket's (else blocked at once: something else was merged).
   * A closed PR blocks; an open PR whose branch or base is not the ticket's,
   * or whose head is not the reviewed and smoke-tested commit, blocks; the
   * title and body are set again if a workflow changed them; then the merge,
   * pinned to that head.
   */
  private async squashMerge(ticket: TicketRow, detail: WorkItemDetail, work: WorkDeps, ch: CodeHostDeps, state: WorkState): Promise<string> {
    const { config, logger, store } = this.deps;
    const prNumber = state.pr!.number;
    const head = state.merge!.head;
    const branch = state.pushBranch ?? store.get(ticket.id)!.branch;
    const base = config.codeHost.git.baseBranch;
    const pr = await this.codeHostRead('merge', 'Reading the pull request', () => ch.host.getPullRequest(prNumber));
    if (pr.state === 'closed') {
      throw new PhaseError(`Pull request #${prNumber} was closed without being merged. Reopen it, then reply RETRY.`, PR_CLOSED_STEP, { blockNow: true });
    }
    if (pr.headBranch !== branch || pr.baseBranch !== base) {
      logger.error('merge.target-mismatch', { ticketId: ticket.id, pr: prNumber, headBranch: pr.headBranch, baseBranch: pr.baseBranch, expectedBranch: branch, expectedBase: base });
      throw new PhaseError(
        `Pull request #${prNumber} goes from ${pr.headBranch} into ${pr.baseBranch}, not from ${branch} into ${base}${pr.state === 'merged' ? ', and it is already merged: check what was merged by hand' : ''}. The agent did not merge it. Fix the pull request, then reply RETRY.`,
        PR_TARGET_MISMATCH_STEP,
        { blockNow: true },
      );
    }
    if (pr.headSha !== head) {
      logger.error('merge.head-mismatch', { ticketId: ticket.id, pr: prNumber, expected: head, actual: pr.headSha, merged: pr.state === 'merged' });
      throw new PhaseError(
        pr.state === 'merged'
          ? `Pull request #${prNumber} is already merged, but with head ${pr.headSha.slice(0, 12)}, not ${head.slice(0, 12)}, the commit that was reviewed and acceptance-tested: someone merged other code. Check it by hand; the tracker was not updated.`
          : `The head of pull request #${prNumber} is ${pr.headSha.slice(0, 12)}, not ${head.slice(0, 12)}, the commit that was reviewed and acceptance-tested: it was not merged. Find out what was pushed to ${pr.headBranch}, restore it to ${head.slice(0, 12)}, then reply RETRY.`,
        PR_HEAD_MISMATCH_STEP,
        { blockNow: true },
      );
    }
    if (pr.state === 'merged') {
      if (!pr.mergeSha) throw new PhaseError(`Pull request #${prNumber} is merged but its merge commit is not reported yet.`, MERGE_SHA_PENDING_STEP);
      logger.warn('merge.already-merged', { ticketId: ticket.id, pr: prNumber, mergeSha: pr.mergeSha });
      return pr.mergeSha;
    }
    const local = await this.host.worktreeFor(ticket, detail, work);
    const at = { ...local, branch: branch! };
    const text = await this.prText(ticket, detail, work, at, state);
    const differs = await this.assertPrText(ticket, ch, pr, text, 'merge');
    if (differs.length) {
      logger.info('pr.reasserted', { ticketId: ticket.id, pr: prNumber, fields: differs, when: 'before-merge' });
    }
    const commits = await this.host.gitStep(() => work.worktrees.messages(at.dir, at.baseCommit), 'merge');
    const squash = squashText(config.codeHost.merge, { ...ticketRefs(detail), prTitle: text.title, prNumber, prUrl: pr.url, branch: at.branch, commits: blockText(formatCommits(commits), SQUASH_COMMITS_MAX) });
    try {
      const { mergeSha } = await this.codeHostWrite(ticket, ch, 'merge', 'the merge', () => ch.host.mergePullRequest(prNumber, { ...squash, expectedHeadSha: head }));
      return mergeSha;
    } catch (err) {
      if (err instanceof PhaseError && (err.step === CODE_HOST_IDENTITY_STEP || err.step === CODE_HOST_AUTH_STEP)) throw err;
      // A merge whose answer was lost may still have happened: read before failing, never merge twice.
      const after = await ch.host.getPullRequest(prNumber).catch(() => null);
      if (after?.state === 'merged' && after.mergeSha && after.headSha === head) {
        logger.warn('merge.merged-despite-error', { ticketId: ticket.id, pr: prNumber, mergeSha: after.mergeSha });
        return after.mergeSha;
      }
      // An answer from GitHub (a 4xx) means the merge was refused; anything else may have merged unseen.
      const answered = err instanceof PhaseError && err.httpStatus !== undefined && err.httpStatus >= 400 && err.httpStatus < 500;
      if (answered || after?.state === 'open') throw err;
      throw new PhaseError(`The merge call for pull request #${prNumber} failed without an answer (${err instanceof Error ? err.message : String(err)}).`, MERGE_UNCONFIRMED_STEP);
    }
  }

  /**
   * Appends the ticket's block to the end of the tracking issue, once (owner
   * decision): the body is read, and read again right before the write; if it
   * changed in between, the attempt starts over after a short jittered wait
   * (up to TRACKING_ATTEMPTS), so another person's edit is not overwritten as far as
   * the API allows (it has no compare-and-swap). The existing text is kept
   * byte for byte; the block carries a hidden marker with the ticket id and
   * merge sha, so a replay finds it and writes nothing. A body that would
   * pass the size GitHub accepts blocks at once.
   */
  private async appendToTrackingIssue(ticket: TicketRow, detail: WorkItemDetail, ch: CodeHostDeps, state: WorkState): Promise<void> {
    const { config, logger } = this.deps;
    const cfg = config.codeHost.trackingIssue!;
    const repo = cfg.repo ?? config.codeHost.repo;
    const mergeSha = state.merge!.mergeSha!;
    const marker = trackingMarker(ticket.id, mergeSha);
    const block = this.trackingText({ ...ticket, work: state }, detail, { mergeSha, pr: state.pr!, completedAt: state.completedAt ?? this.now().toISOString() });
    const read = () => this.codeHostRead(TRACKING_ISSUE_STEP, 'Reading the tracking issue', () => ch.host.getIssue(repo, cfg.number));
    const sleep = ch.sleep ?? abortableSleep;
    for (let attempt = 1; attempt <= TRACKING_ATTEMPTS; attempt++) {
      if (attempt > 1) await sleep(TRACKING_RETRY_MS + Math.floor(Math.random() * TRACKING_RETRY_MS), ch.signal);
      const first = await read();
      if (first.body.includes(marker)) {
        logger.info('tracking.already-appended', { ticketId: ticket.id, issue: cfg.number });
        return;
      }
      const next = appendTrackingBlock(first.body, marker, block);
      if (next.length > ISSUE_BODY_MAX) {
        throw new PhaseError(
          `The tracking issue ${repo}#${cfg.number} is too long to append to (${next.length} characters with the block; the limit is ${ISSUE_BODY_MAX}). Start a new tracking issue, set codeHost.trackingIssue.number to it, restart, then reply RETRY.`,
          TRACKING_ISSUE_STEP,
          { blockNow: true },
        );
      }
      const again = await read();
      if (again.updatedAt !== first.updatedAt || again.body !== first.body) {
        logger.warn('tracking.issue-changed', { ticketId: ticket.id, issue: cfg.number, attempt });
        continue;
      }
      await this.codeHostWrite(ticket, ch, TRACKING_ISSUE_STEP, 'editing the tracking issue', () => ch.host.editIssueBody(repo, cfg.number, next));
      if (!(await read()).body.includes(marker)) throw new PhaseError(`The block was not found in ${repo}#${cfg.number} after the edit.`, TRACKING_ISSUE_STEP);
      logger.info('tracking.appended', { ticketId: ticket.id, issue: cfg.number });
      return;
    }
    throw new PhaseError(`The tracking issue ${repo}#${cfg.number} kept changing while the agent tried to append its block.`, TRACKING_ISSUE_STEP);
  }

  /**
   * RESOLVED (open item 26): the worktree and the local branch go. The branch
   * leaves the clone's trusted state first, so its deletion is never taken
   * for an isolation problem. Retried with backoff (Windows may hold files
   * for a moment); a failure is logged and returns false, never fatal: the
   * startup sweep tries again.
   */
  async removeWorktree(ticketId: string, work: WorkDeps, ch?: Pick<CodeHostDeps, 'sleep' | 'signal'>): Promise<boolean> {
    const { store, logger } = this.deps;
    return (await removeTicketWorktree(store, work.worktrees, ticketId, store.get(ticketId)!.branch, logger, ch)).ok;
  }

  /**
   * Startup: RESOLVED tickets whose worktree removal failed (or never ran)
   * get one more try, best effort, up to SWEEP_MAX_TICKETS per start: those
   * never tried first, then the oldest failures, so tickets that keep failing
   * do not starve the rest. Returns how many were removed.
   */
  async sweepResolvedWorktrees(work: WorkDeps): Promise<number> {
    const { store, logger } = this.deps;
    const pending = store
      .list()
      .filter((t) => t.state === 'RESOLVED' && t.work.merge && !t.work.merge.cleanup)
      .map((t, i) => ({ t, i, failed: t.work.merge!.cleanupFailed === true, at: t.work.merge!.cleanupFailedAt ?? '' }))
      .sort((a, b) => Number(a.failed) - Number(b.failed) || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || a.i - b.i)
      .map((e) => e.t);
    let n = 0;
    // Bounded, so a long backlog does not hold up the start; the rest are tried at the next start.
    for (const t of pending.slice(0, SWEEP_MAX_TICKETS)) {
      if (this.deps.codeHost?.signal?.aborted) break;
      const removed = await this.removeWorktree(t.id, work, this.deps.codeHost);
      const merge = store.get(t.id)!.work.merge!;
      store.saveWork(t.id, {
        ...store.get(t.id)!.work,
        merge: removed ? { ...merge, cleanup: true, cleanupFailed: undefined, cleanupFailedAt: undefined } : { ...merge, cleanupFailed: true, cleanupFailedAt: this.now().toISOString() },
      });
      if (removed) n++;
    }
    const left = pending.length - n;
    if (left > 0) logger.warn('worktree.cleanup-pending', { count: left });
    return n;
  }

  /** The owner check in MERGING: a ticket no longer the owner's is blocked at once, never REASSIGNED. */
  private async ownedWhileMerging(ticket: TicketRow): Promise<WorkItemDetail> {
    const { reader, config, logger } = this.deps;
    const detail = await reader.getWorkItem(Number(ticket.id));
    if (same(detail.assignedTo, config.owner.email)) return detail;
    logger.error('ticket.reassigned-while-merging', { ticketId: ticket.id, merged: !!this.deps.store.get(ticket.id)?.work.merge?.mergeSha });
    throw new PhaseError(
      `#${ticket.id} is no longer assigned to you. Decide what to do with the ticket, then reply RETRY to continue (the owner check runs again).`,
      MERGING_REASSIGNED_STEP,
      { blockNow: true },
    );
  }

  /**
   * A code-host write: the active gh account is re-verified first (open item
   * 13; a mismatch or an unreadable account blocks at once, nothing
   * written), then the write; its failure is classified (codeHostFailure).
   */
  private async codeHostWrite<T>(ticket: TicketRow, ch: CodeHostDeps, step: string, what: string, fn: () => Promise<T>): Promise<T> {
    const { config, logger } = this.deps;
    let login: string;
    try {
      login = await ch.identity.activeLogin();
    } catch (err) {
      logger.error('codehost.identity-unreadable', { ticketId: ticket.id, step, ...errorFields(err) });
      if (!(err instanceof CodeHostApiError && err.options.authFailed)) {
        // A timeout, network error or server error: the usual retries.
        throw new PhaseError(`Could not read the active gh account before ${what}, so nothing was written: ${message(err)}.`, CODE_HOST_IDENTITY_STEP);
      }
      throw new PhaseError(
        `Could not read the active gh account before ${what}, so nothing was written: ${message(err)}. Check "gh auth status" on the runner (log in with "gh auth login", or switch with "gh auth switch"), then reply RETRY.`,
        CODE_HOST_IDENTITY_STEP,
        { blockNow: true },
      );
    }
    if (!same(login, config.owner.githubAccount)) {
      logger.error('codehost.identity-mismatch', { ticketId: ticket.id, step, expected: config.owner.githubAccount, active: excerpt(login, LOGIN_EXCERPT_MAX) });
      throw new PhaseError(
        `The active gh account is "${excerpt(login, LOGIN_EXCERPT_MAX)}", not owner.githubAccount "${config.owner.githubAccount}", so nothing was written (${what}). Switch back with "gh auth switch", then reply RETRY.`,
        CODE_HOST_IDENTITY_STEP,
        { blockNow: true },
      );
    }
    // Live: the attempt is recorded before anything is sent, so a crash before hostMode is saved still leaves a trace.
    if (!config.sandbox) this.deps.store.markLiveWrites(ticket.id);
    try {
      return await fn();
    } catch (err) {
      throw this.codeHostFailure(ticket.id, step, `The code-host write failed (${what})`, err);
    }
  }

  /** A code-host read; its failure is classified (codeHostFailure). */
  private async codeHostRead<T>(step: string, what: string, fn: () => Promise<T>, ticketId: string | null = null): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw this.codeHostFailure(ticketId, step, `${what} failed`, err);
    }
  }

  /**
   * Turns a code-host failure into a PhaseError: not logged in (401) blocks
   * at once with how to log in; a rate limit (429, or 403 with a rate-limit
   * answer) is retried no sooner than its Retry-After (capped at an hour); a
   * refusal that a retry cannot fix (403, 404, 405, 409, 422) blocks at once
   * with the status and what to check; anything else is retried normally.
   */
  private codeHostFailure(ticketId: string | null, step: string, what: string, err: unknown): PhaseError {
    const { logger } = this.deps;
    const text = `${what}: ${message(err)}`;
    if (!(err instanceof CodeHostApiError)) return new PhaseError(text, step);
    const status = err.status;
    logger.warn('codehost.call-failed', { ticketId, step, status, rateLimited: err.options.rateLimited === true });
    if (err.options.authFailed || status === 401) {
      return new PhaseError(`${text}. gh is not logged in or its token was refused: run "gh auth login" (or "gh auth switch" to owner.githubAccount) on the runner, then reply RETRY.`, CODE_HOST_AUTH_STEP, { blockNow: true, httpStatus: status ?? undefined });
    }
    if (err.options.rateLimited || status === 429) {
      const after = err.options.retryAfterSeconds;
      return new PhaseError(`${text}. Rate limited by the code host; retried later.`, step, {
        httpStatus: status ?? undefined,
        ...(after !== undefined ? { retryAfterMs: Math.min(Math.max(1, after) * SECOND_MS, MAX_RETRY_AFTER_MS) } : {}),
      });
    }
    // A 405 at the merge is retried only when GitHub's own answer (never the request path) says the branch moved under
    // it; any other 405 (required checks or reviews, a conflict, squash merges disabled, a rule) blocks at once.
    const passing405 = status === 405 && step === 'merge' && MERGE_PASSING.test(err.options.answer ?? '');
    const hint = err.options.refusal ?? (status === null || passing405 ? undefined : REFUSAL_HINTS[status]);
    if (hint) return new PhaseError(`${text}. ${status === null ? '' : `HTTP ${status}: `}${hint} Then reply RETRY.`, step, { blockNow: true, ...(status === null ? {} : { httpStatus: status }) });
    return new PhaseError(text, step, status === null ? {} : { httpStatus: status });
  }
}

/**
 * The 405 answers to a merge that pass with a retry: the base or head branch
 * moved during the call ("Base branch was modified. Review and try the merge
 * again."). Every other 405 needs the owner, so an unknown answer blocks.
 */
const MERGE_PASSING = /\b(?:base|head) branch was modified\b/i;

/** What to check for a code-host refusal that a retry cannot fix. */
const REFUSAL_HINTS: Readonly<Record<number, string>> = {
  403: 'the gh account may not do this; check its access to codeHost.repo (and to the tracking issue repository).',
  404: 'not found or not visible to the gh account; check codeHost.repo, the pull request or issue number, and the account’s access.',
  405: 'GitHub will not merge the pull request; check its required reviews, checks and conflicts.',
  409: 'the pull request changed meanwhile (its head moved, or it conflicts); check it.',
  422: 'GitHub refused the request as invalid (for example the branch is missing, a pull request already exists, or a body is too long); check the pull request.',
};

/** Which of the PR's title and body differ from what the templates give (line endings and outer whitespace ignored). */
function prTextDiffers(pr: Pick<PullRequest, 'title' | 'body'>, wanted: PullRequestText): string[] {
  const norm = (t: string) => t.replace(/\r\n?/g, '\n').trim();
  const out: string[] = [];
  if (pr.title.trim() !== wanted.title.trim()) out.push('title');
  if (norm(pr.body) !== norm(wanted.body)) out.push('body');
  return out;
}

/** "yyyy-MM-dd" of an instant in a time zone. */
function localDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
