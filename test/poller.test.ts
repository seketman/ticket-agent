import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AzureDevOpsHttpError } from '../src/adapters/azure-devops/http.js';
import { AssignmentPoller, MAX_AUTH_BACKOFF_MS, type PollerDeps } from '../src/core/poller.js';
import type { WorkItemSummary } from '../src/core/ports.js';
import { openDatabase } from '../src/storage/db.js';
import { Inbox } from '../src/storage/inbox.js';
import { silentLogger, workItem } from './helpers/fixtures.js';

const runWindow = { days: ['mon', 'tue', 'wed', 'thu', 'fri'] as const, start: '08:00', end: '19:00' };

function setup(now: Date, items = [workItem(1), workItem(2)], holidays: string[] = []) {
  let queries = 0;
  const inbox = new Inbox(openDatabase(':memory:'));
  const poller = new AssignmentPoller({
    reader: {
      findNewAssignments: async () => {
        queries++;
        return items;
      },
    },
    inbox,
    logger: silentLogger(),
    timezone: 'UTC',
    runWindow: { ...runWindow, days: [...runWindow.days], holidays },
    intervalSeconds: 300,
    now: () => now,
  });
  return { poller, inbox, queries: () => queries };
}

describe('assignment poller', () => {
  it('records new assignments once inside the run window', async () => {
    const { poller, inbox } = setup(new Date('2026-01-05T10:00:00Z'));
    expect(await poller.pollOnce()).toEqual({ skipped: false, found: 2, added: [1, 2] });
    expect(await poller.pollOnce()).toEqual({ skipped: false, found: 2, added: [] });
    expect(inbox.list()).toHaveLength(2);
  });

  it('does not query the tracker outside the run window', async () => {
    const { poller, inbox, queries } = setup(new Date('2026-01-05T20:00:00Z'));
    expect(await poller.pollOnce()).toEqual({ skipped: true, found: 0, added: [] });
    expect(queries()).toBe(0);
    expect(inbox.list()).toHaveLength(0);
  });

  it('does not query the tracker on a holiday, even inside the hours', async () => {
    const { poller, inbox, queries } = setup(new Date('2026-01-05T10:00:00Z'), undefined, ['2026-01-05']);
    expect(await poller.pollOnce()).toEqual({ skipped: true, found: 0, added: [] });
    expect(queries()).toBe(0);
    expect(inbox.list()).toHaveLength(0);
    expect(poller.snapshot().insideRunWindow).toBe(false);
  });
});

