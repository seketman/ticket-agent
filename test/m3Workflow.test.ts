import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentClone } from '../src/adapters/git/agentClone.js';
import { TicketWorktrees } from '../src/adapters/git/worktrees.js';
import { LocalMailbox, localMailboxPaths, writeLocalReply } from '../src/adapters/local/mailbox.js';
import { SandboxWorkItemWriter } from '../src/adapters/sandbox/workItemWriter.js';
import { parseConfig } from '../src/config/load.js';
import type { Analysis } from '../src/core/analyze.js';
import type { ClaudeRunRequest, ClaudeRunResult } from '../src/core/claude.js';
import { type AppRunner, type AppSession, AppStartError, type AppStartOptions, type AppStopReport, type WorkItemDetail } from '../src/core/ports.js';
import { runProcess } from '../src/core/process.js';
import { SMOKE_LIST_MAX, type SmokeResult } from '../src/core/smoke.js';
import { Worker } from '../src/core/worker.js';
import { TicketWorkflow } from '../src/core/workflow.js';
import { openDatabase } from '../src/storage/db.js';
import { Inbox } from '../src/storage/inbox.js';
import { MetricsStore } from '../src/storage/metricsStore.js';
import { TicketStore } from '../src/storage/ticketStore.js';
import { silentLogger, validRawConfig, workItem } from './helpers/fixtures.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MONDAY_10 = new Date('2026-01-05T10:00:00Z');
const OWNER = 'owner@example.com';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

const analysis: Analysis = { summary: 'Add a filter', estimateHours: 2, approach: 'Change the grid', questions: [], risks: [], sources: ['a.txt'] };

function ok(structured: unknown): ClaudeRunResult {
  return { exitCode: 0, isError: false, sessionId: 's', turns: 3, costUsd: 0.1, resultText: '', structured, stderrTail: '', subtype: 'success', timedOut: false };
}

function modelCommits(cwd: string, file: string) {
  writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', `Add ${file}`);
}

const passed = (screenshots: SmokeResult['screenshots'] = []): SmokeResult => ({
  passed: true,
  stopped: null,
  criteria: [
    { id: 'T1', text: 'Filter by date', status: 'pass', evidence: 'Filtered to 3 rows' },
    { id: 'P1', text: 'Sends a weekly email', status: 'not-verified', evidence: 'Email cannot be checked in the browser' },
  ],
  issues: [{ summary: 'Label is misaligned', blocking: false, criterionId: null }],
  screenshots,
});
const failed = (evidence = 'Still shows 10 rows'): SmokeResult => ({
  passed: false,
  stopped: null,
  criteria: [{ id: 'T1', text: 'Filter by date', status: 'fail', evidence }],
  issues: [{ summary: 'Save button throws', blocking: true, criterionId: 'T1' }],
  screenshots: [],
});

