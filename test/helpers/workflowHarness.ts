import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgentClone } from '../../src/adapters/git/agentClone.js';
import { TicketWorktrees } from '../../src/adapters/git/worktrees.js';
import { LocalMailbox, localMailboxPaths, writeLocalReply } from '../../src/adapters/local/mailbox.js';
import { SandboxWorkItemWriter } from '../../src/adapters/sandbox/workItemWriter.js';
import { parseConfig } from '../../src/config/load.js';
import type { Analysis } from '../../src/core/analyze.js';
import type { ClaudeRunRequest, ClaudeRunResult } from '../../src/core/claude.js';
import { type AppRunner, type AppSession, AppStartError, type AppStartOptions, type AppStopReport, type WorkItemDetail } from '../../src/core/ports.js';
import { runProcess } from '../../src/core/process.js';
import { type SmokeResult } from '../../src/core/smoke.js';
import { Worker } from '../../src/core/worker.js';
import { defaultStates, typeStateOverrides } from '../../src/core/workItemTypes.js';
import { TicketWorkflow } from '../../src/core/workflow.js';
import { openDatabase } from '../../src/storage/db.js';
import { Inbox } from '../../src/storage/inbox.js';
import { TicketStore } from '../../src/storage/ticketStore.js';
import { silentLogger, validRawConfig, workItem } from './fixtures.js';
import { SandboxCodeHost } from '../../src/adapters/sandbox/codeHost.js';
import type { CodeHostDeps, SmokeDeps } from '../../src/core/workflow.js';
import type { PullRequest } from '../../src/core/ports.js';

