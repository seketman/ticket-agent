import { describe, expect, it } from 'vitest';
import {
  decodeContents,
  evaluateStatus,
  FILE_PATH,
  main,
  parseCliArgs,
  REPO,
  sanitize,
  // @ts-expect-error plain JS module without type declarations
} from '../scripts/lib/heartbeat-status.mjs';
import { GITHUB_REPO, REPO_FILE_PATH } from '../src/config/schema.js';

const NOW = new Date('2026-01-05T10:30:00Z');

function status(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    state: 'running',
    updatedAt: '2026-01-05T10:20:00.000Z',
    startedAt: '2026-01-05T08:00:00.000Z',
    pid: 7,
    app: { version: '0.1.0' },
    node: 'v22.13.0',
    platform: 'win32',
    poller: { lastPollAt: '2026-01-05T10:25:00.000Z', lastPollOk: true, consecutiveAuthFailures: 0, insideRunWindow: true, patExpiresInDays: 30 },
    inbox: { pendingCount: 1 },
    heartbeat: { patExpiresInDays: 60 },
    ...overrides,
  };
}

/** What `gh api repos/<repo>/contents/<path>` prints. */
function apiJson(body: unknown): string {
  return JSON.stringify({ name: 'x.json', sha: 'abc', encoding: 'base64', content: Buffer.from(JSON.stringify(body)).toString('base64') });
}

