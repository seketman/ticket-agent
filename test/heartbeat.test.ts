import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubHttpError } from '../src/adapters/github/statusPublisher.js';
import { parseConfig } from '../src/config/load.js';
import {
  appVersion,
  buildHeartbeatStatus,
  Heartbeat,
  heartbeatTarget,
  MAX_HEARTBEAT_BACKOFF_MS,
  type HeartbeatDeps,
} from '../src/core/heartbeat.js';
import { ownerHash } from '../src/core/ownerHash.js';
import type { HeartbeatHaltReason, HeartbeatState, HeartbeatStatus } from '../src/core/ports.js';
import { silentLogger, validRawConfig } from './helpers/fixtures.js';

const snapshot = {
  lastPollAt: '2026-01-05T09:55:00.000Z',
  lastPollOk: true,
  consecutiveAuthFailures: 0,
  insideRunWindow: true,
  patExpiresInDays: 30,
};

function statusFor(state: HeartbeatState, reason?: HeartbeatHaltReason): HeartbeatStatus {
  return buildHeartbeatStatus({
    state,
    reason,
    now: new Date(),
    startedAt: '2026-01-05T09:00:00.000Z',
    version: '0.1.0',
    poller: snapshot,
    pendingCount: 2,
    heartbeatPatExpiresInDays: 60,
  });
}

/** A publisher whose behaviour each test scripts; records the states it was asked to publish. */
function fakePublisher() {
  const published: HeartbeatStatus[] = [];
  let impl: (s: HeartbeatStatus) => Promise<void> = async () => {};
  return {
    published,
    states: () => published.map((s) => s.state),
    set: (fn: (s: HeartbeatStatus) => Promise<void>) => (impl = fn),
    publisher: {
      publish: async (s: HeartbeatStatus) => {
        published.push(s);
        return impl(s);
      },
    },
  };
}

function setup(overrides: Partial<HeartbeatDeps> = {}) {
  const fake = fakePublisher();
  const logger = silentLogger();
  const heartbeat = new Heartbeat({
    publisher: fake.publisher,
    logger,
    intervalSeconds: 900,
    status: statusFor,
    stopTimeoutMs: 1000,
    ...overrides,
  });
  return { heartbeat, fake, logger };
}

const authError = () => new GitHubHttpError('PUT /repos/x/y/contents/z: HTTP 401', 401, 'auth');

