import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { acquireLock, LockHeldError } from '../src/core/lock.js';

const LOCK_MODULE = pathToFileURL(path.resolve(import.meta.dirname, '..', 'src', 'core', 'lock.ts')).href;

const lockPath = () => path.join(mkdtempSync(path.join(tmpdir(), 'ta-lock-')), 'owner', 'orchestrator.lock');

/** A separate Node process that tries the lock, prints "got" or the error name, then holds for `holdMs`. */
function child(file: string, holdMs: number) {
  const script = `
    const { acquireLock } = await import(${JSON.stringify(LOCK_MODULE)});
    try { acquireLock(${JSON.stringify(file)}); process.stdout.write('got\\n'); }
    catch (e) { process.stdout.write(e.name + '\\n'); process.exit(0); }
    setTimeout(() => {}, ${holdMs});
  `;
  const proc = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'], // an orphan must never hold the runner's stderr open
  });
  let out = '';
  const firstLine = new Promise<string>((resolve) => {
    proc.stdout.setEncoding('utf8').on('data', (d: string) => {
      out += d;
      if (out.includes('\n')) resolve(out.trim());
    });
    proc.on('exit', () => resolve(out.trim()));
  });
  const exited = new Promise<void>((resolve) => proc.on('exit', () => resolve()));
  return { proc, firstLine, exited };
}

describe('owner lock', () => {
  it('refuses a live lock in the same process and frees it on release', () => {
    const file = lockPath();
    const release = acquireLock(file);
    expect(() => acquireLock(file)).toThrow(LockHeldError);
    expect(() => acquireLock(file)).toThrow(/pid \d+/); // holder from the sidecar
    release();
    release(); // idempotent
    acquireLock(file)();
  });

  it('still frees the lock when the holder sidecar cannot be removed', () => {
    const file = lockPath();
    acquireLock(file)(); // creates the directory
    // A non-empty directory where the sidecar goes: neither writeFileSync nor rmSync(force) can deal with it.
    mkdirSync(path.join(`${file}.info`, 'busy'), { recursive: true });
    const release = acquireLock(file);
    expect(() => release()).not.toThrow();
    acquireLock(file)(); // free again
  });

  // POSIX only: a read-only file is the portable way to make the sidecar write fail, and root ignores it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'drops a stale holder sidecar it cannot overwrite, so messages never name a dead PID',
    () => {
      const file = lockPath();
      const release = acquireLock(file);
      release(); // creates the directory, leaves no sidecar
      writeFileSync(`${file}.info`, 'pid 999999, since 2020-01-01T00:00:00.000Z\n');
      chmodSync(`${file}.info`, 0o444);
      const held = acquireLock(file);
      try {
        const err = (() => {
          try {
            acquireLock(file);
          } catch (e) {
            return e as Error;
          }
          throw new Error('expected LockHeldError');
        })();
        expect(err).toBeInstanceOf(LockHeldError);
        expect(err.message).not.toContain('999999');
      } finally {
        held();
      }
    },
  );

  it('refuses a lock held by another live process', async () => {
    const file = lockPath();
    const holder = child(file, 10_000);
    expect(await holder.firstLine).toBe('got');
    expect(() => acquireLock(file)).toThrow(LockHeldError);
    holder.proc.kill();
    await holder.exited;
  });

  it('reclaims the lock of a process that was killed without releasing it', async () => {
    const file = lockPath();
    const holder = child(file, 60_000);
    expect(await holder.firstLine).toBe('got');
    holder.proc.kill('SIGKILL'); // no cleanup runs
    await holder.exited;
    const release = acquireLock(file);
    release();
  });

  it('lets exactly one of several concurrent processes win', async () => {
    const file = lockPath();
    const racers = Array.from({ length: 6 }, () => child(file, 3_000));
    const results = await Promise.all(racers.map((r) => r.firstLine));
    expect(results.filter((r) => r === 'got')).toHaveLength(1);
    expect(results.filter((r) => r === 'LockHeldError')).toHaveLength(5);
    for (const r of racers) r.proc.kill();
    await Promise.all(racers.map((r) => r.exited));
  });
});
