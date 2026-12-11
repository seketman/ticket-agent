import { spawnSync } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from './config/schema.js';
import { AzureDevOpsHttp, type FetchFn } from './adapters/azure-devops/http.js';
import { AzureDevOpsWorkItemDetailReader } from './adapters/azure-devops/workItemDetails.js';
import { AzureDevOpsWorkItemReader } from './adapters/azure-devops/workItemReader.js';
import { AzureDevOpsWorkItemWriter } from './adapters/azure-devops/workItemWriter.js';
import { LocalMailbox, localMailboxPaths } from './adapters/local/mailbox.js';
import { SandboxWorkItemWriter } from './adapters/sandbox/workItemWriter.js';
import { SandboxCodeHost } from './adapters/sandbox/codeHost.js';
import { GhCodeHost } from './adapters/github/codeHost.js';
import { checkGuard, credentialPaths, guardCommand, modelEnvironment, runClaude, type ProtectedPaths, type RunGuard } from './core/claude.js';
import { CommandAppRunner } from './adapters/app/commandAppRunner.js';
import { isInside, safeId, segmentMatcher, splitDirPattern } from './core/pathUtil.js';
import { AgentClone } from './adapters/git/agentClone.js';
import { BaselineWorktree } from './adapters/git/baselineWorktree.js';
import { TicketWorktrees } from './adapters/git/worktrees.js';
import { DbBaselineCache } from './core/testBaseline.js';
import { runTestCommands } from './core/testRunner.js';
import { assertNoApiKey, ClaudeAuthMonitor, type ClaudeAuthStatus } from './core/claudeAuth.js';
import { Worker } from './core/worker.js';
import { type CodeHostDeps, type PreparedRepo, SHELL_NEEDS_SANDBOX, TicketWorkflow, unisolatedShellExpired } from './core/workflow.js';
import { escapeHtml } from './core/html.js';
import { activeUnisolatedShell, unisolatedShellNotice, unisolatedShellState } from './core/unisolatedShell.js';
import { githubRepoOf, protectedRemoteRefusal } from './core/codeHostText.js';
import { MINUTE_MS } from './core/time.js';
import type { RunWindow } from './core/runWindow.js';
import { GhIdentity } from './adapters/github/ghIdentity.js';
import { GitHubStatusPublisher } from './adapters/github/statusPublisher.js';
import { appVersion, buildHeartbeatStatus, Heartbeat, heartbeatTarget } from './core/heartbeat.js';
import { warnIfHooksMissing } from './core/hooksCheck.js';
import { verifyOwnerIdentity } from './core/identity.js';
import { acquireLock } from './core/lock.js';
import { dataPaths, type DataPaths } from './core/ownerHash.js';
import { patExpiryStatus } from './core/patExpiry.js';
import { AssignmentPoller, type PollerHaltReason } from './core/poller.js';
import type {
  CodeHostIdentity,
  StatusPublisher,
  StatusPublisherAccess,
  WorkItemDetailReader,
  WorkerHeartbeat,
  WorkItemReader,
  WorkItemWriter,
} from './core/ports.js';
import { childEnv, childProcesses, killTreeAsync, runProcess, scrubbedRunner, type ProcessRunner } from './core/process.js';
import { CHILDREN_STOP_BOUND_MS, type ChildRegistry } from './core/childRegistry.js';
import { processInspector } from './core/processInfo.js';
import { createJsonlLogger, errorFields, type Logger } from './logging/logger.js';
import { registerSecret } from './logging/redact.js';
import { DpapiSecretBackend } from './secrets/dpapi.js';
import { CompositeSecretStore, type SecretStore } from './secrets/secretStore.js';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './storage/db.js';
import { Inbox } from './storage/inbox.js';
import { TicketStore } from './storage/ticketStore.js';

export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupError';
  }
}

/** Every secret ref in use. `env:` ones are removed from child process environments. A disabled heartbeat's ref is not in use. */
export function secretRefs(config: Config): string[] {
  const mailboxRef = config.mailbox.adapter === 'graph' ? config.mailbox.auth.secretRef : '';
  return [config.workItems.auth.secretRef, mailboxRef, heartbeatTarget(config)?.auth.secretRef ?? ''].filter(Boolean);
}

export function createSecretStore(paths: DataPaths): SecretStore {
  return new CompositeSecretStore({
    env: process.env,
    // In-process DPAPI: no child process (see src/secrets/dpapi.ts).
    dpapi: platform() === 'win32' ? new DpapiSecretBackend(paths.secrets) : undefined,
  });
}

export interface Adapters {
  workItems: WorkItemReader;
  workItemDetails: WorkItemDetailReader;
  /** Live tracker writes. Absent in sandbox mode, so nothing can reach the tracker by mistake. */
  liveWriter?: WorkItemWriter;
  codeHost: CodeHostIdentity;
  /** Present only when the heartbeat is enabled. */
  statusPublisher?: StatusPublisher & StatusPublisherAccess;
}

