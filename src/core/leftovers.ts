import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../logging/logger.js';
import { abortableSleep } from './time.js';
import type { InspectProcess, ProcessInfo } from './processInfo.js';

/** An app process as recorded on the ticket (`work.app`) when it was started. */
export interface RecordedProcess {
  name: string;
  pid: number;
  /** The OS's start time token read right after the spawn (see ProcessInfo.startedAt); absent when it could not be read. */
  startedAt?: string;
}

/** How a running process was proved to be the agent's own. */
export type OwnershipProof = 'start-time' | 'worktree-path';

/**
 * Whether the process now running under a recorded pid is provably the one
 * the agent started (issue #1). Windows reuses pids, so the pid alone never
 * proves anything:
 * - `start-time`: the OS start time equals the one recorded at spawn;
 * - `worktree-path`: no start time to compare (not recorded, or not given by
 *   the OS), and the program it runs (executable path, else the command
 *   line's first token) lies inside the agent's worktrees directory.
 * A recorded start time that differs means the pid was reused: never proof,
 * whatever the path says. Only the program path counts, never an argument: a
 * process of the owner's that merely names a worktree (an editor) is not ours.
 */
export function proveOwn(recorded: RecordedProcess, info: ProcessInfo, worktreesDir: string, platform: NodeJS.Platform = process.platform): OwnershipProof | null {
  if (recorded.startedAt && info.startedAt) return recorded.startedAt === info.startedAt ? 'start-time' : null;
  const program = info.executable ?? programOf(info.commandLine);
  if (program && insideAny(program, worktreeRoots(worktreesDir), platform)) return 'worktree-path';
  return null;
}

/**
 * Whether a process read right after a spawn looks like what was spawned,
 * before its start time is recorded as proof material (a pid that died at
 * once and was reused must not be recorded). With the spawned program known:
 * the program read (executable path, else the command line's first token)
 * has the same file name (case-insensitive on Windows). Without it: the OS
 * must at least name a program, and on Windows it must not be one of the
 * system's own processes (`System`, `Idle`, `Registry`, ... have no path).
 */
export function plausibleSpawn(info: ProcessInfo, spawned: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const program = info.executable ?? programOf(info.commandLine);
  if (!program) return false;
  if (!spawned) return platform !== 'win32' || P.isAbsolute(program);
  const fold = (s: string) => (platform === 'win32' ? s.toLowerCase() : s);
  return fold(P.basename(program)) === fold(P.basename(spawned));
}

/** The program of a command line: its first token, unquoted. */
export function programOf(commandLine: string | null): string | null {
  const line = commandLine?.trim();
  if (!line) return null;
  if (line.startsWith('"')) {
    const end = line.indexOf('"', 1);
    return end > 1 ? line.slice(1, end) : null;
  }
  return line.split(/\s+/)[0] ?? null;
}

function worktreeRoots(dir: string): string[] {
  try {
    const real = realpathSync(dir);
    return real === dir ? [dir] : [dir, real];
  } catch {
    return [dir];
  }
}

function insideAny(file: string, dirs: string[], platform: NodeJS.Platform): boolean {
  const P = platform === 'win32' ? path.win32 : path.posix;
  if (!P.isAbsolute(file)) return false;
  const norm = (s: string) => (platform === 'win32' ? P.resolve(s).toLowerCase() : P.resolve(s));
  return dirs.some((d) => {
    const rel = P.relative(norm(d), norm(file));
    // Strictly inside: the worktrees directory itself is no program.
    return rel !== '' && !rel.startsWith('..') && !P.isAbsolute(rel);
  });
}

export interface LeftoverDeps {
  inspect: InspectProcess;
  /** Kills a process tree (taskkill /T /F on Windows, the process group elsewhere). */
  killTree: (pid: number) => Promise<void>;
  /** The agent's own worktrees directory (`<workspace>/worktrees`). */
  worktreesDir: string;
  platform?: NodeJS.Platform;
  /** How long a killed leftover may take to be gone. */
  stopWaitMs?: number;
  pollMs?: number;
}

export interface LeftoverOutcome {
  /** Proven the agent's own, killed, and gone. */
  stopped: Array<RecordedProcess & { proof: OwnershipProof }>;
  /** No longer running: nothing to do. */
  gone: RecordedProcess[];
  /** Still running and not stopped: not proven (or not readable), or a kill that did not take. Today's behaviour applies. */
  remaining: RecordedProcess[];
}

export const LEFTOVER_STOP_WAIT_MS = 5_000;
export const LEFTOVER_POLL_MS = 250;
/** Upper bound of the whole leftover check, however many processes are recorded (each read may take up to 30 s). */
export const LEFTOVER_CHECK_DEADLINE_MS = 45_000;

