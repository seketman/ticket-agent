/**
 * Ports: the only interfaces the core depends on. Adapters are chosen by
 * config. Each port is split into the slice a milestone needs, so an adapter
 * implements exactly what it supports and nothing is faked.
 *
 * Implemented: `WorkItemReader`, `WorkItemDetailReader` and `WorkItemWriter`
 * (Azure DevOps; a sandbox writer records instead of sending),
 * `CodeHostIdentity`, `CodeHostOperations` (GitHub through `gh` and git; M4: a
 * sandbox code host records instead of sending) and `StatusPublisher`
 * (GitHub), `AppRunner`, and `ApprovalMailbox` / `Notifier` (the local
 * mailbox; Graph is deferred). The rest is declared here for later milestones.
 */

// Type-only, so erased at runtime: no import cycle with poller.ts, which imports this module.
import type { PollerHaltReason } from './poller.js';
import type { ClaudeAuthProblem, ClaudeAuthWarning } from './claudeAuth.js';

// ---------------------------------------------------------------- work items

export interface Identity {
  /** Unique name as the service reports it: an email or UPN for DevOps, a login for GitHub. */
  uniqueName: string;
  displayName?: string;
}

export interface WorkItemSummary {
  id: number;
  title: string;
  state: string;
  type: string;
  /** Unique name of the assignee as returned by the tracker. */
  assignedTo: string | null;
  changedDate: string;
  url: string;
}

export interface WorkItemDetail extends WorkItemSummary {
  description: string;
  acceptanceCriteria?: string;
  /** The parent (user story), with its acceptance criteria when it has any. */
  parent?: WorkItemSummary & { acceptanceCriteria?: string };
  attachments: Array<{ name: string; url: string }>;
  fields: Record<string, unknown>;
}

export interface TimeRange {
  /** ISO 8601, UTC. */
  start: string;
  /** ISO 8601, UTC. */
  finish: string;
}

/** Read side of the tracker. Every query is bound to the owner by the adapter. */
export interface WorkItemReader {
  /** The identity the credentials authenticate as. */
  whoAmI(): Promise<Identity>;
  /** Field reference names from `names` that do not exist in the project. */
  missingFields(names: string[]): Promise<string[]>;
  /** New tickets assigned to the owner, per the configured named query. */
  findNewAssignments(): Promise<WorkItemSummary[]>;
}

/**
 * Adapters mark errors caused by a refused credential with `authFailure: true`,
 * so the core can back off without knowing the adapter's error types.
 */
export function isAuthFailure(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { authFailure?: unknown }).authFailure === true;
}

/** Full read side, needed from M1 on (analysis, reassignment checks). */
export interface WorkItemDetailReader {
  getWorkItem(id: number): Promise<WorkItemDetail>;
}

/** Write side. Orchestrator-only; the model never holds these permissions. */
export interface WorkItemWriter {
  /**
   * Sets the state; `fields` (field name → value, from `workItems.stateFields`) go in the same update,
   * for workflow rules that require them on that transition.
   */
  setState(id: number, state: string, fields?: Readonly<Record<string, string>>): Promise<void>;
  /** At APPROVE: Original Estimate and Start Date (ISO 8601 UTC, the approval time). No Finish Date. */
  writeEstimate(id: number, hours: number, startDate: string): Promise<void>;
  /** At completion (M4: the Resolved point): Finish Date (ISO 8601 UTC). */
  writeFinishDate(id: number, finishDate: string): Promise<void>;
  /** At Resolved (M4): Completed Work = `hours` and Remaining Work = 0. A set, not an add: a replay writes the same values. */
  logCompletedWork(id: number, hours: number): Promise<void>;
  addComment(id: number, markdown: string): Promise<void>;
  /** An HTML comment on the work item (the acceptance test evidence at the merge). */
  addHtmlComment(id: number, html: string): Promise<void>;
  /**
   * Uploads a file as an attachment meant for work item `id` (the upload itself is not linked to it:
   * addAttachmentRelations does that); returns its id and URL.
   */
  uploadAttachment(id: number, fileName: string, bytes: Uint8Array): Promise<UploadedAttachment>;
  /** Links uploaded attachments to the work item (`AttachedFile` relations), all in one write. */
  addAttachmentRelations(id: number, attachments: ReadonlyArray<{ url: string; comment: string }>): Promise<void>;
}

/** A work item attachment as the tracker reports it after an upload. */
export interface UploadedAttachment {
  id: string;
  url: string;
}

export type WorkItemTracker = WorkItemReader & WorkItemDetailReader & WorkItemWriter;

// ----------------------------------------------------------------- code host

export interface CodeHostIdentity {
  /** The login of the account the code host CLI/API is currently using. */
  activeLogin(): Promise<string>;
}

