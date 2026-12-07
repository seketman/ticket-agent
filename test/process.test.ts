import { describe, expect, it } from 'vitest';
import { EXIT_GRACE_MS, runProcess, runProcessWith } from '../src/core/process.js';

const node = process.execPath;

describe('runProcess', () => {
  it('returns output and exit code', async () => {
    const res = await runProcess(node, ['-e', 'process.stdin.pipe(process.stdout); process.stderr.write("e"); process.exitCode = 3'], {
      input: 'hi',
    });
    expect(res).toMatchObject({ code: 3, stdout: 'hi', stderr: 'e', timedOut: false });
  });

  it('on timeout kills the whole tree and reports timedOut', async () => {
    // The child starts a grandchild that would outlive it, then hangs.
    const script = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
      console.log('grandchild ' + g.pid);
      setInterval(() => {}, 1000);`;
    const started = Date.now();
    const res = await runProcess(node, ['-e', script], { timeoutMs: 500 });
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(500 + EXIT_GRACE_MS + 2000);
    const pid = Number(/grandchild (\d+)/.exec(res.stdout)?.[1]);
    if (process.platform !== 'win32' && pid) {
      await new Promise((r) => setTimeout(r, 200));
      expect(() => process.kill(pid, 0)).toThrow(); // the grandchild is gone too
    }
  }, 15_000);

  it('settles shortly after exit even when a grandchild keeps stdio open', async () => {
    const script = `
      const { spawn } = require('node:child_process');
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true }).unref();
      console.log('parent done');`;
    const started = Date.now();
    const res = await runProcess(node, ['-e', script], { timeoutMs: 15_000 });
    expect(res).toMatchObject({ code: 0, timedOut: false });
    expect(res.stdout).toContain('parent done');
    expect(Date.now() - started).toBeLessThan(EXIT_GRACE_MS + 3000);
  }, 15_000);

  it('a child that exited in time is not reported as timed out while its stdio drains', async () => {
    // The grandchild keeps stdio open past the timeout; the child itself exits at once.
    const script = `
      const { spawn } = require('node:child_process');
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true }).unref();`;
    const res = await runProcess(node, ['-e', script], { timeoutMs: 300 });
    expect(res).toMatchObject({ code: 0, timedOut: false });
  }, 15_000);

  it('an abort kills the whole tree and settles with aborted, not timedOut', async () => {
    const script = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
      console.log('grandchild ' + g.pid);
      setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    const started = Date.now();
    const running = runProcess(node, ['-e', script], { timeoutMs: 15_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const res = await running;
    expect(res).toMatchObject({ aborted: true, timedOut: false });
    expect(Date.now() - started).toBeLessThan(300 + EXIT_GRACE_MS + 2000);
    const pid = Number(/grandchild (\d+)/.exec(res.stdout)?.[1]);
    if (process.platform !== 'win32' && pid) {
      await new Promise((r) => setTimeout(r, 200));
      expect(() => process.kill(pid, 0)).toThrow();
    }
  }, 15_000);

  it('a kill that does not end the child still settles the run, flagged killFailed', async () => {
    const controller = new AbortController();
    const kills: number[] = [];
    // The "kill" does nothing (as when taskkill cannot run); the child exits by itself well after the grace period.
    const running = runProcessWith((pid) => kills.push(pid), node, ['-e', 'setTimeout(() => {}, 6000)'], { timeoutMs: 15_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    const res = await running;
    expect(kills).toHaveLength(1);
    expect(res).toMatchObject({ aborted: true, killFailed: true, timedOut: false });
    // A kill that works is not flagged.
    const timed = await runProcess(node, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 200 });
    expect(timed.timedOut).toBe(true);
    expect(timed.killFailed).toBeUndefined();
  }, 15_000);

  it('an already aborted signal spawns nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await runProcess('ticket-agent-no-such-program', [], { signal: controller.signal });
    expect(res).toEqual({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true });
  });

  it('does not crash when the child exits without reading a large input (EPIPE)', async () => {
    const res = await runProcess(node, ['-e', 'process.exit(0)'], { input: 'x'.repeat(5_000_000) });
    expect(res.code).toBe(0);
  });

  it('reports a missing program clearly', async () => {
    await expect(runProcess('ticket-agent-no-such-program', [])).rejects.toThrow(/not found on PATH/);
  });
});