/** A scripted AppRunner: records starts and stops, can refuse, fail, crash or not stop. */
class FakeApp implements AppRunner {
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
    options.onSpawn?.({ name: 'api', pid: 4242 });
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

interface Options {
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
}

async function harness(opts: Options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'ta-m3-'));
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
  const config = parseConfig(raw);
  const db = openDatabase(':memory:');
  let tick = 0;
  const clock = () => (opts.clockStepMs ? new Date(MONDAY_10.getTime() + opts.clockStepMs * tick++) : MONDAY_10);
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
  const writer = Object.assign(Object.create(sandboxWriter) as SandboxWorkItemWriter, {
    writeFinishDate: async (id: number, finishDate: string) => {
      finishDateAttempts.push(finishDate);
      if (failFinishDate > 0) {
        failFinishDate--;
        throw new Error('tracker refused the write');
      }
      await sandboxWriter.writeFinishDate(id, finishDate);
    },
  });
  const mailPaths = localMailboxPaths(path.join(root, 'data'));
  const mailbox = new LocalMailbox(mailPaths, OWNER, logger, clock);
  const notes: Array<{ kind: string; subject: string; body: string }> = [];
  const notifier = { notify: async (kind: string, subject: string, body: string) => void notes.push({ kind, subject, body }) };
  const reader = {
    getWorkItem: async (id: number): Promise<WorkItemDetail> => ({ ...workItem(id), description: 'desc', attachments: [], fields: {}, ...opts.detail }),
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
      return ok({ summary: 'Implemented', unresolved: [] });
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
    if (req.prompt.startsWith('You are smoke testing')) {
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
  const smokeDeps = { app, env: { PATH: '/usr/bin' }, artifactsRoot, signal: shutdown.signal };
  const work = {
    worktrees,
    runTests: async () => [{ command: 'npm test', exitCode: 0, passed: true, timedOut: false, durationMs: 1200, output: 'all passed' }],
    checkGuard: async () => {
      if (!guard.works) throw new Error('the guard hook allowed a denied call');
    },
    ...(opts.noSmokeDeps ? {} : { smoke: smokeDeps }),
  } as NonNullable<ConstructorParameters<typeof TicketWorkflow>[0]['work']>;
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
  const reply = (id: number, text: string, gate?: 'estimate' | 'block') => {
    const g = store.openGateForTicket(String(id), gate)!;
    writeLocalReply(mailPaths, { gateMessageId: g.gateMessageId!, conversationId: g.conversationId!, subject: g.subject! }, OWNER, text, clock());
  };
  const drain = async (ticks = 8) => {
    for (let i = 0; i < ticks; i++) await worker.tick();
  };
  const approve = async (id: number) => {
    inbox.recordNewAssignment(workItem(id));
    await worker.tick();
    reply(id, 'APPROVE', 'estimate');
    await drain();
  };
  const phases = () => (db.prepare('SELECT phase FROM runs ORDER BY id').all() as Array<{ phase: string }>).map((r) => r.phase);
  const events = () => logger.lines.map((l) => l.event);
  return { finishDateAttempts, writer: sandboxWriter, guard, shutdown, work, smokeDeps, root, cloneDir, workspace, config, db, inbox, store, worker, workflow, logger, notes, runs, count, faults, app, artifactsRoot, reply, drain, approve, phases, events };
}

describe('M3 workflow: smoke test after a clean review (real git, scripted model and app)', () => {
  it('passes: app started from the worktree and stopped, a browser run, SMOKE_PASSED with a notice, screenshots and artifacts', async () => {
    const shotsDir = mkdtempSync(path.join(tmpdir(), 'ta-shots-'));
    dirs.push(shotsDir);
    writeFileSync(path.join(shotsDir, 'old.png'), PNG);
    const lastWeek = new Date(Date.now() - 7 * 24 * 3_600_000);
    utimesSync(path.join(shotsDir, 'old.png'), lastWeek, lastWeek);
    // A real image outside the allowed dirs (a path like /etc/hosts would be 'missing' on Windows).
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'ta-elsewhere-'));
    dirs.push(elsewhere);
    const outside = path.join(elsewhere, 'outside.png');
    writeFileSync(outside, PNG);
    const h = await harness({
      screenshotDirs: [shotsDir],
      detail: { acceptanceCriteria: 'Filter by date', parent: { ...workItem(70), type: 'User Story', acceptanceCriteria: 'Sends a weekly email' } },
      smokes: [
        () => {
          // Taken during the run; an image that was already in the dir is not this run's.
          writeFileSync(path.join(shotsDir, 'one.png'), PNG);
          return ok(passed([{ path: path.join(shotsDir, 'one.png'), criterionId: 'T1', caption: 'filtered' }, { path: outside, criterionId: null, caption: 'x' }, { path: path.join(shotsDir, 'old.png'), criterionId: null, caption: 'y' }]));
        },
      ],
    });
    await h.approve(7);
    const t = h.store.get('7')!;
    expect(t.state).toBe('SMOKE_PASSED');
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'smoke']);
    const dir = path.join(h.workspace, 'worktrees', '7');
    expect(h.app.starts).toEqual([dir]);
    expect(h.app.stops).toBe(1);
    // The browser run: in the worktree, --chrome with the origin, no shell, no writes.
    const req = h.runs.find((r) => r.prompt.startsWith('You are smoke testing'))!;
    expect(req).toMatchObject({ cwd: dir, chrome: true, browserOrigin: 'https://localhost:3000', maxTurns: h.config.workflow.maxTurns.smoke, timeoutMs: 45 * 60_000 });
    expect(req.allowShell).toBeUndefined();
    expect(req.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Write', 'mcp__claude-in-chrome__javascript_tool']));
    expect(req.prompt).toContain('Filter by date');
    expect(req.prompt).toContain('Sends a weekly email');
    // No "Review clean" notice any more; one "Smoke passed" notice with the criteria and the hand checks.
    expect(h.notes.map((x) => x.kind)).toEqual(['smoke-passed']);
    const notice = h.notes[0]!;
    expect(notice.subject).toBe('[Ticket Agent] #7 Smoke passed — Item 7');
    expect(notice.body).toContain('Filtered to 3 rows');
    expect(notice.body).toContain('Check by hand');
    expect(notice.body).toContain('Email cannot be checked in the browser');
    expect(notice.body).toContain('Label is misaligned');
    expect(notice.body).toContain('shot-01.png');
    expect(notice.body).toContain('2 listed screenshot(s) were not kept');
    expect(notice.body).not.toContain('No acceptance criteria were found');
    // Artifacts: result, app log, the copied screenshot and the screenshot map.
    const art = path.join(h.artifactsRoot, '7', 'smoke-1');
    expect(readdirSync(art).sort()).toEqual(['app-api.log', 'result.json', 'screenshots.json', 'shot-01.png']);
    expect(readFileSync(path.join(art, 'shot-01.png'))).toEqual(PNG);
    expect(JSON.parse(readFileSync(path.join(art, 'result.json'), 'utf8'))).toMatchObject({ verdict: 'passed', n: 1 });
    expect(JSON.parse(readFileSync(path.join(art, 'screenshots.json'), 'utf8')).skipped).toEqual([
      { from: outside, reason: 'outside-allowed-dirs' },
      { from: path.join(shotsDir, 'old.png'), reason: 'older-than-run' },
    ]);
    // The recorded app process is forgotten after a verified stop.
    expect(t.work.app).toBeUndefined();
    expect(t.work.smoke).toMatchObject({ verdict: 'passed', n: 1, derived: false });
    expect(h.events()).toEqual(expect.arrayContaining(['smoke.started', 'smoke.finished', 'smoke.screenshot-copied', 'smoke.screenshot-skipped', 'ticket.smoke-passed']));
    expect(h.inbox.pendingCount()).toBe(0);
  });

  it('flags derived criteria in the notice when neither the ticket nor its parent has any', async () => {
    const h = await harness({ smokes: [passed()] });
    await h.approve(8);
    expect(h.store.get('8')!.work.smoke!.derived).toBe(true);
    expect(h.notes[0]!.body).toContain('No acceptance criteria were found');
  });

  it('fails → FIXING with the failed criteria → review → smoke again at the new HEAD → passed', async () => {
    const h = await harness({ smokes: [failed(), passed()] });
    await h.approve(9);
    const t = h.store.get('9')!;
    expect(t.state).toBe('SMOKE_PASSED');
    expect(t.fixCycles).toBe(1);
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'smoke', 'fix', 'review', 'smoke']);
    const fix = h.runs.find((r) => r.prompt.startsWith('You are fixing'))!;
    expect(fix.prompt).toContain('failed smoke test (fix cycle 1)');
    expect(fix.prompt).toContain('Still shows 10 rows');
    expect(fix.prompt).toContain('Save button throws');
    expect(h.app.starts).toHaveLength(2);
    expect(t.work.smoke!.n).toBe(2);
    expect(t.work.fixSource).toBeUndefined();
    expect(existsSync(path.join(h.artifactsRoot, '9', 'smoke-1', 'result.json'))).toBe(true);
    expect(h.events()).toContain('ticket.smoke-failed');
  });

  it('blocks with smoke-limit after maxFixCycles; RETRY resets the counter and reuses the stored failure (no new smoke run)', async () => {
    const h = await harness({ maxFixCycles: 1, smokes: [failed('a'), failed('b'), passed()] });
    await h.approve(10);
    let t = h.store.get('10')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-limit', fixCycles: 1 });
    expect(h.count.smoke).toBe(2);
    h.reply(10, 'RETRY', 'block');
    await h.drain();
    t = h.store.get('10')!;
    // The replayed smoke reused the stored failure: straight to a fix, then review and a new smoke.
    expect(h.count.smoke).toBe(3);
    expect(h.count.fix).toBe(2);
    expect(h.events()).toContain('smoke.reused');
    expect(t.state).toBe('SMOKE_PASSED');
    expect(t.fixCycles).toBe(1);
  });

  it('a smoke fix that leaves no commit still fails (only a review fix with failing tests may), and blocks after its attempts', async () => {
    const h = await harness({ smokes: [failed()], fixLeavesNoCommit: true });
    await h.approve(12);
    await h.drain();
    expect(h.store.get('12')!).toMatchObject({ state: 'BLOCKED', failedStep: 'fix', previousState: 'FIXING' });
    expect(h.count.fix).toBe(3);
    expect(h.count.review).toBe(1);
    expect(h.events()).not.toContain('fix.no-change');
  });

  it('a login page blocks at once with smoke-login; after RETRY the smoke runs again', async () => {
    const h = await harness({ smokes: [{ ...passed(), passed: false, stopped: 'login-required', criteria: [] }, passed()] });
    await h.approve(11);
    expect(h.store.get('11')!).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-login' });
    expect(h.count.smoke).toBe(1);
    expect(h.app.stops).toBe(1);
    h.reply(11, 'RETRY', 'block');
    await h.drain();
    expect(h.count.smoke).toBe(2);
    expect(h.store.get('11')!.state).toBe('SMOKE_PASSED');
  });

  it('browser unavailable blocks with smoke-browser; nothing verified blocks with smoke-unverified', async () => {
    const h1 = await harness({ smokes: [{ ...passed(), stopped: 'browser-unavailable', criteria: [] }] });
    await h1.approve(12);
    expect(h1.store.get('12')!).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-browser' });
    const h2 = await harness({ smokes: [{ ...passed(), criteria: [{ id: 'T1', text: 'x', status: 'not-verified', evidence: 'no data to filter' }] }] });
    await h2.approve(13);
    expect(h2.store.get('13')!).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-unverified' });
    expect(h2.count.smoke).toBe(1);
  });

  it('a busy port is retried (never killed), then blocks with app-port-busy; the model never runs', async () => {
    const h = await harness();
    h.app.busy = [3000];
    await h.approve(14);
    const t = h.store.get('14')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'app-port-busy' });
    // Every attempt of the event tried once (derived from the inbox's attempt budget, not hard-coded).
    const attempts = (h.db.prepare("SELECT attempts FROM inbox WHERE kind = 'phase' AND json_extract(payload, '$.phase') = 'smoke'").get() as { attempts: number }).attempts;
    expect(h.app.starts.length).toBe(attempts);
    expect(attempts).toBeGreaterThan(1);
    expect(h.count.smoke).toBe(0);
    h.app.busy = [];
    h.reply(14, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('14')!.state).toBe('SMOKE_PASSED');
  });

  it('an app start failure is retried, then blocks with app-start (not a fix cycle)', async () => {
    const h = await harness();
    h.app.startError = new AppStartError('The app process "api" exited (code 1) before it was healthy: boom', 'app-start', [{ name: 'api', kind: 'start', tail: 'boom' }]);
    await h.approve(15);
    expect(h.store.get('15')!).toMatchObject({ state: 'BLOCKED', failedStep: 'app-start', fixCycles: 0 });
    expect(h.count.fix).toBe(0);
    expect(readFileSync(path.join(h.artifactsRoot, '15', 'smoke-1', 'app-api.log'), 'utf8')).toBe('boom');
  });

  it('an app process that exits during the run fails the smoke with an issue sent to the fix, even if the model said passed', async () => {
    let app: FakeApp | null = null;
    const h = await harness({
      smokes: [
        () => {
          app!.exitedDuring = [{ name: 'api', code: 134 }]; // crashes while the model exercises the change
          return ok(passed());
        },
        () => {
          app!.exitedDuring = [];
          return ok(passed());
        },
      ],
    });
    app = h.app;
    await h.approve(16);
    const t = h.store.get('16')!;
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'smoke', 'fix', 'review', 'smoke']);
    expect(h.runs.find((r) => r.prompt.startsWith('You are fixing'))!.prompt).toContain('exited (code 134) during the smoke test');
    expect(t).toMatchObject({ state: 'SMOKE_PASSED', fixCycles: 1 });
    expect(h.events()).toEqual(expect.arrayContaining(['app.exited', 'smoke.verdict-mismatch']));
  });

  it('an app that cannot be stopped blocks at once with app-orphan and keeps the recorded pids', async () => {
    const h = await harness();
    h.app.stopReport = { ok: false, stillRunning: ['api'], busyPorts: [3000] };
    await h.approve(17);
    const t = h.store.get('17')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'app-orphan' });
    expect(t.work.app).toEqual([{ name: 'api', pid: 4242 }]);
    expect(h.count.smoke).toBe(1);
  });

  it('a busy port after a crash names the agent\'s own leftover processes', async () => {
    const h = await harness();
    h.app.stopReport = { ok: false, stillRunning: ['api'], busyPorts: [3000] };
    await h.approve(18);
    h.app.stopReport = { ok: true, stillRunning: [], busyPorts: [] };
    h.app.busy = [3000];
    h.reply(18, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('18')!).toMatchObject({ state: 'BLOCKED', failedStep: 'app-port-busy' });
    expect(h.events()).toContain('app.leftover-suspected');
    const blocked = h.logger.lines.filter((l) => l.event === 'ticket.blocked').at(-1)!.data as { reason: string };
    expect(blocked.reason).toContain('api pid 4242');
  });

  it('an app that changes the clone blocks at once (isolation)', async () => {
    const h = await harness();
    h.app.sideEffect = (wt) => git(wt, 'update-ref', 'refs/remotes/upstream/develop', 'HEAD');
    await h.approve(19);
    expect(h.store.get('19')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    expect(h.app.stops).toBe(1);
  });

  it('a setup or start that fails after running model-written code is still checked: a changed clone blocks at once (isolation)', async () => {
    const h = await harness();
    h.app.sideEffect = (wt) => git(wt, 'config', 'core.fsmonitor', '/tmp/evil');
    h.app.startError = new AppStartError('The setup command "pkgs" failed (exit 1)', 'app-setup');
    await h.approve(24);
    expect(h.store.get('24')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    expect(h.app.starts).toHaveLength(1);
    // The runner stopped and verified what it started: the pids are forgotten before the clone check blocks.
    expect(h.store.get('24')!.work.app).toBeUndefined();
    // Caught right after the failed start, not only by the next attempt's check.
    expect(h.logger.lines.find((l) => l.event === 'worktree.isolation-violated')!.data).toMatchObject({ when: 'after the app ran' });
  });

  it('a crash in the transition to FIXING replays the smoke from its stored result, without a second run', async () => {
    const h = await harness({ smokes: [failed(), passed()] });
    h.faults.crashOn.fix = [1];
    await h.approve(20);
    expect(h.store.get('20')!.state).toBe('SMOKE_PASSED');
    expect(h.count.smoke).toBe(2);
    expect(h.events()).toContain('smoke.reused');
    expect(h.store.get('20')!.fixCycles).toBe(1);
  });

  it('needs a working guard hook before the app starts (it runs model-written code): blocks with guard', async () => {
    const h = await harness({ noSmokeDeps: true });
    await h.approve(31);
    h.work.smoke = h.smokeDeps;
    h.guard.works = false;
    h.workflow.resumeSmokeTesting();
    await h.drain();
    expect(h.store.get('31')!).toMatchObject({ state: 'BLOCKED', failedStep: 'guard' });
    expect(h.app.starts).toEqual([]);
    expect(h.count.smoke).toBe(0);
  });

  it('a ticket parked in SMOKE_TESTING when sandbox mode is turned off blocks with shell-isolation, the app never started', async () => {
    const h = await harness({ noSmokeDeps: true });
    await h.approve(32);
    h.work.smoke = h.smokeDeps;
    (h.config as { sandbox: boolean }).sandbox = false;
    h.workflow.resumeSmokeTesting();
    await h.drain();
    expect(h.store.get('32')!).toMatchObject({ state: 'BLOCKED', failedStep: 'shell-isolation' });
    expect(h.app.starts).toEqual([]);
  });

  it('a crash between the "Smoke passed" notice and SMOKE_PASSED replays from the stored verdict: the notice twice, one run', async () => {
    const h = await harness({ smokes: [passed()] });
    const setState = h.store.setState.bind(h.store);
    let crashed = false;
    h.store.setState = ((id: string, to: string, from?: string) => {
      if (to === 'SMOKE_PASSED' && !crashed) {
        crashed = true;
        throw new Error('crash after the notice');
      }
      return setState(id, to as never, from as never);
    }) as typeof h.store.setState;
    await h.approve(33);
    expect(h.store.get('33')!.state).toBe('SMOKE_PASSED');
    expect(h.count.smoke).toBe(1);
    expect(h.app.starts).toHaveLength(1);
    expect(h.notes.map((x) => x.kind)).toEqual(['smoke-passed', 'smoke-passed']);
    expect(h.events()).toContain('smoke.reused');
  });

  it('a crash after the failed verdict was stored and before FIXING reuses it: no second run', async () => {
    const h = await harness({ smokes: [failed(), passed()] });
    const setState = h.store.setState.bind(h.store);
    let crashed = false;
    h.store.setState = ((id: string, to: string, from?: string) => {
      if (to === 'FIXING' && from === 'SMOKE_TESTING' && !crashed) {
        crashed = true;
        throw new Error('crash before FIXING');
      }
      return setState(id, to as never, from as never);
    }) as typeof h.store.setState;
    await h.approve(34);
    const t = h.store.get('34')!;
    expect(t.state).toBe('SMOKE_PASSED');
    // One run for the failure (reused by the replay), one after the fix.
    expect(h.count.smoke).toBe(2);
    expect(h.count.fix).toBe(1);
    expect(t.fixCycles).toBe(1);
  });

  it('after a smoke fix, a review with blocking findings sends a review fix (not the smoke prompt again)', async () => {
    const blocking = [{ severity: 'major', file: 'a.txt', line: 1, summary: 'Null check missing' }];
    const h = await harness({ smokes: [failed(), passed()], reviews: [[], blocking, []] });
    await h.approve(35);
    const fixes = h.runs.filter((r) => r.prompt.startsWith('You are fixing'));
    expect(fixes).toHaveLength(2);
    expect(fixes[0]!.prompt).toMatch(/^You are fixing a failed smoke test \(fix cycle 1\)/);
    expect(fixes[1]!.prompt).toMatch(/^You are fixing review round/);
    expect(fixes[1]!.prompt).toContain('Null check missing');
    expect(h.store.get('35')!.state).toBe('SMOKE_PASSED');
  });

  describe('a smoke run that fails after the app started: the app is stopped once per run, its pids forgotten, no verdict stored', () => {
    const malformed = (): ClaudeRunResult => ok({ nope: true });
    const timedOut = (): ClaudeRunResult => ({ ...ok(null), exitCode: 1, isError: true, subtype: 'timeout', timedOut: true });
    const throws = (): ClaudeRunResult => {
      throw new Error('spawn claude ENOENT');
    };
    for (const [label, first] of [
      ['a malformed result', malformed],
      ['a timeout', timedOut],
      ['a thrown run error', throws],
    ] as const) {
      it(`${label}: retried, and the retry can pass`, async () => {
        let seen: { smoke: unknown; app: unknown } | null = null;
        let h: Awaited<ReturnType<typeof harness>> | null = null;
        h = await harness({
          smokes: [
            first,
            () => {
              const w = h!.store.get('40')!.work;
              seen = { smoke: w.smoke, app: w.app };
              return ok(passed());
            },
          ],
        });
        await h.approve(40);
        expect(h.app.stops).toBe(h.app.starts.length);
        expect(h.app.starts).toHaveLength(2);
        // At the second run: nothing stored from the first, and only this run's pid recorded.
        expect(seen).toEqual({ smoke: undefined, app: [{ name: 'api', pid: 4242 }] });
        expect(h.store.get('40')!).toMatchObject({ state: 'SMOKE_PASSED' });
        expect(h.store.get('40')!.work).toMatchObject({ smokeRuns: 2, smoke: { n: 2 } });
        expect(h.store.get('40')!.work.app).toBeUndefined();
      });
    }

    it('shutdown (abort): every attempt stops the app and stores nothing; with the signal still set the event runs out of attempts and blocks with step smoke', async () => {
      let h: Awaited<ReturnType<typeof harness>> | null = null;
      h = await harness({
        smokes: [
          () => {
            h!.shutdown.abort();
            return { ...ok(null), exitCode: 1, isError: true, subtype: 'aborted', aborted: true };
          },
        ],
      });
      await h.approve(41);
      const t = h.store.get('41')!;
      expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke', fixCycles: 0 });
      // In this harness the worker does not abandon (no stop timeout), so each attempt runs and fails as aborted.
      const attempts = (h.db.prepare("SELECT attempts FROM inbox WHERE kind = 'phase' AND json_extract(payload, '$.phase') = 'smoke'").get() as { attempts: number }).attempts;
      expect(h.count.smoke).toBe(attempts);
      expect(h.app.starts).toHaveLength(attempts);
      expect(h.app.stops).toBe(attempts);
      expect(t.work.smoke).toBeUndefined();
      expect(t.work.app).toBeUndefined();
      expect(h.count.fix).toBe(0);
      expect(h.events()).not.toContain('smoke.finished');
      expect(h.notes.map((x) => x.kind)).not.toContain('smoke-passed');
    });

    it('a model process that could not be killed blocks at once (orphan), the app stopped and forgotten', async () => {
      const h = await harness({ smokes: [() => ({ ...ok(passed()), killFailed: true })] });
      await h.approve(42);
      const t = h.store.get('42')!;
      expect(t.state).toBe('BLOCKED');
      expect(t.failedStep).toBe('orphan');
      expect(h.app.stops).toBe(1);
      expect(t.work.app).toBeUndefined();
      expect(t.work.smoke).toBeUndefined();
    });
  });

  it('RETRY after app-orphan, app-start and app-setup runs the smoke again, which can pass', async () => {
    for (const [id, arrange] of [
      [43, (a: FakeApp) => (a.stopReport = { ok: false, stillRunning: ['api'], busyPorts: [3000] })],
      [44, (a: FakeApp) => (a.startError = new AppStartError('The app process "api" exited (code 1) before it was healthy', 'app-start'))],
      [45, (a: FakeApp) => (a.startError = new AppStartError('The setup command "pkgs" failed (exit 1)', 'app-setup'))],
    ] as const) {
      const h = await harness();
      arrange(h.app);
      await h.approve(id);
      expect(h.store.get(String(id))!.state).toBe('BLOCKED');
      h.app.stopReport = { ok: true, stillRunning: [], busyPorts: [] };
      h.app.startError = null;
      h.reply(id, 'RETRY', 'block');
      await h.drain();
      expect(h.store.get(String(id))!.state).toBe('SMOKE_PASSED');
      expect(h.store.get(String(id))!.work.app).toBeUndefined();
    }
  });

  it('model text reaching the owner is bounded and redacted: the notice, and the smoke-limit block reason', async () => {
    const huge = `${'Long evidence '.repeat(200)} see https://admin:hunter2@localhost:5001/x`;
    const h1 = await harness({ smokes: [{ ...passed(), criteria: [{ id: 'T1', text: 'Filter', status: 'pass', evidence: huge }] }] });
    await h1.approve(50);
    const body = h1.notes[0]!.body;
    expect(body).not.toContain('hunter2');
    expect(body.split('Long evidence').length - 1).toBeLessThan(50);
    expect(h1.store.get('50')!.work.smoke!.criteria[0]!.evidence.length).toBeLessThanOrEqual(501);

    const hostile = failed();
    // Each field is bounded already; the reason bounds what they add up to.
    hostile.issues = Array.from({ length: 40 }, (_, i) => ({ summary: `${i} ${'x'.repeat(5000)}`, blocking: true, criterionId: null }));
    const h2 = await harness({ maxFixCycles: 1, smokes: [hostile, hostile] });
    await h2.approve(51);
    expect(h2.store.get('51')!).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-limit' });
    const reason = (h2.logger.lines.filter((l) => l.event === 'ticket.blocked').at(-1)!.data as { reason: string }).reason;
    expect(reason.length).toBeLessThan(1500);
  });

  it('a failed criterion past the list cap still fails the smoke (the verdict reads the whole result)', async () => {
    const many = Array.from({ length: SMOKE_LIST_MAX }, (_, i) => ({ id: `T${i + 1}`, text: 'x', status: 'pass' as const, evidence: 'ok' }));
    const late = { ...passed(), issues: [], criteria: [...many, { id: 'T99', text: 'late', status: 'fail' as const, evidence: 'broken' }] };
    const h = await harness({ smokes: [late, passed()] });
    await h.approve(52);
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'smoke', 'fix', 'review', 'smoke']);
    expect(h.store.get('52')!).toMatchObject({ state: 'SMOKE_PASSED', fixCycles: 1 });
    // The failure past the cap reaches the fix (failed criteria are kept first when capping).
    const fix = h.runs.find((r) => r.prompt.startsWith('You are fixing'))!;
    expect(fix.prompt).toContain('T99');
    expect(fix.prompt).toContain('broken');
  });

  it('a shutdown during an app stop that fails is the aborted path: the workflow blocks app-orphan itself (before the worker sees the error), as M2 does for an aborted orphan', async () => {
    const h = await harness();
    h.app.stopReport = { ok: false, stillRunning: ['api'], busyPorts: [3000] };
    h.app.onStop = () => h.shutdown.abort(); // the shutdown arrives while stop() runs, after the model run ended
    await h.approve(53);
    const t = h.store.get('53')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'app-orphan' });
    expect(t.work.app).toEqual([{ name: 'api', pid: 4242 }]);
    const ev = h.events();
    const blocked = ev.indexOf('ticket.blocked');
    const failed = ev.indexOf('event.failed');
    // Blocked inside the handler, so a worker that abandons the event at shutdown still leaves the ticket blocked.
    expect(blocked).toBeGreaterThan(-1);
    expect(blocked).toBeLessThan(failed);
    expect(ev.filter((e) => e === 'ticket.blocked')).toHaveLength(1);
    expect(h.count.smoke).toBe(1);
  });

  it('two smoke fix cycles: the second fix prompt says "fix cycle 2", and each new review clears the stored cycle', async () => {
    let h: Awaited<ReturnType<typeof harness>> | null = null;
    const cycleAtSmoke: unknown[] = [];
    const record = (r: SmokeResult) => () => {
      cycleAtSmoke.push(h!.store.get('54')!.work.smokeFixCycle);
      return ok(r);
    };
    h = await harness({ maxFixCycles: 2, smokes: [record(failed('one')), record(failed('two')), record(passed())] });
    await h.approve(54);
    const fixes = h.runs.filter((r) => r.prompt.startsWith('You are fixing'));
    expect(fixes.map((f) => /fix cycle (\d+)/.exec(f.prompt)?.[1])).toEqual(['1', '2']);
    expect(fixes[1]!.prompt).toContain('two');
    // By every smoke run, the review in between has cleared it.
    expect(cycleAtSmoke).toEqual([undefined, undefined, undefined]);
    expect(h.store.get('54')!).toMatchObject({ state: 'SMOKE_PASSED', fixCycles: 2 });
    expect(h.store.get('54')!.work.smokeFixCycle).toBeUndefined();
  });

  it('a smoke after a RETRY of an isolation-type block re-syncs the clone first, before the trusted-state check, and clears the flag', async () => {
    const h = await harness({ noSmokeDeps: true });
    await h.approve(55);
    expect(h.store.get('55')!.state).toBe('SMOKE_TESTING');
    h.store.saveWork('55', { ...h.store.get('55')!.work, resync: true });
    h.work.smoke = h.smokeDeps;
    h.workflow.resumeSmokeTesting();
    await h.drain();
    const ev = h.events();
    const resynced = ev.lastIndexOf('clone.resynced-after-retry');
    expect(resynced).toBeGreaterThan(-1);
    expect(resynced).toBeLessThan(ev.lastIndexOf('smoke.started'));
    expect(h.store.get('55')!.work.resync).toBeUndefined();
    expect(h.store.get('55')!.state).toBe('SMOKE_PASSED');
  });

  it('a shutdown during the stop, then a changed clone, is the aborted path too: the workflow blocks isolation itself (before the worker sees the error)', async () => {
    const h = await harness();
    h.app.sideEffect = (wt) => git(wt, 'update-ref', 'refs/remotes/upstream/develop', 'HEAD');
    h.app.onStop = () => h.shutdown.abort();
    await h.approve(56);
    expect(h.store.get('56')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    const ev = h.events();
    expect(ev.indexOf('ticket.blocked')).toBeGreaterThan(-1);
    expect(ev.indexOf('ticket.blocked')).toBeLessThan(ev.indexOf('event.failed'));
    expect(h.store.get('56')!.work.app).toBeUndefined();
  });

  it('startup enqueues the smoke for tickets parked in SMOKE_TESTING, once (open item 29)', async () => {
    const h = await harness({ noSmokeDeps: true });
    await h.approve(22);
    expect(h.store.get('22')!.state).toBe('SMOKE_TESTING');
    expect(h.inbox.hasPendingPhase('22')).toBe(false);
    expect(h.workflow.resumeSmokeTesting()).toBe(1);
    expect(h.inbox.hasPendingPhase('22')).toBe(true);
    // A second restart before the event ran does not pile up another.
    expect(h.workflow.resumeSmokeTesting()).toBe(0);
    expect(h.events()).toContain('ticket.smoke-resumed');
  });
});