describe('heartbeat status payload', () => {
  it('carries exactly the documented keys and nothing that identifies the client, the owner or the host', () => {
    const running = statusFor('running');
    expect(Object.keys(running).sort()).toEqual(
      ['app', 'claudeAuth', 'heartbeat', 'inbox', 'node', 'pid', 'platform', 'poller', 'schemaVersion', 'startedAt', 'state', 'updatedAt', 'worker'].sort(),
    );
    expect(Object.keys(running.poller).sort()).toEqual(
      ['consecutiveAuthFailures', 'insideRunWindow', 'lastPollAt', 'lastPollOk', 'patExpiresInDays'].sort(),
    );
    expect(Object.keys(running.app)).toEqual(['version']);
    expect(Object.keys(running.inbox)).toEqual(['pendingCount']);
    expect(Object.keys(running.heartbeat)).toEqual(['patExpiresInDays']);
    expect(running.reason).toBeUndefined();

    const halted = statusFor('halted', 'pat-expired');
    expect(Object.keys(halted).sort()).toEqual([...Object.keys(running), 'reason'].sort());
    expect(halted.reason).toBe('pat-expired');
    // A reason is only ever published for a halt.
    expect(statusFor('stopped', 'pat-expired').reason).toBeUndefined();

    const text = JSON.stringify(halted);
    expect(text).not.toMatch(/@|https?:|hostname/i);
  });

  it('publishes the worker as fixed codes and counters only; an unknown pause reason is dropped', () => {
    const base = { state: 'running' as const, now: new Date(), startedAt: '2026-01-05T09:00:00.000Z', version: '0.1.0', poller: snapshot, pendingCount: 0, heartbeatPatExpiresInDays: null };
    const worker = { pausedFor: 'repo-unavailable' as const, blockedCount: 1, deadLetterCount: 2, lastHandledAt: '2026-01-05T09:30:00.000Z' };
    expect(buildHeartbeatStatus({ ...base, worker }).worker).toEqual(worker);
    const leaked = buildHeartbeatStatus({ ...base, worker: { ...worker, pausedFor: 'fetch failed for #4711' as never } });
    expect(leaked.worker!.pausedFor).toBeNull();
    expect(JSON.stringify(leaked)).not.toContain('4711');
    expect(buildHeartbeatStatus(base).worker).toBeNull();
  });

  it('publishes only allowlisted halt reasons, even when a caller sneaks free text past the type', () => {
    expect(statusFor('halted', 'pat-expired').reason).toBe('pat-expired');
    const leaked = statusFor('halted', 'work item 4711: Fix login for owner@example.com' as HeartbeatHaltReason);
    expect(leaked.reason).toBeUndefined();
    expect(JSON.stringify(leaked)).not.toContain('4711');
  });

  it('defaults the status path to status/<owner-hash>.json and is null when disabled', () => {
    const raw = validRawConfig();
    raw.heartbeat = { enabled: true, repo: 'example-org/status-repo', auth: { secretRef: 'env:HB_TOKEN', expiresAt: '2099-01-01' } };
    const target = heartbeatTarget(parseConfig(raw));
    expect(target).toMatchObject({ repo: 'example-org/status-repo', path: `status/${ownerHash('owner@example.com')}.json`, intervalSeconds: 900 });
    expect(target!.path).not.toContain('owner');

    raw.heartbeat.path = 'runners/main.json';
    expect(heartbeatTarget(parseConfig(raw))!.path).toBe('runners/main.json');

    expect(heartbeatTarget(parseConfig(validRawConfig()))).toBeNull(); // the example ships disabled
    const absent = validRawConfig();
    delete absent.heartbeat;
    expect(heartbeatTarget(parseConfig(absent))).toBeNull();
  });

  it('reads the app version from package.json', () => {
    expect(appVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(appVersion('/nonexistent-dir')).toBe('unknown');
  });
});

describe('heartbeat lifecycle', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-01-05T10:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('publishes running at start, then every interval', async () => {
    const { heartbeat, fake } = setup();
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.states()).toEqual(['running']);
    await vi.advanceTimersByTimeAsync(899_000);
    expect(fake.states()).toEqual(['running']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.states()).toEqual(['running', 'running']);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(fake.states()).toEqual(['running', 'running', 'running']);
    await heartbeat.stop();
  });

  it('never overlaps: a slow publish delays the next one instead of stacking', async () => {
    const { heartbeat, fake } = setup({ intervalSeconds: 60 });
    let inFlight = 0;
    let maxInFlight = 0;
    fake.set(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 150_000)); // longer than the interval
      inFlight--;
    });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(maxInFlight).toBe(1);
    expect(fake.published.length).toBeGreaterThan(1);
    fake.set(async () => {});
    await vi.advanceTimersByTimeAsync(150_000);
    await heartbeat.stop();
  });

  it('uses an unref’d timer, so it never keeps the process alive', async () => {
    const unref = vi.spyOn(globalThis, 'setTimeout');
    const { heartbeat } = setup();
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    const timer = unref.mock.results.at(-1)!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    unref.mockRestore();
    await heartbeat.stop();
  });

  it('publishes halted with its reason, stops the periodic publish, and stop() does not overwrite it', async () => {
    const { heartbeat, fake } = setup();
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    await heartbeat.halt('pat-expired');
    expect(fake.published.at(-1)).toMatchObject({ state: 'halted', reason: 'pat-expired' });
    await vi.advanceTimersByTimeAsync(3_600_000);
    await heartbeat.stop();
    expect(fake.states()).toEqual(['running', 'halted']);
  });

  it('stop() publishes stopped once', async () => {
    const { heartbeat, fake } = setup();
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    await heartbeat.stop();
    await heartbeat.stop();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fake.states()).toEqual(['running', 'stopped']);
  });

  it('stop() returns within its timeout when the publish hangs', async () => {
    const { heartbeat, fake, logger } = setup({ stopTimeoutMs: 2_000 });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    fake.set(() => new Promise(() => {})); // never settles
    const stopped = heartbeat.stop();
    let done = false;
    void stopped.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(logger.lines.find((l) => l.event === 'heartbeat.stop-timeout')).toBeDefined();
  });

  it('a failing publish never throws; logs heartbeat.failed once per streak, then heartbeat.recovered', async () => {
    const { heartbeat, fake, logger } = setup({ intervalSeconds: 60 });
    fake.set(async () => {
      throw new GitHubHttpError('GET /x: HTTP 503', 503, 'server');
    });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.published).toHaveLength(3); // fixed interval: not an auth failure
    const failed = logger.lines.filter((l) => l.event === 'heartbeat.failed');
    expect(failed.filter((l) => l.level === 'warn')).toHaveLength(1);
    expect(failed[0]!.data).toMatchObject({ errorKind: 'server', consecutiveFailures: 1 });

    fake.set(async () => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logger.lines.find((l) => l.event === 'heartbeat.recovered')).toMatchObject({ level: 'info', data: { failures: 3 } });

    fake.set(async () => {
      throw new Error('boom');
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logger.lines.filter((l) => l.event === 'heartbeat.failed' && l.level === 'warn')).toHaveLength(2); // a new streak
    await heartbeat.stop(); // a failing final publish does not reject either
  });

  it('backs off exponentially on auth failures, capped at an hour', async () => {
    const { heartbeat, fake } = setup({ intervalSeconds: 900 });
    const times: number[] = [];
    fake.set(async () => {
      times.push(Date.now());
      throw authError();
    });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    expect(gaps[0]).toBe(1_800_000); // 900 s * 2
    expect(gaps[1]).toBe(MAX_HEARTBEAT_BACKOFF_MS); // 900 s * 4 = 1 h
    expect(gaps.slice(2).every((g) => g === MAX_HEARTBEAT_BACKOFF_MS)).toBe(true);
    await heartbeat.stop();
  });

  it('warns about an expiring heartbeat token at most once a day', async () => {
    const { heartbeat, logger } = setup({ intervalSeconds: 3600, patExpiry: { expiresAt: '2026-01-07', warnDays: 3 } });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(23 * 3_600_000);
    expect(logger.lines.filter((l) => l.event === 'heartbeat.pat-expiring')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(logger.lines.filter((l) => l.event === 'heartbeat.pat-expiring')).toHaveLength(2);
    await heartbeat.stop();
  });

  it('drops a queued stopped once stop() has timed out, even if the hung publish later settles', async () => {
    const { heartbeat, fake } = setup({ stopTimeoutMs: 2_000 });
    let release!: () => void;
    fake.set(() => new Promise<void>((r) => (release = r))); // the first 'running' hangs
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.states()).toEqual(['running']);
    const stopped = heartbeat.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    await stopped;
    fake.set(async () => {});
    release();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fake.states()).toEqual(['running']); // no late 'stopped'
    heartbeat.start(); // closed for good
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.states()).toEqual(['running']);
  });

  it('halt() while running is in flight publishes running, then halted, and never running again', async () => {
    const { heartbeat, fake } = setup({ intervalSeconds: 60 });
    let release!: () => void;
    fake.set(() => new Promise<void>((r) => (release = r)));
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    fake.set(async () => {});
    const halted = heartbeat.halt('pat-expired');
    release();
    await halted;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fake.states()).toEqual(['running', 'halted']);
    await heartbeat.stop();
    expect(fake.states()).toEqual(['running', 'halted']);
  });

  it('stop() during an auth backoff publishes stopped and schedules nothing more', async () => {
    const { heartbeat, fake } = setup({ intervalSeconds: 900 });
    fake.set(async () => {
      throw authError();
    });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(900_000); // inside the first 1800 s backoff
    expect(fake.states()).toEqual(['running']);
    fake.set(async () => {});
    await heartbeat.stop();
    await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    expect(fake.states()).toEqual(['running', 'stopped']);
  });

  it('start() after halt() is a no-op', async () => {
    const { heartbeat, fake } = setup();
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    await heartbeat.halt('pat-expired');
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fake.states()).toEqual(['running', 'halted']);
    await heartbeat.stop();
  });

  it('halt() after stop() publishes nothing', async () => {
    const { heartbeat, fake } = setup();
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    await heartbeat.stop();
    await heartbeat.halt('pat-expired');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fake.states()).toEqual(['running', 'stopped']);
  });
});

