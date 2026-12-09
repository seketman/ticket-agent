import { readlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProcessRunner } from './process.js';

/**
 * What the OS says about a running process, read to prove that a leftover is
 * the agent's own (issue #1). Each field is null when the OS does not say.
 */
export interface ProcessInfo {
  /**
   * The OS's start time of the process, as an opaque token compared for
   * equality only (Windows: WMI `CreationDate`; POSIX: `ps -o lstart`).
   */
  startedAt: string | null;
  executable: string | null;
  commandLine: string | null;
}

export type Inspection = { status: 'running'; info: ProcessInfo } | { status: 'gone' } | { status: 'unknown'; reason: string };

/** Reads one process. Never rejects: anything that cannot be read is `unknown`. */
export type InspectProcess = (pid: number) => Promise<Inspection>;

/** The Windows Script Host job that reads a process through WMI, shipped with the package (src/ and dist/ alike). */
export const WIN_PROCESS_INFO_SCRIPT = fileURLToPath(new URL('../../scripts/win-process-info.wsf', import.meta.url));

const DRIVE_PATH = /^[A-Za-z]:\\/;
const INSPECT_TIMEOUT_MS = 30_000;

export interface InspectorOptions {
  platform?: NodeJS.Platform;
  /** Environment of the inspecting program (the scrubbed environment). */
  env?: NodeJS.ProcessEnv;
}

/**
 * The process inspector of this platform. Windows: `cscript.exe` (by full
 * path under SystemRoot) running `scripts/win-process-info.wsf`, a WMI query
 * on `Win32_Process`: never PowerShell (blocked on the runner) and never
 * `wmic` (deprecated and missing on recent Windows 11); `tasklist` gives no
 * start time or path. POSIX: `/bin/ps -o lstart= -o args=` with `LC_ALL=C`,
 * plus `/proc/<pid>/exe` where it exists (Linux).
 */
export function processInspector(run: ProcessRunner, opts: InspectorOptions = {}): InspectProcess {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  return async (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return { status: 'unknown', reason: `invalid pid ${pid}` };
    try {
      return platform === 'win32' ? await inspectWindows(run, pid, env) : await inspectPosix(run, pid, env);
    } catch (err) {
      return { status: 'unknown', reason: err instanceof Error ? err.message : String(err) };
    }
  };
}

async function inspectWindows(run: ProcessRunner, pid: number, env: NodeJS.ProcessEnv): Promise<Inspection> {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  const systemRoot = root && DRIVE_PATH.test(root) ? root : 'C:\\Windows';
  const cscript = path.win32.join(systemRoot, 'System32', 'cscript.exe');
  const res = await run(cscript, ['//nologo', '//T:20', WIN_PROCESS_INFO_SCRIPT, String(pid)], { env, timeoutMs: INSPECT_TIMEOUT_MS });
  if (res.aborted || res.timedOut || res.code !== 0) return { status: 'unknown', reason: `cscript exit ${res.code}${res.timedOut ? ' (timed out)' : ''}` };
  return parseWindowsInfo(res.stdout);
}

/** Parses the output of `scripts/win-process-info.wsf`. */
export function parseWindowsInfo(stdout: string): Inspection {
  const fields = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0 && !fields.has(line.slice(0, eq))) fields.set(line.slice(0, eq), line.slice(eq + 1).trim());
  }
  const status = fields.get('status');
  if (status === 'gone') return { status: 'gone' };
  if (status !== 'running') return { status: 'unknown', reason: 'unexpected output from the process query' };
  const value = (k: string) => fields.get(k) || null;
  return { status: 'running', info: { startedAt: value('start'), executable: value('exe'), commandLine: value('cmd') } };
}

async function inspectPosix(run: ProcessRunner, pid: number, env: NodeJS.ProcessEnv): Promise<Inspection> {
  const res = await run('/bin/ps', ['-o', 'lstart=', '-o', 'args=', '-p', String(pid)], { env: { ...env, LC_ALL: 'C' }, timeoutMs: INSPECT_TIMEOUT_MS });
  if (res.aborted || res.timedOut) return { status: 'unknown', reason: 'ps did not finish' };
  // ps exits 1 with no line when no such process exists.
  if (res.code !== 0 && !res.stdout.trim()) return { status: 'gone' };
  const parsed = parsePsLine(res.stdout);
  if (!parsed) return { status: 'unknown', reason: 'unexpected output from ps' };
  let executable: string | null = null;
  try {
    executable = readlinkSync(`/proc/${pid}/exe`);
  } catch {
    // Not Linux, or not readable: the command line is still there.
  }
  return { status: 'running', info: { ...parsed, executable } };
}

/** Parses `ps -o lstart= -o args=` under LC_ALL=C: "Wed Dec  9 10:11:12 2026 /bin/sh -c ...". */
export function parsePsLine(stdout: string): { startedAt: string; commandLine: string | null } | null {
  const m = /^\s*([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})(?:\s+(.*))?$/.exec(stdout.split(/\r?\n/)[0] ?? '');
  if (!m) return null;
  return { startedAt: m[1]!.replace(/ +/g, ' '), commandLine: m[2]?.trim() || null };
}
