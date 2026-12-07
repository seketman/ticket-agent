import { spawn } from 'node:child_process';

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ProcessOptions {
  input?: string;
  timeoutMs?: number;
  /** Full environment for the child. Defaults to this process's environment. */
  env?: NodeJS.ProcessEnv;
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

export const runProcess: ProcessRunner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: options.timeoutMs ?? 30_000,
      env: options.env ?? process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (err: NodeJS.ErrnoException) => {
      reject(
        err.code === 'ENOENT' ? new Error(`"${command}" was not found on PATH`) : err,
      );
    });
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(options.input ?? '');
  });
