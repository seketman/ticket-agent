import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/load.js';
import { acquireLock } from '../src/core/lock.js';
import { dataPaths } from '../src/core/ownerHash.js';
import { childEnv, scrubbedRunner, type ProcessOptions } from '../src/core/process.js';
import { EXIT_HALTED, runUntilStopped, StartupError, startOrchestrator, type RunningOrchestrator } from '../src/orchestrator.js';
import { openDatabase } from '../src/storage/db.js';
import { Inbox } from '../src/storage/inbox.js';
import { silentLogger, validRawConfig, workItem } from './helpers/fixtures.js';

// Handles closed and temp dirs removed after each test, so the suite also runs on Windows (EBUSY).
const handles: DatabaseSync[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of handles.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function track(db: DatabaseSync): DatabaseSync {
  handles.push(db);
  return db;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function setup(mutate: (raw: any) => void) {
  const raw = validRawConfig();
  mutate(raw);
  const config = parseConfig(raw);
  const baseDir = mkdtempSync(path.join(tmpdir(), 'ta-orch-'));
  dirs.push(baseDir);
  const opened: Array<{ db: DatabaseSync; closed: boolean }> = [];
  const openDb = (file: string) => {
    const db = track(openDatabase(file));
    const entry = { db, closed: false };
    const close = db.close.bind(db);
    db.close = () => {
      entry.closed = true;
      close();
    };
    opened.push(entry);
    return db;
  };
  const deps = {
    logger: silentLogger(),
    secrets: { resolve: async () => 'pat-value-123456' },
    fetchFn: (async () => {
      throw new Error('no network in this test');
    }) as typeof fetch,
    run: async () => ({ code: 1, stdout: '', stderr: 'not called' }),
    openDb,
  };
  return { config, baseDir, deps, opened, paths: dataPaths(baseDir, config.owner.email) };
}

describe('startOrchestrator', () => {
  it('releases the lock and closes the database when preflight fails', async () => {
    const { config, baseDir, deps, opened, paths } = setup((raw) => (raw.workItems.auth.expiresAt = '2020-01-01'));
    await expect(startOrchestrator(config, baseDir, deps)).rejects.toThrow(StartupError);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.closed).toBe(true);
    expect(deps.logger.lines.find((l) => l.event === 'orchestrator.start-failed')).toBeDefined();
    acquireLock(paths.lockFile)(); // free again
  });

  it('releases the lock when identity checks fail on the network', async () => {
    const { config, baseDir, deps, opened, paths } = setup(() => {});
    await expect(startOrchestrator(config, baseDir, deps)).rejects.toThrow();
    expect(opened[0]!.closed).toBe(true);
    acquireLock(paths.lockFile)();
  });

  it('refuses to start while another orchestrator holds the owner lock, without opening the database', async () => {
    const { config, baseDir, deps, opened, paths } = setup(() => {});
    const release = acquireLock(paths.lockFile);
    await expect(startOrchestrator(config, baseDir, deps)).rejects.toThrow(/already running/);
    expect(opened).toHaveLength(0);
    expect(deps.logger.lines.find((l) => l.event === 'orchestrator.start-failed')).toMatchObject({
      level: 'error',
      data: { errorName: 'LockHeldError' },
    });
    release();
  });

  it('starts when every check passes, and stop() is idempotent and frees the lock', async () => {
    const { config, baseDir, deps, opened, paths } = setup(() => {});
    const fields = Object.values(config.workItems.fields).map((referenceName) => ({ referenceName }));
    let wiqlCalls = 0;
    deps.fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/_apis/connectionData')) {
        return json({ authenticatedUser: { properties: { Account: { $value: config.owner.email } } } });
      }
      if (url.includes('/_apis/wit/fields')) return json({ value: fields });
      if (url.includes('/_apis/wit/wiql')) {
        wiqlCalls++;
        return json({ workItems: [] });
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;
    deps.run = async () => ({ code: 0, stdout: `${config.owner.githubAccount}\n`, stderr: '' });

    const orchestrator = await startOrchestrator(config, baseDir, deps);
    const events = deps.logger.lines.map((l) => l.event);
    expect(events).toEqual(expect.arrayContaining(['identity.verified', 'fields.verified', 'orchestrator.started']));
    expect(events).not.toContain('orchestrator.start-failed');
    expect(() => acquireLock(paths.lockFile)).toThrow(/already running/); // held while running

    await Promise.all([orchestrator.stop(), orchestrator.stop()]);
    await orchestrator.stop();
    expect(opened[0]!.closed).toBe(true);
    expect(deps.logger.lines.filter((l) => l.event === 'orchestrator.stopped')).toHaveLength(1);
    acquireLock(paths.lockFile)(); // free again
    expect(wiqlCalls).toBeLessThanOrEqual(1); // at most the first poll; nothing after stop()
  });

  it('stop() still frees the lock and logs orchestrator.stopped when closing the database throws', async () => {
    const { config, baseDir, deps, paths } = setup(() => {});
    const fields = Object.values(config.workItems.fields).map((referenceName) => ({ referenceName }));
    deps.fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/_apis/connectionData')) {
        return json({ authenticatedUser: { properties: { Account: { $value: config.owner.email } } } });
      }
      if (url.includes('/_apis/wit/fields')) return json({ value: fields });
      return json({ workItems: [] });
    }) as typeof fetch;
    deps.run = async () => ({ code: 0, stdout: config.owner.githubAccount, stderr: '' });
    const openDb = deps.openDb;
    deps.openDb = (file: string) => {
      const db = openDb(file);
      const close = db.close.bind(db);
      db.close = () => {
        close();
        throw new Error('close failed');
      };
      return db;
    };

    const orchestrator = await startOrchestrator(config, baseDir, deps);
    await expect(orchestrator.stop()).rejects.toThrow('close failed');
    await expect(orchestrator.stop()).rejects.toThrow('close failed'); // same outcome, no second attempt
    expect(deps.logger.lines.filter((l) => l.event === 'orchestrator.stopped')).toHaveLength(1);
    acquireLock(paths.lockFile)();
  });

  it('hands out again, at startup, events a crashed run had claimed', async () => {
    const { config, baseDir, deps, paths } = setup((raw) => (raw.workItems.auth.expiresAt = '2020-01-01'));
    const db = track(openDatabase(paths.stateDb));
    const inbox = new Inbox(db);
    inbox.recordNewAssignment(workItem(5));
    inbox.claimNext();
    db.close();
    await startOrchestrator(config, baseDir, deps).catch(() => {});
    expect(deps.logger.lines.find((l) => l.event === 'inbox.claims-released')).toMatchObject({ data: { count: 1 } });
    const again = new Inbox(track(openDatabase(paths.stateDb)));
    expect(again.claimNext()?.sourceId).toBe('5');
  });
});