/** A pull request as the code host reports it. */
export interface PullRequest {
  number: number;
  /** Web URL. */
  url: string;
  headBranch: string;
  baseBranch: string;
  /** The commit the PR's head branch points at. */
  headSha: string;
  title: string;
  body: string;
  state: 'open' | 'merged' | 'closed';
  /** The merge commit (the squash commit), once merged. */
  mergeSha: string | null;
}

/** An issue body as last read, with the time it last changed (for a re-read before writing). */
export interface IssueSnapshot {
  body: string;
  updatedAt: string;
}

/**
 * A code-host API call that failed with an answer: the HTTP status when known,
 * and what the workflow needs to decide between retrying and blocking.
 */
export class CodeHostApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly options: {
      retryAfterSeconds?: number;
      rateLimited?: boolean;
      authFailed?: boolean;
      /** A refusal a retry cannot fix, with what to check (e.g. a push that is not a fast-forward). */
      refusal?: string;
      /** What the code host itself answered (its message, else the response body), without the request line or path. */
      answer?: string;
    } = {},
  ) {
    super(message);
    this.name = 'CodeHostApiError';
  }
}

/**
 * Code-host writes and the reads they depend on (M4). Orchestrator-only: the
 * model never holds them. The caller re-verifies the identity (CodeHostIdentity)
 * before every write; a sandbox adapter records the writes instead.
 */
export interface CodeHostOperations {
  /**
   * Pushes `sha` to `refs/heads/<branch>` at the explicit `url` (never through
   * the clone's remote, whose push URL is blocked), from the worktree `dir`.
   */
  pushBranch(input: { dir: string; url: string; branch: string; sha: string }): Promise<void>;
  /** The open pull request from `headBranch` into `baseBranch`, or null. */
  findOpenPullRequest(headBranch: string, baseBranch: string): Promise<PullRequest | null>;
  getPullRequest(prNumber: number): Promise<PullRequest>;
  openPullRequest(input: { headBranch: string; baseBranch: string; title: string; body: string }): Promise<PullRequest>;
  editPullRequest(prNumber: number, input: { title: string; body: string }): Promise<void>;
  /**
   * Squash-merges the PR with the given commit subject and body, only if its
   * head is still `expectedHeadSha` (the code host refuses otherwise). Returns
   * the merge commit.
   */
  mergePullRequest(prNumber: number, input: { subject: string; body: string; expectedHeadSha: string }): Promise<{ mergeSha: string }>;
  /** Comments `comment` on the PR, then closes it unmerged (a PR superseded by a new one). */
  closePullRequest(prNumber: number, comment: string): Promise<void>;
  getIssue(repo: string, issueNumber: number): Promise<IssueSnapshot>;
  editIssueBody(repo: string, issueNumber: number, body: string): Promise<void>;
}

export type CodeHost = CodeHostIdentity & CodeHostOperations;

// ------------------------------------------------------------------- mailbox

export interface OutgoingMail {
  subject: string;
  /** HTML body. */
  body: string;
  attachments?: Array<{ name: string; contentType: string; contentBase64: string }>;
}

export interface SentMail {
  internetMessageId: string;
  conversationId: string;
}

export interface IncomingReply {
  internetMessageId: string;
  conversationId: string;
  inReplyTo: string[];
  from: string;
  subject: string;
  /** New text only, without the quoted original. */
  uniqueBody: string;
  receivedAt: string;
  headers: Record<string, string>;
}

export interface ApprovalMailbox {
  whoAmI(): Promise<Identity>;
  /** Sends from the owner's mailbox to itself. */
  sendToOwner(mail: OutgoingMail): Promise<SentMail>;
  /** Replies in the gate email's conversation received after `since`. */
  listReplies(conversationId: string, since: string): Promise<IncomingReply[]>;
  /** Threads related to a ticket, for the analyze phase. */
  searchThreads(query: string, limit: number): Promise<Array<{ subject: string; preview: string; url: string }>>;
}

// ------------------------------------------------------------- design source

export interface DesignFrame {
  url: string;
  name: string;
  screenshotPath?: string;
}

export interface DesignSource {
  /** Resolves design links found in ticket text to frames. */
  resolveLinks(text: string): Promise<DesignFrame[]>;
}

// ----------------------------------------------------------------- app runner

/** One app process the runner started. */
export interface AppProcessInfo {
  name: string;
  pid: number;
}

/** What `onSpawn` reports: the process, and the program spawned (the shell: cmd.exe or /bin/sh), to check a later read against. */
export interface SpawnedAppProcess extends AppProcessInfo {
  program?: string;
}

/** What `AppSession.stop()` found: every tree killed and every port free again, or not. */
export interface AppStopReport {
  /** True when every process ended and every configured port is free. */
  ok: boolean;
  /** Names of processes that did not end after the kill. */
  stillRunning: string[];
  /** Ports still accepting connections after the stop. */
  busyPorts: number[];
}

