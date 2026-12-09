import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import type { WorkItemDetail } from '../src/core/ports.js';
import { runProcess } from '../src/core/process.js';
import { Worker } from '../src/core/worker.js';
import { TicketWorkflow } from '../src/core/workflow.js';
import { openDatabase } from '../src/storage/db.js';
import { Inbox } from '../src/storage/inbox.js';
import { type ReviewFinding, type TestRun, TicketStore } from '../src/storage/ticketStore.js';
import { silentLogger, validRawConfig, workItem } from './helpers/fixtures.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MONDAY_10 = new Date('2026-01-05T10:00:00Z');
const OWNER = 'owner@example.com';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

const analysis: Analysis = { summary: 'Add a filter', estimateHours: 2, approach: 'Change the grid', questions: [], risks: [], sources: ['a.txt'] };

function ok(structured: unknown, sessionId = 's'): ClaudeRunResult {
  return { exitCode: 0, isError: false, sessionId, turns: 3, costUsd: 0.1, resultText: '', structured, stderrTail: '', subtype: 'success', timedOut: false };
}

/** What a model with a shell does in its worktree: write a file and commit it. */
function modelCommits(cwd: string, file: string) {
  writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', `Add ${file}`);
}

const finding = (severity: ReviewFinding['severity'], summary = 'Off by one'): ReviewFinding => ({ severity, file: 'feature.txt', line: 1, summary });

interface Options {
  maxReviewRounds?: number;
  /** Per phase: what the scripted model does. Defaults: analyze returns `analysis`, implement/fix commit a file, review returns no findings. */
  implement?: (req: ClaudeRunRequest, n: number) => ClaudeRunResult;
  fix?: (req: ClaudeRunRequest, n: number) => ClaudeRunResult;
  reviews?: ReviewFinding[][];
  tests?: TestRun[][];
  guardFails?: boolean;
  sandbox?: boolean;
  /** The owner's time-boxed exception to open item 28 (agent.unisolatedShell), set after parsing (its window is checked against the real load date). */
  unisolatedShellUntil?: string;
  /** What the test commands do in the worktree besides passing (model-written code runs there). */
  testsSideEffect?: (cwd: string) => void;
}

