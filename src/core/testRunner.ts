import path from 'node:path';
import { excerpt } from '../logging/redact.js';
import type { TestRun } from '../storage/ticketStore.js';
import type { ProcessRunner } from './process.js';

/** How much of a test command's output is kept (tail, redacted) for the review prompt, the record and the notice. */
export const TEST_OUTPUT_CHARS = 3000;

/** An absolute Windows path on a drive letter: `X:\...`. */
const DRIVE_PATH = /^[A-Za-z]:\\/;

/**
 * How a configured test command line is run: through the platform's command
 * interpreter, never PowerShell (endpoint protection on the runner blocks it
 * when launched from Node). Windows: `cmd.exe /d /s /c "<line>"`, passed
 * verbatim, as Node's own `shell: true` does; elsewhere `/bin/sh -c <line>`.
 */
export function shellInvocation(line: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[]; verbatim: boolean } {
  if (platform === 'win32') {
    // Drive-letter paths only (`X:\...`): a bare "cmd.exe" would be looked up in the cwd first, a worktree
    // the model writes, and a rooted or UNC path could point anywhere.
    const given = env.ComSpec ?? env.COMSPEC;
    const root = env.SystemRoot ?? env.SYSTEMROOT;
    const systemRoot = root && DRIVE_PATH.test(root) ? root : 'C:\\Windows';
    const comspec = given && DRIVE_PATH.test(given) ? given : path.win32.join(systemRoot, 'System32', 'cmd.exe');
    if (/powershell|pwsh/i.test(comspec)) throw new Error('ComSpec points to PowerShell; test commands run through cmd.exe only.');
    return { command: comspec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
  }
  return { command: '/bin/sh', args: ['-c', line], verbatim: false };
}

export interface TestRunOptions {
  cwd: string;
  /** The model environment (no credentials, no push); `CI=true` is added so runners do not wait in watch mode. */
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Clock for durations; tests inject one. */
  now?: () => number;
  platform?: NodeJS.Platform;
}

/**
 * Runs `stack.testCommands` in a ticket's worktree, in order, each bounded by
 * `timeoutMs` (the whole process tree is killed on timeout). Deterministic:
 * the orchestrator runs them, not the model. The code under test was written
 * by the model, so the commands get the same environment as a model run.
 */
export async function runTestCommands(run: ProcessRunner, commands: readonly string[], opts: TestRunOptions): Promise<TestRun[]> {
  const now = opts.now ?? Date.now;
  const results: TestRun[] = [];
  for (const line of commands) {
    const shell = shellInvocation(line, opts.platform, opts.env);
    const started = now();
    const res = await run(shell.command, shell.args, {
      cwd: opts.cwd,
      env: { ...opts.env, CI: 'true' },
      timeoutMs: opts.timeoutMs,
      ...(shell.verbatim ? { windowsVerbatimArguments: true } : {}),
    });
    // Shutdown: no partial result may count as a test outcome.
    if (res.aborted) throw new Error(`The test command "${line}" was aborted (shutdown).`);
    const timedOut = res.timedOut === true;
    results.push({
      command: line,
      exitCode: timedOut ? null : res.code,
      passed: !timedOut && res.code === 0,
      timedOut,
      durationMs: Math.max(0, now() - started),
      output: excerpt(`${res.stdout}\n${res.stderr}`, TEST_OUTPUT_CHARS),
    });
  }
  return results;
}