describe('assignment poller timing (M0 done-when)', () => {
  it('a new assignment reaches the inbox within polling.intervalSeconds', async () => {
    vi.useFakeTimers();
    try {
      const current = [workItem(1)];
      const inbox = new Inbox(openDatabase(':memory:'));
      const poller = new AssignmentPoller({
        reader: { findNewAssignments: async () => [...current] },
        inbox,
        logger: silentLogger(),
        timezone: 'UTC',
        runWindow: { ...runWindow, days: [...runWindow.days] },
        intervalSeconds: 300,
        now: () => new Date('2026-01-05T10:00:00Z'),
      });
      poller.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(inbox.list().map((e) => e.sourceId)).toEqual(['1']);

      current.push(workItem(2)); // assigned right after a poll
      await vi.advanceTimersByTimeAsync(299_000);
      expect(inbox.list()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(inbox.list().map((e) => e.sourceId)).toEqual(['1', '2']);
      await poller.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

const MONDAY_10 = new Date('2026-01-05T10:00:00Z');

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Poller whose reader answers from a script of results, one per call; the last one repeats. */
function scripted(script: Array<() => Promise<WorkItemSummary[]>>, extra: Partial<PollerDeps> = {}) {
  let calls = 0;
  const logger = silentLogger();
  const inbox = new Inbox(openDatabase(':memory:'));
  const poller = new AssignmentPoller({
    reader: { findNewAssignments: () => script[Math.min(calls++, script.length - 1)]!() },
    inbox,
    logger,
    timezone: 'UTC',
    runWindow: { ...runWindow, days: [...runWindow.days] },
    intervalSeconds: 300,
    now: () => MONDAY_10,
    ...extra,
  });
  return { poller, inbox, logger, calls: () => calls };
}

const authError = () => new AzureDevOpsHttpError('POST /wiql: HTTP 401; check the PAT', 401, 'auth');

describe('assignment poller loop', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('polls again one interval after a failure', async () => {
    const { poller, inbox, logger, calls } = scripted([() => Promise.reject(new Error('HTTP 503')), async () => [workItem(1)]]);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    expect(logger.lines.some((l) => l.event === 'poll.failed')).toBe(true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls()).toBe(2);
    expect(inbox.list().map((e) => e.sourceId)).toEqual(['1']);
    await poller.stop();
  });

  it('on HTTP 429 waits for Retry-After instead of the normal interval', async () => {
    const throttled = () => Promise.reject(new AzureDevOpsHttpError('POST /wiql: HTTP 429', 429, 'rate-limited', 42));
    const { poller, logger, calls } = scripted([throttled, async () => [workItem(1)]]);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    expect(logger.lines.find((l) => l.event === 'poll.rate-limited')?.data).toMatchObject({ nextPollInSeconds: 42 });
    await vi.advanceTimersByTimeAsync(41_000);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls()).toBe(2);
    await poller.stop();
  });

  it('caps a huge Retry-After at one hour', async () => {
    const throttled = () => Promise.reject(new AzureDevOpsHttpError('POST /wiql: HTTP 429', 429, 'rate-limited', 7 * 86_400));
    const { poller, logger, calls } = scripted([throttled, async () => []]);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.lines.find((l) => l.event === 'poll.rate-limited')?.data).toMatchObject({ nextPollInSeconds: 3600 });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(calls()).toBe(2);
    await poller.stop();
  });

  it('on HTTP 429 without Retry-After waits the normal interval, and is not an auth failure', async () => {
    const throttled = () => Promise.reject(new AzureDevOpsHttpError('POST /wiql: HTTP 429', 429, 'rate-limited'));
    const { poller, calls } = scripted([throttled, async () => []]);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls()).toBe(2);
    expect(poller.snapshot().consecutiveAuthFailures).toBe(0);
    await poller.stop();
  });

  it('stop() during an in-flight poll waits for it and does not reschedule', async () => {
    const pending = deferred<WorkItemSummary[]>();
    const { poller, calls } = scripted([() => pending.promise, async () => []]);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    let stopped = false;
    const stopping = poller.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false); // still waiting for the poll
    pending.resolve([workItem(1)]);
    await stopping;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(calls()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('start() after stop() while a poll is in flight runs a single loop', async () => {
    const pending = deferred<WorkItemSummary[]>();
    const { poller, calls } = scripted([() => pending.promise, async () => []]);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    void poller.stop();
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1); // the restart waits for the in-flight poll instead of overlapping it
    pending.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(2); // the new loop's first poll
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls()).toBe(3); // one poll per interval, not two
    expect(vi.getTimerCount()).toBe(1);
    await poller.stop();
  });

  it('logs auth.failed and backs off exponentially up to an hour on a refused PAT', async () => {
    const { poller, logger, calls } = scripted([() => Promise.reject(authError())]);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    const failed = logger.lines.filter((l) => l.event === 'auth.failed');
    expect(failed[0]).toMatchObject({ level: 'error', data: { consecutiveFailures: 1, nextPollInSeconds: 600 } });
    expect(logger.lines.some((l) => l.event === 'poll.failed')).toBe(false);

    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls()).toBe(1); // not every interval
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls()).toBe(2); // 600 s
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(calls()).toBe(3); // 1200 s
    await vi.advanceTimersByTimeAsync(2_400_000);
    expect(calls()).toBe(4); // 2400 s
    await vi.advanceTimersByTimeAsync(MAX_AUTH_BACKOFF_MS);
    expect(calls()).toBe(5); // capped at 3600 s
    await vi.advanceTimersByTimeAsync(MAX_AUTH_BACKOFF_MS);
    expect(calls()).toBe(6);
    await poller.stop();
  });

  it('returns to the normal interval after the credential works again', async () => {
    const { poller, logger, calls } = scripted([() => Promise.reject(authError()), async () => [], async () => []]);
    poller.start();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls()).toBe(2);
    expect(logger.lines.some((l) => l.event === 'auth.recovered')).toBe(true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls()).toBe(3);
    await poller.stop();
  });

  it('warns once a day while the PAT is expiring and stops polling once it expires', async () => {
    let now = new Date('2026-03-08T10:00:00Z'); // Sunday; outside the weekday run window
    const { poller, logger, calls } = scripted([async () => []], {
      intervalSeconds: 3600,
      now: () => now,
      patExpiry: { expiresAt: '2026-03-10', warnDays: 3 },
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    const warnings = () => logger.lines.filter((l) => l.event === 'auth.pat-expiring');
    expect(warnings()).toHaveLength(1); // checked even outside the run window
    expect(calls()).toBe(0);

    now = new Date('2026-03-08T20:00:00Z');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(warnings()).toHaveLength(1); // not again the same day

    now = new Date('2026-03-09T10:00:00Z'); // Monday, inside the window
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(warnings()).toHaveLength(2);
    expect(calls()).toBe(1);

    now = new Date('2026-03-10T10:00:00Z');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(logger.lines.find((l) => l.event === 'auth.pat-expired')).toMatchObject({ level: 'error' });
    expect(calls()).toBe(1); // no poll with an expired PAT
    expect(poller.running).toBe(false);
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect(calls()).toBe(1);
    expect(logger.lines.filter((l) => l.event === 'auth.pat-expired')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles halted when it stops on an expired PAT, but not on stop()', async () => {
    let now = MONDAY_10;
    const { poller } = scripted([async () => []], { now: () => now, patExpiry: { expiresAt: '2026-01-06', warnDays: 0 } });
    let halted: string | undefined;
    void poller.halted.then((r) => (halted = r));
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(halted).toBeUndefined();

    now = new Date('2026-01-06T10:00:00Z');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(halted).toBe('pat-expired');
    expect(poller.running).toBe(false);

    const other = scripted([async () => []]);
    let otherHalted = false;
    void other.poller.halted.then(() => (otherHalted = true));
    other.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await other.poller.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(otherHalted).toBe(false);
  });

  it('a poll skipped outside the run window neither logs auth.recovered nor resets the failure count', async () => {
    let now = new Date('2026-01-05T18:55:00Z'); // Monday, 5 minutes before the window closes
    const { poller, logger, calls } = scripted([() => Promise.reject(authError()), () => Promise.reject(authError()), async () => []], {
      now: () => now,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1); // first failure: next try in 600 s

    now = new Date('2026-01-05T19:05:00Z'); // outside the window
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls()).toBe(1); // skipped, the tracker was not asked
    expect(logger.lines.some((l) => l.event === 'auth.recovered')).toBe(false);

    now = new Date('2026-01-06T10:00:00Z'); // Tuesday, inside again
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls()).toBe(2);
    const failed = logger.lines.filter((l) => l.event === 'auth.failed');
    expect(failed[1]).toMatchObject({ data: { consecutiveFailures: 2, nextPollInSeconds: 1200 } }); // count kept across the skip

    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(calls()).toBe(3);
    expect(logger.lines.filter((l) => l.event === 'auth.recovered')).toEqual([
      expect.objectContaining({ data: { failures: 2 } }),
    ]);
    await poller.stop();
  });

  it('snapshot() reports the last real poll, failures, the run window and PAT days, without touching privates', async () => {
    let now = new Date('2026-01-05T10:00:00Z'); // Monday, inside the window
    const { poller } = scripted([async () => [], () => Promise.reject(authError())], {
      now: () => now,
      patExpiry: { expiresAt: '2026-01-15', warnDays: 3 },
    });
    expect(poller.snapshot()).toEqual({
      lastPollAt: null,
      lastPollOk: null,
      consecutiveAuthFailures: 0,
      insideRunWindow: true,
      patExpiresInDays: 9,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(poller.snapshot()).toMatchObject({ lastPollAt: '2026-01-05T10:00:00.000Z', lastPollOk: true });

    now = new Date('2026-01-05T10:05:00Z');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(poller.snapshot()).toMatchObject({ lastPollAt: '2026-01-05T10:05:00.000Z', lastPollOk: false, consecutiveAuthFailures: 1 });

    now = new Date('2026-01-05T20:00:00Z'); // outside: a skipped poll changes nothing
    await vi.advanceTimersByTimeAsync(600_000);
    expect(poller.snapshot()).toMatchObject({ lastPollAt: '2026-01-05T10:05:00.000Z', lastPollOk: false, insideRunWindow: false });
    await poller.stop();
  });

  it('snapshot() blames the tracker only: a local inbox error after a good tracker answer keeps lastPollOk true', async () => {
    const { poller, logger } = scripted([async () => [workItem(1)]], {
      inbox: {
        recordNewAssignment: () => {
          throw new Error('database is locked');
        },
      },
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.lines.find((l) => l.event === 'poll.failed')).toBeDefined();
    expect(poller.snapshot()).toMatchObject({ lastPollAt: MONDAY_10.toISOString(), lastPollOk: true });
    await poller.stop();
  });
});
