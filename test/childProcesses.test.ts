import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChildRegistry, type TreeKiller } from '../src/core/childRegistry.js';
import { type LeftoverDeps, plausibleSpawn, programOf, proveOwn, stopProvenLeftovers } from '../src/core/leftovers.js';
import { childProcesses, runProcess, runProcessWith } from '../src/core/process.js';
import { type Inspection, parsePsLine, parseWindowsInfo, processInspector } from '../src/core/processInfo.js';
import { killChildrenOnExit, runUntilStopped, SHUTDOWN_SIGNALS, stopChildren, type RunningOrchestrator } from '../src/orchestrator.js';
import { silentLogger } from './helpers/fixtures.js';

const posixOnly = process.platform === 'win32' ? describe.skip : describe;

/** Polls `check` every 25 ms until it is true or `ms` passed. */
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A fake tree killer: records kills; `exitOnKill` decides which pids "exit" when killed. */
function fakeKiller(exitOnKill: (pid: number) => boolean = () => true) {
  const kills: number[] = [];
  const syncKills: number[] = [];
  const releases = new Map<number, () => void>();
  const killer: TreeKiller = {
    kill: async (pid) => {
      kills.push(pid);
      if (exitOnKill(pid)) releases.get(pid)?.();
    },
    killSync: (pid) => {
      syncKills.push(pid);
    },
  };
  return { killer, kills, syncKills, releases };
}

describe('ChildRegistry', () => {
  it('tracks a root until it exits; a release for a reused pid never removes the newer entry', () => {
    const reg = new ChildRegistry(fakeKiller().killer);
    const releaseOld = reg.track(100, 'cmd.exe');
    expect(reg.list()).toEqual([{ pid: 100, label: 'cmd.exe' }]);
    releaseOld();
    expect(reg.size).toBe(0);
    // The OS gave the pid to a new child of ours; a late second release of the old one must not drop it.
    reg.track(100, 'node');
    releaseOld();
    expect(reg.list()).toEqual([{ pid: 100, label: 'node' }]);
  });

  it('stopAll kills every tree at once and counts those whose root exited within the bound', async () => {
    const f = fakeKiller((pid) => pid !== 3);
    const reg = new ChildRegistry(f.killer);
    for (const [pid, label] of [[1, 'cmd.exe'], [2, 'app:api'], [3, 'claude']] as const) f.releases.set(pid, reg.track(pid, label));
    const started = Date.now();
    const report = await reg.stopAll(200);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(f.kills.sort()).toEqual([1, 2, 3]);
    expect(report).toEqual({ count: 3, stopped: 2, stillRunning: [{ pid: 3, label: 'claude' }] });
    expect(reg.list()).toEqual([{ pid: 3, label: 'claude' }]);
  });

  it('stopAll with nothing tracked does nothing; a kill that throws still settles within the bound', async () => {
    expect(await new ChildRegistry(fakeKiller().killer).stopAll(50)).toEqual({ count: 0, stopped: 0, stillRunning: [] });
    const reg = new ChildRegistry({ kill: () => Promise.reject(new Error('taskkill missing')), killSync: () => {} });
    reg.track(7, 'x');
    expect(await reg.stopAll(50)).toEqual({ count: 1, stopped: 0, stillRunning: [{ pid: 7, label: 'x' }] });
  });

  it('killAllSync kills every tracked tree synchronously and never throws', () => {
    const f = fakeKiller();
    const reg = new ChildRegistry({ ...f.killer, killSync: (pid) => (f.syncKills.push(pid), pid === 2 ? (() => { throw new Error('x'); })() : undefined) });
    reg.track(1, 'a');
    reg.track(2, 'b');
    expect(reg.killAllSync()).toBe(2);
    expect(f.syncKills).toEqual([1, 2]);
  });
});

