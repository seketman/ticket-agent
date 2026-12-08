/**
 * Ports: the only interfaces the core depends on. Adapters are chosen by
 * config. Each port is split into the slice a milestone needs, so an adapter
 * implements exactly what it supports and nothing is faked.
 *
 * Implemented: `WorkItemReader`, `WorkItemDetailReader` and `WorkItemWriter`
 * (Azure DevOps; a sandbox writer records instead of sending),
 * `CodeHostIdentity` and `StatusPublisher` (GitHub), and `ApprovalMailbox` /
 * `Notifier` (the local mailbox; Graph is deferred). The rest is declared here
 * for later milestones.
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
  parent?: WorkItemSummary;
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
  getRange(id: number): Promise<TimeRange | null>;
}

/** Write side. Orchestrator-only; the model never holds these permissions. */
export interface WorkItemWriter {
  setState(id: number, state: string): Promise<void>;
  writeEstimate(id: number, hours: number, range: TimeRange): Promise<void>;
  writeRange(id: number, range: TimeRange): Promise<void>;
  logCompletedWork(id: number, hours: number, range: TimeRange): Promise<void>;
  addComment(id: number, markdown: string): Promise<void>;
}

export type WorkItemTracker = WorkItemReader & WorkItemDetailReader & WorkItemWriter;

// ----------------------------------------------------------------- code host

export interface CodeHostIdentity {
  /** The login of the account the code host CLI/API is currently using. */
  activeLogin(): Promise<string>;
}

export interface PullRequest {
  number: number;
  url: string;
  headBranch: string;
  baseBranch: string;
  state: 'open' | 'merged' | 'closed';
  mergeable: boolean | null;
}

export interface CodeHostOperations {
  ensureClone(targetDir: string): Promise<void>;
  createBranch(repoDir: string, branch: string, fromBranch: string): Promise<void>;
  findPullRequest(headBranch: string): Promise<PullRequest | null>;
  openPullRequest(input: { headBranch: string; baseBranch: string; title: string; body: string }): Promise<PullRequest>;
  /** Orchestrator-only. Must be idempotent: merging an already-merged PR is a no-op. */
  mergePullRequest(prNumber: number): Promise<void>;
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

export interface AppRunner {
  /** Starts every configured process from `workdir` and waits for health checks. */
  start(workdir: string): Promise<void>;
  healthy(): Promise<boolean>;
  stop(): Promise<void>;
}

// ------------------------------------------------------------------- notifier

export type NotificationKind = 'startup' | 'error' | 'blocked' | 'auth-expiry' | 'digest' | 'reassigned' | 'overlap' | 'review-clean';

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