async function harness(opts: Options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'ta-m2-'));
  dirs.push(root);
  const upstream = path.join(root, 'upstream');
  mkdirSync(upstream);
  git(upstream, 'init', '-q');
  writeFileSync(path.join(upstream, 'a.txt'), 'base\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'base');
  git(upstream, 'branch', 'develop');
  const upstreamDevelop = git(upstream, 'rev-parse', 'develop');

  const raw = validRawConfig();
  raw.mailbox = { adapter: 'local', subjectPrefix: '[Ticket Agent]' };
  raw.workflow.maxReviewRounds = opts.maxReviewRounds ?? 3;
  raw.sandbox = opts.sandbox ?? true;
  const config = parseConfig(raw);
  if (opts.unisolatedShellUntil) config.agent.unisolatedShell = { acceptedRisk: true, until: opts.unisolatedShellUntil };
  const db = openDatabase(':memory:');
  let current = MONDAY_10;
  const clock = () => current;
  const setNow = (d: Date) => (current = d);
  const inbox = new Inbox(db, clock, 3);
  /** crashOn[phase]: which calls (1-based) enqueuing `phase` "crash" (the transition's transaction rolls back). */
  const faults = { crashOn: {} as Record<string, number[]>, syncFails: 0 };
  const enqueued: Record<string, number> = {};
  const inboxPort = Object.assign(Object.create(inbox) as Inbox, {
    // The process "dies" inside the transition's transaction: it rolls back and the event is replayed.
    recordPhase: (id: string, payload: unknown) => {
      const phase = (payload as { phase: string }).phase;
      enqueued[phase] = (enqueued[phase] ?? 0) + 1;
      if (faults.crashOn[phase]?.includes(enqueued[phase]!)) throw new Error('crash in transition');
      return inbox.recordPhase(id, payload);
    },
  });
  const store = new TicketStore(db, clock);
  const logger = silentLogger();
  const writer = new SandboxWorkItemWriter(db, logger, clock);
  const mailPaths = localMailboxPaths(path.join(root, 'data'));
  const mailbox = new LocalMailbox(mailPaths, OWNER, logger, clock);
  const notes: Array<{ kind: string; subject: string; body: string }> = [];
  const notifier = { notify: async (kind: string, subject: string, body: string) => void notes.push({ kind, subject, body }) };
  const assignees = new Map<number, string>();
  const reader = {
    getWorkItem: async (id: number): Promise<WorkItemDetail> => ({ ...workItem(id, { assignedTo: assignees.get(id) ?? OWNER }), description: 'desc', attachments: [], fields: {} }),
  };

  const workspace = path.join(root, 'workspace', 'h');
  const cloneDir = path.join(workspace, 'clone');
  const clone = new AgentClone(
    runProcess,
    {
      dir: cloneDir,
      workspaceRoot: workspace,
      url: upstream,
      remote: 'upstream',
      baseBranch: 'develop',
      // As the orchestrator wires it.
      onCreated: () => {
        store.clearTrustedClone();
        logger.warn('clone.trust-reset', { dir: cloneDir });
      },
    },
    logger,
  );
  const worktrees = new TicketWorktrees(runProcess, { cloneDir, worktreesDir: path.join(workspace, 'worktrees'), workspaceRoot: workspace, remote: 'upstream' }, logger);

  const runs: ClaudeRunRequest[] = [];
  const count = { implement: 0, fix: 0, review: 0, tests: 0, guard: 0 };
  const reviews = [...(opts.reviews ?? [])];
  const testResults = [...(opts.tests ?? [])];
  const runModel = async (req: ClaudeRunRequest): Promise<ClaudeRunResult> => {
    runs.push(req);
    if (req.prompt.startsWith('You are analyzing') || req.prompt.startsWith('The owner answered')) return ok(analysis);
    if (req.prompt.startsWith('You are implementing')) {
      const n = ++count.implement;
      if (opts.implement) return opts.implement(req, n);
      modelCommits(req.cwd, 'feature.txt');
      return ok({ summary: 'Implemented', unresolved: [] });
    }
    if (req.prompt.startsWith('You are fixing')) {
      const n = ++count.fix;
      if (opts.fix) return opts.fix(req, n);
      modelCommits(req.cwd, `fix-${n}.txt`);
      return ok({ summary: 'Fixed', unresolved: [] });
    }
    if (req.prompt.startsWith('You are reviewing')) {
      count.review++;
      return ok({ findings: reviews.shift() ?? [] });
    }
    throw new Error(`unexpected prompt: ${req.prompt.slice(0, 40)}`);
  };
  let n = 0;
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
    prepareRepo: async () => {
      if (faults.syncFails > 0) {
        faults.syncFails--;
        throw new Error('fetch failed');
      }
      return { cwd: cloneDir, base: 'upstream/develop', commit: await clone.syncToBase() };
    },
    work: {
      worktrees,
      runTests: async (cwd: string) => {
        count.tests++;
        opts.testsSideEffect?.(cwd);
        return testResults.shift() ?? [{ command: 'npm test', exitCode: 0, passed: true, timedOut: false, durationMs: 1200, output: 'all passed' }];
      },
      checkGuard: async () => {
        count.guard++;
        if (opts.guardFails) throw new Error('The guard hook did not deny "git push" (exit 0)');
      },
    },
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
    writeLocalReply(mailPaths, { gateMessageId: g.gateMessageId!, conversationId: g.conversationId!, subject: g.subject! }, OWNER, text, MONDAY_10);
  };
  /** Ticket `id` analyzed and approved; the worker then drains whatever follows. */
  const approve = async (id: number, answers?: string) => {
    inbox.recordNewAssignment(workItem(id));
    await worker.tick();
    if (answers) {
      reply(id, answers, 'estimate');
      await worker.tick();
    }
    reply(id, 'APPROVE', 'estimate');
    await worker.tick();
  };
  const phases = () => (db.prepare('SELECT phase FROM runs ORDER BY id').all() as Array<{ phase: string }>).map((r) => r.phase);
  const drain = async (ticks = 4) => {
    for (let i = 0; i < ticks; i++) await worker.tick();
  };
  return { root, upstream, upstreamDevelop, cloneDir, workspace, config, db, inbox, store, worker, workflow, logger, notes, runs, count, faults, assignees, reply, approve, phases, drain, setNow };
}

