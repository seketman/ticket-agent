import { type ChildProcess, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { AppConfig } from '../../config/schema.js';
import { LOOPBACK_URL } from '../../config/schema.js';
import type { Logger } from '../../logging/logger.js';
import { excerpt } from '../../logging/redact.js';
import { isInside } from '../../core/pathUtil.js';
import type { ChildRegistry } from '../../core/childRegistry.js';
import { childProcesses, killTree, type ProcessRunner } from '../../core/process.js';
import { abortableSleep } from '../../core/time.js';
import { shellInvocation } from '../../core/testRunner.js';
import { APP_OUTPUT_EXCERPT_CHARS, describeStop } from '../../core/smoke.js';
import {
  type AppOutput,
  type AppProcessInfo,
  type AppRunner,
  type AppSession,
  AppStartError,
  type AppStartOptions,
  type AppStopReport,
} from '../../core/ports.js';

/** How much raw output is kept per process before redaction (the artifact's tail). */
export const APP_OUTPUT_KEEP_CHARS = 200_000;

export interface HealthResult {
  ok: boolean;
  /** Status code, or the error when no response came (TLS, refused, timeout). */
  detail: string;
}

export interface CommandAppRunnerOptions {
  config: Pick<AppConfig, 'setup' | 'start'>;
  /** Runs the setup commands (scrubbed runner semantics are the caller's; env is passed explicitly). */
  run: ProcessRunner;
  logger: Logger;
  platform?: NodeJS.Platform;
  /** Kills a process tree (taskkill /T /F on Windows, the process group elsewhere). */
  kill?: (pid: number) => void;
  /** One health request. Default: fetch with redirects not followed; 200–399 is healthy. */
  health?: (url: string, timeoutMs: number) => Promise<HealthResult>;
  /** True when something accepts a connection on the port (127.0.0.1 or ::1). */
  probePort?: (port: number) => Promise<boolean>;
  /** Length of a configured "minute"; tests shrink it. */
  minuteMs?: number;
  pollMs?: number;
  requestTimeoutMs?: number;
  /** How long a killed process may take to exit before it counts as still running. */
  stopGraceMs?: number;
  /** Where each started process is tracked while it runs, so shutdown stops it (issue #1). */
  registry?: ChildRegistry;
}

/** The port of a loopback URL (validated by the config schema). */
export function urlPort(u: string): number {
  return Number(LOOPBACK_URL.exec(u)?.[2]);
}

/** Default health check: any status from 200 to 399, redirects not followed (an app redirecting to its login is up). */
export async function fetchHealth(url: string, timeoutMs: number): Promise<HealthResult> {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel().catch(() => {});
    return { ok: res.status >= 200 && res.status < 400, detail: `HTTP ${res.status}` };
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : '';
    return { ok: false, detail: `${err instanceof Error ? err.message : String(err)}${cause}` };
  }
}

/** True when a TCP connect to the port succeeds on 127.0.0.1 or ::1 (someone listens). */
export async function probeLoopbackPort(port: number, timeoutMs = 1000): Promise<boolean> {
  const one = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = net.connect({ host, port });
      const done = (busy: boolean) => {
        socket.destroy();
        resolve(busy);
      };
      socket.setTimeout(timeoutMs, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    });
  const [v4, v6] = await Promise.all([one('127.0.0.1'), one('::1')]);
  return v4 || v6;
}

/** How often the ports are probed again after the kills, until free or the grace ends. */
export const PORT_RECHECK_MS = 250;

const sleep = abortableSleep;

/**
 * Whether stop() kills a process's tree. POSIX: always, by process group,
 * even after the leader exited (grandchildren may remain in the group; a
 * group id is not reused while any member lives). Windows: only while the
 * process runs; once it exited its PID may already belong to an unrelated
 * process, and `taskkill /T` would kill that tree. Children a Windows
 * process left behind are caught by the port check (app-orphan).
 */
export function killOnStop(platform: NodeJS.Platform, exited: boolean): boolean {
  return platform !== 'win32' || !exited;
}