function run(argv: string[], read: (repo: string, path: string) => string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { read, now: () => NOW, out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}

const ARGS = ['--repo', 'example-org/status-repo', '--path', 'status/abc.json'];

describe('heartbeat-status script', () => {
  it('exits 0 for a fresh running status and prints one line', () => {
    const seen: string[] = [];
    const r = run(ARGS, (repo, path) => (seen.push(`${repo} ${path}`), apiJson(status())));
    expect(r.code).toBe(0);
    expect(seen).toEqual(['example-org/status-repo status/abc.json']);
    expect(r.out).toMatch(/^RUNNING: updated 10m ago/);
    expect(r.out.trim().split('\n')).toHaveLength(1);
  });

  it('exits 1 when running but older than --max-age (default 1800 s)', () => {
    const old = apiJson(status({ updatedAt: '2026-01-05T09:59:00.000Z' })); // 31 minutes
    expect(run(ARGS, () => old)).toMatchObject({ code: 1, out: expect.stringMatching(/^STALE/) });
    expect(run([...ARGS, '--max-age', '3600'], () => old).code).toBe(0);
  });

  it('exits 2 when halted or stopped, even if fresh, and shows the halt reason', () => {
    const halted = run(ARGS, () => apiJson(status({ state: 'halted', reason: 'pat-expired' })));
    expect(halted.code).toBe(2);
    expect(halted.out).toMatch(/^HALTED \(pat-expired\)/);
    expect(run(ARGS, () => apiJson(status({ state: 'stopped' }))).code).toBe(2);
  });

  it('exits 3 when gh fails, the response is not JSON, or the status is malformed', () => {
    const ghFails = run(ARGS, () => {
      throw new Error('"gh api" failed (exit 1): HTTP 404');
    });
    expect(ghFails).toMatchObject({ code: 3, out: expect.stringMatching(/^UNREADABLE/) });
    expect(run(ARGS, () => 'not json').code).toBe(3);
    expect(run(ARGS, () => JSON.stringify({ message: 'no content' })).code).toBe(3);
    expect(run(ARGS, () => apiJson(status({ updatedAt: 'yesterday' }))).code).toBe(3);
    expect(run(ARGS, () => apiJson(status({ state: 'dancing' }))).code).toBe(3);
  });

  it('exits 3 on bad arguments without calling gh', () => {
    let called = false;
    const read = () => ((called = true), apiJson(status()));
    expect(run(['--repo', 'nope', '--path', 'a.json'], read).code).toBe(3);
    expect(run(['--repo', 'o/r', '--path', '../a.json'], read).code).toBe(3);
    expect(run([...ARGS, '--max-age', '-5'], read).code).toBe(3);
    expect(called).toBe(false);
  });

  it('strips control characters (C0, DEL, C1, ESC) from every remote string it prints', () => {
    const evil = '\u001b[2J\u001b]0;pwned\u0007x\u009b31m\r\n\u007f';
    const halted = run(ARGS, () => apiJson(status({ state: 'halted', reason: evil, app: { version: evil } })));
    expect(halted.code).toBe(2);
    expect(halted.out.trimEnd()).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(halted.out).toContain('[2J]0;pwnedx31m');
    const unknown = run(ARGS, () => apiJson(status({ state: `x${evil}` })));
    expect(unknown.out.trimEnd()).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    const ghFails = run(ARGS, () => {
      throw new Error(`"gh api" failed: ${evil}`);
    });
    expect(ghFails.out.trimEnd()).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(sanitize('plain text, ünïcode ok')).toBe('plain text, ünïcode ok');
  });

  it('validates --repo and --path with exactly the config schema regexes, so they cannot drift', () => {
    expect(REPO.source).toBe(GITHUB_REPO.source);
    expect(REPO.flags).toBe(GITHUB_REPO.flags);
    expect(FILE_PATH.source).toBe(REPO_FILE_PATH.source);
    expect(FILE_PATH.flags).toBe(REPO_FILE_PATH.flags);
  });

  it('exposes the pure pieces', () => {
    expect(parseCliArgs(ARGS)).toEqual({ repo: 'example-org/status-repo', path: 'status/abc.json', maxAgeSeconds: 1800 });
    expect(decodeContents(apiJson({ state: 'running' }))).toEqual({ state: 'running' });
    expect(evaluateStatus(status(), { now: NOW, maxAgeSeconds: 600 }).code).toBe(0);
    expect(evaluateStatus(status(), { now: NOW, maxAgeSeconds: 599 }).code).toBe(1);
  });
});

describe('heartbeat status line: Claude login', () => {
  it('shows a login problem, or the days left when ok, and nothing when absent', () => {
    const opts = { now: NOW, maxAgeSeconds: 1800 };
    expect(evaluateStatus(status({ claudeAuth: { ok: false, problem: 'expiring', daysLeft: 2 } }), opts).line).toContain('Claude login expiring');
    expect(evaluateStatus(status({ claudeAuth: { ok: true, problem: null, daysLeft: 20 } }), opts).line).toContain('Claude login 20d');
    expect(evaluateStatus(status({ claudeAuth: null }), opts).line).not.toContain('Claude login');
  });
});

describe('heartbeat status line: worker', () => {
  const opts = { now: NOW, maxAgeSeconds: 1800 };

  it('shows a pause, blocked tickets, dead letters and the last event, and nothing when absent', () => {
    const line = evaluateStatus(
      status({ worker: { pausedFor: 'repo-unavailable', blockedCount: 2, deadLetterCount: 1, lastHandledAt: '2026-01-05T10:25:00.000Z' } }),
      opts,
    ).line;
    expect(line).toContain('worker PAUSED (repo-unavailable)');
    expect(line).toContain('blocked 2');
    expect(line).toContain('dead letters 1');
    expect(line).toContain('last event 5m ago');
    const quiet = evaluateStatus(status({ worker: { pausedFor: null, blockedCount: 0, deadLetterCount: 0, lastHandledAt: null } }), opts).line;
    expect(quiet).not.toMatch(/PAUSED|blocked|dead letters|last event/);
    expect(evaluateStatus(status({ worker: null }), opts).line).not.toMatch(/PAUSED|last event/);
  });

  it('strips control characters from the worker fields too', () => {
    const line = evaluateStatus(status({ worker: { pausedFor: 'x\u001b[31m', blockedCount: 0, deadLetterCount: 0, lastHandledAt: null } }), opts).line;
    expect(line).not.toContain('\u001b');
  });
});