describe('runUntilStopped', () => {
  function fakeOrchestrator() {
    let halt!: () => void;
    let stops = 0;
    const orchestrator: RunningOrchestrator = {
      halted: new Promise((resolve) => (halt = () => resolve('pat-expired'))),
      stop: async () => {
        stops++;
      },
    };
    return { orchestrator, halt: () => halt(), stops: () => stops };
  }

  it('exits 0 after a shutdown signal and removes its listeners', async () => {
    const signals = new EventEmitter();
    const { orchestrator, stops } = fakeOrchestrator();
    const done = runUntilStopped(orchestrator, signals);
    signals.emit('SIGTERM');
    expect(await done).toBe(0);
    expect(stops()).toBe(1);
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM') + signals.listenerCount('SIGBREAK')).toBe(0);
  });

  it('exits non-zero when the orchestrator halts by itself, so a supervisor sees a failure', async () => {
    const signals = new EventEmitter();
    const { orchestrator, halt, stops } = fakeOrchestrator();
    const done = runUntilStopped(orchestrator, signals);
    halt();
    expect(await done).toBe(EXIT_HALTED);
    expect(EXIT_HALTED).not.toBe(0);
    expect(stops()).toBe(1);
    expect(signals.listenerCount('SIGINT')).toBe(0);
  });
});

describe('child process environment', () => {
  it('removes variables named by env: secret refs and keeps the rest', () => {
    const env = childEnv(['env:AZDO_PAT', 'dpapi:graph'], { AZDO_PAT: 'secret', PATH: '/bin', HOME: '/home/x' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/x' });
  });

  it('scrubbedRunner passes the scrubbed env unless the caller gives one', async () => {
    const seen: Array<ProcessOptions | undefined> = [];
    process.env.TA_TEST_SECRET = 'leak-me';
    try {
      const run = scrubbedRunner(async (_c, _a, o) => (seen.push(o), { code: 0, stdout: '', stderr: '' }), ['env:TA_TEST_SECRET']);
      await run('gh', ['api', 'user']);
      await run('gh', [], { env: { ONLY: '1' } });
    } finally {
      delete process.env.TA_TEST_SECRET;
    }
    expect(seen[0]!.env!.TA_TEST_SECRET).toBeUndefined();
    expect(seen[0]!.env!.PATH).toBe(process.env.PATH);
    expect(seen[1]!.env).toEqual({ ONLY: '1' });
  });
});
