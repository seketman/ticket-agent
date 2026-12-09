import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config/load.js';
import { acquireLock } from '../src/core/lock.js';
import { localDayAndTime } from '../src/core/runWindow.js';
import { dataPaths } from '../src/core/ownerHash.js';
import { childEnv, scrubbedRunner, type ProcessOptions } from '../src/core/process.js';
import { redactText } from '../src/logging/redact.js';
import {
  EXIT_HALTED,
  runUntilStopped,
  secretRefs,
  StartupError,
  startOrchestrator,
  type RunningOrchestrator,
} from '../src/orchestrator.js';
import { openDatabase } from '../src/storage/db.js';
import { Inbox } from '../src/storage/inbox.js';
import { TicketStore } from '../src/storage/ticketStore.js';
import { AGENT_COMMAND, silentLogger, validRawConfig, workItem } from './helpers/fixtures.js';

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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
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
    secrets: { resolve: async (_ref: string): Promise<string> => 'pat-value-123456' },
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
    expect(deps.logger.lines.find((l) => l.event === 'orchestrator.mode')?.data).toEqual({ mode: 'sandbox', mailbox: 'graph', workflow: 'disabled' });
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

  it('refuses to start when "<agent.command> auth status" cannot run at all, and frees the lock', async () => {
    const { config, baseDir, deps, paths } = setup((raw) => {
      raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' };
      raw.codeHost.clone = { url: 'https://host.example/r.git' };
      raw.agent.command = AGENT_COMMAND;
    });
    const fields = Object.values(config.workItems.fields).map((referenceName) => ({ referenceName }));
    deps.fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/_apis/connectionData')) return json({ authenticatedUser: { properties: { Account: { $value: config.owner.email } } } });
      if (url.includes('/_apis/wit/fields')) return json({ value: fields });
      return json({ workItems: [] });
    }) as typeof fetch;
    deps.run = (async (command: string) => {
      if (command === config.agent.command) throw new Error('"claude" was not found on PATH');
      return { code: 0, stdout: config.owner.githubAccount, stderr: '' };
    }) as typeof deps.run;
    await expect(startOrchestrator(config, baseDir, deps)).rejects.toThrow(/auth status" could not be run/);
    expect(deps.logger.lines.some((l) => l.event === 'orchestrator.started')).toBe(false); // the poller never started
    acquireLock(paths.lockFile)();
  });

  it('stops the poller it already started when startup fails after it, before closing the database', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-05T10:00:00Z'), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const { config, baseDir, deps, opened, paths } = setup(() => {});
      const fields = Object.values(config.workItems.fields).map((referenceName) => ({ referenceName }));
      let wiqlCalls = 0;
      deps.fetchFn = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/_apis/connectionData')) return json({ authenticatedUser: { properties: { Account: { $value: config.owner.email } } } });
        if (url.includes('/_apis/wit/fields')) return json({ value: fields });
        wiqlCalls++;
        return json({ workItems: [] });
      }) as typeof fetch;
      deps.run = async () => ({ code: 0, stdout: config.owner.githubAccount, stderr: '' });
      // Something after poller.start() throws (here: the log line right after it).
      const info = deps.logger.info;
      deps.logger.info = (event: string, data?: Record<string, unknown>) => {
        if (event === 'orchestrator.started') throw new Error('boom after start');
        info(event, data);
      };
      await expect(startOrchestrator(config, baseDir, deps)).rejects.toThrow('boom after start');
      expect(opened[0]!.closed).toBe(true);
      const before = wiqlCalls;
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(wiqlCalls).toBe(before); // no poll after the failed start
      acquireLock(paths.lockFile)();
    } finally {
      vi.useRealTimers();
    }
  });

  it('M3: enqueues the smoke phase at startup for a ticket M2 parked in SMOKE_TESTING (open item 29)', async () => {
    const { config, baseDir, deps, paths } = setup((raw) => {
      raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' };
      raw.codeHost.clone = { url: 'https://host.example/r.git' };
      raw.agent.command = AGENT_COMMAND;
    });
    const fields = Object.values(config.workItems.fields).map((referenceName) => ({ referenceName }));
    deps.fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/_apis/connectionData')) return json({ authenticatedUser: { properties: { Account: { $value: config.owner.email } } } });
      if (url.includes('/_apis/wit/fields')) return json({ value: fields });
      return json({ workItems: [] });
    }) as typeof fetch;
    deps.run = (async (command: string) => {
      if (command === config.agent.command) return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2099-01-01T00:00:00Z' }), stderr: '' };
      return { code: 0, stdout: config.owner.githubAccount, stderr: '' };
    }) as typeof deps.run;
    const db = track(openDatabase(paths.stateDb));
    // As M2 left it: the ticket parked in SMOKE_TESTING, its events all handled.
    const seed = new Inbox(db);
    seed.recordNewAssignment(workItem(5));
    seed.complete(seed.claimNext()!);
    new TicketStore(db).setState('5', 'SMOKE_TESTING');
    db.close();
    const orchestrator = await startOrchestrator(config, baseDir, deps);
    try {
      expect(deps.logger.lines.find((l) => l.event === 'workflow.smoke-resumed')).toMatchObject({ data: { count: 1 } });
      expect(new Inbox(track(openDatabase(paths.stateDb))).hasPendingPhase('5')).toBe(true);
    } finally {
      await orchestrator.stop();
    }
  });

  it("live mode with the owner's active exception (agent.unisolatedShell): logged at startup, in orchestrator.mode and in the startup notice", async () => {
    const { config, baseDir, deps, paths } = setup((raw) => {
      raw.sandbox = false;
      raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' };
      raw.codeHost.clone = { url: 'https://host.example/r.git' };
      raw.agent.command = AGENT_COMMAND;
      raw.schedule.startupEmail = true;
    });
    // Set after parsing: the window is checked against the load date, and this test pins its own clock.
    config.agent.unisolatedShell = { acceptedRisk: true, until: '2026-12-16' };
    const fields = Object.values(config.workItems.fields).map((referenceName) => ({ referenceName }));
    deps.fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/_apis/connectionData')) return json({ authenticatedUser: { properties: { Account: { $value: config.owner.email } } } });
      if (url.includes('/_apis/wit/fields')) return json({ value: fields });
      return json({ workItems: [] });
    }) as typeof fetch;
    deps.run = (async (command: string) => {
      if (command === config.agent.command) return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2099-01-01T00:00:00Z' }), stderr: '' };
      return { code: 0, stdout: config.owner.githubAccount, stderr: '' };
    }) as typeof deps.run;
    const orchestrator = await startOrchestrator(config, baseDir, { ...deps, now: () => new Date('2026-12-09T12:00:00Z') });
    try {
      expect(deps.logger.lines.find((l) => l.event === 'security.unisolated-shell')).toMatchObject({ level: 'warn', data: { until: '2026-12-16' } });
      expect(deps.logger.lines.some((l) => l.event === 'workflow.shell-phases-disabled')).toBe(false);
      expect(deps.logger.lines.find((l) => l.event === 'orchestrator.mode')?.data).toEqual({ mode: 'live', mailbox: 'local', workflow: 'enabled', unisolatedShellUntil: '2026-12-16' });
      const outbox = path.join(paths.root, 'mailbox', 'outbox');
      const notice = readdirSync(outbox).map((f) => readFileSync(path.join(outbox, f), 'utf8')).find((html) => html.includes('The agent started'));
      expect(notice).toMatch(/execute as the owner's user until 2026-12-16 .*open item 28/);
    } finally {
      await orchestrator.stop();
    }
  });

  it('live mode with an expired exception: shell phases disabled at startup, naming the end date; nothing in the notice', async () => {
    const { config, baseDir, deps, paths } = setup((raw) => {
      raw.sandbox = false;
      raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' };
      raw.codeHost.clone = { url: 'https://host.example/r.git' };
      raw.agent.command = AGENT_COMMAND;
      raw.schedule.startupEmail = true;
    });
    config.agent.unisolatedShell = { acceptedRisk: true, until: '2026-12-08' };
    const fields = Object.values(config.workItems.fields).map((referenceName) => ({ referenceName }));
    deps.fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/_apis/connectionData')) return json({ authenticatedUser: { properties: { Account: { $value: config.owner.email } } } });
      if (url.includes('/_apis/wit/fields')) return json({ value: fields });
      return json({ workItems: [] });
    }) as typeof fetch;
    deps.run = (async (command: string) => {
      if (command === config.agent.command) return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2099-01-01T00:00:00Z' }), stderr: '' };
      return { code: 0, stdout: config.owner.githubAccount, stderr: '' };
    }) as typeof deps.run;
    const orchestrator = await startOrchestrator(config, baseDir, { ...deps, now: () => new Date('2026-12-09T12:00:00Z') });
    try {
      expect(deps.logger.lines.some((l) => l.event === 'security.unisolated-shell')).toBe(false);
      expect(deps.logger.lines.find((l) => l.event === 'workflow.shell-phases-disabled')?.data).toMatchObject({ reason: expect.stringMatching(/open item 28.*ended on 2026-12-08/) });
      expect(deps.logger.lines.find((l) => l.event === 'orchestrator.mode')?.data).toEqual({ mode: 'live', mailbox: 'local', workflow: 'enabled' });
      const outbox = path.join(paths.root, 'mailbox', 'outbox');
      const notice = readdirSync(outbox).map((f) => readFileSync(path.join(outbox, f), 'utf8')).find((html) => html.includes('The agent started'));
      expect(notice).toBeDefined();
      expect(notice).not.toMatch(/owner's user/);
    } finally {
      await orchestrator.stop();
    }
  });

  it('M3: refuses screenshot dirs that overlap data/, the config or a credential path', async () => {
    const { assertScreenshotDirs } = await import('../src/orchestrator.js');
    const paths = { dataRoot: '/agent/data', configFile: '/agent/config.local.json', credentials: ['/home/dev/.ssh'] };
    expect(() => assertScreenshotDirs(['/home/dev/shots'], paths, 'linux')).not.toThrow();
    for (const d of ['/agent/data/x', '/agent', '/home/dev/.ssh', '/']) expect(() => assertScreenshotDirs([d], paths, 'linux')).toThrow(StartupError);
    expect(() => assertScreenshotDirs(['C:\\Agent\\Data\\shots'], { dataRoot: 'C:\\agent\\data', credentials: [] }, 'win32')).toThrow(/overlaps/);
    // A wildcard entry covers every matching child of its parent.
    expect(() => assertScreenshotDirs(['/home/dev/tmp/shots-*'], paths, 'linux')).not.toThrow();
    expect(() => assertScreenshotDirs(['/agent/da*'], paths, 'linux')).toThrow(/overlaps/); // data/ is a matching child
    expect(() => assertScreenshotDirs(['/agent/config.*'], paths, 'linux')).toThrow(/overlaps/); // the config file matches
    expect(() => assertScreenshotDirs(['/agent/logs-*'], paths, 'linux')).not.toThrow(); // siblings that do not match
    expect(() => assertScreenshotDirs(['/agent/data/shots-*', '/home/dev/.ssh/x-*'], { ...paths, credentials: [] }, 'linux')).toThrow(/overlaps/); // parent inside data/
    expect(() => assertScreenshotDirs(['/home/dev/.ssh/x-*'], paths, 'linux')).toThrow(/overlaps/); // parent inside a credential dir
    expect(() => assertScreenshotDirs(['/home/de*'], paths, 'linux')).toThrow(/overlaps/); // .ssh lies in a matching child
    expect(() => assertScreenshotDirs(['/home/dev/x-*'], { ...paths, credentials: ['/home/dev'] }, 'linux')).toThrow(/overlaps/); // protected path is the parent
    expect(() => assertScreenshotDirs(['/agent/da*/'], paths, 'linux')).toThrow(/overlaps/); // trailing separator
    expect(() => assertScreenshotDirs(['/home/dev/tmp/shots-*/'], paths, 'linux')).not.toThrow();
    expect(() => assertScreenshotDirs(['C:\\AGENT\\DA*'], { dataRoot: 'C:\\agent\\data', credentials: [] }, 'win32')).toThrow(/overlaps/); // case-insensitive on Windows
    // A symlink that leads into data/ (or a credential dir) is that path. This part touches the
    // real filesystem, so it runs with the real platform. On Windows a directory junction stands
    // in for the symlink: it needs no privilege and resolves the same way.
    const plat = platform();
    const link = (target: string, at: string) => symlinkSync(target, at, plat === 'win32' ? 'junction' : 'dir');
    const base = mkdtempSync(path.join(tmpdir(), 'ta-shotdirs-'));
    dirs.push(base);
    const data = path.join(base, 'data');
    const cred = path.join(base, 'cred');
    mkdirSync(path.join(data, 'artifacts'), { recursive: true });
    mkdirSync(cred);
    link(path.join(data, 'artifacts'), path.join(base, 'shots'));
    link(cred, path.join(base, 'shots2'));
    const real = { dataRoot: data, credentials: [cred] };
    expect(() => assertScreenshotDirs([path.join(base, 'shots')], real, plat)).toThrow(/overlaps/);
    expect(() => assertScreenshotDirs([path.join(base, 'shots2')], real, plat)).toThrow(/overlaps/);
    // And a protected path given through a symlink is compared in real form too.
    link(data, path.join(base, 'data-link'));
    expect(() => assertScreenshotDirs([path.join(data, 'x')], { dataRoot: path.join(base, 'data-link'), credentials: [] }, plat)).toThrow(/overlaps/);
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

describe('agent command and git environment', () => {
  it('on Windows requires the full path of an existing claude.exe', async () => {
    const { assertAgentCommand } = await import('../src/orchestrator.js');
    const exists = (p: string) => p === 'C:\\tools\\claude.exe';
    expect(() => assertAgentCommand('claude', 'win32', exists)).toThrow(/full path of claude.exe/);
    expect(() => assertAgentCommand('C:\\tools\\claude.cmd', 'win32', exists)).toThrow(/full path of claude.exe/);
    expect(() => assertAgentCommand('C:\\other\\claude.exe', 'win32', exists)).toThrow(/does not exist/);
    expect(() => assertAgentCommand('C:\\tools\\claude.exe', 'win32', exists)).not.toThrow();
    // Elsewhere the bare name is looked up on PATH.
    expect(() => assertAgentCommand('claude', 'linux', exists)).not.toThrow();
    expect(() => assertAgentCommand('/opt/missing/claude', 'linux', exists)).toThrow(/does not exist/);
  });

  it('git never prompts, through the terminal or a credential manager', async () => {
    const { gitEnvironment } = await import('../src/orchestrator.js');
    expect(gitEnvironment({ PATH: '/bin' })).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_CONFIG_NOSYSTEM: '1' });
  });
});