describe('M3 workflow: a moved HEAD is reviewed again before the smoke', () => {
  it('goes back to REVIEWING when the worktree HEAD is not the clean review\'s', async () => {
    const h = await harness({ noSmokeDeps: true });
    await h.approve(23);
    expect(h.store.get('23')!.state).toBe('SMOKE_TESTING');
    // A commit after the clean review: only reviewed code is smoke-tested.
    modelCommits(path.join(h.workspace, 'worktrees', '23'), 'late.txt');
    h.work.smoke = h.smokeDeps;
    expect(h.workflow.resumeSmokeTesting()).toBe(1);
    await h.drain();
    expect(h.events()).toContain('smoke.not-reviewed');
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'review', 'smoke']);
    expect(h.store.get('23')!.state).toBe('SMOKE_PASSED');
  });
});

describe('M3 workflow: completion at SMOKE_PASSED (Finish Date and ticket metrics)', () => {
  it('writes the Finish Date (the completion time) after the approval writes, and records the metrics with LOC split into prod and test', async () => {
    const h = await harness({ smokes: [passed()], implementFiles: ['feature.txt', 'feature.test.txt', 'package-lock.json'] });
    await h.approve(31);
    expect(h.store.get('31')!.state).toBe('SMOKE_PASSED');
    expect(h.writer.list('31').map((w) => [w.operation, w.payload])).toEqual([
      ['setState', { state: 'Active' }],
      ['writeEstimate', { hours: 2, startDate: MONDAY_10.toISOString() }],
      ['writeFinishDate', { finishDate: MONDAY_10.toISOString() }],
    ]);
    expect(h.store.get('31')!.work.completedAt).toBe(MONDAY_10.toISOString());
    const m = new MetricsStore(h.db).get('31')!;
    expect(m).toMatchObject({ ticketId: '31', title: 'Item 31', estimateHours: 2, completedAt: MONDAY_10.toISOString(), startedAt: MONDAY_10.toISOString() });
    // The lock file is left out of both the lines and the files.
    expect(m.loc).toEqual({ prodAdded: 1, prodDeleted: 0, testAdded: 1, testDeleted: 0, filesChanged: 2 });
    expect(h.events()).toContain('metrics.recorded');
  });

  it('with a moving clock, the durations come from the recorded runs and gates: every phase non-zero, and consistent with each other', async () => {
    const h = await harness({ smokes: [passed()], clockStepMs: 1000 });
    await h.approve(35);
    expect(h.store.get('35')!.state).toBe('SMOKE_PASSED');
    const m = new MetricsStore(h.db).get('35')!;
    const runs = h.db.prepare("SELECT phase, started_at, finished_at FROM runs WHERE ticket_id = '35'").all() as Array<{ phase: string; started_at: string; finished_at: string }>;
    const ms = (phase: string) => runs.filter((r) => r.phase === phase).reduce((s, r) => s + Date.parse(r.finished_at) - Date.parse(r.started_at), 0);
    expect(m.analyzeMs).toBe(ms('analyze'));
    expect(m.smokeMs).toBe(ms('smoke'));
    expect(m.implementLoopMs).toBe(ms('implement') + ms('review'));
    const gate = h.db.prepare("SELECT sent_at, consumed_at FROM approvals WHERE ticket_id = '35' AND gate = 'estimate'").get() as { sent_at: string; consumed_at: string };
    expect(m.gateWaitMs).toBe(Date.parse(gate.consumed_at) - Date.parse(gate.sent_at));
    for (const v of [m.elapsedMs, m.analyzeMs, m.gateWaitMs, m.implementLoopMs, m.implementWindowMs, m.smokeMs]) expect(v).toBeGreaterThan(0);
    expect(m.elapsedMs).toBe(Date.parse(m.completedAt) - Date.parse(m.startedAt!));
    expect(m.implementWindowMs!).toBeGreaterThanOrEqual(m.implementLoopMs!);
    expect(m.elapsedMs!).toBeGreaterThan(m.analyzeMs! + m.gateWaitMs! + m.implementWindowMs! + m.smokeMs! - 1);
  });

  it('a diff that cannot be read leaves the line counts null and the ticket still passes', async () => {
    const h = await harness({ smokes: [passed()] });
    h.work.worktrees.numstat = async () => {
      throw new Error('git diff failed');
    };
    await h.approve(32);
    expect(h.store.get('32')!.state).toBe('SMOKE_PASSED');
    expect(new MetricsStore(h.db).get('32')).toMatchObject({ loc: null, estimateHours: 2 });
    expect(h.logger.lines.find((l) => l.event === 'metrics.loc-failed')!.level).toBe('warn');
    expect(h.notes.map((x) => x.kind)).toEqual(['smoke-passed']);
  });

  it('a metrics store that cannot be written is logged as a warning and never breaks the workflow', async () => {
    const h = await harness({ smokes: [passed()] });
    h.db.exec('DROP TABLE ticket_metrics');
    await h.approve(33);
    expect(h.store.get('33')!.state).toBe('SMOKE_PASSED');
    expect(h.logger.lines.find((l) => l.event === 'metrics.failed')!.level).toBe('warn');
    expect(h.events()).not.toContain('event.failed');
    expect(h.writer.list('33').map((w) => w.operation)).toContain('writeFinishDate');
  });

  it('a failed Finish Date write fails the event; the replay, later on the clock, reuses the stored verdict and writes the same date', async () => {
    const h = await harness({ smokes: [passed()], failFinishDate: 1, clockStepMs: 1000 });
    await h.approve(34);
    expect(h.store.get('34')!.state).toBe('SMOKE_PASSED');
    expect(h.count.smoke).toBe(1);
    expect(h.events()).toEqual(expect.arrayContaining(['event.failed', 'smoke.reused']));
    const completedAt = h.store.get('34')!.work.completedAt!;
    // Two attempts, the second one seconds later on the moving clock, with the same date.
    expect(h.finishDateAttempts).toEqual([completedAt, completedAt]);
    const failedAt = h.logger.lines.findIndex((l) => l.event === 'event.failed');
    expect(failedAt).toBeGreaterThan(-1);
    expect(h.writer.list('34').filter((w) => w.operation === 'writeFinishDate').map((w) => w.payload)).toEqual([{ finishDate: completedAt }]);
    expect(Date.parse(h.writer.list('34').find((w) => w.operation === 'writeFinishDate')!.recordedAt)).toBeGreaterThan(Date.parse(completedAt));
    expect(new MetricsStore(h.db).get('34')!.completedAt).toBe(completedAt);
    expect(h.notes.map((x) => x.kind)).toEqual(['smoke-passed']);
  });
});