export async function buildAdapters(
  config: Config,
  secrets: SecretStore,
  logger: Logger,
  io: { fetchFn?: FetchFn; run?: ProcessRunner } = {},
): Promise<Adapters> {
  const pat = await secrets.resolve(config.workItems.auth.secretRef);
  // Logs, and the CLI's top-level error output, never show the PAT or its Basic header.
  registerSecret(pat);
  logger.redact(pat);
  const http = new AzureDevOpsHttp(config.workItems.organizationUrl, pat, io.fetchFn);
  const heartbeat = heartbeatTarget(config);
  let statusPublisher: GitHubStatusPublisher | undefined;
  if (heartbeat) {
    const token = await secrets.resolve(heartbeat.auth.secretRef);
    registerSecret(token);
    logger.redact(token);
    statusPublisher = new GitHubStatusPublisher({ repo: heartbeat.repo, path: heartbeat.path, token, fetchFn: io.fetchFn });
  }
  return {
    workItems: new AzureDevOpsWorkItemReader(http, config.workItems, config.owner.email, logger),
    workItemDetails: new AzureDevOpsWorkItemDetailReader(http, config.workItems),
    ...(config.sandbox ? {} : { liveWriter: new AzureDevOpsWorkItemWriter(http, config.workItems) }),
    // Children never inherit env: secrets (e.g. the PAT); see scrubbedRunner.
    codeHost: new GhIdentity(scrubbedRunner(io.run ?? runProcess, secretRefs(config))),
    ...(statusPublisher ? { statusPublisher } : {}),
  };
}

/**
 * Startup checks, in order. Any failure throws and the orchestrator does not start:
 * 1. PAT not expired (warns inside `auth.expiryWarnDays`).
 * 2. Every credential authenticates as the owner.
 * 3. Every configured field reference name exists in the project.
 */
export async function preflight(config: Config, adapters: Adapters, logger: Logger, now = new Date()): Promise<void> {
  const expiry = patExpiryStatus(config.workItems.auth.expiresAt, config.auth.expiryWarnDays, now);
  if (expiry.status === 'expired') {
    throw new StartupError(
      `The DevOps PAT expired (workItems.auth.expiresAt = ${config.workItems.auth.expiresAt}). Create a new one, store it with "secret set", and update expiresAt.`,
    );
  }
  if (expiry.status === 'expiring') {
    logger.warn('auth.pat-expiring', { daysLeft: expiry.daysLeft, expiresAt: config.workItems.auth.expiresAt });
  }

  await verifyOwnerIdentity(config.owner, adapters);
  logger.info('identity.verified');

  const fieldNames = Object.values(config.workItems.fields);
  const missing = await adapters.workItems.missingFields(fieldNames);
  if (missing.length) {
    throw new StartupError(
      `These workItems.fields reference names do not exist in the project: ${missing.join(', ')}. Fix them in config.local.json.`,
    );
  }
  logger.info('fields.verified', { count: fieldNames.length });
}

export interface RunningOrchestrator {
  /** Stops polling, closes the database and frees the owner lock. Idempotent; never skips the release. */
  stop(): Promise<void>;
  /**
   * Shutdown cannot wait (console closing, or a second signal): the event in
   * progress is given up at once and every child tree is killed now. stop()
   * still has to be called. Idempotent.
   */
  abortNow?(): void;
  /** Settles when the orchestrator stops by itself (e.g. the PAT expired while running). Never settles after stop(). */
  halted: Promise<PollerHaltReason>;
}

/** Exit code when the orchestrator halted by itself, so Task Scheduler's restart-on-failure applies. */
export const EXIT_HALTED = 2;

// SIGBREAK: Ctrl+Break on Windows. SIGHUP: the Windows console window is closing (Windows ends the process a few seconds later).
export const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const;

/** Signals that leave no time to wait for the event in progress: its children are killed at once. */
export const URGENT_SIGNALS: ReadonlySet<string> = new Set(['SIGHUP']);

/**
 * Waits for a shutdown signal or a halt, whichever comes first, then stops the
 * orchestrator. Returns the process exit code: 0 after a signal,
 * EXIT_HALTED after a halt. The listeners stay until stop() finished, so a
 * second Ctrl+C does not kill the process with its children still running
 * (issue #1): it, or a console close, calls `abortNow` instead.
 */
export async function runUntilStopped(
  orchestrator: RunningOrchestrator,
  signals: Pick<EventEmitter, 'on' | 'off'> = process,
): Promise<number> {
  let resolveSignal!: () => void;
  const signalled = new Promise<'signal'>((resolve) => (resolveSignal = () => resolve('signal')));
  let seen = false;
  const handlers = SHUTDOWN_SIGNALS.map((name) => {
    const handler = () => {
      if (seen || URGENT_SIGNALS.has(name)) orchestrator.abortNow?.();
      seen = true;
      resolveSignal();
    };
    signals.on(name, handler);
    return [name, handler] as const;
  });
  try {
    const outcome = await Promise.race([signalled, orchestrator.halted.then(() => 'halted' as const)]);
    await orchestrator.stop();
    return outcome === 'halted' ? EXIT_HALTED : 0;
  } finally {
    for (const [name, handler] of handlers) signals.off(name, handler);
  }
}

