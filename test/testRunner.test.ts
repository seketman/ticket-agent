import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type ProcessOptions, type ProcessResult, runProcess } from '../src/core/process.js';
import { runTestCommands, shellInvocation } from '../src/core/testRunner.js';
import { registerSecret } from '../src/logging/redact.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('test commands', () => {
  it('run through cmd.exe on Windows (verbatim, never PowerShell) and /bin/sh elsewhere', () => {
    expect(shellInvocation('npm test', 'win32', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' })).toEqual({
      command: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '"npm test"'],
      verbatim: true,
    });
    expect(shellInvocation('npm test', 'linux')).toEqual({ command: '/bin/sh', args: ['-c', 'npm test'], verbatim: false });
    expect(() => shellInvocation('npm test', 'win32', { ComSpec: 'C:\\pwsh\\pwsh.exe' })).toThrow(/PowerShell/);
    // Missing or relative ComSpec: the absolute System32 cmd.exe, never a bare name looked up in the (model-written) cwd.
    expect(shellInvocation('npm test', 'win32', { SystemRoot: 'D:\\Win' }).command).toBe('D:\\Win\\System32\\cmd.exe');
    expect(shellInvocation('npm test', 'win32', { ComSpec: 'cmd.exe', SystemRoot: 'C:\\Windows' }).command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(shellInvocation('npm test', 'win32', { SystemRoot: 'Windows' }).command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(shellInvocation('npm test', 'win32', {}).command).toBe('C:\\Windows\\System32\\cmd.exe');
    // Only drive-letter paths: rooted, UNC and forward-slash forms fall back too.
    for (const ComSpec of ['\\Windows\\System32\\cmd.exe', '\\\\server\\share\\cmd.exe', 'C:/Windows/System32/cmd.exe', 'C:cmd.exe']) {
      expect(shellInvocation('npm test', 'win32', { ComSpec, SystemRoot: '\\\\server\\win' }).command).toBe('C:\\Windows\\System32\\cmd.exe');
    }
  });

  it('runs each command in the worktree with the model env plus CI, bounded, and records pass, failure and timeout', async () => {
    const calls: Array<{ command: string; args: string[]; options?: ProcessOptions }> = [];
    const answers: ProcessResult[] = [
      { code: 0, stdout: 'ok', stderr: '' },
      { code: 1, stdout: 'FAIL a.test.ts', stderr: 'boom' },
      { code: -1, stdout: '', stderr: '', timedOut: true },
    ];
    const run = async (command: string, args: string[], options?: ProcessOptions) => {
      calls.push({ command, args, options });
      return answers.shift()!;
    };
    let t = 0;
    const results = await runTestCommands(run, ['npm test', 'npm run lint', 'npm run e2e'], {
      cwd: '/ws/worktrees/1',
      env: { PATH: '/usr/bin', GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: 5000,
      now: () => (t += 1000),
      platform: 'linux',
    });
    expect(calls[0]!.options).toEqual({ cwd: '/ws/worktrees/1', env: { PATH: '/usr/bin', GIT_TERMINAL_PROMPT: '0', CI: 'true' }, timeoutMs: 5000 });
    expect(results).toEqual([
      { command: 'npm test', exitCode: 0, passed: true, timedOut: false, durationMs: 1000, output: 'ok' },
      { command: 'npm run lint', exitCode: 1, passed: false, timedOut: false, durationMs: 1000, output: 'FAIL a.test.ts\nboom' },
      { command: 'npm run e2e', exitCode: null, passed: false, timedOut: true, durationMs: 1000, output: '' },
    ]);
  });

  it('throws when shutdown aborts a command: no partial result counts', async () => {
    const run = async () => ({ code: -1, stdout: '', stderr: '', aborted: true });
    await expect(runTestCommands(run, ['npm test'], { cwd: '/x', env: {}, timeoutMs: 1000 })).rejects.toThrow(/aborted/);
  });

  it.skipIf(process.platform === 'win32')('really runs a shell line in the cwd, and redacts secrets from the output', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'ta-tests-'));
    dirs.push(cwd);
    registerSecret('s3cr3t-value-123');
    const [r] = await runTestCommands(runProcess, ['echo "in $(basename "$PWD") CI=$CI s3cr3t-value-123" && exit 3'], { cwd, env: { PATH: process.env.PATH }, timeoutMs: 10_000 });
    expect(r).toMatchObject({ exitCode: 3, passed: false });
    expect(r!.output).toBe(`in ${path.basename(cwd)} CI=true [redacted]`);
  });
});
