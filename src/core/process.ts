import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { ChildRegistry, type TreeKiller } from './childRegistry.js';

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when the run hit its timeout and its process tree was killed. */
  timedOut?: boolean;
  /** True when `signal` aborted the run and its process tree was killed (or it was never started). */
  aborted?: boolean;
  /**
   * True when the run was settled by the grace timer after a kill (timeout or
   * abort) without the child ever exiting: the kill likely failed (e.g.
   * taskkill could not run) and the process may still be running.
   */
  killFailed?: boolean;
}

export interface ProcessOptions {
  input?: string;
  timeoutMs?: number;
  /** Full environment for the child. Defaults to this process's environment. */
  env?: NodeJS.ProcessEnv;
  /** Working directory for the child. Defaults to this process's. */
  cwd?: string;
  /**
   * Aborting kills the child's whole tree and settles the run with
   * `aborted: true`. Already aborted: nothing is spawned. Used to bound
   * shutdown: a phase still running when the drain bound passes is killed.
   */
  signal?: AbortSignal;
  /** Windows only: pass the arguments as given, unquoted (for `cmd.exe /d /s /c "<line>"`). */
  windowsVerbatimArguments?: boolean;
}

/** Runs a program without a shell. Injected everywhere a CLI is called, so tests never spawn. */
export type ProcessRunner = (command: string, args: string[], options?: ProcessOptions) => Promise<ProcessResult>;

/**
 * A copy of `base` without the variables that `env:<VAR>` secret refs point
 * at, so a secret read from the environment never reaches a child process.
 * Other refs (e.g. `dpapi:`) are ignored.
 */
export function childEnv(secretRefs: ReadonlyArray<string>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  const names = secretRefs.filter((r) => r.startsWith('env:')).map((r) => r.slice(4));
  for (const key of Object.keys(env)) {
    // Windows environment names are case-insensitive.
    if (names.some((n) => (process.platform === 'win32' ? n.toLowerCase() === key.toLowerCase() : n === key))) delete env[key];
  }
  return env;
}

/**
 * Wraps a runner so every child gets `childEnv(secretRefs)` unless the caller
 * passes its own `env`. Every process the orchestrator spawns (gh now, git and
 * `claude -p` from M1 on) must go through a runner built with this.
 */
export function scrubbedRunner(run: ProcessRunner, secretRefs: ReadonlyArray<string>): ProcessRunner {
  const env = childEnv(secretRefs);
  return (command, args, options = {}) => run(command, args, { ...options, env: options.env ?? env });
}

/** Default timeout of one child process. */
export const DEFAULT_PROCESS_TIMEOUT_MS = 30_000;

/** After the child exits, how long to wait for its stdio to close before giving up on it. */
export const EXIT_GRACE_MS = 2_000;

/**
 * Kills a child and everything it started. On Windows `taskkill /T /F` is
 * spawned directly (no shell, never PowerShell: endpoint protection blocks it);
 * on POSIX the child leads its own process group, which is signalled as a whole.
 */
export function killTree(pid: number, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {}); // nothing more can be done; the caller's grace timer still settles the run
    } catch {
      // Same: never throw from a timer or abort handler.
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** How long a `taskkill` may run before the kill is given up on. */
export const TASKKILL_TIMEOUT_MS = 5_000;

const TASKKILL_ARGS = (pid: number) => ['/PID', String(pid), '/T', '/F'];

/** `killTree`, settling once the kill command finished (Windows) or at once (POSIX). Never rejects. */
export function killTreeAsync(pid: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== 'win32') {
    killTree(pid, platform);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      const killer = spawn('taskkill', TASKKILL_ARGS(pid), { shell: false, windowsHide: true, stdio: 'ignore' });
      killer.once('error', done);
      killer.once('exit', done);
      timer = setTimeout(done, TASKKILL_TIMEOUT_MS);
    } catch {
      done();
    }
  });
}