export interface LeftoverCheckOptions {
  /** Fields added to every log line (e.g. the ticket id). */
  context?: Record<string, unknown>;
  /** Shutdown: the check ends at once; what was not settled stays `remaining`. */
  signal?: AbortSignal;
  /** Overall bound; what was not settled by then stays `remaining` (`app.leftover-check-deadline`). */
  deadlineMs?: number;
}

/** Why the check ended early. */
type Cut = 'deadline' | 'aborted';
const CUT = Symbol('cut');

/**
 * Stops the recorded app processes of an interrupted run that are provably
 * the agent's own (issue #1); anything else is left alone. Logs
 * `app.leftover-stopped` (pid, name, proof) per tree stopped. Bounded by
 * `deadlineMs` in all and ended at once by `signal`: every process not
 * settled by then stays in `remaining` (today's behaviour). Never throws.
 */
export async function stopProvenLeftovers(
  recorded: readonly RecordedProcess[],
  deps: LeftoverDeps,
  logger: Pick<Logger, 'info' | 'warn'>,
  opts: LeftoverCheckOptions = {},
): Promise<LeftoverOutcome> {
  const out: LeftoverOutcome = { stopped: [], gone: [], remaining: [] };
  const platform = deps.platform ?? process.platform;
  const context = opts.context ?? {};
  const { signal } = opts;
  const deadline = Date.now() + (opts.deadlineMs ?? LEFTOVER_CHECK_DEADLINE_MS);
  let cut: Cut | null = null;
  // One timer and one abort listener for the whole check; each process's settling races them.
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<typeof CUT>((resolve) => {
    timer = setTimeout(() => ((cut ??= 'deadline'), resolve(CUT)), Math.max(0, deadline - Date.now()));
    onAbort = () => ((cut ??= 'aborted'), resolve(CUT));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    for (const [i, proc] of recorded.entries()) {
      // Already cut (an abort before the check began): nothing more is read or killed.
      const settled = cut !== null ? CUT : await Promise.race([checkOne(proc, deps, platform, logger, context, () => cut !== null, signal), stop]);
      if (settled === CUT) {
        out.remaining.push(...recorded.slice(i));
        logger.warn(cut === 'aborted' ? 'app.leftover-check-aborted' : 'app.leftover-check-deadline', {
          ...context,
          unchecked: recorded.slice(i).map((p) => ({ pid: p.pid, name: p.name })),
        });
        break;
      }
      if (settled.kind === 'stopped') out.stopped.push({ ...proc, proof: settled.proof });
      else if (settled.kind === 'gone') out.gone.push(proc);
      else out.remaining.push(proc);
    }
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
  return out;
}

type Settled = { kind: 'gone' } | { kind: 'remaining' } | { kind: 'stopped'; proof: OwnershipProof } | typeof CUT;

/**
 * Settles one recorded process. Once the check was cut short (`isCut`), it
 * kills and logs nothing more: a read still running in the background can
 * never act after the caller moved on.
 */
async function checkOne(
  proc: RecordedProcess,
  deps: LeftoverDeps,
  platform: NodeJS.Platform,
  logger: Pick<Logger, 'info' | 'warn'>,
  context: Record<string, unknown>,
  isCut: () => boolean,
  signal: AbortSignal | undefined,
): Promise<Settled> {
  const seen = await deps.inspect(proc.pid);
  if (isCut()) return CUT;
  if (seen.status === 'gone') return { kind: 'gone' };
  if (seen.status === 'unknown') {
    logger.warn('app.leftover-unreadable', { ...context, pid: proc.pid, name: proc.name, reason: seen.reason });
    return { kind: 'remaining' };
  }
  const proof = proveOwn(proc, seen.info, deps.worktreesDir, platform);
  if (!proof) return { kind: 'remaining' };
  await deps.killTree(proc.pid).catch(() => {});
  const gone = await goneWithin(deps, proc, platform, signal, isCut);
  if (isCut()) return CUT;
  if (gone) {
    logger.info('app.leftover-stopped', { ...context, pid: proc.pid, name: proc.name, proof });
    return { kind: 'stopped', proof };
  }
  logger.warn('app.leftover-kill-failed', { ...context, pid: proc.pid, name: proc.name, proof });
  return { kind: 'remaining' };
}

/** True once the pid is gone, or now belongs to another process (reused at once), within the wait. */
async function goneWithin(deps: LeftoverDeps, proc: RecordedProcess, platform: NodeJS.Platform, signal: AbortSignal | undefined, isCut: () => boolean): Promise<boolean> {
  const deadline = Date.now() + (deps.stopWaitMs ?? LEFTOVER_STOP_WAIT_MS);
  for (;;) {
    if (isCut()) return false;
    const seen = await deps.inspect(proc.pid);
    if (seen.status === 'gone' || (seen.status === 'running' && !proveOwn(proc, seen.info, deps.worktreesDir, platform))) return true;
    if (Date.now() >= deadline) return false;
    await abortableSleep(deps.pollMs ?? LEFTOVER_POLL_MS, signal);
  }
}