/** Tail buffer of a process's output (raw kept up to APP_OUTPUT_KEEP_CHARS, read redacted). */
export class Tail {
  private text = '';
  push(chunk: string): void {
    this.text += chunk;
    if (this.text.length > APP_OUTPUT_KEEP_CHARS * 2) this.text = this.text.slice(-APP_OUTPUT_KEEP_CHARS);
  }
  value(max = APP_OUTPUT_KEEP_CHARS): string {
    return excerpt(this.text.slice(-max), max);
  }
}

interface Started {
  name: string;
  child: ChildProcess;
  pid: number;
  tail: Tail;
  exitCode: number | null;
  exited: boolean;
  exitPromise: Promise<void>;
}

/**
 * The AppRunner from `app` command lists (design: App runner (M3)). Every
 * process runs model-written code: it gets the caller's environment (the
 * model environment) plus its own `env` map, through `cmd.exe /d /s /c` on
 * Windows (never PowerShell) or `/bin/sh -c` in its own process group
 * elsewhere, and every tree is killed on stop. A busy port is refused, never
 * freed by killing: the process there is not ours.
 */
export class CommandAppRunner implements AppRunner {
  private open = false;
  private readonly platform: NodeJS.Platform;
  private readonly kill: (pid: number) => void;
  private readonly health: (url: string, timeoutMs: number) => Promise<HealthResult>;
  private readonly probe: (port: number) => Promise<boolean>;
  private readonly minuteMs: number;
  private readonly pollMs: number;
  private readonly requestTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly registry: ChildRegistry;

  constructor(private readonly opts: CommandAppRunnerOptions) {
    this.platform = opts.platform ?? process.platform;
    this.kill = opts.kill ?? ((pid) => killTree(pid, this.platform));
    this.health = opts.health ?? fetchHealth;
    this.probe = opts.probePort ?? ((port) => probeLoopbackPort(port));
    this.minuteMs = opts.minuteMs ?? 60_000;
    this.pollMs = opts.pollMs ?? 2000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 5000;
    this.stopGraceMs = opts.stopGraceMs ?? 5000;
    this.registry = opts.registry ?? childProcesses;
  }

  ports(): number[] {
    return [...new Set(this.opts.config.start.flatMap((s) => [urlPort(s.healthUrl), ...s.ports]))];
  }

  async busyPorts(): Promise<number[]> {
    const ports = this.ports();
    const busy = await Promise.all(ports.map((p) => this.probe(p)));
    return ports.filter((_, i) => busy[i]);
  }

  async start(worktree: string, options: AppStartOptions): Promise<AppSession> {
    // Fixed ports: only one app at a time. The single worker already serializes smoke events; this guards a bug.
    if (this.open) throw new AppStartError('An app session is already running; only one app may run at a time (fixed ports).', 'app-start');
    const busy = await this.busyPorts();
    if (busy.length) {
      this.opts.logger.warn('app.port-busy', { ports: busy });
      throw new AppStartError(
        `Port(s) ${busy.join(', ')} already in use: another process listens there (your own dev server, or a server left running). The agent never stops a process it did not start. Free the port(s), then reply RETRY.`,
        'app-port-busy',
      );
    }
    this.open = true;
    const outputs: AppOutput[] = [];
    const started: Started[] = [];
    const session = this.session(started, outputs);
    try {
      for (const s of this.opts.config.setup) await this.runSetup(worktree, s, options, outputs);
      for (const s of this.opts.config.start) await this.startOne(worktree, s, options, started);
      return session;
    } catch (err) {
      const report = await session.stop();
      const error = err instanceof AppStartError ? err : new AppStartError(err instanceof Error ? err.message : String(err), 'app-start');
      if (!report.ok) {
        throw new AppStartError(
          `${error.message} Then the app could not be stopped: ${describeStop(report)}.`,
          'app-orphan',
          session.output(),
        );
      }
      throw new AppStartError(error.message, error.step, session.output());
    }
  }