describe('heartbeat repo privacy', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-01-05T10:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('publishes nothing at all, ever, when the repository is public', async () => {
    let checks = 0;
    const { heartbeat, fake, logger } = setup({
      intervalSeconds: 60,
      access: { checkAccess: async () => (checks++, { private: false }) },
    });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(3_600_000);
    await heartbeat.halt('pat-expired');
    await heartbeat.stop();
    expect(fake.published).toHaveLength(0);
    expect(checks).toBe(1);
    expect(logger.lines.filter((l) => l.event === 'heartbeat.repo-public')).toEqual([expect.objectContaining({ level: 'error' })]);
  });

  it('checks once, then publishes normally, when the repository is private', async () => {
    let checks = 0;
    const { heartbeat, fake } = setup({
      intervalSeconds: 60,
      access: { checkAccess: async () => (checks++, { private: true }) },
    });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(120_000);
    await heartbeat.stop();
    expect(fake.states()).toEqual(['running', 'running', 'running', 'stopped']);
    expect(checks).toBe(1);
  });

  it('a failed check is a failed publish: logged, backed off, retried, and nothing written until it passes', async () => {
    let calls = 0;
    const { heartbeat, fake, logger } = setup({
      intervalSeconds: 60,
      access: {
        checkAccess: async () => {
          if (++calls === 1) throw authError();
          return { private: true };
        },
      },
    });
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.published).toHaveLength(0);
    expect(logger.lines.find((l) => l.event === 'heartbeat.failed')).toMatchObject({ level: 'warn', data: { errorKind: 'auth' } });
    await vi.advanceTimersByTimeAsync(119_999); // auth backoff: 60 s * 2
    expect(fake.published).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.states()).toEqual(['running']);
    expect(logger.lines.find((l) => l.event === 'heartbeat.recovered')).toBeDefined();
    await heartbeat.stop();
  });
});