/**
 * The last line of defence (issue #1): when the process exits with child
 * trees still tracked (a path that skipped stop(), or one whose stop could
 * not wait), they are killed synchronously. Returns the uninstaller.
 */
export function killChildrenOnExit(children: ChildRegistry = childProcesses, emitter: Pick<EventEmitter, 'once' | 'off'> = process): () => void {
  const onExit = () => {
    children.killAllSync();
  };
  emitter.once('exit', onExit);
  return () => emitter.off('exit', onExit);
}

/**
 * Stops every child tree still tracked, bounded, and logs
 * `shutdown.children-stopped` with the counts (and the pids and labels of
 * any still running). Never throws.
 */
export async function stopChildren(children: ChildRegistry, logger: Pick<Logger, 'info' | 'error'>, boundMs: number = CHILDREN_STOP_BOUND_MS): Promise<void> {
  const report = await children.stopAll(boundMs);
  const fields = { count: report.count, stopped: report.stopped, stillRunning: report.stillRunning.length };
  if (report.stillRunning.length) logger.error('shutdown.children-stopped', { ...fields, processes: report.stillRunning });
  else logger.info('shutdown.children-stopped', fields);
}

/** Seams for tests; production uses the defaults. */
export interface OrchestratorDeps {
  logger?: Logger;
  secrets?: SecretStore;
  fetchFn?: FetchFn;
  run?: ProcessRunner;
  openDb?: (file: string) => DatabaseSync;
  /** This package's directory; when given, a missing git-hooks install is logged as a warning. */
  packageDir?: string;
  /** Upper bound for the final heartbeat publish in stop(). */
  heartbeatStopTimeoutMs?: number;
  /** The config file; model runs are denied access to it. */
  configFile?: string;
  /** Worker tick, for tests. */
  workerTickMs?: number;
  /** Upper bound for stop() to wait for the event in progress before killing its children. */
  workerStopTimeoutMs?: number;
  /** Environment checked for variables that must not be set; defaults to this process's. */
  env?: NodeJS.ProcessEnv;
  /** Clock for startup decisions (the owner's unisolated-shell exception); defaults to the system clock. */
  now?: () => Date;
  /** The tracked child trees stopped at shutdown; defaults to every child this process spawns. */
  children?: ChildRegistry;
}

/**
 * `agent.command` is "claude" (looked up on PATH) or a full path. A path must
 * exist: the scheduled task's PATH can differ from an interactive shell's, and
 * a missing program would only surface at the first model run.
 */
export function assertAgentCommand(command: string, os: NodeJS.Platform = platform(), exists: (p: string) => boolean = existsSync): void {
  if (os === 'win32') {
    // A scheduled task's PATH differs from an interactive shell's, and only a real .exe spawns without a shell.
    if (!path.win32.isAbsolute(command) || !/\.exe$/i.test(command)) {
      throw new StartupError(`On Windows agent.command must be the full path of claude.exe (got "${command}").`);
    }
    if (!exists(command)) throw new StartupError(`agent.command "${command}" does not exist.`);
    return;
  }
  const isPath = path.isAbsolute(command) || command.includes('/') || command.includes('\\');
  if (isPath && !exists(command)) {
    throw new StartupError(`agent.command "${command}" does not exist. Set it to the full path of the Claude Code executable.`);
  }
}

/**
 * A runner whose children are all killed when `signal` aborts. Shutdown aborts
 * it once the worker's drain bound has passed, so a hung model run or git
 * call cannot hold the owner lock forever.
 */
export function abortableRunner(run: ProcessRunner, signal: AbortSignal): ProcessRunner {
  return (command, args, options = {}) => run(command, args, { ...options, signal });
}

/** The PreToolUse guard hook shipped with this package (hooks/pretooluse-guard.mjs), from src/ and from dist/ alike. */
export const GUARD_HOOK_SCRIPT = fileURLToPath(new URL('../hooks/pretooluse-guard.mjs', import.meta.url));

/** Environment for git: no secrets, and never an interactive prompt (terminal or credential manager). */
export function gitEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // GIT_CONFIG_NOSYSTEM: the system-wide gitconfig (writable by an admin, not by the agent) adds nothing to the orchestrator's git.
  return { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_CONFIG_NOSYSTEM: '1' };
}

/**
 * The ticket worktrees of the agent's clone, as the workflow and `reset` use them: git without
 * prompts and without the `env:` secrets, and the base and protected branches never deleted.
 */