/** Temporary directories of the current test; remove them in the test file's afterEach (cleanupDirs). */
export const dirs: string[] = [];
export function cleanupDirs(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

export const MONDAY_10 = new Date('2026-01-05T10:00:00Z');
export const OWNER = 'owner@example.com';
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

const analysis: Analysis = { summary: 'Add a filter', estimateHours: 2, approach: 'Change the grid', questions: [], risks: [], sources: ['a.txt'] };

export function ok(structured: unknown): ClaudeRunResult {
  return { exitCode: 0, isError: false, sessionId: 's', turns: 3, costUsd: 0.1, resultText: '', structured, stderrTail: '', subtype: 'success', timedOut: false };
}

export function modelCommits(cwd: string, file: string) {
  writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', `Add ${file}`);
}

export const passed = (screenshots: SmokeResult['screenshots'] = []): SmokeResult => ({
  passed: true,
  stopped: null,
  criteria: [
    { id: 'T1', text: 'Filter by date', status: 'pass', evidence: 'Filtered to 3 rows' },
    { id: 'P1', text: 'Sends a weekly email', status: 'not-verified', evidence: 'Email cannot be checked in the browser' },
  ],
  issues: [{ summary: 'Label is misaligned', blocking: false, criterionId: null }],
  screenshots,
});
export const failed = (evidence = 'Still shows 10 rows'): SmokeResult => ({
  passed: false,
  stopped: null,
  criteria: [{ id: 'T1', text: 'Filter by date', status: 'fail', evidence }],
  issues: [{ summary: 'Save button throws', blocking: true, criterionId: 'T1' }],
  screenshots: [],
});

/** A scripted AppRunner: records starts and stops, can refuse, fail, crash or not stop. */
export class FakeApp implements AppRunner {
  starts: string[] = [];
  stops = 0;
  busy: number[] = [];
  startError: AppStartError | null = null;
  exitedDuring: Array<{ name: string; code: number | null }> = [];
  stopReport: AppStopReport = { ok: true, stillRunning: [], busyPorts: [] };
  /** What the app (model-written code) does in the worktree while it runs. */
  sideEffect?: (worktree: string) => void;
  /** Runs inside stop(), before it reports (e.g. a shutdown arriving during the stop). */
  onStop?: () => void;
  ports() {
    return [3000];
  }
  async busyPorts() {
    return this.busy;
  }
  async start(worktree: string, options: AppStartOptions): Promise<AppSession> {
    this.starts.push(worktree);
    if (this.busy.length) throw new AppStartError(`Port(s) ${this.busy.join(', ')} already in use.`, 'app-port-busy');
    options.onSpawn?.({ name: 'api', pid: 4242, program: '/bin/sh' });
    this.sideEffect?.(worktree);
    if (this.startError) throw this.startError;
    return {
      processes: [{ name: 'api', pid: 4242 }],
      exited: () => this.exitedDuring,
      output: () => [{ name: 'api', kind: 'start', tail: 'api log tail' }],
      stop: async () => {
        this.stops++;
        this.onStop?.();
        return this.stopReport;
      },
    };
  }
}

export interface Options {
  smokes?: Array<SmokeResult | ((req: ClaudeRunRequest) => ClaudeRunResult)>;
  maxFixCycles?: number;
  detail?: Partial<WorkItemDetail>;
  screenshotDirs?: string[];
  noSmokeDeps?: boolean;
  /** Findings of each review in turn (default: none). */
  reviews?: Array<Array<{ severity: string; file: string; line: number | null; summary: string }>>;
  /** The fix run returns without committing anything. */
  fixLeavesNoCommit?: boolean;
  /** Files the implement run commits (default: feature.txt). */
  implementFiles?: string[];
  /** Finish Date writes that fail before one succeeds. */
  failFinishDate?: number;
  /** A moving clock: each reading advances it by this many ms (default: fixed at MONDAY_10). */
  clockStepMs?: number;
  /** A clock the test drives (takes precedence over `clockStepMs`). */
  now?: () => Date;
  /** M4: wire the code host (a scripted sandbox one) so tickets go on to the PR, Gate 2 and the merge. */
  codeHost?: boolean;
  /** M4: the deployment note the implement (and owner-change) runs report (null: they report none); read at each run. */
  deployNote?: string | null;
  /** M4: config overrides applied to the raw config before parsing. */
  raw?: (raw: Record<string, any>) => void;
  /** Tracker writes that fail (by operation) before one succeeds. */
  failWrites?: Partial<Record<'logCompletedWork' | 'setState' | 'setStateActive' | 'writeFinishDate' | 'writeEstimate' | 'addHtmlComment' | 'uploadAttachment', number>>;
}

/**
 * The sandbox code host with faults a test can script: a repository workflow
 * that rewrites the PR title/body on the next reads, a write that fails, a
 * merge whose answer is lost after it happened, another person's issue edit.
 */
export class ScriptedCodeHost extends SandboxCodeHost {
  calls: string[] = [];
  /** Reads of the PR on which a "repository workflow" rewrites its title and body (one rewrite per read). */
  rewrites = 0;
  /** Failures to throw, by operation, before it succeeds. */
  failNext: Record<string, number> = {};
  /** The merge happens, then its answer is lost (a network error after the fact). */
  loseMergeAnswer = false;
  /** Runs before each issue read (e.g. another person's edit). */
  onIssueRead?: (n: number) => void;
  private issueReads = 0;

  /** Errors to throw, by operation, one per call, before it succeeds (e.g. a CodeHostApiError with a status). */
  failWith: Record<string, Error[]> = {};
  /** Runs right after a merge happened (e.g. a reassignment). */
  afterMerge?: () => void;

  private hit(op: string): void {
    this.calls.push(op);
    const err = this.failWith[op]?.shift();
    if (err) throw err;
    if ((this.failNext[op] ?? 0) > 0) {
      this.failNext[op]!--;
      throw new Error(`scripted ${op} failure`);
    }
  }
  override async pushBranch(input: Parameters<SandboxCodeHost['pushBranch']>[0]) {
    this.hit('push');
    return super.pushBranch(input);
  }
  override async openPullRequest(input: Parameters<SandboxCodeHost['openPullRequest']>[0]) {
    this.hit('open');
    return super.openPullRequest(input);
  }
  override async editPullRequest(n: number, input: { title: string; body: string }) {
    this.hit('edit');
    return super.editPullRequest(n, input);
  }
  override async getPullRequest(n: number): Promise<PullRequest> {
    this.hit('get');
    const pr = await super.getPullRequest(n);
    if (this.rewrites > 0 && pr.state === 'open') {
      this.rewrites--;
      this.rewrite(n, 'Workflow title', 'Workflow body');
      return super.getPullRequest(n);
    }
    return pr;
  }
  override async mergePullRequest(n: number, input: { subject: string; body: string; expectedHeadSha: string }) {
    this.hit('merge');
    const res = await super.mergePullRequest(n, input);
    this.afterMerge?.();
    if (this.loseMergeAnswer) {
      this.loseMergeAnswer = false;
      throw new Error('connection reset after the merge');
    }
    return res;
  }
  override async closePullRequest(n: number, comment: string) {
    this.hit('close');
    return super.closePullRequest(n, comment);
  }
  override async getIssue(repo: string, n: number) {
    this.hit('getIssue');
    this.onIssueRead?.(++this.issueReads);
    return super.getIssue(repo, n);
  }
  override async editIssueBody(repo: string, n: number, body: string) {
    this.hit('editIssue');
    return super.editIssueBody(repo, n, body);
  }
  /** What a repository workflow does: rewrites the PR's title and body, recording nothing. */
  rewrite(n: number, title: string, body: string): void {
    (this as unknown as { db: import('node:sqlite').DatabaseSync }).db.prepare('UPDATE sandbox_pull_requests SET title = ?, body = ? WHERE number = ?').run(title, body, n);
  }
  /** Moves a PR's head (someone pushed to the branch). */
  moveHead(n: number, sha: string): void {
    (this as unknown as { db: import('node:sqlite').DatabaseSync }).db.prepare('UPDATE sandbox_pull_requests SET head_sha = ? WHERE number = ?').run(sha, n);
  }
  /** Changes a PR's stored fields directly (another person's action on the code host). */
  patch(n: number, fields: Partial<Record<'head_branch' | 'base_branch' | 'head_sha' | 'state' | 'merge_sha', string | null>>): void {
    for (const [k, v] of Object.entries(fields)) {
      (this as unknown as { db: import('node:sqlite').DatabaseSync }).db.prepare(`UPDATE sandbox_pull_requests SET ${k} = ? WHERE number = ?`).run(v, n);
    }
  }
  close(n: number): void {
    (this as unknown as { db: import('node:sqlite').DatabaseSync }).db.prepare("UPDATE sandbox_pull_requests SET state = 'closed' WHERE number = ?").run(n);
  }
}

export async function harness(opts: Options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'ta-wf-'));
  dirs.push(root);
  const upstream = path.join(root, 'upstream');
  mkdirSync(upstream);
  git(upstream, 'init', '-q');
  writeFileSync(path.join(upstream, 'a.txt'), 'base\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'base');
  git(upstream, 'branch', 'develop');

  const raw = validRawConfig();
  raw.mailbox = { adapter: 'local', subjectPrefix: '[Ticket Agent]' };
  raw.workflow.maxReviewRounds = 3;
  raw.workflow.maxFixCycles = opts.maxFixCycles ?? 2;
  raw.app.smoke.screenshotDirs = opts.screenshotDirs ?? [];
  raw.workflow.maxOwnerChanges = 2;
  raw.codeHost.clone = { url: upstream };
  opts.raw?.(raw);
  const config = parseConfig(raw);
  // Every configured resolved state (the default and each type's), for the setState fault injection.
  const resolvedStates = new Set([defaultStates(config.workItems).resolved, ...typeStateOverrides(config.workItems).map((o) => o.states.resolved)]);
  const db = openDatabase(':memory:');
  let tick = 0;
  const clock = opts.now ?? (() => (opts.clockStepMs ? new Date(MONDAY_10.getTime() + opts.clockStepMs * tick++) : MONDAY_10));
  const inbox = new Inbox(db, clock, 3);
  const faults = { crashOn: {} as Record<string, number[]> };
  const enqueued: Record<string, number> = {};
  const inboxPort = Object.assign(Object.create(inbox) as Inbox, {
    recordPhase: (id: string, payload: unknown) => {
      const phase = (payload as { phase: string }).phase;
      enqueued[phase] = (enqueued[phase] ?? 0) + 1;
      if (faults.crashOn[phase]?.includes(enqueued[phase]!)) throw new Error('crash in transition');
      return inbox.recordPhase(id, payload);
    },
  });
  const store = new TicketStore(db, clock);
  const logger = silentLogger();
  const sandboxWriter = new SandboxWorkItemWriter(db, logger, clock);
  let failFinishDate = opts.failFinishDate ?? 0;
  /** Every Finish Date the workflow tried to write, failed or not. */
  const finishDateAttempts: string[] = [];
  /** Every state write the workflow tried, failed or not, with its fields. */
  const setStateAttempts: Array<{ state: string; fields?: Readonly<Record<string, string>> }> = [];
  /** Tracker writes still to fail, by operation; a test may set more later. */
  const failWrites: NonNullable<Options['failWrites']> = { ...opts.failWrites };
  const maybeFail = (op: keyof NonNullable<Options['failWrites']>) => {
    if ((failWrites[op] ?? 0) > 0) {
      failWrites[op]!--;
      throw new Error(`tracker refused the ${op} write`);
    }
  };
  const writer = Object.assign(Object.create(sandboxWriter) as SandboxWorkItemWriter, {
    writeFinishDate: async (id: number, finishDate: string) => {
      finishDateAttempts.push(finishDate);
      if (failFinishDate > 0) {
        failFinishDate--;
        throw new Error('tracker refused the write');
      }
      maybeFail('writeFinishDate');
      await sandboxWriter.writeFinishDate(id, finishDate);
    },
    writeEstimate: async (id: number, hours: number, startDate: string) => {
      maybeFail('writeEstimate');
      await sandboxWriter.writeEstimate(id, hours, startDate);
    },
    logCompletedWork: async (id: number, hours: number) => {
      maybeFail('logCompletedWork');
      await sandboxWriter.logCompletedWork(id, hours);
    },
    addHtmlComment: async (id: number, html: string) => {
      maybeFail('addHtmlComment');
      await sandboxWriter.addHtmlComment(id, html);
    },
    uploadAttachment: async (id: number, fileName: string, bytes: Uint8Array) => {
      maybeFail('uploadAttachment');
      return sandboxWriter.uploadAttachment(id, fileName, bytes);
    },
    setState: async (id: number, state: string, fields?: Readonly<Record<string, string>>) => {
      setStateAttempts.push({ state, ...(fields ? { fields } : {}) });
      // `setState` fails a resolved state write, `setStateActive` any other (the Gate 1 one).
      maybeFail(resolvedStates.has(state) ? 'setState' : 'setStateActive');
      await sandboxWriter.setState(id, state, fields);
    },
  });
  const mailPaths = localMailboxPaths(path.join(root, 'data'));
  const mailbox = new LocalMailbox(mailPaths, OWNER, logger, clock);
  const notes: Array<{ kind: string; subject: string; body: string }> = [];
  const notifier = { notify: async (kind: string, subject: string, body: string) => void notes.push({ kind, subject, body }) };
  /** Who the tracker says the ticket is assigned to (tests reassign it). */
  const assignee = { email: OWNER };
  const reader = {
    getWorkItem: async (id: number): Promise<WorkItemDetail> => ({ ...workItem(id), description: 'desc', attachments: [], fields: {}, ...opts.detail, assignedTo: assignee.email }),
  };
  const workspace = path.join(root, 'workspace', 'h');
  const cloneDir = path.join(workspace, 'clone');
  const clone = new AgentClone(runProcess, { dir: cloneDir, workspaceRoot: workspace, url: upstream, remote: 'upstream', baseBranch: 'develop', onCreated: () => store.clearTrustedClone() }, logger);
  const worktrees = new TicketWorktrees(runProcess, { cloneDir, worktreesDir: path.join(workspace, 'worktrees'), workspaceRoot: workspace, remote: 'upstream' }, logger);

  const runs: ClaudeRunRequest[] = [];
  const count = { implement: 0, fix: 0, review: 0, smoke: 0 };
  const smokes = [...(opts.smokes ?? [])];
  const reviews = [...(opts.reviews ?? [])];
  const guard = { works: true };
  const runModel = async (req: ClaudeRunRequest): Promise<ClaudeRunResult> => {
    runs.push(req);
    if (req.prompt.startsWith('You are analyzing')) return ok(analysis);
    if (req.prompt.startsWith('You are implementing')) {
      count.implement++;
      for (const file of opts.implementFiles ?? ['feature.txt']) modelCommits(req.cwd, file);
      return ok({ summary: 'Implemented', unresolved: [], ...(opts.deployNote !== undefined ? { deployNote: opts.deployNote } : {}) });
    }
    if (req.prompt.startsWith('You are making the changes the owner asked for')) {
      const n = ++count.fix;
      modelCommits(req.cwd, `owner-change-${n}.txt`);
      return ok({ summary: 'Changed', unresolved: [], ...(opts.deployNote !== undefined ? { deployNote: opts.deployNote } : {}) });
    }
    if (req.prompt.startsWith('You are fixing')) {
      const n = ++count.fix;
      if (opts.fixLeavesNoCommit) return ok({ summary: 'Nothing changed', unresolved: ['not a code problem'] });
      modelCommits(req.cwd, `fix-${n}.txt`);
      return ok({ summary: 'Fixed', unresolved: [] });
    }
    if (req.prompt.startsWith('You are reviewing')) {
      count.review++;
      return ok({ findings: reviews.shift() ?? [] });
    }
    if (req.prompt.startsWith('You are acceptance testing')) {
      count.smoke++;
      const next = smokes.shift() ?? passed();
      return typeof next === 'function' ? next(req) : ok(next);
    }
    throw new Error(`unexpected prompt: ${req.prompt.slice(0, 40)}`);
  };
  const app = new FakeApp();
  const artifactsRoot = path.join(root, 'data', 'artifacts');
  let n = 0;
  const shutdown = new AbortController();
  const smokeDeps: SmokeDeps & { app: FakeApp } = { app, env: { PATH: '/usr/bin' }, artifactsRoot, signal: shutdown.signal };
  const work = {
    worktrees,
    runTests: async () => [{ command: 'npm test', exitCode: 0, passed: true, timedOut: false, durationMs: 1200, output: 'all passed' }],
    checkGuard: async () => {
      if (!guard.works) throw new Error('the guard hook allowed a denied call');
    },
    ...(opts.noSmokeDeps ? {} : { smoke: smokeDeps }),
  } as NonNullable<ConstructorParameters<typeof TicketWorkflow>[0]['work']>;
  const identity = { login: 'example-owner', calls: 0, activeLogin: async () => (identity.calls++, identity.login) };
  const host = new ScriptedCodeHost(db, config.codeHost.repo, logger, clock);
  const sleeps: number[] = [];
  const codeHostDeps: CodeHostDeps = {
    identity,
    host,
    pushUrl: upstream,
    sleep: async (ms: number) => void sleeps.push(ms),
  };
  const workflow = new TicketWorkflow({
    config,
    db,
    store,
    inbox: inboxPort,
    reader,
    writer,
    mailbox,
    notifier: notifier as never,
    runModel,
    prepareRepo: async () => ({ cwd: cloneDir, base: 'upstream/develop', commit: await clone.syncToBase() }),
    work,
    ...(opts.codeHost ? { codeHost: codeHostDeps } : {}),
    logger,
    now: clock,
    nonce: () => `n${++n}`,
  });
  const worker = new Worker({
    inbox,
    workflow,
    logger,
    notifier,
    timezone: 'UTC',
    runWindow: { ...config.schedule.runWindow, holidays: [] },
    noNewPhaseAfter: config.schedule.noNewPhaseAfter,
    retryDelaysMs: [0],
    repoPauseDelaysMs: [60_000],
    now: clock,
  });
  const reply = (id: number, text: string, gate?: 'estimate' | 'block' | 'merge') => {
    const g = store.openGateForTicket(String(id), gate)!;
    writeLocalReply(mailPaths, { gateMessageId: g.gateMessageId!, conversationId: g.conversationId!, subject: g.subject! }, OWNER, text, clock());
  };
  const drain = async (ticks = 8) => {
    for (let i = 0; i < ticks; i++) await worker.tick();
  };
  /** The emails sent to the owner, oldest first (local mailbox outbox): subject, kind and HTML body. */
  const outbox = (): Array<{ subject: string; kind: string; body: string }> => {
    if (!existsSync(mailPaths.outbox)) return [];
    return readdirSync(mailPaths.outbox)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => {
        const meta = JSON.parse(readFileSync(path.join(mailPaths.outbox, f), 'utf8')) as { subject: string; kind: string };
        return { subject: meta.subject, kind: meta.kind, body: readFileSync(path.join(mailPaths.outbox, f.replace(/\.json$/, '.html')), 'utf8') };
      });
  };
  const approve = async (id: number) => {
    inbox.recordNewAssignment(workItem(id));
    await worker.tick();
    reply(id, 'APPROVE', 'estimate');
    await drain();
  };
  const phases = () => (db.prepare('SELECT phase FROM runs ORDER BY id').all() as Array<{ phase: string }>).map((r) => r.phase);
  const events = () => logger.lines.map((l) => l.event);
  return { failWrites, outbox, upstream, assignee, identity, host, sleeps, codeHostDeps, mailPaths, clock, finishDateAttempts, setStateAttempts, writer: sandboxWriter, guard, shutdown, work, smokeDeps, root, cloneDir, workspace, config, db, inbox, store, worker, workflow, logger, notes, runs, count, faults, app, artifactsRoot, reply, drain, approve, phases, events };
}