describe('heartbeat wiring', () => {
  const HB_TOKEN = 'github_pat_heartbeat_0123456789';
  const GITHUB = 'https://api.github.com/';

  /** Starts with a heartbeat; `github` answers every request to api.github.com. */
  function setupWithHeartbeat(github: (url: string, init?: RequestInit) => Promise<Response>) {
    const ctx = setup((raw) => {
      raw.heartbeat = {
        enabled: true,
        repo: 'example-org/status-repo',
        intervalSeconds: 60,
        auth: { secretRef: 'env:TA_HB_TOKEN', expiresAt: '2099-01-01' },
      };
    });
    const { config } = ctx;
    const fields = Object.values(config.workItems.fields).map((referenceName) => ({ referenceName }));
    const resolved: string[] = [];
    ctx.deps.secrets = {
      resolve: async (ref: string) => {
        resolved.push(ref);
        return ref === 'env:TA_HB_TOKEN' ? HB_TOKEN : 'pat-value-123456';
      },
    };
    const redacted: string[] = [];
    ctx.deps.logger.redact = (secret: string) => void redacted.push(secret);
    ctx.deps.fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(GITHUB)) return github(url, init);
      if (url.endsWith('/_apis/connectionData')) {
        return json({ authenticatedUser: { properties: { Account: { $value: config.owner.email } } } });
      }
      if (url.includes('/_apis/wit/fields')) return json({ value: fields });
      return json({ workItems: [] });
    }) as typeof fetch;
    ctx.deps.run = async () => ({ code: 0, stdout: config.owner.githubAccount, stderr: '' });
    return { ...ctx, resolved, redacted, deps: { ...ctx.deps, heartbeatStopTimeoutMs: 200 } };
  }

  /** Records every PUT payload; the repo GET reports its visibility, file GETs answer 404 (no file yet). */
  function recordingGitHub({ isPrivate = true } = {}) {
    const states: string[] = [];
    const statuses: any[] = [];
    const handler = async (url: string, init?: RequestInit) => {
      if (url === `${GITHUB}repos/example-org/status-repo`) return json({ private: isPrivate });
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        const status = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
        statuses.push(status);
        states.push(status.state);
        return json({ content: {} });
      }
      return json({ message: 'Not Found' }, 404);
    };
    return { states, statuses, handler };
  }

  it('scrubs the heartbeat secret from children and registers the token with both redactors', async () => {
    const gh = recordingGitHub();
    const { config, baseDir, deps, resolved, redacted } = setupWithHeartbeat(gh.handler);
    expect(secretRefs(config)).toContain('env:TA_HB_TOKEN');
    const orchestrator = await startOrchestrator(config, baseDir, deps);
    expect(resolved).toContain('env:TA_HB_TOKEN');
    expect(redacted).toContain(HB_TOKEN);
    expect(redactText(`token ${HB_TOKEN}`)).toBe('token [redacted]');
    await orchestrator.stop();
  });

  it('publishes running after the poller starts and stopped on stop(), then frees the lock', async () => {
    const gh = recordingGitHub();
    const { config, baseDir, deps, paths, opened } = setupWithHeartbeat(gh.handler);
    const orchestrator = await startOrchestrator(config, baseDir, deps);
    await vi.waitFor(() => expect(gh.states).toEqual(['running']));
    const events = deps.logger.lines.map((l) => l.event);
    expect(events.indexOf('heartbeat.started')).toBeGreaterThan(events.indexOf('orchestrator.started'));
    await orchestrator.stop();
    expect(gh.states).toEqual(['running', 'stopped']);
    expect(opened[0]!.closed).toBe(true);
    acquireLock(paths.lockFile)();
  });

  it.each([
    ['hangs', () => new Promise<Response>(() => {})],
    ['throws', async () => Promise.reject(new Error('network down'))],
  ])('stop() still closes the database and frees the lock when the final publish %s', async (_label, failing) => {
    let fail = false;
    const gh = recordingGitHub();
    const { config, baseDir, deps, paths, opened } = setupWithHeartbeat((url, init) => (fail ? failing() : gh.handler(url, init)));
    const orchestrator = await startOrchestrator(config, baseDir, deps);
    await vi.waitFor(() => expect(gh.states).toEqual(['running']));
    fail = true;
    await orchestrator.stop();
    expect(opened[0]!.closed).toBe(true);
    expect(deps.logger.lines.filter((l) => l.event === 'orchestrator.stopped')).toHaveLength(1);
    acquireLock(paths.lockFile)();
  });

  it('a failing heartbeat never stops the orchestrator', async () => {
    const { config, baseDir, deps, paths } = setupWithHeartbeat(async () => new Response('', { status: 401 }));
    const orchestrator = await startOrchestrator(config, baseDir, deps);
    await vi.waitFor(() =>
      expect(deps.logger.lines.find((l) => l.event === 'heartbeat.failed')).toMatchObject({ level: 'warn', data: { errorKind: 'auth' } }),
    );
    expect(() => acquireLock(paths.lockFile)).toThrow(/already running/); // still running
    await orchestrator.stop();
    acquireLock(paths.lockFile)();
  });

  it.each([
    ['is outside the run window on a configured holiday', true, false],
    ['is inside the run window on the same working day without it', false, true],
  ])('the running orchestrator %s', async (_label, holiday, inside) => {
    // Monday 2026-01-05 12:00 UTC is inside a weekday 08:00-19:00 window in any zone from UTC-4 to UTC+4.
    const now = new Date('2026-01-05T12:00:00Z');
    vi.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const gh = recordingGitHub();
      const ctx = setupWithHeartbeat(gh.handler);
      const { date } = localDayAndTime(now, ctx.config.timezone);
      const config = { ...ctx.config, schedule: { ...ctx.config.schedule, holidays: holiday ? [date] : [] } };
      const orchestrator = await startOrchestrator(config, ctx.baseDir, ctx.deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(gh.statuses[0]).toMatchObject({ state: 'running', poller: { insideRunWindow: inside } });
      await orchestrator.stop();
      acquireLock(ctx.paths.lockFile)();
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes halted with the reason when the PAT expires while running, and stop() keeps it', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-05T10:00:00Z'), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const gh = recordingGitHub();
      const ctx = setupWithHeartbeat(gh.handler);
      const config = { ...ctx.config, workItems: { ...ctx.config.workItems, auth: { ...ctx.config.workItems.auth, expiresAt: '2026-01-06' } } };
      const orchestrator = await startOrchestrator(config, ctx.baseDir, ctx.deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(gh.states).toEqual(['running']);
      vi.setSystemTime(new Date('2026-01-06T00:00:00Z')); // the expiry day: the next poll tick halts
      await vi.advanceTimersByTimeAsync(config.polling.intervalSeconds * 1000);
      expect(await orchestrator.halted).toBe('pat-expired');
      await vi.advanceTimersByTimeAsync(0);
      await orchestrator.stop();
      expect(gh.states.slice(-1)).toEqual(['halted']);
      expect(gh.states).not.toContain('stopped');
      acquireLock(ctx.paths.lockFile)();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never publishes to a public status repo: logs heartbeat.repo-public and keeps running', async () => {
    const gh = recordingGitHub({ isPrivate: false });
    const { config, baseDir, deps, paths } = setupWithHeartbeat(gh.handler);
    const orchestrator = await startOrchestrator(config, baseDir, deps);
    await vi.waitFor(() =>
      expect(deps.logger.lines.find((l) => l.event === 'heartbeat.repo-public')).toMatchObject({ level: 'error' }),
    );
    expect(() => acquireLock(paths.lockFile)).toThrow(/already running/); // startup was not failed
    await orchestrator.stop();
    expect(gh.states).toEqual([]); // zero PUTs, not even 'stopped'
    acquireLock(paths.lockFile)();
  });

  it('lists the heartbeat secret ref only while the heartbeat is enabled', () => {
    const { config } = setupWithHeartbeat(async () => json({}));
    expect(secretRefs(config)).toContain('env:TA_HB_TOKEN');
    const disabled = { ...config, heartbeat: { ...config.heartbeat!, enabled: false } } as typeof config;
    expect(secretRefs(disabled)).not.toContain('env:TA_HB_TOKEN');
  });

  it('runs nothing when disabled', async () => {
    const calls: string[] = [];
    const { config, baseDir, deps } = setupWithHeartbeat(async (url) => (calls.push(url), json({})));
    const disabled = { ...config, heartbeat: { enabled: false as const } };
    const orchestrator = await startOrchestrator(disabled, baseDir, deps);
    await orchestrator.stop();
    expect(calls).toEqual([]);
    expect(deps.logger.lines.some((l) => l.event.startsWith('heartbeat.'))).toBe(false);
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
