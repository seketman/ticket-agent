import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandAppRunner, killOnStop, probeLoopbackPort } from '../src/adapters/app/commandAppRunner.js';
import type { AppConfig } from '../src/config/schema.js';
import { type AppSession, AppStartError } from '../src/core/ports.js';
import { runProcess, treeKiller } from '../src/core/process.js';
import { ChildRegistry } from '../src/core/childRegistry.js';
import { silentLogger } from './helpers/fixtures.js';

const posixOnly = process.platform === 'win32' ? describe.skip : describe;

const dirs: string[] = [];
const sessions: AppSession[] = [];
const blockers: net.Server[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.stop();
  for (const b of blockers.splice(0)) await new Promise((r) => b.close(r));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NODE = JSON.stringify(process.execPath);

/** A tiny HTTP server: PORT, optional DELAY_MS before listening, EXIT_AFTER_MS, STATUS; /env echoes two variables. */
const SERVER = `
const http = require('node:http');
const fs = require('node:fs');
const port = Number(process.env.PORT);
const srv = http.createServer((req, res) => {
  if (req.url === '/die') { res.end('bye'); return setTimeout(() => process.exit(3), 20); }
  if (req.url === '/env') return res.end(JSON.stringify({ APP_MODE: process.env.APP_MODE ?? null, CERT: process.env.CERT ?? null, CI: process.env.CI ?? null }));
  res.statusCode = Number(process.env.STATUS || 200);
  res.end('ok');
});
setTimeout(() => srv.listen(port, '127.0.0.1', () => console.log('listening on ' + port + ' with token=abc')), Number(process.env.DELAY_MS || 0));
if (process.env.EXIT_AFTER_MS) setTimeout(() => process.exit(3), Number(process.env.EXIT_AFTER_MS));
if (process.env.PID_FILE) fs.writeFileSync(process.env.PID_FILE, String(process.pid));
`;

/** Starts SERVER as a child (same process group) and waits forever: the tree kill must reach the grandchild. */
const PARENT = `
const { spawn } = require('node:child_process');
spawn(process.execPath, [__dirname + '/server.cjs'], { stdio: 'inherit' });
setInterval(() => {}, 1000);
`;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function worktree(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'ta-app-'));
  dirs.push(root);
  const wt = path.join(root, 'wt');
  mkdirSync(path.join(wt, 'web'), { recursive: true });
  writeFileSync(path.join(wt, 'server.cjs'), SERVER);
  writeFileSync(path.join(wt, 'parent.cjs'), PARENT);
  return wt;
}

type Start = AppConfig['start'][number];
const entry = (name: string, port: number, extra: Partial<Start> = {}): Start => ({
  name,
  cmd: `${NODE} server.cjs`,
  cwd: '.',
  env: { PORT: String(port) },
  healthUrl: `http://127.0.0.1:${port}/`,
  startupTimeoutMinutes: 1,
  ports: [],
  ...extra,
});