export function ticketWorktrees(config: Config, paths: DataPaths, run: ProcessRunner, logger: Logger): TicketWorktrees {
  const gitEnv = gitEnvironment(childEnv(secretRefs(config)));
  const { remote, baseBranch, protectedBranches } = config.codeHost.git;
  return new TicketWorktrees(
    (command, args, options = {}) => run(command, args, { ...options, env: gitEnv }),
    { cloneDir: paths.clone, worktreesDir: paths.worktrees, workspaceRoot: paths.workspace, remote: remote ?? '', protectedBranches: [baseBranch, ...protectedBranches] },
    logger,
  );
}

export interface BuildWorkerInput {
  config: Config;
  baseDir: string;
  paths: DataPaths;
  adapters: Adapters;
  db: DatabaseSync;
  inbox: Inbox;
  logger: Logger;
  deps: OrchestratorDeps;
}

export interface BuiltWorker {
  worker: Worker;
  workflow: TicketWorkflow;
  mailbox: LocalMailbox;
  authMonitor: ClaudeAuthMonitor;
  /** The worker's heartbeat section; null when its counters cannot be read. */
  heartbeat: () => WorkerHeartbeat | null;
}

/**
 * Builds the M1 workflow and its worker, or returns undefined (logged) when
 * the configured mailbox has no adapter yet: the agent then keeps M0
 * behavior (poll only).
 */