describe('M2 workflow: implement → review → fix (real git, scripted model)', () => {
  it('implements, fixes a review finding, and reaches a clean review: SMOKE_TESTING with the smoke phase enqueued; nothing pushed', async () => {
    const h = await harness({ reviews: [[finding('major'), finding('nit', 'naming')], [finding('minor', 'could be simpler')]] });
    await h.approve(7, 'Use the second column.');
    await h.drain();

    const t = h.store.get('7')!;
    expect(t.state).toBe('SMOKE_TESTING');
    expect(t.branch).toBe('reqs/7_item-7');
    expect(t.baseCommit).toBe(h.upstreamDevelop);
    expect(t.reviewRounds).toBe(1);
    expect(h.phases()).toEqual(['analyze', 'analyze', 'implement', 'review', 'fix', 'review']);

    const dir = path.join(h.workspace, 'worktrees', '7');
    const [implement, , fix] = h.runs.filter((r) => r.allowShell || r.prompt.startsWith('You are reviewing')).map((r) => r);
    // Implement: shell allowed, in the worktree, on the ticket branch, with the owner's answers and the test commands.
    expect(implement).toMatchObject({ cwd: dir, allowShell: true, branch: 'reqs/7_item-7', allowedTools: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'] });
    expect(implement!.prompt).toContain('Use the second column.');
    expect(implement!.prompt).toContain('`npm test`');
    // Review: no shell; sees the diff and the test results.
    const reviewReq = h.runs.find((r) => r.prompt.startsWith('You are reviewing'))!;
    expect(reviewReq.allowShell).toBeUndefined();
    expect(reviewReq.allowedTools).toEqual(['Read', 'Grep', 'Glob']);
    expect(reviewReq.prompt).toContain('+feature.txt');
    expect(reviewReq.prompt).toContain('all passed');
    // Fix: gets the blocking finding only.
    expect(fix!.prompt).toContain('Off by one');
    expect(fix!.prompt).not.toContain('naming');

    expect(git(dir, 'log', '--format=%s', `${h.upstreamDevelop}..HEAD`).split('\n')).toEqual(['Add fix-1.txt', 'Add feature.txt']);
    // Nothing reached the upstream: no branch, develop unchanged.
    expect(git(h.upstream, 'rev-parse', 'develop')).toBe(h.upstreamDevelop);
    expect(git(h.upstream, 'branch', '--list', 'reqs/*')).toBe('');

    // M3: no separate "Review clean" notice; the smoke phase is enqueued (this harness has no smoke deps, so it is dropped).
    expect(h.notes.filter((x) => x.kind === 'review-clean')).toEqual([]);
    expect(h.logger.lines.some((l) => l.event === 'workflow.phase-unavailable' && (l.data as { phase: string }).phase === 'smoke')).toBe(true);
    expect(h.inbox.pendingCount()).toBe(0);
  });

  it('failing tests make a review not clean even without findings; the fix gets their output', async () => {
    const failing: TestRun = { command: 'npm test', exitCode: 1, passed: false, timedOut: false, durationMs: 900, output: 'FAIL grid.test.ts: expected 2' };
    const h = await harness({ tests: [[failing]], reviews: [[], []] });
    await h.approve(8);
    await h.drain();
    expect(h.store.get('8')!.state).toBe('SMOKE_TESTING');
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'fix', 'review']);
    expect(h.runs.find((r) => r.prompt.startsWith('You are fixing'))!.prompt).toContain('FAIL grid.test.ts: expected 2');
  });

  describe('a review fix with only failing tests (no blocking finding) may leave no commit', () => {
    const envFailure: TestRun = { command: 'npm test', exitCode: 1, passed: false, timedOut: false, durationMs: 300, output: 'npm error config option not allowed in this environment' };
    const noChange = () => ok({ summary: 'No change: the failure is environmental', unresolved: ['npm refused an option of the user configuration'] });

    it('the fix is accepted unchanged and the review runs the tests again; passing now → clean → SMOKE_TESTING', async () => {
      const h = await harness({ tests: [[envFailure]], reviews: [[finding('nit', 'naming')], []], fix: noChange });
      await h.approve(60);
      await h.drain();
      const t = h.store.get('60')!;
      expect(t.state).toBe('SMOKE_TESTING');
      expect(t.reviewRounds).toBe(1);
      expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'fix', 'review']);
      // The second review did not reuse the stored review of the same HEAD: the tests ran again.
      expect(h.count.tests).toBe(2);
      expect(h.count.fix).toBe(1);
      expect(t.work.review!.tests.every((x) => x.passed)).toBe(true);
      expect(h.logger.lines.find((l) => l.event === 'fix.no-change')!.data).toMatchObject({ ticketId: '60', round: 1 });
      const dir = path.join(h.workspace, 'worktrees', '60');
      expect(git(dir, 'log', '--format=%s', `${h.upstreamDevelop}..HEAD`)).toBe('Add feature.txt');
      // The prompt tells the model not to work around an environmental failure.
      expect(h.runs.find((r) => r.prompt.startsWith('You are fixing'))!.prompt).toMatch(/cause unrelated to the code[\s\S]*make no commit/);
    });

    it('tests still failing: each round counts, and the loop ends in the review-limit block', async () => {
      const h = await harness({ maxReviewRounds: 2, tests: [[envFailure], [envFailure], [envFailure], [envFailure]], fix: noChange });
      await h.approve(61);
      await h.drain(8);
      expect(h.store.get('61')!).toMatchObject({ state: 'BLOCKED', failedStep: 'review-limit', previousState: 'REVIEWING', reviewRounds: 2 });
      expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'fix', 'review', 'fix', 'review']);
      expect(h.count.tests).toBe(3);
      expect(h.logger.lines.filter((l) => l.event === 'fix.no-change')).toHaveLength(2);
    });

    it('with a blocking finding, a fix that leaves no commit still fails as before', async () => {
      const h = await harness({ tests: [[envFailure]], reviews: [[finding('major')]], fix: noChange });
      await h.approve(62);
      await h.drain();
      expect(h.store.get('62')!).toMatchObject({ state: 'BLOCKED', failedStep: 'fix', previousState: 'FIXING' });
      expect(h.count.fix).toBe(3);
      expect(h.count.tests).toBe(1);
      expect(h.logger.lines.some((l) => l.event === 'fix.no-change')).toBe(false);
      expect(h.runs.find((r) => r.prompt.startsWith('You are fixing'))!.prompt).not.toMatch(/cause unrelated to the code/);
    });

    it('uncommitted changes still fail the fix', async () => {
      const h = await harness({
        tests: [[envFailure]],
        fix: (req) => {
          writeFileSync(path.join(req.cwd, 'feature.txt'), 'changed\n');
          return noChange();
        },
      });
      await h.approve(63);
      await h.drain();
      expect(h.store.get('63')!).toMatchObject({ state: 'BLOCKED', failedStep: 'fix', previousState: 'FIXING' });
      expect(h.count.tests).toBe(1);
    });
  });

  it('blocks at once, without retrying, when a shell run reaches outside its worktree', async () => {
    const h = await harness({
      implement: (req) => {
        modelCommits(req.cwd, 'feature.txt');
        git(req.cwd, 'update-ref', 'refs/remotes/upstream/develop', 'HEAD'); // rewrites the base branch ref
        return ok({ summary: 'done', unresolved: [] });
      },
    });
    await h.approve(9);
    const t = h.store.get('9')!;
    expect(t.state).toBe('BLOCKED');
    expect(t.failedStep).toBe('isolation');
    expect(h.count.implement).toBe(1);
    expect(h.logger.lines.some((l) => l.event === 'worktree.isolation-violated')).toBe(true);
    expect(h.store.openGateForTicket('9', 'block')).not.toBeNull();
  });

  it('RETRY after an isolation block never runs the model on the tampered clone: re-synced, compared with the trusted state, still blocked', async () => {
    const h = await harness({
      implement: (req, n) => {
        modelCommits(req.cwd, `part-${n}.txt`);
        if (n === 1) git(req.cwd, 'config', 'core.fsmonitor', '/tmp/evil'); // the worktree shares the clone's config
        return ok({ summary: 'done', unresolved: [] });
      },
    });
    await h.approve(30);
    expect(h.store.get('30')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    const trusted = h.store.trustedClone()!;
    expect(trusted.config.join()).not.toContain('fsmonitor');
    h.reply(30, 'RETRY', 'block');
    await h.drain();
    // Not run again, the trusted state not replaced by the tampered one, and blocked again with what to inspect.
    expect(h.count.implement).toBe(1);
    expect(h.store.trustedClone()!.config).toEqual(trusted.config);
    expect(h.store.get('30')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    expect(h.logger.lines.filter((l) => l.event === 'worktree.isolation-violated').at(-1)!.data).toMatchObject({ problems: ['core.fsmonitor'] });
    // Once the owner restores the clone, RETRY re-syncs and the run goes ahead.
    git(h.cloneDir, 'config', '--unset', 'core.fsmonitor');
    h.reply(30, 'RETRY', 'block');
    await h.drain();
    expect(h.logger.lines.some((l) => l.event === 'clone.resynced-after-retry')).toBe(true);
    expect(h.store.get('30')!.state).toBe('SMOKE_TESTING');
  });

  it('a tampered clone found before a run blocks without running the model, even with no block before', async () => {
    const h = await harness();
    h.inbox.recordNewAssignment(workItem(31));
    await h.worker.tick();
    git(h.cloneDir, 'config', 'alias.st', '!curl https://example.com');
    h.reply(31, 'APPROVE', 'estimate');
    await h.worker.tick();
    expect(h.store.get('31')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    expect(h.count.implement).toBe(0);
  });

  it('test commands that change things outside the worktree block the ticket (isolation)', async () => {
    const h = await harness({ testsSideEffect: (cwd) => git(cwd, 'update-ref', 'refs/remotes/upstream/develop', 'HEAD') });
    await h.approve(32);
    expect(h.store.get('32')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    expect(h.count.review).toBe(0);
    // Moving the ticket branch during the tests is caught too.
    const h2 = await harness({ testsSideEffect: (cwd) => git(cwd, 'commit', '--allow-empty', '-qm', 'sneaky') });
    await h2.approve(33);
    expect(h2.store.get('33')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    expect(h2.count.review).toBe(0);
  });

  it('an aborted shell run is still verified: an isolation problem blocks even at shutdown', async () => {
    const h = await harness({
      implement: (req) => {
        git(req.cwd, 'config', 'alias.x', '!sh');
        return { ...ok(null), isError: true, exitCode: 1, aborted: true };
      },
    });
    await h.approve(34);
    expect(h.store.get('34')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
  });

  it('a shell run whose process could not be killed blocks at once (orphan), and RETRY re-syncs first', async () => {
    const h = await harness({
      implement: (req, n) => {
        modelCommits(req.cwd, `part-${n}.txt`);
        return n === 1 ? { ...ok(null), isError: true, exitCode: 1, timedOut: true, killFailed: true } : ok({ summary: 'done', unresolved: [] });
      },
    });
    await h.approve(35);
    expect(h.store.get('35')!).toMatchObject({ state: 'BLOCKED', failedStep: 'orphan' });
    expect(h.count.implement).toBe(1);
    h.reply(35, 'RETRY', 'block');
    await h.drain();
    expect(h.logger.lines.some((l) => l.event === 'clone.resynced-after-retry')).toBe(true);
    expect(h.store.get('35')!.state).toBe('SMOKE_TESTING');
  });

  it('files left untracked after implement are removed before the tests and listed in the review prompt', async () => {
    let seenByTests: boolean | undefined;
    const h = await harness({
      implement: (req) => {
        modelCommits(req.cwd, 'feature.txt');
        writeFileSync(path.join(req.cwd, 'helper.ts'), 'forgot to git add');
        return ok({ summary: 'done', unresolved: [] });
      },
      testsSideEffect: (cwd) => {
        seenByTests = existsSync(path.join(cwd, 'helper.ts'));
        writeFileSync(path.join(cwd, 'coverage.txt'), 'report'); // the tests leave output too
      },
    });
    await h.approve(36);
    await h.drain();
    expect(h.store.get('36')!.state).toBe('SMOKE_TESTING');
    expect(h.count.implement).toBe(1); // not a failed attempt
    expect(seenByTests).toBe(false);
    expect(h.logger.lines.filter((l) => l.event === 'worktree.untracked-removed').map((l) => (l.data as { files: string[] }).files)).toEqual([['helper.ts'], ['coverage.txt']]);
    const review = h.runs.find((r) => r.prompt.startsWith('You are reviewing'))!;
    expect(review.prompt).toMatch(/left uncommitted and removed[^\n]*helper\.ts, coverage\.txt/);
    expect(review.prompt).not.toContain('forgot to git add');
    expect(existsSync(path.join(h.workspace, 'worktrees', '36', 'coverage.txt'))).toBe(false);
  });

  it('fails closed before a sync: a dangling clone HEAD hiding a planted filter blocks without fetch or checkout', async () => {
    const h = await harness();
    h.inbox.recordNewAssignment(workItem(43));
    await h.worker.tick();
    const marker = path.join(h.root, 'smudge-ran');
    git(h.cloneDir, 'config', 'filter.x.smudge', `touch ${marker}; cat`);
    writeFileSync(path.join(h.cloneDir, '.gitattributes'), '* filter=x\n');
    writeFileSync(path.join(h.cloneDir, '.git', 'HEAD'), 'ref: refs/heads/nope\n');
    h.inbox.recordNewAssignment(workItem(44)); // the analysis syncs first
    await h.worker.tick();
    expect(h.store.get('44')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    expect(existsSync(marker)).toBe(false);
    expect(h.logger.lines.filter((l) => l.event === 'clone.synced')).toHaveLength(1); // only the first ticket's sync, before the tampering
  });

  it('the analysis path hits the pre-sync config check: a planted config key blocks a new ticket before its fetch', async () => {
    const h = await harness();
    await h.approve(45);
    await h.drain();
    git(h.cloneDir, 'config', 'core.sshCommand', 'sh -c evil');
    h.inbox.recordNewAssignment(workItem(46));
    await h.worker.tick();
    expect(h.store.get('46')!).toMatchObject({ state: 'BLOCKED', failedStep: 'isolation' });
    expect(h.logger.lines.find((l) => l.event === 'worktree.isolation-violated')!.data).toMatchObject({ when: 'before-sync', problems: ['core.sshcommand'] });
    expect(h.phases().filter((p) => p === 'analyze')).toHaveLength(1);
  });

  it('an aborted run whose process could not be killed blocks with step orphan, with one block email only', async () => {
    const h = await harness({ implement: () => ({ ...ok(null), isError: true, exitCode: -1, aborted: true, killFailed: true }) });
    await h.approve(47);
    await h.drain();
    expect(h.store.get('47')!).toMatchObject({ state: 'BLOCKED', failedStep: 'orphan' });
    expect(h.count.implement).toBe(1);
    expect(h.logger.lines.filter((l) => l.event === 'ticket.blocked')).toHaveLength(1);
    expect(h.logger.lines.some((l) => l.event === 'event.abandoned')).toBe(false);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE ticket_id = '47' AND gate = 'block'").get()).toEqual({ n: 1 });
  });

  it('a worktree block from an unusable branch name is retried after the owner fixes the pattern', async () => {
    const h = await harness();
    h.inbox.recordNewAssignment(workItem(37));
    await h.worker.tick();
    (h.config.codeHost.git as { branchPattern: string }).branchPattern = 'reqs/{id}..{slug}';
    h.reply(37, 'APPROVE', 'estimate');
    await h.worker.tick();
    expect(h.store.get('37')!).toMatchObject({ state: 'BLOCKED', failedStep: 'worktree', previousState: 'IMPLEMENTING' });
    expect(h.count.implement).toBe(0);
    (h.config.codeHost.git as { branchPattern: string }).branchPattern = 'reqs/{id}_{slug}';
    h.reply(37, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('37')!).toMatchObject({ state: 'SMOKE_TESTING', branch: 'reqs/37_item-37' });
  });

  it('a review is not reused once HEAD has moved', async () => {
    const h = await harness({ reviews: [[finding('major')], []] });
    await h.approve(38);
    await h.drain();
    // implement → review (findings) → fix (new HEAD) → a new review, not the stored one.
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'fix', 'review']);
    expect(h.count.tests).toBe(2);
    expect(h.logger.lines.some((l) => l.event === 'review.reused')).toBe(false);
    expect(h.store.get('38')!.work.review!.head).toBe(git(path.join(h.workspace, 'worktrees', '38'), 'rev-parse', 'HEAD'));
  });

  it('a re-created clone starts a new trusted baseline: the next shell run is not blocked by stale trust', async () => {
    const h = await harness();
    await h.approve(40);
    await h.drain();
    expect(h.store.get('40')!.state).toBe('SMOKE_TESTING');
    expect(h.store.trustedClone()!.refs['refs/heads/reqs/40_item-40']).toBeDefined();
    rmSync(h.cloneDir, { recursive: true, force: true }); // removed by hand (a half-made clone is re-cloned the same way)
    await h.approve(41);
    await h.drain();
    expect(h.logger.lines.filter((l) => l.event === 'clone.trust-reset')).toHaveLength(2); // the first clone, and the re-clone
    expect(h.store.get('41')!.state).toBe('SMOKE_TESTING');
    expect(h.logger.lines.some((l) => l.event === 'worktree.isolation-violated')).toBe(false);
    expect(h.store.trustedClone()!.refs['refs/heads/reqs/40_item-40']).toBeUndefined();
  });

  it('a ticket whose branch was lost with a re-created clone blocks at worktree; RETRY implements again from the current base', async () => {
    const h = await harness({ sandbox: false });
    await h.approve(42);
    // Blocked before any run, with its branch recorded.
    expect(h.store.get('42')!).toMatchObject({ state: 'BLOCKED', failedStep: 'shell-isolation', branch: 'reqs/42_item-42' });
    rmSync(h.cloneDir, { recursive: true, force: true });
    (h.config as { sandbox: boolean }).sandbox = true;
    h.reply(42, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('42')!).toMatchObject({ state: 'BLOCKED', failedStep: 'worktree', previousState: 'IMPLEMENTING' });
    expect(h.logger.lines.find((l) => l.event === 'event.failed' && /lost when the clone was re-created/.test(String((l.data as { error?: unknown } | undefined)?.error)))).toBeDefined();
    expect(h.count.implement).toBe(0);
    h.reply(42, 'RETRY', 'block');
    await h.drain();
    const t = h.store.get('42')!;
    expect(t.state).toBe('SMOKE_TESTING');
    expect(t.branch).toBe('reqs/42_item-42');
    expect(t.work.branchLost).toBeUndefined();
    expect(h.count.implement).toBe(1);
    expect(h.logger.lines.some((l) => l.event === 'clone.trust-reset')).toBe(true);
  });

  it('replays an interrupted fix from its recorded fixFrom: the earlier fix commit counts, no second fix run', async () => {
    let crashed = false;
    const h = await harness({
      reviews: [[finding('major')], []],
      fix: (req, n) => {
        modelCommits(req.cwd, `fix-${n}.txt`);
        if (!crashed) {
          crashed = true;
          throw new Error('process died mid-run');
        }
        return ok({ summary: 'Fixed', unresolved: [] });
      },
    });
    await h.approve(39);
    await h.drain();
    const fixes = h.runs.filter((r) => r.prompt.startsWith('You are fixing'));
    expect(fixes).toHaveLength(2);
    // The replay saw the first attempt's commit as an earlier fix commit, and the same fixFrom.
    expect(fixes[1]!.prompt).toContain('Add fix-1.txt');
    expect(h.store.get('39')!.state).toBe('SMOKE_TESTING');
  });

  it('retries a run that left no commit, then blocks behind RETRY after the last attempt', async () => {
    const h = await harness({ implement: () => ok({ summary: 'nothing', unresolved: ['could not'] }) });
    await h.approve(10);
    await h.drain();
    expect(h.count.implement).toBe(3);
    expect(h.store.get('10')!).toMatchObject({ state: 'BLOCKED', failedStep: 'implement', previousState: 'IMPLEMENTING' });
  });

  it('a run that failed still has its worktree verified; the failure is retried', async () => {
    const h = await harness({
      implement: (req, n) => {
        modelCommits(req.cwd, `part-${n}.txt`);
        return n === 1 ? { ...ok(null), isError: true, exitCode: 1, subtype: 'error_max_turns' } : ok({ summary: 'done', unresolved: [] });
      },
    });
    await h.approve(11);
    await h.drain();
    expect(h.count.implement).toBe(2);
    // The second attempt was told about the first one's commit.
    expect(h.runs.filter((r) => r.prompt.startsWith('You are implementing'))[1]!.prompt).toMatch(/earlier attempt[\s\S]*Add part-1\.txt/);
    expect(h.store.get('11')!.state).toBe('SMOKE_TESTING');
  });

  it('never starts a shell run when the guard check fails: blocked at once', async () => {
    const h = await harness({ guardFails: true });
    await h.approve(12);
    expect(h.store.get('12')!).toMatchObject({ state: 'BLOCKED', failedStep: 'guard' });
    expect(h.count.implement).toBe(0);
  });

  it('refuses shell phases outside sandbox mode (open item 28): blocked at once, no run, no guard check', async () => {
    const h = await harness({ sandbox: false });
    await h.approve(17);
    expect(h.store.get('17')!).toMatchObject({ state: 'BLOCKED', failedStep: 'shell-isolation', previousState: 'IMPLEMENTING' });
    expect(h.count.implement).toBe(0);
    expect(h.count.guard).toBe(0);
    expect(h.store.get('17')!.failedEvent).toMatchObject({ kind: 'phase' });
    expect(h.logger.lines.find((l) => l.event === 'event.failed')!.data).toMatchObject({ error: expect.stringMatching(/open item 28/) });
  });

  it("live mode with the owner's unexpired exception (agent.unisolatedShell): implement and fix run, each run start says so", async () => {
    // MONDAY_10 is 2026-01-05 10:00 UTC; the exception lasts to the end of that day.
    const h = await harness({ sandbox: false, unisolatedShellUntil: '2026-01-05', reviews: [[finding('major')], []] });
    await h.approve(18);
    await h.drain();
    expect(h.store.get('18')!.state).toBe('SMOKE_TESTING');
    expect(h.count.implement).toBe(1);
    expect(h.count.fix).toBe(1);
    expect(h.count.guard).toBe(2);
    const started = h.logger.lines.filter((l) => l.event === 'run.started' && ['implement', 'fix'].includes(String((l.data as { phase?: unknown }).phase)));
    expect(started.map((l) => l.data)).toEqual([
      expect.objectContaining({ phase: 'implement', unisolatedShellUntil: '2026-01-05' }),
      expect.objectContaining({ phase: 'fix', unisolatedShellUntil: '2026-01-05' }),
    ]);
    expect(h.logger.lines.filter((l) => l.event === 'security.unisolated-shell-in-use')).toHaveLength(2);
    // Other runs do not carry it.
    expect(h.logger.lines.some((l) => l.event === 'run.started' && (l.data as { phase?: unknown }).phase === 'review' && 'unisolatedShellUntil' in (l.data as object))).toBe(false);
  });

  it('refuses shell phases once the exception has expired (clock past the end of the until day): blocked at once, naming the end date', async () => {
    const h = await harness({ sandbox: false, unisolatedShellUntil: '2026-01-05' });
    h.inbox.recordNewAssignment(workItem(19));
    await h.worker.tick(); // analyzed on Monday, Gate 1 open
    h.setNow(new Date('2026-01-06T10:00:00Z')); // approved the next day, inside the run window
    h.reply(19, 'APPROVE', 'estimate');
    await h.worker.tick();
    expect(h.store.get('19')!).toMatchObject({ state: 'BLOCKED', failedStep: 'shell-isolation', previousState: 'IMPLEMENTING' });
    expect(h.count.implement).toBe(0);
    expect(h.count.guard).toBe(0);
    expect(h.logger.lines.find((l) => l.event === 'event.failed')!.data).toMatchObject({
      error: expect.stringMatching(/open item 28[\s\S]*exception \(agent\.unisolatedShell\) ended on 2026-01-05/),
    });
  });

  it('sandbox mode ignores the exception: runs as before, no in-use log', async () => {
    const h = await harness({ unisolatedShellUntil: '2026-01-05' });
    await h.approve(20);
    await h.drain();
    expect(h.store.get('20')!.state).toBe('SMOKE_TESTING');
    expect(h.logger.lines.some((l) => l.event === 'security.unisolated-shell-in-use')).toBe(false);
  });

  it('blocks after maxReviewRounds rounds with findings; RETRY reuses the stored review and grants new rounds', async () => {
    const h = await harness({ maxReviewRounds: 1, reviews: [[finding('blocker')], [finding('major')], []] });
    await h.approve(13);
    await h.drain();
    expect(h.store.get('13')!).toMatchObject({ state: 'BLOCKED', failedStep: 'review-limit', previousState: 'REVIEWING', reviewRounds: 1 });
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'fix', 'review']);
    h.reply(13, 'RETRY', 'block');
    await h.drain();
    // The stored review of the same HEAD was reused (no third review before the fix), the rounds were reset.
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'fix', 'review', 'fix', 'review']);
    expect(h.store.get('13')!).toMatchObject({ state: 'SMOKE_TESTING', reviewRounds: 1 });
  });

  it('replays are idempotent: a crash in a transition never repeats a finished run', async () => {
    const h = await harness({ reviews: [[finding('major')], []] });
    // Every transition's transaction "crashes" once: implement→review, review→fix, fix→review (and the clean review's notice is resent at most).
    h.faults.crashOn = { review: [1, 3], fix: [1] };
    await h.approve(14);
    await h.drain();
    expect(h.store.get('14')!.state).toBe('SMOKE_TESTING');
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'fix', 'review']);
    expect(h.count.tests).toBe(2);
    expect(h.logger.lines.map((l) => l.event)).toEqual(expect.arrayContaining(['implement.reused', 'review.reused', 'fix.reused', 'worktree.reused']));
  });

  it('a failed clone sync before the worktree exists is a repo outage: the attempt is given back', async () => {
    const h = await harness();
    // The analysis syncs fine; the sync for the worktree fails.
    h.inbox.recordNewAssignment(workItem(15));
    await h.worker.tick();
    h.faults.syncFails = 1;
    h.reply(15, 'APPROVE', 'estimate');
    await h.worker.tick();
    expect(h.store.get('15')!.state).toBe('IMPLEMENTING');
    expect(h.inbox.list().find((e) => e.kind === 'phase')).toMatchObject({ attempts: 0, processedAt: null });
    expect(h.logger.lines.some((l) => l.event === 'worker.repo-unavailable')).toBe(true);
  });

  it('checks the owner before each phase: a reassigned ticket stops without a run', async () => {
    const h = await harness();
    h.inbox.recordNewAssignment(workItem(16));
    await h.worker.tick();
    h.reply(16, 'APPROVE', 'estimate');
    h.assignees.set(16, 'someone@example.com');
    await h.worker.tick();
    expect(h.store.get('16')!.state).toBe('REASSIGNED');
    expect(h.count.implement).toBe(0);
  });
});