/** Redacted output tails, per setup command and per start entry. */
export interface AppOutput {
  name: string;
  kind: 'setup' | 'start';
  /** Redacted tail of stdout and stderr. */
  tail: string;
}

/** A running app, started by `AppRunner.start`. */
export interface AppSession {
  processes: AppProcessInfo[];
  /** Entries whose process has ended, with the exit code (null when killed by a signal). */
  exited(): Array<{ name: string; code: number | null }>;
  /** Kills every process tree (always safe to call again) and checks the ports. */
  stop(): Promise<AppStopReport>;
  output(): AppOutput[];
}

/** Why `AppRunner.start` refused or failed; `step` maps to the ticket's block step. */
export class AppStartError extends Error {
  constructor(
    message: string,
    readonly step: 'app-setup' | 'app-start' | 'app-port-busy' | 'app-orphan',
    readonly output: AppOutput[] = [],
  ) {
    super(message);
    this.name = 'AppStartError';
  }
}

export interface AppStartOptions {
  /** Base environment of every process (the model environment). */
  env: NodeJS.ProcessEnv;
  /** Aborting (shutdown) stops everything started so far. */
  signal?: AbortSignal;
  /** Called with each process as soon as it is spawned, so its pid can be recorded. */
  onSpawn?: (proc: SpawnedAppProcess) => void;
}

/**
 * Starts the project app from a ticket's worktree (design: App runner (M3)):
 * setup commands, then each start entry until healthy. Refuses when a port
 * is busy; on any failure it stops what it started before throwing
 * AppStartError.
 */
export interface AppRunner {
  /** Ports the app uses (health URLs and extra ports). */
  ports(): number[];
  /** Ports that accept a connection now (someone listens). */
  busyPorts(): Promise<number[]>;
  start(worktree: string, options: AppStartOptions): Promise<AppSession>;
}

// ------------------------------------------------------------------- notifier

export type NotificationKind = 'startup' | 'error' | 'blocked' | 'auth-expiry' | 'digest' | 'reassigned' | 'overlap';

export interface Notifier {
  notify(kind: NotificationKind, subject: string, body: string): Promise<void>;
}

// ------------------------------------------------------------------ heartbeat

export type HeartbeatState = 'running' | 'halted' | 'stopped';

/** Why a halted orchestrator stopped: the poller's own reasons, never free text. */
export type HeartbeatHaltReason = PollerHaltReason;

/**
 * The status the orchestrator publishes so the owner can check, from another
 * machine, that it is alive. Process and counter data only: never work item
 * ids or titles, emails, URLs, host names or any other client data.
 */
export interface HeartbeatStatus {
  schemaVersion: 1;
  state: HeartbeatState;
  /** Only when `state` is 'halted', and only a known reason (see POLLER_HALT_REASONS). */
  reason?: HeartbeatHaltReason;
  /** ISO 8601, UTC. */
  updatedAt: string;
  /** ISO 8601, UTC: when this orchestrator process started. */
  startedAt: string;
  pid: number;
  app: { version: string };
  node: string;
  platform: string;
  poller: {
    /** Last poll that reached the tracker (skipped polls outside the run window do not count). */
    lastPollAt: string | null;
    lastPollOk: boolean | null;
    consecutiveAuthFailures: number;
    insideRunWindow: boolean;
    /** Days until the DevOps PAT expiry date; null when unknown. */
    patExpiresInDays: number | null;
  };
  inbox: { pendingCount: number | null };
  heartbeat: { patExpiresInDays: number | null };
  /** Last Claude login check; null before the first one or when the workflow is off. Never the account itself. */
  claudeAuth: { ok: boolean; problem: ClaudeAuthProblem | null; warning: ClaudeAuthWarning | null; daysLeft: number | null } | null;
  /** The worker; null when the workflow is off (or its counters could not be read). */
  worker: WorkerHeartbeat | null;
}

/** Why the worker claims nothing: fixed codes only, so the heartbeat never carries free text. */
export const WORKER_PAUSE_REASONS = ['claude-auth', 'repo-unavailable'] as const;
export type WorkerPauseReason = (typeof WORKER_PAUSE_REASONS)[number];

/** The worker's part of the heartbeat: codes and counters, never ticket ids, titles or errors. */
export interface WorkerHeartbeat {
  pausedFor: WorkerPauseReason | null;
  /** Tickets waiting on the owner's RETRY. */
  blockedCount: number;
  /** Events ever dead-lettered. */
  deadLetterCount: number;
  /** ISO 8601, UTC: when the last event finished being handled (done or failed). */
  lastHandledAt: string | null;
}

/** Writes the heartbeat status somewhere the owner can read it without an inbound port. */
export interface StatusPublisher {
  publish(status: HeartbeatStatus): Promise<void>;
}

/** Read-only probe used by `check`: proves the credential can see the status location, without writing. */
export interface StatusPublisherAccess {
  checkAccess(): Promise<{ private: boolean }>;
}
