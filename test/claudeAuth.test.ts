import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNoApiKey, ClaudeAuthMonitor, evaluateClaudeAuth, readClaudeAuth } from '../src/core/claudeAuth.js';
import { buildHeartbeatStatus } from '../src/core/heartbeat.js';
import { silentLogger } from './helpers/fixtures.js';

const NOW = new Date('2026-12-07T12:00:00Z');
const status = (over: Record<string, unknown>) =>
  JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2026-12-28T12:00:00Z', email: 'someone@example.com', orgName: 'Some Org', ...over });

describe('Claude login check', () => {
  it('is ok with a claude.ai login far from expiry', () => {
    expect(evaluateClaudeAuth(status({}), NOW, 3)).toMatchObject({ ok: true, problem: null, daysLeft: 21 });
  });

  it.each([
    [{ loggedIn: false }, 'not-logged-in'],
    [{ authMethod: 'api-key' }, 'not-claude-ai'],
    [{ loginExpiresAt: '2026-12-07T11:00:00Z' }, 'expired'],
  ])('%o → %s', (over, problem) => {
    expect(evaluateClaudeAuth(status(over), NOW, 3)).toMatchObject({ ok: false, problem });
  });

  it('an expiring login still works: ok with a warning, not a problem', () => {
    expect(evaluateClaudeAuth(status({ loginExpiresAt: '2026-12-09T12:00:00Z' }), NOW, 3)).toMatchObject({
      ok: true,
      problem: null,
      warning: 'expiring',
      daysLeft: 2,
    });
  });

  it('unreadable output is a problem; a command that cannot start is not-runnable', async () => {
    expect(evaluateClaudeAuth('Not logged in', NOW, 3).problem).toBe('unreadable');
    const throwing = async () => {
      throw new Error('"claude" was not found on PATH');
    };
    expect((await readClaudeAuth(throwing, 'claude', NOW, 3))?.problem).toBe('not-runnable');
  });

  it('runs "<command> auth status --json" and never carries the account details', async () => {
    let seen: string[] = [];
    const run = async (command: string, args: string[]) => {
      seen = [command, ...args];
      return { code: 0, stdout: status({}), stderr: '' };
    };
    const result = await readClaudeAuth(run, 'C:\\tools\\claude.exe', NOW, 3);
    expect(seen).toEqual(['C:\\tools\\claude.exe', 'auth', 'status', '--json']);
    expect(JSON.stringify(result)).not.toMatch(/someone@example.com|Some Org/);
  });

  it('the monitor logs and sends at most one notice a day', async () => {
    let now = NOW;
    const notes: string[] = [];
    const logger = silentLogger();
    const monitor = new ClaudeAuthMonitor({
      run: async () => ({ code: 0, stdout: status({ loginExpiresAt: '2026-12-08T12:00:00Z' }), stderr: '' }),
      command: 'claude',
      warnDays: 3,
      notifier: { notify: async (kind, subject) => void notes.push(`${kind}:${subject}`) },
      subjectPrefix: '[TA]',
      logger,
      now: () => now,
    });
    await monitor.check();
    await monitor.check();
    expect(notes).toEqual(['auth-expiry:[TA] Claude login: expiring']);
    now = new Date(NOW.getTime() + 24 * 3600_000);
    await monitor.check();
    expect(notes).toHaveLength(2);
    expect(monitor.status).toMatchObject({ ok: false, problem: 'expired', warning: null });
    expect(JSON.stringify(logger.lines)).not.toMatch(/someone@example.com|Some Org/);
  });

  it('tries once more when the status call timed out or printed nothing, then judges the second answer', async () => {
    const answers = [
      { code: -1, stdout: '', stderr: '', timedOut: true },
      { code: 0, stdout: status({}), stderr: '' },
    ];
    let calls = 0;
    const run = async () => answers[calls++]!;
    expect(await readClaudeAuth(run, 'claude', NOW, 3)).toMatchObject({ ok: true });
    expect(calls).toBe(2);
    let emptyCalls = 0;
    const empty = async () => (emptyCalls++, { code: 0, stdout: '  ', stderr: '' });
    expect((await readClaudeAuth(empty, 'claude', NOW, 3))?.problem).toBe('unreadable');
    expect(emptyCalls).toBe(2);
    let readableCalls = 0;
    const loggedOut = async () => (readableCalls++, { code: 1, stdout: status({ loggedIn: false }), stderr: '' });
    expect((await readClaudeAuth(loggedOut, 'claude', NOW, 3))?.problem).toBe('not-logged-in');
    expect(readableCalls).toBe(1); // a readable answer is never asked twice
  });

  it('an aborted status call is no answer: not retried, no status change, no notice', async () => {
    let calls = 0;
    const aborted = async () => (calls++, { code: -1, stdout: '', stderr: '', timedOut: false, aborted: true });
    expect(await readClaudeAuth(aborted, 'claude', NOW, 3)).toBeNull();
    expect(calls).toBe(1);
    let answer: () => { code: number; stdout: string; stderr: string; timedOut?: boolean; aborted?: boolean } = () => ({ code: 0, stdout: status({}), stderr: '' });
    const notes: string[] = [];
    const monitor = new ClaudeAuthMonitor({
      run: async () => answer(),
      command: 'claude',
      warnDays: 3,
      notifier: { notify: async (kind) => void notes.push(kind) },
      subjectPrefix: '[TA]',
      logger: silentLogger(),
      now: () => NOW,
    });
    const ok = await monitor.check();
    expect(ok).toMatchObject({ ok: true });
    // The first answer is empty (would be retried); the retry is aborted by shutdown.
    const answers = [{ code: 0, stdout: '', stderr: '' }, { code: -1, stdout: '', stderr: '', timedOut: false, aborted: true }];
    answer = () => answers.shift()!;
    expect(await monitor.check()).toBe(ok);
    expect(monitor.status).toBe(ok);
    expect(notes).toEqual([]);
  });

  describe('monitor schedule', () => {
    afterEach(() => vi.useRealTimers());

    it('re-checks every 5 minutes while the login is broken, daily once it works, with one notice a day', async () => {
      vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      let out = status({ loginExpiresAt: '2026-12-07T11:00:00Z' }); // expired
      let calls = 0;
      const notes: string[] = [];
      const monitor = new ClaudeAuthMonitor({
        run: async () => (calls++, { code: 0, stdout: out, stderr: '' }),
        command: 'claude',
        warnDays: 3,
        notifier: { notify: async (kind) => void notes.push(kind) },
        subjectPrefix: '[TA]',
        logger: silentLogger(),
        now: () => new Date(),
      });
      await monitor.check();
      monitor.start();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(calls).toBe(3);
      expect(notes).toEqual(['auth-expiry']); // re-checked often, notified once
      out = status({}); // renewed on the runner
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(calls).toBe(4);
      expect(monitor.status).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(calls).toBe(4); // healthy: back to daily
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(calls).toBe(5);
      monitor.stop();
      await vi.advanceTimersByTimeAsync(2 * 24 * 60 * 60_000);
      expect(calls).toBe(5);
    });

    it('start() after stop() while a check is in flight schedules one timer, not two', async () => {
      vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const out = status({ loginExpiresAt: '2026-12-07T11:00:00Z' }); // expired: re-checked every 5 minutes
      let calls = 0;
      let release: (() => void) | undefined;
      const monitor = new ClaudeAuthMonitor({
        run: async () => {
          calls++;
          // The second call (the first timed re-check) hangs until released.
          if (calls === 2) await new Promise<void>((r) => (release = r));
          return { code: 0, stdout: out, stderr: '' };
        },
        command: 'claude',
        warnDays: 3,
        subjectPrefix: '[TA]',
        logger: silentLogger(),
        now: () => new Date(),
      });
      await monitor.check();
      monitor.start();
      await vi.advanceTimersByTimeAsync(5 * 60_000); // the re-check is now in flight
      expect(calls).toBe(2);
      monitor.stop();
      monitor.start();
      release!();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(calls).toBe(3); // only the restarted schedule fired
      monitor.stop();
    });
  });

  it('refuses ANTHROPIC_API_KEY in the environment', () => {
    expect(() => assertNoApiKey({ ANTHROPIC_API_KEY: 'x' })).toThrow(/override the claude.ai login/);
    expect(() => assertNoApiKey({ PATH: '/bin' })).not.toThrow();
  });

  it('the heartbeat carries only ok, a known problem or warning, and days left', () => {
    const hb = buildHeartbeatStatus({
      state: 'running',
      now: NOW,
      startedAt: NOW.toISOString(),
      version: '0.1.0',
      poller: { lastPollAt: null, lastPollOk: null, consecutiveAuthFailures: 0, insideRunWindow: true, patExpiresInDays: 10 },
      pendingCount: 0,
      heartbeatPatExpiresInDays: null,
      claudeAuth: { ...evaluateClaudeAuth(status({ loginExpiresAt: '2026-12-09T12:00:00Z' }), NOW, 3) },
    });
    expect(hb.claudeAuth).toEqual({ ok: true, problem: null, warning: 'expiring', daysLeft: 2 });
  });
});