export function buildWorker({
  config,
  baseDir,
  paths,
  adapters,
  db,
  inbox,
  logger,
  deps,
}: BuildWorkerInput): BuiltWorker | undefined {
  if (config.mailbox.adapter !== 'local') {
    logger.warn('workflow.disabled', {
      reason: 'The graph mailbox adapter is not implemented yet (admin consent pending). Set mailbox.adapter to "local" to run the workflow.',
    });
    return undefined;
  }
  const store = new TicketStore(db);
  const writer: WorkItemWriter | undefined = config.sandbox ? new SandboxWorkItemWriter(db, logger) : adapters.liveWriter;
  if (!writer) throw new StartupError('Live mode needs the work-item writer; set "sandbox": true to run without it.');
  const mailbox = new LocalMailbox(localMailboxPaths(paths.root), config.owner.email, logger);
  const protectedPaths: ProtectedPaths = { dataRoot: path.join(baseDir, 'data'), ...(deps.configFile ? { configFile: deps.configFile } : {}) };
  const { remote, baseBranch } = config.codeHost.git;
  const cloneCfg = config.codeHost.clone;
  if (!remote || !cloneCfg) {
    throw new StartupError(
      'The workflow analyzes the agent\'s own clone: set codeHost.git.remote and codeHost.clone.url (and optionally codeHost.clone.reference) in config.local.json.',
    );
  }
  if (cloneCfg.reference && !(existsSync(cloneCfg.reference) && statSync(cloneCfg.reference).isDirectory())) {
    throw new StartupError(`codeHost.clone.reference "${cloneCfg.reference}" is not a directory.`);
  }
  assertAgentCommand(config.agent.command);
  assertScreenshotDirs(config.app.smoke.screenshotDirs, protectedPaths);
  if (!existsSync(GUARD_HOOK_SCRIPT)) throw new StartupError(`The guard hook "${GUARD_HOOK_SCRIPT}" is missing; reinstall the agent.`);
  // Every child (model run, git, auth status) is killed if shutdown outlives the worker's drain bound.
  const shutdown = new AbortController();
  const baseRun = abortableRunner(deps.run ?? runProcess, shutdown.signal);
  const run = scrubbedRunner(baseRun, secretRefs(config));
  // git never prompts: an unattended run must fail fast instead of waiting for input.
  const gitEnv = gitEnvironment(childEnv(secretRefs(config)));
  const clone = new AgentClone(
    (command, args, options = {}) => baseRun(command, args, { ...options, env: gitEnv }),
    {
      dir: paths.clone,
      workspaceRoot: paths.workspace,
      url: cloneCfg.url,
      remote,
      baseBranch,
      ...(cloneCfg.reference ? { reference: cloneCfg.reference } : {}),
      // A new clone has none of the old refs: a new trusted baseline, taken at the end of this sync.
      onCreated: () => {
        store.clearTrustedClone();
        logger.warn('clone.trust-reset', { dir: paths.clone });
      },
    },
    logger,
  );
  const worktrees = ticketWorktrees(config, paths, baseRun, logger);
  // Layer 2 of the push block: model runs and the tests they wrote get no credentials and no credential helper.
  const modelEnv = modelEnvironment(childEnv(secretRefs(config)));
  // Issue #2: scratch worktrees where test commands with results run on the base commit ("~baseline-*" is no ticket's
  // folder name), git without credentials or system attributes; their results are kept in the state database.
  const baselineGitEnv = { ...modelEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
  const baselineWorktree = new BaselineWorktree(
    (command, args, options = {}) => baseRun(command, args, { ...options, env: baselineGitEnv }),
    { cloneDir: paths.clone, worktreesDir: paths.worktrees, workspaceRoot: paths.workspace },
    logger,
  );
  const baselineCache = new DbBaselineCache(db);
  const guard: RunGuard = {
    // The node running the orchestrator runs the hook: no PATH lookup.
    command: guardCommand(process.execPath, GUARD_HOOK_SCRIPT),
    env: modelEnv,
    branches: [baseBranch, ...config.codeHost.git.protectedBranches],
    remote,
    home: homedir(),
  };
  // M4: the code host. Sandbox mode records pushes, PRs, merges and issue edits locally (like tracker writes);
  // live mode uses gh and git. Either way the gh identity is re-verified before every write.
  const pushUrl = config.codeHost.git.pushUrl ?? cloneCfg.url;
  const protectedUrls = cloneCfg.reference ? protectedRemoteUrls(cloneCfg.reference, config.codeHost.git.protectedRemotes, logger, (repo, key) => gitConfigGetAll(repo, key, gitEnv)) : [];
  const pushProblem = protectedRemoteRefusal(pushUrl, config.codeHost.git.protectedRemotes, protectedUrls);
  if (pushProblem) throw new StartupError(`codeHost.git.pushUrl (or codeHost.clone.url): ${pushProblem}.`);
  const pushRepo = githubRepoOf(pushUrl);
  // A github.com URL whose path is not exactly codeHost.repo (another repository, extra path segments, none) is refused.
  if (pushRepo !== null && pushRepo !== config.codeHost.repo.toLowerCase()) {
    throw new StartupError(`codeHost.git.pushUrl (or codeHost.clone.url) points at "github.com/${pushRepo}", not codeHost.repo "${config.codeHost.repo}".`);
  }
  const codeHost: CodeHostDeps = {
    identity: adapters.codeHost,
    host: config.sandbox
      ? new SandboxCodeHost(db, config.codeHost.repo, logger)
      : new GhCodeHost({
          repo: config.codeHost.repo,
          gh: run,
          git: (command, args, options = {}) => baseRun(command, args, { ...options, env: gitEnv }),
          workspaceRoot: paths.workspace,
        }),
    pushUrl,
    protectedUrls,
    signal: shutdown.signal,
  };
  const workflow = new TicketWorkflow({
    config,
    db,
    store,
    inbox,
    reader: adapters.workItemDetails,
    writer,
    mailbox,
    notifier: mailbox,
    runModel: (req) => runClaude(run, config.agent.command, req, protectedPaths, platform(), guard),
    prepareRepo: async (): Promise<PreparedRepo> => ({ cwd: paths.clone, base: `${remote}/${baseBranch}`, commit: await clone.syncToBase() }),
    work: {
      worktrees,
      // Issue #2: commands with results are compared with the base commit, run in a scratch worktree and cached.
      runTests: (cwd, baseCommit) =>
        runTestCommands(baseRun, config.stack.testCommands, {
          cwd,
          env: modelEnv,
          timeoutMs: config.workflow.testTimeoutMinutes * MINUTE_MS,
          resultsRoot: path.join(paths.workspace, 'test-results'),
          baseline: { baseCommit, worktree: baselineWorktree, cache: baselineCache },
          logger,
        }),
      checkGuard: () => checkGuard(baseRun, process.execPath, GUARD_HOOK_SCRIPT, modelEnv, paths.workspace),
      // M3: the app runs model-written code, so it gets the model environment; shutdown stops it.
      smoke: {
        app: new CommandAppRunner({ config: config.app, run: baseRun, logger }),
        env: modelEnv,
        artifactsRoot: path.join(paths.root, 'artifacts'),
        signal: shutdown.signal,
        // Issue #1: a leftover from an interrupted run is stopped only when it is proven to be the agent's own.
        leftovers: { inspect: processInspector(baseRun, { env: childEnv(secretRefs(config)) }), killTree: (pid) => killTreeAsync(pid), worktreesDir: paths.worktrees },
      },
    },
    codeHost,
    runLog: (ticketId, record) => {
      mkdirSync(paths.logs, { recursive: true });
      appendFileSync(path.join(paths.logs, `${safeId(ticketId)}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n');
    },
    logger,
  });
  const authMonitor = new ClaudeAuthMonitor({
    run,
    command: config.agent.command,
    warnDays: config.agent.loginWarnDays,
    notifier: mailbox,
    subjectPrefix: config.mailbox.subjectPrefix,
    logger,
  });
  const worker = new Worker({
    inbox,
    workflow,
    logger,
    timezone: config.timezone,
    runWindow: runWindowOf(config),
    noNewPhaseAfter: config.schedule.noNewPhaseAfter,
    // No event is claimed while the login cannot work: it would only burn attempts.
    modelUnavailable: () => authMonitor.status?.problem ?? null,
    notifier: mailbox,
    subjectPrefix: config.mailbox.subjectPrefix,
    tickMs: deps.workerTickMs,
    stopTimeoutMs: deps.workerStopTimeoutMs,
    abortRunning: () => shutdown.abort(),
  });
  let heartbeatReadFailed = false;
  const heartbeat = (): WorkerHeartbeat | null => {
    try {
      return { ...worker.snapshot(), blockedCount: store.countInState('BLOCKED'), deadLetterCount: inbox.deadLetterCount() };
    } catch (err) {
      // The database may be unavailable; the heartbeat still goes out. Logged once, not every beat.
      if (!heartbeatReadFailed) logger.warn('heartbeat.worker-read-failed', errorFields(err));
      heartbeatReadFailed = true;
      return null;
    }
  };
  // Shell phases are refused in live mode until open item 28 (see SHELL_NEEDS_SANDBOX), unless the owner's
  // time-boxed exception (agent.unisolatedShell) is active; either is said once at startup.
  if (!config.sandbox) {
    const exception = unisolatedShellState(config, (deps.now ?? (() => new Date()))());
    if (exception.status === 'active') {
      logger.warn('security.unisolated-shell', { until: exception.until, reason: unisolatedShellNotice(exception.until) });
    } else {
      const ended = exception.status === 'expired' ? ` ${unisolatedShellExpired(exception.until)}` : '';
      logger.warn('workflow.shell-phases-disabled', { reason: `${SHELL_NEEDS_SANDBOX}${ended}` });
    }
  }
  logger.info('workflow.ready', { sandbox: config.sandbox, mailbox: 'local', base: `${remote}/${baseBranch}` });
  return { worker, workflow, mailbox, authMonitor, heartbeat };
}

/**
 * The URLs the protected remotes have in the reference clone (the owner's
 * own clone, only read): a push URL equal to one of them is refused even when
 * protectedRemotes lists names only. Read with `git config --get-all`, which
 * runs no program; a name that cannot be read is logged and skipped.
 */
export function protectedRemoteUrls(reference: string, names: readonly string[], logger: Pick<Logger, 'warn'>, exec: (repo: string, key: string) => string[]): string[] {
  const urls: string[] = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) continue; // a URL, compared as it is
    for (const key of [`remote.${name}.url`, `remote.${name}.pushurl`]) {
      try {
        urls.push(...exec(reference, key));
      } catch (err) {
        logger.warn('codehost.protected-remote-unreadable', { remote: name, ...errorFields(err) });
      }
    }
  }
  return urls;
}

/** `git config --get-all <key>` in `repo` (synchronous: read once at startup), with the orchestrator's git environment. */
export function gitConfigGetAll(repo: string, key: string, env: NodeJS.ProcessEnv): string[] {
  const res = spawnSync('git', ['-C', repo, 'config', '--get-all', key], { encoding: 'utf8', timeout: 30_000, env, windowsHide: true });
  if (res.error) throw res.error;
  // Exit 1: the key is not set.
  if (res.status === 1) return [];
  if (res.status !== 0) throw new Error(`git config --get-all ${key} failed (exit ${res.status})`);
  return res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/**
 * `app.smoke.screenshotDirs` may not overlap `data/`, the config file or a
 * credential location, compared as real paths (symlinks and junctions
 * resolved): the orchestrator copies files from them on a model's say-so.
 * An entry with `*` in its last segment covers every matching child of its
 * parent.
 */
export function assertScreenshotDirs(dirs: readonly string[], paths: ProtectedPaths, plat: NodeJS.Platform = platform()): void {
  const P = plat === 'win32' ? path.win32 : path.posix;
  // Real paths where they exist (a symlink or junction into data/ is the protected path), on both sides.
  // A path that does not exist yet: its deepest existing ancestor's real path, plus the rest.
  const real = (s: string): string => {
    const abs = P.resolve(s);
    try {
      return realpathSync.native(abs);
    } catch {
      const parent = P.dirname(abs);
      return parent === abs ? abs : P.join(real(parent), P.basename(abs));
    }
  };
  const norm = (s: string) => (plat === 'win32' ? real(s).toLowerCase() : real(s));
  const protectedList = [paths.dataRoot, ...(paths.configFile ? [paths.configFile] : []), ...(paths.credentials ?? credentialPaths(plat).map((c) => c.path))];
  for (const d of dirs) {
    const pattern = splitDirPattern(d, P);
    for (const prot of protectedList) {
      if (pattern) {
        // A wildcard entry stands for every matching child of its parent: refused when the parent is
        // (or lies in) a protected path, or a protected path lies in a matching child.
        const parent = norm(pattern.parent);
        const rel = P.relative(parent, norm(prot));
        const child = rel && !rel.startsWith('..') && !P.isAbsolute(rel) ? rel.split(P.sep)[0]! : null;
        if (isInside(parent, norm(prot), P) || (child !== null && segmentMatcher(pattern.name, plat === 'win32').test(child))) {
          throw new StartupError(`app.smoke.screenshotDirs entry "${d}" overlaps the protected path "${prot}".`);
        }
        continue;
      }
      if (isInside(norm(d), norm(prot), P) || isInside(norm(prot), norm(d), P)) {
        throw new StartupError(`app.smoke.screenshotDirs entry "${d}" overlaps the protected path "${prot}".`);
      }
    }
  }
}

/** The run window with the holidays folded in: a holiday counts as outside it, so nothing is polled or started that day. */
function runWindowOf(config: Config): RunWindow {
  return { ...config.schedule.runWindow, holidays: config.schedule.holidays };
}

/** Starts the heartbeat when configured. Its failures are logged, never thrown. */
function startHeartbeat(
  config: Config,
  adapters: Adapters,
  poller: AssignmentPoller,
  inbox: Inbox,
  logger: Logger,
  deps: OrchestratorDeps,
  claudeAuth: () => ClaudeAuthStatus | null = () => null,
  worker: () => WorkerHeartbeat | null = () => null,
): Heartbeat | undefined {
  const target = heartbeatTarget(config);
  if (!target || !adapters.statusPublisher) return undefined;
  const startedAt = new Date().toISOString();
  const version = appVersion(deps.packageDir);
  const warnDays = config.auth.expiryWarnDays;
  const heartbeat = new Heartbeat({
    publisher: adapters.statusPublisher,
    // Repo privacy is enforced here at runtime too, not only by `check`: checked before the first publish.
    access: adapters.statusPublisher,
    logger,
    intervalSeconds: target.intervalSeconds,
    stopTimeoutMs: deps.heartbeatStopTimeoutMs,
    patExpiry: { expiresAt: target.auth.expiresAt, warnDays },
    status: (state, reason) => {
      const now = new Date();
      let pendingCount: number | null = null;
      try {
        pendingCount = inbox.pendingCount();
      } catch {
        // The database may be unavailable; the heartbeat still goes out.
      }
      return buildHeartbeatStatus({
        state,
        reason,
        now,
        startedAt,
        version,
        poller: poller.snapshot(),
        pendingCount,
        heartbeatPatExpiresInDays: patExpiryStatus(target.auth.expiresAt, warnDays, now).daysLeft,
        claudeAuth: claudeAuth(),
        worker: worker(),
      });
    },
  });
  heartbeat.start();
  logger.info('heartbeat.started', { intervalSeconds: target.intervalSeconds });
  return heartbeat;
}

/** Stops what a failed startup had already started. Never throws: the caller still has to close and release. */
async function stopQuietly(logger: Logger, built: BuiltWorker | undefined, poller: AssignmentPoller | undefined, heartbeat: Heartbeat | undefined): Promise<void> {
  const steps: Array<() => unknown> = [() => built?.authMonitor.stop(), () => built?.worker.stop(), () => poller?.stop(), () => heartbeat?.stop()];
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      logger.error('orchestrator.cleanup-failed', errorFields(err));
    }
  }
}

/** Full startup: lock, database, secrets, preflight, poller. On any failure everything acquired is released. */
export async function startOrchestrator(config: Config, baseDir: string, deps: OrchestratorDeps = {}): Promise<RunningOrchestrator> {
  const paths = dataPaths(baseDir, config.owner.email);
  const logger =
    deps.logger ?? createJsonlLogger({ dir: paths.logs, level: process.env.TICKET_AGENT_LOG_LEVEL === 'debug' ? 'debug' : 'info' });
  let release: () => void;
  try {
    try {
      assertNoApiKey(deps.env ?? process.env);
    } catch (err) {
      throw new StartupError((err as Error).message);
    }
    release = acquireLock(paths.lockFile);
  } catch (err) {
    logger.error('orchestrator.start-failed', errorFields(err));
    throw err;
  }
  let db: DatabaseSync | undefined;
  // Hoisted so a failure after they started still stops them before the database closes.
  let built: BuiltWorker | undefined;
  let poller: AssignmentPoller | undefined;
  let heartbeat: Heartbeat | undefined;
  try {
    logger.info('orchestrator.starting', { profile: config.profile, pid: process.pid });
    if (deps.packageDir) warnIfHooksMissing(deps.packageDir, logger);
    db = (deps.openDb ?? openDatabase)(paths.stateDb);
    const inbox = new Inbox(db);
    // We hold the owner lock, so any live claim belongs to a process that died: hand those events out again.
    const released = inbox.releaseClaims();
    if (released) logger.warn('inbox.claims-released', { count: released });

    const adapters = await buildAdapters(config, deps.secrets ?? createSecretStore(paths), logger, {
      fetchFn: deps.fetchFn,
      run: deps.run,
    });
    await preflight(config, adapters, logger);
    // Built before the poller starts, so a configuration error leaves nothing running.
    built = buildWorker({ config, baseDir, paths, adapters, db, inbox, logger, deps });
    const startedWorker = built;
    // Open item 29: tickets waiting in SMOKE_TESTING (parked by M2, or left by a crash) get their smoke event.
    if (built) {
      const resumed = built.workflow.resumeSmokeTesting();
      if (resumed) logger.info('workflow.smoke-resumed', { count: resumed });
      // M4, open item 37: in live mode, progress that exists only in the sandbox is blocked until RETRY redoes it for real
      // (before the parked tickets below are resumed, so none of them goes on from sandbox records).
      const carried = await built.workflow.blockSandboxCarryover();
      if (carried) logger.warn('workflow.sandbox-carryover', { count: carried });
      // M4: tickets M3 parked in SMOKE_PASSED (and any OPENING_PR without an event) go on to the pull request.
      const parked = built.workflow.resumeParked();
      if (parked) logger.info('workflow.pr-resumed', { count: parked });
      const swept = await built.workflow.sweepResolvedWorktrees();
      if (swept) logger.info('workflow.worktrees-swept', { count: swept });
    }
    // The owner's time-boxed exception to open item 28, when it is in force (live mode only).
    const unisolatedShell = activeUnisolatedShell(config, (deps.now ?? (() => new Date()))());
    logger.info('orchestrator.mode', {
      mode: config.sandbox ? 'sandbox' : 'live',
      mailbox: config.mailbox.adapter,
      workflow: built ? 'enabled' : 'disabled',
      ...(unisolatedShell ? { unisolatedShellUntil: unisolatedShell } : {}),
    });
    if (built) {
      // Startup check; problems are logged and sent as a notice, then re-checked (every 5 min while broken, else daily).
      const auth = await built.authMonitor.check();
      if (auth?.problem === 'not-runnable') {
        throw new StartupError(`"${config.agent.command} auth status" could not be run. Set agent.command to the Claude Code executable.`);
      }
      built.authMonitor.start();
    }

    poller = new AssignmentPoller({
      reader: adapters.workItems,
      inbox,
      logger,
      timezone: config.timezone,
      runWindow: runWindowOf(config),
      intervalSeconds: config.polling.intervalSeconds,
      includeTypes: config.workItems.includeTypes,
      patExpiry: { expiresAt: config.workItems.auth.expiresAt, warnDays: config.auth.expiryWarnDays },
    });
    poller.start();
    logger.info('orchestrator.started', { intervalSeconds: config.polling.intervalSeconds });

    built?.worker.start();
    if (built && config.schedule.startupEmail) {
      await built.mailbox
        .notify(
          'startup',
          `${config.mailbox.subjectPrefix} Running`,
          `<p>The agent started${config.sandbox ? ' in sandbox mode' : ''}.</p>${unisolatedShell ? `<p>${escapeHtml(unisolatedShellNotice(unisolatedShell))}</p>` : ''}`,
        )
        .catch((err: unknown) => logger.warn('notify.failed', errorFields(err)));
    }

    heartbeat = startHeartbeat(
      config,
      adapters,
      poller,
      inbox,
      logger,
      deps,
      () => startedWorker?.authMonitor.status ?? null,
      () => startedWorker?.heartbeat() ?? null,
    );
    const runningHeartbeat = heartbeat;
    // Registered before runUntilStopped sees `halted`, so 'halted' is recorded before stop() runs.
    void poller.halted.then((reason) => runningHeartbeat?.halt(reason));

    const openDb = db;
    const children = deps.children ?? childProcesses;
    const releaseLock = release;
    const runningPoller = poller;
    let stopping: Promise<void> | undefined;
    const shutdown = async () => {
      try {
        try {
          startedWorker?.authMonitor.stop();
          // The event in progress may finish, within the worker's stop bound; past it its children are killed.
          await startedWorker?.worker.stop();
        } finally {
          await runningPoller.stop();
          // Issue #1: whatever child tree is still running (a kill that failed, a run outside the worker) is stopped too.
          await stopChildren(children, logger);
        }
      } finally {
        try {
          // Best effort and bounded; before closing the database, which the status reads.
          await runningHeartbeat?.stop();
        } catch {
          // stop() never rejects; guarded anyway so the database always closes and the lock is always freed.
        }
        try {
          openDb.close();
        } finally {
          try {
            releaseLock();
          } finally {
            logger.info('orchestrator.stopped');
          }
        }
      }
    };
    return {
      halted: runningPoller.halted,
      stop: () => (stopping ??= shutdown()),
      abortNow: () => {
        startedWorker?.worker.abortNow();
        void children.stopAll();
      },
    };
  } catch (err) {
    logger.error('orchestrator.start-failed', errorFields(err));
    try {
      // Whatever started before the failure stops first: nothing may touch the database once it is closed.
      await stopQuietly(logger, built, poller, heartbeat);
      db?.close();
    } finally {
      release();
    }
    throw err;
  }
}
