import { existsSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppStartError } from '../src/core/ports.js';
import type { ClaudeRunResult } from '../src/core/claude.js';
import { SMOKE_LIST_MAX, type SmokeResult } from '../src/core/smoke.js';
import { workItem } from './helpers/fixtures.js';
import { cleanupDirs, dirs, failed, FakeApp, git, harness, modelCommits, ok, passed, PNG } from './helpers/workflowHarness.js';

afterEach(cleanupDirs);

describe('M3 workflow: smoke test after a clean review (real git, scripted model and app)', () => {
  it('passes: app started from the worktree and stopped, a browser run, then the PR and Gate 2 carrying the smoke summary, screenshots and artifacts', async () => {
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
      codeHost: true,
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
    expect(t.state).toBe('AWAITING_MERGE');
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'smoke']);
    const dir = path.join(h.workspace, 'worktrees', '7');
    expect(h.app.starts).toEqual([dir]);
    expect(h.app.stops).toBe(1);
    // The browser run: in the worktree, --chrome with the origin, no shell, no writes.
    const req = h.runs.find((r) => r.prompt.startsWith('You are acceptance testing'))!;
    expect(req).toMatchObject({ cwd: dir, chrome: true, browserOrigin: 'https://localhost:3000', maxTurns: h.config.workflow.maxTurns.smoke, timeoutMs: 45 * 60_000 });
    expect(req.allowShell).toBeUndefined();
    expect(req.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Write', 'mcp__claude-in-chrome__javascript_tool']));
    expect(req.prompt).toContain('Filter by date');
    expect(req.prompt).toContain('Sends a weekly email');
    // M4: no separate "Smoke passed" notice; Gate 2 carries the criteria and the hand checks.
    expect(h.notes).toEqual([]);
    const notice = h.outbox().find((m) => m.subject.includes('Ready to merge'))!;
    expect(notice.subject).toMatch(/^\[Ticket Agent\] #7 Ready to merge — Item 7 \[tok:/);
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

  it('flags derived criteria in Gate 2 when neither the ticket nor its parent has any', async () => {
    const h = await harness({ codeHost: true, smokes: [passed()] });
    await h.approve(8);
    expect(h.store.get('8')!.work.smoke!.derived).toBe(true);
    expect(h.outbox().find((m) => m.subject.includes('Ready to merge'))!.body).toContain('No acceptance criteria were found');
  });

  it('fails → FIXING with the failed criteria → review → smoke again at the new HEAD → passed', async () => {
    const h = await harness({ smokes: [failed(), passed()] });
    await h.approve(9);
    const t = h.store.get('9')!;
    expect(t.state).toBe('OPENING_PR');
    expect(t.fixCycles).toBe(1);
    expect(h.phases()).toEqual(['analyze', 'implement', 'review', 'smoke', 'fix', 'review', 'smoke']);
    const fix = h.runs.find((r) => r.prompt.startsWith('You are fixing'))!;
    expect(fix.prompt).toContain('failed acceptance test (fix cycle 1)');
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
    expect(t.state).toBe('OPENING_PR');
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
    expect(h.store.get('11')!.state).toBe('OPENING_PR');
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
    expect(h.store.get('14')!.state).toBe('OPENING_PR');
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
    expect(h.runs.find((r) => r.prompt.startsWith('You are fixing'))!.prompt).toContain('exited (code 134) during the acceptance test');
    expect(t).toMatchObject({ state: 'OPENING_PR', fixCycles: 1 });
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

  /** Fake OS for the leftover check: pid 4242 runs with start time `startedAt` until killed; a kill frees the port. */
  function leftoverOs(h: Awaited<ReturnType<typeof harness>>, startedAt: () => string, commandLine = '/bin/sh -c dotnet run') {
    const os = { alive: true, kills: [] as number[] };
    h.smokeDeps.leftovers = {
      inspect: async (pid) => (pid === 4242 && os.alive ? { status: 'running', info: { startedAt: startedAt(), executable: null, commandLine } } : { status: 'gone' }),
      killTree: async (pid) => {
        os.kills.push(pid);
        os.alive = false;
        h.app.busy = [];
      },
      worktreesDir: path.join(h.workspace, 'worktrees'),
      stopWaitMs: 100,
      pollMs: 10,
    };
    return os;
  }

  it('issue #1: records the start time at spawn; after a crash a leftover proven by it is stopped and the run goes on', async () => {
    const h = await harness();
    const os = leftoverOs(h, () => 'Wed Dec 9 10:11:12 2026');
    h.app.stopReport = { ok: false, stillRunning: ['api'], busyPorts: [3000] };
    await h.approve(20);
    expect(h.store.get('20')!.work.app).toEqual([{ name: 'api', pid: 4242, startedAt: 'Wed Dec 9 10:11:12 2026' }]);
    h.app.stopReport = { ok: true, stillRunning: [], busyPorts: [] };
    h.app.busy = [3000];
    // The next spawn gets the same pid; the fake OS says it is gone from then on.
    h.reply(20, 'RETRY', 'block');
    await h.drain();
    expect(os.kills).toEqual([4242]);
    const t = h.store.get('20')!;
    expect(t.state).not.toBe('BLOCKED');
    expect(t.work.app).toBeUndefined();
    expect(h.events()).not.toContain('app.leftover-suspected');
    expect(h.logger.lines.find((l) => l.event === 'app.leftover-stopped')!.data).toEqual({ ticketId: '20', pid: 4242, name: 'api', proof: 'start-time' });
  });

  it('issue #1: a start time is not recorded when the pid read right after the spawn is another program (implausible)', async () => {
    const h = await harness();
    leftoverOs(h, () => 'Wed Dec 9 10:11:12 2026', '/usr/bin/vim notes.txt');
    h.app.stopReport = { ok: false, stillRunning: ['api'], busyPorts: [3000] };
    await h.approve(23);
    expect(h.store.get('23')!.work.app).toEqual([{ name: 'api', pid: 4242 }]);
    expect(h.logger.lines.find((l) => l.event === 'app.start-time-implausible')!.data).toEqual({ ticketId: '23', pid: 4242, name: 'api' });
  });

  it('issue #1: a recorded pid now running with another start time (reused) is never killed; the busy port still blocks app-port-busy', async () => {
    const h = await harness();
    let start = 'Wed Dec 9 10:11:12 2026';
    const os = leftoverOs(h, () => start);
    h.app.stopReport = { ok: false, stillRunning: ['api'], busyPorts: [3000] };
    await h.approve(21);
    h.app.stopReport = { ok: true, stillRunning: [], busyPorts: [] };
    h.app.busy = [3000];
    start = 'Thu Dec 10 08:00:00 2026';
    h.reply(21, 'RETRY', 'block');
    await h.drain();
    expect(os.kills).toEqual([]);
    expect(h.store.get('21')!).toMatchObject({ state: 'BLOCKED', failedStep: 'app-port-busy' });
    expect(h.events()).toContain('app.leftover-suspected');
    expect(h.events()).not.toContain('app.leftover-stopped');
    const blocked = h.logger.lines.filter((l) => l.event === 'ticket.blocked').at(-1)!.data as { reason: string };
    expect(blocked.reason).toContain('api pid 4242');
  });

  it('issue #1: a recorded leftover no longer running is never killed; a port still busy blocks and says a child may hold it', async () => {
    const h = await harness();
    const os = leftoverOs(h, () => 'Wed Dec 9 10:11:12 2026');
    h.app.stopReport = { ok: false, stillRunning: ['api'], busyPorts: [3000] };
    await h.approve(22);
    h.app.stopReport = { ok: true, stillRunning: [], busyPorts: [] };
    h.app.busy = [3000];
    os.alive = false;
    h.reply(22, 'RETRY', 'block');
    await h.drain();
    expect(os.kills).toEqual([]);
    expect(h.store.get('22')!).toMatchObject({ state: 'BLOCKED', failedStep: 'app-port-busy' });
    expect(h.store.get('22')!.work.app).toEqual([{ name: 'api', pid: 4242, startedAt: 'Wed Dec 9 10:11:12 2026' }]);
    const blocked = h.logger.lines.filter((l) => l.event === 'ticket.blocked').at(-1)!.data as { reason: string };
    expect(blocked.reason).toContain('api pid 4242) has exited');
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
    expect(h.store.get('20')!.state).toBe('OPENING_PR');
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

  it("live mode with the owner's unexpired exception (agent.unisolatedShell): the smoke app starts, the use is logged", async () => {
    const h = await harness({ noSmokeDeps: true });
    await h.approve(33);
    h.work.smoke = h.smokeDeps;
    (h.config as { sandbox: boolean }).sandbox = false;
    h.config.agent.unisolatedShell = { acceptedRisk: true, until: '2026-01-05' };
    h.workflow.resumeSmokeTesting();
    await h.drain();
    expect(h.store.get('33')!.failedStep ?? null).not.toBe('shell-isolation');
    expect(h.app.starts.length).toBeGreaterThan(0);
    expect(h.logger.lines.find((l) => l.event === 'security.unisolated-shell-in-use')).toMatchObject({ data: { ticketId: '33', what: 'app start', until: '2026-01-05' } });
  });

  it('a crash in the transition to OPENING_PR replays from the stored verdict: one run, nothing sent', async () => {
    const h = await harness({ smokes: [passed()] });
    const setState = h.store.setState.bind(h.store);
    let crashed = false;
    h.store.setState = ((id: string, to: string, from?: string) => {
      if (to === 'OPENING_PR' && !crashed) {
        crashed = true;
        throw new Error('crash before OPENING_PR');
      }
      return setState(id, to as never, from as never);
    }) as typeof h.store.setState;
    await h.approve(33);
    expect(h.store.get('33')!.state).toBe('OPENING_PR');
    expect(h.count.smoke).toBe(1);
    expect(h.app.starts).toHaveLength(1);
    expect(h.notes).toEqual([]);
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
    expect(t.state).toBe('OPENING_PR');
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
    expect(fixes[0]!.prompt).toMatch(/^You are fixing a failed acceptance test \(fix cycle 1\)/);
    expect(fixes[1]!.prompt).toMatch(/^You are fixing review round/);
    expect(fixes[1]!.prompt).toContain('Null check missing');
    expect(h.store.get('35')!.state).toBe('OPENING_PR');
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
        expect(h.store.get('40')!).toMatchObject({ state: 'OPENING_PR' });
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
      expect(h.store.get(String(id))!.state).toBe('OPENING_PR');
      expect(h.store.get(String(id))!.work.app).toBeUndefined();
    }
  });

  it('model text reaching the owner is bounded and redacted: Gate 2, and the smoke-limit block reason', async () => {
    const huge = `${'Long evidence '.repeat(200)} see https://admin:hunter2@localhost:5001/x`;
    const h1 = await harness({ codeHost: true, smokes: [{ ...passed(), criteria: [{ id: 'T1', text: 'Filter', status: 'pass', evidence: huge }] }] });
    await h1.approve(50);
    const body = h1.outbox().find((m) => m.subject.includes('Ready to merge'))!.body;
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
    expect(h.store.get('52')!).toMatchObject({ state: 'OPENING_PR', fixCycles: 1 });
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
    expect(h.store.get('54')!).toMatchObject({ state: 'OPENING_PR', fixCycles: 2 });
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
    expect(h.store.get('55')!.state).toBe('OPENING_PR');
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
    expect(h.store.get('23')!.state).toBe('OPENING_PR');
  });
});