  private cwdFor(worktree: string, cwd: string, step: 'app-setup' | 'app-start'): string {
    const P = this.platform === 'win32' ? path.win32 : path.posix;
    let root: string;
    let dir: string;
    try {
      root = realpathSync(worktree);
      dir = realpathSync(P.resolve(root, cwd));
    } catch (err) {
      throw new AppStartError(`The app directory "${cwd}" does not exist in the worktree: ${excerpt(err instanceof Error ? err.message : String(err))}`, step);
    }
    if (!isInside(dir, root, P)) throw new AppStartError(`The app directory "${cwd}" resolves outside the worktree.`, step);
    return dir;
  }

  private envFor(worktree: string, base: NodeJS.ProcessEnv, env: Record<string, string>): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...base };
    for (const [k, v] of Object.entries(env)) out[k] = v.split('{worktree}').join(worktree);
    return out;
  }

  private async runSetup(worktree: string, s: AppConfig['setup'][number], options: AppStartOptions, outputs: AppOutput[]): Promise<void> {
    const { logger } = this.opts;
    const cwd = this.cwdFor(worktree, s.cwd, 'app-setup');
    const shell = shellInvocation(s.cmd, this.platform, options.env);
    logger.info('app.setup-started', { name: s.name });
    const started = Date.now();
    const res = await this.opts.run(shell.command, shell.args, {
      cwd,
      env: { ...this.envFor(worktree, options.env, s.env), CI: 'true' },
      timeoutMs: s.timeoutMinutes * this.minuteMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(shell.verbatim ? { windowsVerbatimArguments: true } : {}),
    });
    const buffer = new Tail();
    buffer.push(`${res.stdout}\n${res.stderr}`);
    const tail = buffer.value();
    outputs.push({ name: s.name, kind: 'setup', tail });
    logger.info('app.setup-finished', { name: s.name, exitCode: res.code, timedOut: res.timedOut === true, seconds: Math.round((Date.now() - started) / 1000) });
    if (res.aborted) throw new Error(`The setup command "${s.name}" was aborted (shutdown).`);
    if (res.killFailed) throw new AppStartError(`The setup command "${s.name}" could not be killed and may still be running.`, 'app-orphan');
    if (res.timedOut) throw new AppStartError(`The setup command "${s.name}" timed out after ${s.timeoutMinutes} min: ${excerpt(tail, APP_OUTPUT_EXCERPT_CHARS)}`, 'app-setup');
    if (res.code !== 0) throw new AppStartError(`The setup command "${s.name}" failed (exit ${res.code}): ${excerpt(tail, APP_OUTPUT_EXCERPT_CHARS)}`, 'app-setup');
  }

  private async startOne(worktree: string, s: AppConfig['start'][number], options: AppStartOptions, started: Started[]): Promise<void> {
    const { logger } = this.opts;
    if (options.signal?.aborted) throw new Error('The app start was aborted (shutdown).');
    const cwd = this.cwdFor(worktree, s.cwd, 'app-start');
    const shell = shellInvocation(s.cmd, this.platform, options.env);
    const child = spawn(shell.command, shell.args, {
      cwd,
      env: this.envFor(worktree, options.env, s.env),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // POSIX: own process group, so the whole tree can be killed.
      detached: this.platform !== 'win32',
      ...(shell.verbatim ? { windowsVerbatimArguments: true } : {}),
    });
    const tail = new Tail();
    child.stdout?.setEncoding('utf8').on('data', (d: string) => tail.push(d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => tail.push(d));
    const entry: Started = { name: s.name, child, pid: child.pid ?? -1, tail, exitCode: null, exited: false, exitPromise: Promise.resolve() };
    const release = child.pid !== undefined ? this.registry.track(child.pid, `app:${s.name}`) : () => {};
    entry.exitPromise = new Promise<void>((resolve) => {
      child.once('exit', (code) => {
        release();
        entry.exited = true;
        entry.exitCode = code;
        resolve();
      });
      child.once('error', (err) => {
        tail.push(`\n${err.message}\n`);
        entry.exited = true;
        resolve();
      });
    });
    started.push(entry);
    if (child.pid !== undefined) options.onSpawn?.({ name: s.name, pid: child.pid, program: shell.command });
    const t0 = Date.now();
    const deadline = t0 + s.startupTimeoutMinutes * this.minuteMs;
    let last = 'no response yet';
    for (;;) {
      if (options.signal?.aborted) throw new Error('The app start was aborted (shutdown).');
      if (entry.exited) {
        logger.error('app.start-failed', { name: s.name, exitCode: entry.exitCode });
        throw new AppStartError(`The app process "${s.name}" exited (code ${entry.exitCode}) before it was healthy: ${tail.value(APP_OUTPUT_EXCERPT_CHARS)}`, 'app-start');
      }
      const h = await this.health(s.healthUrl, this.requestTimeoutMs);
      if (h.ok) break;
      last = h.detail;
      if (Date.now() >= deadline) {
        logger.error('app.start-failed', { name: s.name, timedOut: true, last: excerpt(last) });
        throw new AppStartError(
          `The app process "${s.name}" was not healthy at ${s.healthUrl} after ${s.startupTimeoutMinutes} min (last: ${excerpt(last)}): ${tail.value(APP_OUTPUT_EXCERPT_CHARS)}`,
          'app-start',
        );
      }
      await sleep(this.pollMs, options.signal);
    }
    logger.info('app.started', { name: s.name, pid: entry.pid, seconds: Math.round((Date.now() - t0) / 1000) });
  }

  private session(started: Started[], outputs: AppOutput[]): AppSession {
    let stopping: Promise<AppStopReport> | null = null;
    return {
      get processes(): AppProcessInfo[] {
        return started.map((s) => ({ name: s.name, pid: s.pid }));
      },
      exited: () => started.filter((s) => s.exited).map((s) => ({ name: s.name, code: s.exitCode })),
      output: () => [...outputs, ...started.map((s) => ({ name: s.name, kind: 'start' as const, tail: s.tail.value() }))],
      stop: () => {
        stopping ??= this.stopAll(started).finally(() => {
          this.open = false;
        });
        return stopping;
      },
    };
  }

  /**
   * Kills every tree at once (killOnStop), waits up to the grace for the
   * exits, then probes the ports every PORT_RECHECK_MS until they are free
   * or a second grace ends (a killed server may take a moment to release its
   * socket). Bounded: about 2 × stopGraceMs plus one probe timeout.
   */
  private async stopAll(started: Started[]): Promise<AppStopReport> {
    const { logger } = this.opts;
    await Promise.all(
      started.map(async (s) => {
        if (s.pid > 0 && killOnStop(this.platform, s.exited)) this.kill(s.pid);
        if (await waitExit(s, this.stopGraceMs)) logger.info('app.stopped', { name: s.name, pid: s.pid });
      }),
    );
    const stillRunning = started.filter((s) => !s.exited).map((s) => s.name);
    let busyPorts = started.length ? await this.busyPorts() : [];
    const portDeadline = Date.now() + this.stopGraceMs;
    while (busyPorts.length && Date.now() < portDeadline) {
      await sleep(PORT_RECHECK_MS);
      busyPorts = await this.busyPorts();
    }
    const report: AppStopReport = { ok: stillRunning.length === 0 && busyPorts.length === 0, stillRunning, busyPorts };
    if (!report.ok) logger.error('app.kill-failed', { stillRunning, busyPorts });
    for (const s of started) {
      s.child.stdout?.destroy();
      s.child.stderr?.destroy();
    }
    return report;
  }
}

/** True when the process exits within `ms`; the timer is cleared when the exit wins. */
function waitExit(s: Started, ms: number): Promise<boolean> {
  if (s.exited) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    void s.exitPromise.then(() => {
      clearTimeout(t);
      resolve(true);
    });
  });
}