/** `killTree`, synchronous: for the process 'exit' handler. Never throws. */
export function killTreeSync(pid: number, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') {
    killTree(pid, platform);
    return;
  }
  try {
    spawnSync('taskkill', TASKKILL_ARGS(pid), { shell: false, windowsHide: true, stdio: 'ignore', timeout: TASKKILL_TIMEOUT_MS });
  } catch {
    // Exiting anyway.
  }
}

/** The tree killer of this platform. */
export function treeKiller(platform: NodeJS.Platform = process.platform): TreeKiller {
  return { kill: (pid) => killTreeAsync(pid, platform), killSync: (pid) => killTreeSync(pid, platform) };
}

/**
 * The agent's child process trees (issue #1): every child `runProcess` and
 * the app runner spawn is tracked here while its root runs, so shutdown and
 * the process 'exit' handler can stop what is still alive.
 */
export const childProcesses = new ChildRegistry(treeKiller());

/**
 * Runs a program without a shell. Settles exactly once:
 * - on 'close' (the normal case), or on 'exit' plus `EXIT_GRACE_MS` when a
 *   surviving grandchild keeps stdio open (the streams are then destroyed);
 * - on timeout: the whole process tree is killed and `timedOut` is true;
 * - on `signal` abort: the same kill, and `aborted` is true.
 * When a kill does not make the child exit within `EXIT_GRACE_MS`, the run
 * still settles, with `killFailed: true`: the process may be an orphan.
 * A child that exits before reading its input does not crash the parent (EPIPE).
 * Once the child has exited, the timeout no longer applies: a run whose child
 * exited in time is never reported as timed out because of the stdio grace.
 */
export const runProcess: ProcessRunner = (command, args, options = {}) => runProcessWith(killTree, command, args, options);

/** `runProcess` with the tree killer (and the registry) injected, so a failing kill can be tested. */
export const runProcessWith = (
  kill: (pid: number) => void,
  ...[command, args, options = {}, registry = childProcesses]: [...Parameters<ProcessRunner>, ChildRegistry?]
): ReturnType<ProcessRunner> =>
  new Promise((resolve, reject) => {
    const { signal } = options;
    if (signal?.aborted) {
      resolve({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true });
      return;
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
    const posix = process.platform !== 'win32';
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      // POSIX: own process group, so a timeout can kill grandchildren too.
      detached: posix,
      env: options.env ?? process.env,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    // Tracked until the root exits, so shutdown can stop the tree (issue #1).
    const release = child.pid !== undefined ? registry.track(child.pid, path.basename(command)) : () => {};
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let exitCode: number | null = null;
    let exited = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = () => {
      if (settled) return;
      cleanup();
      child.stdout.destroy();
      child.stderr.destroy();
      // Killed, yet the child never exited: settled only by the grace timer.
      const killFailed = (timedOut || aborted) && !exited;
      resolve({ code: exitCode ?? -1, stdout, stderr, timedOut, ...(aborted ? { aborted } : {}), ...(killFailed ? { killFailed } : {}) });
    };
    const killChild = () => {
      if (child.pid !== undefined) kill(child.pid);
      // If the kill does not produce 'exit' (e.g. taskkill missing), still settle.
      clearTimeout(graceTimer);
      graceTimer = setTimeout(finish, EXIT_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    const onAbort = () => {
      if (settled || exited) return;
      aborted = true;
      clearTimeout(timer);
      killChild();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.stdin.on('error', () => {}); // EPIPE: the child exited without reading its input
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      cleanup();
      reject(err.code === 'ENOENT' ? new Error(`"${command}" was not found on PATH`) : err);
    });
    child.on('exit', (code) => {
      release();
      exitCode = code;
      exited = true;
      // The child exited: what remains is only waiting for stdio, never a timeout.
      clearTimeout(timer);
      clearTimeout(graceTimer);
      graceTimer = setTimeout(finish, EXIT_GRACE_MS);
    });
    child.on('close', (code) => {
      exitCode ??= code;
      finish();
    });
    child.stdin.end(options.input ?? '');
  });