function runner(config: Pick<AppConfig, 'setup' | 'start'>, extra: Partial<ConstructorParameters<typeof CommandAppRunner>[0]> = {}) {
  const logger = silentLogger();
  // A "minute" of 2 s keeps timeouts short; health polled every 50 ms.
  return { logger, app: new CommandAppRunner({ config, run: runProcess, logger, minuteMs: 2000, pollMs: 50, requestTimeoutMs: 1000, stopGraceMs: 2000, ...extra }) };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const baseEnv = { PATH: process.env.PATH ?? '' };

/** Polls `check` every 25 ms until it is true or `ms` passed. */
async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

describe('stop: which trees are killed', () => {
  it('POSIX kills the process group even after the leader exited; Windows never kills an exited pid (it may be reused)', () => {
    expect(killOnStop('linux', false)).toBe(true);
    expect(killOnStop('darwin', true)).toBe(true);
    expect(killOnStop('win32', false)).toBe(true);
    expect(killOnStop('win32', true)).toBe(false);
  });
});

posixOnly('CommandAppRunner (real processes, POSIX)', () => {
  it('runs setup in its cwd with CI and {worktree}, starts each entry until healthy with its env map, and stops every tree', async () => {
    const wt = worktree();
    const [p1, p2] = [await freePort(), await freePort()];
    const { app, logger } = runner({
      setup: [{ name: 'web-packages', cmd: `${NODE} -e "require('fs').writeFileSync('setup.txt', process.cwd() + '|' + process.env.CI + '|' + process.env.WT)"`, cwd: 'web', env: { WT: '{worktree}/x' }, timeoutMinutes: 1 }],
      start: [entry('api', p1, { env: { PORT: String(p1), APP_MODE: 'Development', CERT: '{worktree}/cert.pem' } }), entry('web', p2, { cwd: 'web', cmd: `${NODE} ../server.cjs`, env: { PORT: String(p2) } })],
    });
    expect(app.ports()).toEqual([p1, p2]);
    const spawned: string[] = [];
    const session = await app.start(wt, { env: baseEnv, onSpawn: (p) => spawned.push(p.name) });
    sessions.push(session);
    expect(spawned).toEqual(['api', 'web']);
    const [cwd, ci, wtVar] = readFileSync(path.join(wt, 'web', 'setup.txt'), 'utf8').split('|');
    expect(path.basename(cwd!)).toBe('web');
    expect(ci).toBe('true');
    expect(wtVar).toBe(`${wt}/x`);
    const env = await (await fetch(`http://127.0.0.1:${p1}/env`)).json();
    // The map reaches the process; CI is only for setup.
    expect(env).toEqual({ APP_MODE: 'Development', CERT: `${wt}/cert.pem`, CI: null });
    expect(await app.busyPorts()).toEqual([p1, p2]);
    expect(session.exited()).toEqual([]);
    const report = await session.stop();
    expect(report).toEqual({ ok: true, stillRunning: [], busyPorts: [] });
    expect(await app.busyPorts()).toEqual([]);
    // Output tails are kept and redacted.
    const out = session.output();
    expect(out.map((o) => `${o.kind}:${o.name}`)).toEqual(['setup:web-packages', 'start:api', 'start:web']);
    expect(out.find((o) => o.name === 'api')!.tail).toContain(`listening on ${p1}`);
    expect(logger.lines.map((l) => l.event)).toEqual(expect.arrayContaining(['app.setup-started', 'app.setup-finished', 'app.started', 'app.stopped']));
  });

  it('refuses a busy port with app-port-busy and never touches the process that holds it', async () => {
    const wt = worktree();
    const port = await freePort();
    const blocker = net.createServer().listen(port, '127.0.0.1');
    blockers.push(blocker);
    await new Promise((r) => blocker.once('listening', r));
    const setupRan: string[] = [];
    const { app, logger } = runner({ setup: [{ name: 's', cmd: `${NODE} -e "1"`, cwd: '.', env: {}, timeoutMinutes: 1 }], start: [entry('api', port)] }, {
      run: async (...args) => {
        setupRan.push('setup');
        return runProcess(...args);
      },
    });
    const err = await app.start(wt, { env: baseEnv }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppStartError);
    expect((err as AppStartError).step).toBe('app-port-busy');
    expect((err as AppStartError).message).toContain(String(port));
    expect(setupRan).toEqual([]);
    expect(await probeLoopbackPort(port)).toBe(true);
    expect(logger.lines.some((l) => l.event === 'app.port-busy')).toBe(true);
  });

  it('kills the whole tree on stop: a grandchild server is gone and its port free', async () => {
    const wt = worktree();
    const port = await freePort();
    const pidFile = path.join(wt, 'grandchild.pid');
    const { app } = runner({ setup: [], start: [entry('api', port, { cmd: `${NODE} parent.cjs`, env: { PORT: String(port), PID_FILE: pidFile } })] });
    const session = await app.start(wt, { env: baseEnv });
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(grandchild)).toBe(true);
    const report = await session.stop();
    expect(report.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(alive(grandchild)).toBe(false);
    expect(await probeLoopbackPort(port)).toBe(false);
  });

  it('issue #1: every started process is tracked, and a shutdown stop of the registry kills the whole tree and frees the port', async () => {
    const wt = worktree();
    const port = await freePort();
    const pidFile = path.join(wt, 'grandchild.pid');
    const registry = new ChildRegistry(treeKiller());
    const { app } = runner({ setup: [], start: [entry('api', port, { cmd: `${NODE} parent.cjs`, env: { PORT: String(port), PID_FILE: pidFile } })] }, { registry });
    const session = await app.start(wt, { env: baseEnv });
    sessions.push(session);
    expect(registry.list()).toEqual([{ pid: session.processes[0]!.pid, label: 'app:api' }]);
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    // The agent is stopping: no session.stop(), only the registry.
    const report = await registry.stopAll(5000);
    expect(report).toEqual({ count: 1, stopped: 1, stillRunning: [] });
    expect(registry.size).toBe(0);
    expect(await until(() => !alive(grandchild))).toBe(true);
    expect(await until(async () => !(await probeLoopbackPort(port)))).toBe(true);
  });

  it('reports a process that exits during the run', async () => {
    const wt = worktree();
    const port = await freePort();
    const { app } = runner({ setup: [], start: [entry('api', port)] });
    const session = await app.start(wt, { env: baseEnv });
    sessions.push(session);
    expect(session.exited()).toEqual([]);
    await fetch(`http://127.0.0.1:${port}/die`);
    expect(await until(() => session.exited().length > 0)).toBe(true);
    expect(session.exited()).toEqual([{ name: 'api', code: 3 }]);
  });

  it('after the kills, re-probes the ports until they are free before calling them busy', async () => {
    const wt = worktree();
    const port = await freePort();
    let stopping = false;
    let lingering = 3; // the port still answers for three probes after the kill
    const probePort = async (p: number) => (stopping && lingering-- > 0 ? true : probeLoopbackPort(p));
    const { app } = runner({ setup: [], start: [entry('api', port)] }, { probePort });
    const session = await app.start(wt, { env: baseEnv });
    stopping = true;
    expect(await session.stop()).toEqual({ ok: true, stillRunning: [], busyPorts: [] });
    expect(lingering).toBeLessThan(0);

    // A port that never frees is reported, after the grace.
    const stuck = runner({ setup: [], start: [entry('api', port)] }, { probePort: async (p) => (stopping ? true : probeLoopbackPort(p)), stopGraceMs: 300 });
    stopping = false;
    const s2 = await stuck.app.start(wt, { env: baseEnv });
    stopping = true;
    const t0 = Date.now();
    expect(await s2.stop()).toEqual({ ok: false, stillRunning: [], busyPorts: [port] });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
  });

  it('fails app-start, with the output tail, when a process exits before it is healthy or never gets healthy; nothing is left running', async () => {
    const wt = worktree();
    const port = await freePort();
    const crash = runner({ setup: [], start: [entry('api', port, { cmd: `${NODE} -e "console.log('boom password=hunter22'); process.exit(4)"` })] });
    const e1 = (await crash.app.start(wt, { env: baseEnv }).catch((e: unknown) => e)) as AppStartError;
    expect(e1.step).toBe('app-start');
    expect(e1.message).toMatch(/exited \(code 4\) before it was healthy/);
    expect(e1.message).toContain('boom');
    expect(e1.output.find((o) => o.name === 'api')!.tail).toContain('boom');

    // A 500 is not healthy; the start times out after its (shrunk) minute and the process is stopped.
    const sick = runner({ setup: [], start: [entry('api', port, { env: { PORT: String(port), STATUS: '500' }, startupTimeoutMinutes: 1 })] }, { minuteMs: 600 });
    const e2 = (await sick.app.start(wt, { env: baseEnv }).catch((e: unknown) => e)) as AppStartError;
    expect(e2.step).toBe('app-start');
    expect(e2.message).toMatch(/not healthy .* after 1 min \(last: HTTP 500\)/);
    expect(await probeLoopbackPort(port)).toBe(false);
    // The runner can start again after a failure (the session was closed).
    const ok = runner({ setup: [], start: [entry('api', port)] });
    sessions.push(await ok.app.start(wt, { env: baseEnv }));
  });

  it('fails app-setup on a non-zero exit, and never starts the entries', async () => {
    const wt = worktree();
    const port = await freePort();
    const { app } = runner({ setup: [{ name: 'pkgs', cmd: `${NODE} -e "process.exit(2)"`, cwd: '.', env: {}, timeoutMinutes: 1 }], start: [entry('api', port)] });
    const err = (await app.start(wt, { env: baseEnv }).catch((e: unknown) => e)) as AppStartError;
    expect(err.step).toBe('app-setup');
    expect(err.message).toMatch(/"pkgs" failed \(exit 2\)/);
    expect(await probeLoopbackPort(port)).toBe(false);
  });

  it('refuses a cwd that resolves outside the worktree through a symlink', async () => {
    const wt = worktree();
    const outside = mkdtempSync(path.join(tmpdir(), 'ta-out-'));
    dirs.push(outside);
    symlinkSync(outside, path.join(wt, 'link'));
    const port = await freePort();
    const { app } = runner({ setup: [], start: [entry('api', port, { cwd: 'link' })] });
    const err = (await app.start(wt, { env: baseEnv }).catch((e: unknown) => e)) as AppStartError;
    expect(err.step).toBe('app-start');
    expect(err.message).toMatch(/outside the worktree/);
  });

  it('on Windows a process that already exited is not killed at stop (its pid may be reused); on POSIX its group still is', async () => {
    for (const [plat, expected] of [['win32', 0], ['linux', 1]] as const) {
      const wt = worktree();
      const port = await freePort();
      const killed: number[] = [];
      const { app } = runner({ setup: [], start: [entry('api', port)] }, { kill: (pid) => void killed.push(pid) });
      const session = await app.start(wt, { env: baseEnv });
      await fetch(`http://127.0.0.1:${port}/die`);
      expect(await until(() => session.exited().length > 0)).toBe(true);
      // Started as POSIX (it must really run here); stopped as the platform under test.
      (app as unknown as { platform: NodeJS.Platform }).platform = plat;
      expect((await session.stop()).ok).toBe(true);
      expect(killed).toHaveLength(expected);
    }
  });

  it('a stop whose kill does not work reports the processes and their ports as still there (not ok), logs it, and stays bounded', async () => {
    const wt = worktree();
    const [p1, p2, p3] = [await freePort(), await freePort(), await freePort()];
    const pids: number[] = [];
    const killed: number[] = [];
    try {
      const grace = 1000;
      const { app, logger } = runner({ setup: [], start: [entry('api', p1), entry('web', p2), entry('jobs', p3)] }, { kill: (pid) => void killed.push(pid), stopGraceMs: grace });
      const session = await app.start(wt, { env: baseEnv, onSpawn: (p) => pids.push(p.pid) });
      const t0 = Date.now();
      const report = await session.stop();
      // All trees at once: one grace for the exits and one for the ports (~2 × grace), not one grace per process (≥ 4 × grace).
      expect(Date.now() - t0).toBeLessThan(2.5 * grace);
      expect([...killed].sort()).toEqual([...pids].sort());
      expect(report).toEqual({ ok: false, stillRunning: ['api', 'web', 'jobs'], busyPorts: [p1, p2, p3] });
      expect(pids.every(alive)).toBe(true);
      expect(logger.lines.find((l) => l.event === 'app.kill-failed')!.data).toEqual({ stillRunning: ['api', 'web', 'jobs'], busyPorts: [p1, p2, p3] });
    } finally {
      // The "failed" kill left it running: end it here, whatever the assertions did.
      for (const pid of pids) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {}
      }
    }
  });

  it('only one session at a time; shutdown (abort) during start stops what was started', async () => {
    const wt = worktree();
    const [p1, p2] = [await freePort(), await freePort()];
    const { app } = runner({ setup: [], start: [entry('api', p1)] });
    const session = await app.start(wt, { env: baseEnv });
    sessions.push(session);
    // The session guard answers before the port probe (whose message would say "already in use").
    await expect(app.start(wt, { env: baseEnv })).rejects.toThrow(/^An app session is already running/);

    const slow = runner({ setup: [], start: [entry('web', p2, { env: { PORT: String(p2), DELAY_MS: '5000' } })] });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    await expect(slow.app.start(wt, { env: baseEnv, signal: ctrl.signal })).rejects.toThrow(/aborted/);
    expect(await probeLoopbackPort(p2)).toBe(false);
  });
});