describe('runProcess tracks its children (issue #1)', () => {
  it('a running child is in the registry and leaves it when it exits', async () => {
    const reg = new ChildRegistry(fakeKiller().killer);
    const running = runProcessWith(() => {}, process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { timeoutMs: 10_000 }, reg);
    await new Promise((r) => setTimeout(r, 100));
    expect(reg.list()).toEqual([{ pid: expect.any(Number), label: path.basename(process.execPath) }]);
    expect((await running).code).toBe(0);
    expect(reg.size).toBe(0);
  });

  it('the default runner uses the process-wide registry', async () => {
    const before = childProcesses.size;
    const running = runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 300)']);
    await new Promise((r) => setTimeout(r, 100));
    expect(childProcesses.size).toBe(before + 1);
    await running;
    expect(childProcesses.size).toBe(before);
  });
});

posixOnly('shutdown stop of a real tree (POSIX)', () => {
  it('stopAll kills a test command\'s whole tree: the shell and its grandchild are gone', async () => {
    const reg = new ChildRegistry({ kill: async (pid) => void process.kill(-pid, 'SIGKILL'), killSync: () => {} });
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-tree-'));
    const pidFile = path.join(dir, 'grandchild.pid');
    try {
      // The pid is written to a temp name and renamed, so a read never sees half a number.
      const script = `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 60000)" & echo $! > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"; wait`;
      const running = runProcessWith(() => {}, '/bin/sh', ['-c', script], { timeoutMs: 60_000 }, reg);
      // Polled with a generous deadline: under load the shell may take a while to start the grandchild.
      expect(await until(() => existsSync(pidFile), 20_000)).toBe(true);
      const grandchild = Number(readFileSync(pidFile, 'utf8').trim());
      expect(grandchild).toBeGreaterThan(0);
      expect(reg.size).toBe(1);
      const report = await reg.stopAll(5000);
      await running;
      expect(report).toMatchObject({ count: 1, stopped: 1 });
      expect(await until(() => !alive(grandchild), 10_000)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stopChildren', () => {
  it('logs shutdown.children-stopped with the counts; an error with the processes still running', async () => {
    const logger = silentLogger();
    const f = fakeKiller((pid) => pid === 1);
    const reg = new ChildRegistry(f.killer);
    f.releases.set(1, reg.track(1, 'cmd.exe'));
    reg.track(2, 'app:api');
    await stopChildren(reg, logger, 100);
    expect(logger.lines.at(-1)).toMatchObject({ level: 'error', event: 'shutdown.children-stopped', data: { count: 2, stopped: 1, stillRunning: 1, processes: [{ pid: 2, label: 'app:api' }] } });
    const quiet = silentLogger();
    await stopChildren(new ChildRegistry(fakeKiller().killer), quiet, 100);
    expect(quiet.lines.at(-1)).toMatchObject({ level: 'info', event: 'shutdown.children-stopped', data: { count: 0, stopped: 0, stillRunning: 0 } });
  });
});

describe('killChildrenOnExit', () => {
  it('kills what is still tracked when the process exits, once; the uninstaller removes it', () => {
    const f = fakeKiller();
    const reg = new ChildRegistry(f.killer);
    reg.track(9, 'node');
    const emitter = new EventEmitter();
    killChildrenOnExit(reg, emitter);
    emitter.emit('exit');
    emitter.emit('exit');
    expect(f.syncKills).toEqual([9]);
    const uninstall = killChildrenOnExit(reg, emitter);
    uninstall();
    expect(emitter.listenerCount('exit')).toBe(0);
  });
});

describe('runUntilStopped signals (issue #1)', () => {
  function orchestrator() {
    let finishStop!: () => void;
    const calls: string[] = [];
    const o: RunningOrchestrator = {
      halted: new Promise(() => {}),
      stop: () => {
        calls.push('stop');
        return new Promise<void>((r) => (finishStop = r));
      },
      abortNow: () => calls.push('abortNow'),
    };
    return { o, calls, finishStop: () => finishStop() };
  }

  it('handles SIGHUP (Windows console close) at once: children killed now, then the stop', async () => {
    expect(SHUTDOWN_SIGNALS).toContain('SIGHUP');
    const signals = new EventEmitter();
    const { o, calls, finishStop } = orchestrator();
    const done = runUntilStopped(o, signals);
    signals.emit('SIGHUP');
    await new Promise((r) => setImmediate(r));
    expect(calls).toEqual(['abortNow', 'stop']);
    finishStop();
    expect(await done).toBe(0);
  });

  it('a first Ctrl+C drains; a second one during the stop is handled (never the default kill) and aborts now; listeners go after', async () => {
    const signals = new EventEmitter();
    const { o, calls, finishStop } = orchestrator();
    const done = runUntilStopped(o, signals);
    signals.emit('SIGINT');
    await new Promise((r) => setImmediate(r));
    expect(calls).toEqual(['stop']);
    expect(signals.listenerCount('SIGINT')).toBe(1);
    signals.emit('SIGINT');
    expect(calls).toEqual(['stop', 'abortNow']);
    finishStop();
    expect(await done).toBe(0);
    for (const s of SHUTDOWN_SIGNALS) expect(signals.listenerCount(s)).toBe(0);
  });
});

describe('process inspection parsers', () => {
  it('parses ps lstart/args output (C locale)', () => {
    expect(parsePsLine('Wed Dec  9 10:11:12 2026 /bin/sh -c npm test\n')).toEqual({ startedAt: 'Wed Dec 9 10:11:12 2026', commandLine: '/bin/sh -c npm test' });
    expect(parsePsLine('')).toBeNull();
    expect(parsePsLine('garbage')).toBeNull();
  });

  it('parses the WMI script output; empty fields are null', () => {
    expect(parseWindowsInfo('status=running\r\nstart=20261209101112.123456-180\r\nexe=\r\ncmd=C:\\Windows\\System32\\cmd.exe /d /s /c "dotnet run"\r\n')).toEqual({
      status: 'running',
      info: { startedAt: '20261209101112.123456-180', executable: null, commandLine: 'C:\\Windows\\System32\\cmd.exe /d /s /c "dotnet run"' },
    });
    expect(parseWindowsInfo('status=gone\r\n')).toEqual({ status: 'gone' });
    expect(parseWindowsInfo('Input Error: ...')).toMatchObject({ status: 'unknown' });
  });

  it('on Windows runs cscript by full path with the WMI script, never a shell or PowerShell', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const inspect = processInspector(async (command, args) => (calls.push({ command, args }), { code: 0, stdout: 'status=gone\r\n', stderr: '' }), {
      platform: 'win32',
      env: { SystemRoot: 'D:\\Windows' },
    });
    expect(await inspect(4242)).toEqual({ status: 'gone' });
    expect(calls[0]!.command).toBe('D:\\Windows\\System32\\cscript.exe');
    expect(calls[0]!.args.slice(0, 2)).toEqual(['//nologo', '//T:20']);
    expect(calls[0]!.args.at(-2)).toMatch(/win-process-info\.wsf$/);
    expect(calls[0]!.args.at(-1)).toBe('4242');
    expect(JSON.stringify(calls)).not.toMatch(/powershell|pwsh|wmic/i);
    // A query that cannot run is unknown, never "gone".
    const failing = processInspector(async () => ({ code: 1, stdout: '', stderr: 'blocked' }), { platform: 'win32', env: {} });
    expect(await failing(1)).toMatchObject({ status: 'unknown' });
    const missing = processInspector(async () => Promise.reject(new Error('not found')), { platform: 'win32', env: {} });
    expect(await missing(1)).toMatchObject({ status: 'unknown' });
  });
});

posixOnly('process inspection (real, POSIX)', () => {
  it('reads this process (running, with a start time) and a finished one (gone)', async () => {
    const inspect = processInspector(runProcess);
    const me = await inspect(process.pid);
    expect(me.status).toBe('running');
    const info = (me as Extract<Inspection, { status: 'running' }>).info;
    expect(info.startedAt).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/);
    expect(info.commandLine).toBeTruthy();
    // Stable: the same token twice.
    expect(((await inspect(process.pid)) as typeof me & { info: typeof info }).info.startedAt).toBe(info.startedAt);
    const child = await runProcess(process.execPath, ['-e', 'console.log(process.pid)']);
    expect(await inspect(Number(child.stdout.trim()))).toEqual({ status: 'gone' });
  });
});

describe('proving a leftover is the agent\'s own (issue #1)', () => {
  const wt = process.platform === 'win32' ? 'C:\\agent\\workspace\\worktrees' : '/agent/workspace/worktrees';
  const inside = path.join(wt, '108402', 'src', 'Api', 'bin', 'Api.exe');
  const outside = process.platform === 'win32' ? 'C:\\Program Files\\dotnet\\dotnet.exe' : '/usr/bin/dotnet';
  const info = (over: Partial<{ startedAt: string | null; executable: string | null; commandLine: string | null }> = {}) => ({ startedAt: null, executable: null, commandLine: null, ...over });

  it('a matching start time proves it', () => {
    expect(proveOwn({ name: 'api', pid: 10, startedAt: 'T1' }, info({ startedAt: 'T1', executable: outside }), wt)).toBe('start-time');
  });

  it('a different start time means the pid was reused: never proof, even with a path inside the worktrees', () => {
    expect(proveOwn({ name: 'api', pid: 10, startedAt: 'T1' }, info({ startedAt: 'T2', executable: inside }), wt)).toBeNull();
  });

  it('without a recorded start time, the program path inside the worktrees proves it; outside does not', () => {
    expect(proveOwn({ name: 'api', pid: 10 }, info({ startedAt: 'T2', executable: inside }), wt)).toBe('worktree-path');
    expect(proveOwn({ name: 'api', pid: 10 }, info({ executable: outside }), wt)).toBeNull();
    // The command line's program counts when the executable path is not given (e.g. macOS).
    expect(proveOwn({ name: 'api', pid: 10 }, info({ commandLine: `"${inside}" --urls x` }), wt)).toBe('worktree-path');
  });

  it('a worktree path only as an argument (the owner\'s editor, their own dotnet test) is not proof', () => {
    expect(proveOwn({ name: 'api', pid: 10 }, info({ executable: outside, commandLine: `${outside} test ${path.join(wt, '108402')}` }), wt)).toBeNull();
    expect(proveOwn({ name: 'api', pid: 10 }, info({ commandLine: `code ${inside}` }), wt)).toBeNull();
    // A sibling directory whose name only starts like the worktrees dir is outside.
    expect(proveOwn({ name: 'api', pid: 10 }, info({ executable: `${wt}-other${path.sep}x.exe` }), wt)).toBeNull();
  });

  it('Windows paths compare case-insensitively', () => {
    expect(proveOwn({ name: 'api', pid: 10 }, info({ executable: 'c:\\AGENT\\workspace\\Worktrees\\1\\api.exe' }), 'C:\\agent\\workspace\\worktrees', 'win32')).toBe('worktree-path');
    expect(proveOwn({ name: 'api', pid: 10 }, info({ executable: 'D:\\other\\api.exe' }), 'C:\\agent\\workspace\\worktrees', 'win32')).toBeNull();
  });

  it('plausibleSpawn: the program read must be the one spawned; without it, at least a named program (a path on Windows)', () => {
    const shWin = 'C:\\Windows\\System32\\cmd.exe';
    expect(plausibleSpawn(info({ executable: 'c:\\windows\\system32\\CMD.EXE' }), shWin, 'win32')).toBe(true);
    expect(plausibleSpawn(info({ executable: 'C:\\Program Files\\Editor\\editor.exe' }), shWin, 'win32')).toBe(false);
    expect(plausibleSpawn(info({ commandLine: '/bin/sh -c dotnet run' }), '/bin/sh', 'linux')).toBe(true);
    expect(plausibleSpawn(info({ commandLine: '/usr/bin/vim x' }), '/bin/sh', 'linux')).toBe(false);
    // Nothing named (a system process, or a read that says nothing): never plausible.
    expect(plausibleSpawn(info(), shWin, 'win32')).toBe(false);
    expect(plausibleSpawn(info({ commandLine: 'System' }), undefined, 'win32')).toBe(false);
    expect(plausibleSpawn(info({ executable: shWin }), undefined, 'win32')).toBe(true);
    expect(plausibleSpawn(info({ commandLine: 'sh -c x' }), undefined, 'darwin')).toBe(true);
  });

  it('programOf takes the first token, quoted or not', () => {
    expect(programOf('"C:\\a b\\x.exe" --y')).toBe('C:\\a b\\x.exe');
    expect(programOf('/bin/sh -c x')).toBe('/bin/sh');
    expect(programOf('   ')).toBeNull();
    expect(programOf(null)).toBeNull();
  });
});

describe('stopProvenLeftovers (fake process ops)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A fake OS: pid → inspection; a kill removes the pid unless it is in `unkillable`. */
  function fakeOs(procs: Record<number, Inspection>, unkillable: number[] = []) {
    const kills: number[] = [];
    const deps: LeftoverDeps = {
      inspect: async (pid) => procs[pid] ?? { status: 'gone' },
      killTree: async (pid) => {
        kills.push(pid);
        if (!unkillable.includes(pid)) delete procs[pid];
      },
      worktreesDir: '/agent/worktrees',
      platform: 'linux',
      stopWaitMs: 100,
      pollMs: 10,
    };
    return { deps, kills };
  }
  const running = (startedAt: string | null, executable: string | null = null): Inspection => ({ status: 'running', info: { startedAt, executable, commandLine: null } });

  it('stops only proven ones, logs app.leftover-stopped with pid, name and proof, and leaves the rest', async () => {
    const logger = silentLogger();
    const { deps, kills } = fakeOs({
      11: running('T1'), // proven by start time
      12: running('OTHER', '/agent/worktrees/1/api'), // pid reused: a different start time
      13: running(null, '/agent/worktrees/1/web'), // no start time recorded: proven by path
      14: running(null, '/usr/bin/vim'), // not ours
      16: { status: 'unknown', reason: 'cscript blocked' },
    });
    const out = await stopProvenLeftovers(
      [
        { name: 'api', pid: 11, startedAt: 'T1' },
        { name: 'api2', pid: 12, startedAt: 'T2' },
        { name: 'web', pid: 13 },
        { name: 'x', pid: 14 },
        { name: 'gone', pid: 15, startedAt: 'T5' },
        { name: 'unreadable', pid: 16, startedAt: 'T6' },
      ],
      deps,
      logger,
      { context: { ticketId: '7' } },
    );
    expect(kills).toEqual([11, 13]);
    expect(out.stopped).toEqual([
      { name: 'api', pid: 11, startedAt: 'T1', proof: 'start-time' },
      { name: 'web', pid: 13, proof: 'worktree-path' },
    ]);
    expect(out.gone).toEqual([{ name: 'gone', pid: 15, startedAt: 'T5' }]);
    expect(out.remaining.map((p) => p.pid)).toEqual([12, 14, 16]);
    expect(logger.lines.filter((l) => l.event === 'app.leftover-stopped').map((l) => l.data)).toEqual([
      { ticketId: '7', pid: 11, name: 'api', proof: 'start-time' },
      { ticketId: '7', pid: 13, name: 'web', proof: 'worktree-path' },
    ]);
    expect(logger.lines.some((l) => l.event === 'app.leftover-unreadable')).toBe(true);
  });

  it('a proven leftover that does not die stays (kill-failed); a pid reused right after the kill counts as gone', async () => {
    const logger = silentLogger();
    const procs: Record<number, Inspection> = { 21: running('T1') };
    const { deps } = fakeOs(procs, [21]);
    const out = await stopProvenLeftovers([{ name: 'api', pid: 21, startedAt: 'T1' }], deps, logger);
    expect(out.remaining).toHaveLength(1);
    expect(logger.lines.some((l) => l.event === 'app.leftover-kill-failed')).toBe(true);
    const reused: Record<number, Inspection> = { 22: running('T1') };
    const os2 = fakeOs(reused);
    os2.deps.killTree = async () => {
      reused[22] = running('NEW'); // killed, and the pid went to a new process at once
    };
    const out2 = await stopProvenLeftovers([{ name: 'api', pid: 22, startedAt: 'T1' }], os2.deps, silentLogger());
    expect(out2.stopped).toHaveLength(1);
  });

  it('an overall deadline ends a slow check: what was not settled stays remaining, logged app.leftover-check-deadline', async () => {
    const logger = silentLogger();
    const kills: number[] = [];
    const deps: LeftoverDeps = {
      // Each read hangs (a cscript stuck until its own timeout); only the deadline ends the check.
      inspect: (pid) => (pid === 1 ? Promise.resolve({ status: 'gone' } as Inspection) : new Promise<Inspection>(() => {})),
      killTree: async (pid) => void kills.push(pid),
      worktreesDir: '/agent/worktrees',
      platform: 'linux',
    };
    const started = Date.now();
    const out = await stopProvenLeftovers([{ name: 'a', pid: 1 }, { name: 'b', pid: 2 }, { name: 'c', pid: 3 }], deps, logger, { deadlineMs: 100 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(out).toEqual({ stopped: [], gone: [{ name: 'a', pid: 1 }], remaining: [{ name: 'b', pid: 2 }, { name: 'c', pid: 3 }] });
    expect(kills).toEqual([]);
    expect(logger.lines.find((l) => l.event === 'app.leftover-check-deadline')!.data).toEqual({ unchecked: [{ pid: 2, name: 'b' }, { pid: 3, name: 'c' }] });
  });

  it('a shutdown abort ends the check at once, even while waiting for a killed leftover; nothing is logged as stopped', async () => {
    const logger = silentLogger();
    const shutdown = new AbortController();
    const kills: number[] = [];
    const deps: LeftoverDeps = {
      // Proven by start time, and it never dies: the check would poll for stopWaitMs.
      inspect: async () => ({ status: 'running', info: { startedAt: 'T1', executable: null, commandLine: null } }),
      killTree: async (pid) => {
        kills.push(pid);
        setTimeout(() => shutdown.abort(), 20);
      },
      worktreesDir: '/agent/worktrees',
      platform: 'linux',
      stopWaitMs: 60_000,
      pollMs: 10,
    };
    const started = Date.now();
    const out = await stopProvenLeftovers([{ name: 'a', pid: 1, startedAt: 'T1' }, { name: 'b', pid: 2, startedAt: 'T1' }], deps, logger, { signal: shutdown.signal });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(kills).toEqual([1]);
    expect(out.remaining.map((p) => p.pid)).toEqual([1, 2]);
    expect(out.stopped).toEqual([]);
    expect(logger.lines.some((l) => l.event === 'app.leftover-check-aborted')).toBe(true);
    expect(logger.lines.some((l) => l.event === 'app.leftover-stopped' || l.event === 'app.leftover-kill-failed')).toBe(false);
    // Already aborted: nothing is read or killed.
    const none = await stopProvenLeftovers([{ name: 'a', pid: 1, startedAt: 'T1' }], deps, silentLogger(), { signal: shutdown.signal });
    expect(none.remaining).toHaveLength(1);
    expect(kills).toEqual([1]);
  });

  it('compares against the real path of the worktrees directory too (a symlinked workspace)', async () => {
    const real = mkdtempSync(path.join(tmpdir(), 'ta-wt-'));
    dirs.push(real);
    const link = `${real}-link`;
    dirs.push(link);
    try {
      symlinkSync(real, link, 'dir');
    } catch {
      return; // no symlink rights (Windows without developer mode)
    }
    expect(proveOwn({ name: 'api', pid: 1 }, { startedAt: null, executable: path.join(realpathSync(real), 'x', 'api'), commandLine: null }, link)).toBe('worktree-path');
  });
});
