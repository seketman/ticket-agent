import { describe, expect, it } from 'vitest';
import { GITHUB_API, GitHubHttpError, GitHubStatusPublisher } from '../src/adapters/github/statusPublisher.js';
import { isAuthFailure, type HeartbeatStatus } from '../src/core/ports.js';

const TOKEN = 'github_pat_test_0123456789abcdef';
const CONTENTS = `${GITHUB_API}/repos/example-org/status-repo/contents/status/abc123.json`;

const status: HeartbeatStatus = {
  schemaVersion: 1,
  state: 'running',
  updatedAt: '2026-01-05T10:00:00.000Z',
  startedAt: '2026-01-05T09:00:00.000Z',
  pid: 42,
  app: { version: '0.1.0' },
  node: 'v22.13.0',
  platform: 'win32',
  poller: { lastPollAt: null, lastPollOk: null, consecutiveAuthFailures: 0, insideRunWindow: true, patExpiresInDays: 30 },
  inbox: { pendingCount: 0 },
  heartbeat: { patExpiresInDays: 60 },
  claudeAuth: null,
  worker: null,
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: any;
  redirect?: string;
  hasSignal: boolean;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fetch that answers from a queue of responses and records every call. */
function fakeFetch(responses: Array<Response | (() => Response)>) {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      redirect: init?.redirect,
      hasSignal: init?.signal instanceof AbortSignal,
    });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return typeof next === 'function' ? next() : next;
  }) as typeof fetch;
  return { fetchFn, calls };
}

function publisher(fetchFn: typeof fetch) {
  return new GitHubStatusPublisher({ repo: 'example-org/status-repo', path: 'status/abc123.json', token: TOKEN, fetchFn });
}

async function caught(p: Promise<unknown>): Promise<GitHubHttpError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(GitHubHttpError);
    return err as GitHubHttpError;
  }
  throw new Error('expected a rejection');
}

describe('GitHub status publisher', () => {
  it('creates the file when it does not exist yet (404 on GET, PUT without sha)', async () => {
    const { fetchFn, calls } = fakeFetch([json({ message: 'Not Found' }, 404), json({ content: { sha: 'new' } }, 201)]);
    await publisher(fetchFn).publish(status);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${CONTENTS}`, `PUT ${CONTENTS}`]);
    const put = calls[1]!;
    expect(put.body.sha).toBeUndefined();
    expect(put.body.message).toBe('heartbeat: running');
    expect(JSON.parse(Buffer.from(put.body.content, 'base64').toString('utf8'))).toEqual(status);
  });

  it('updates the file with the current sha, with the expected headers', async () => {
    const { fetchFn, calls } = fakeFetch([json({ sha: 'abc' }), json({ content: { sha: 'def' } })]);
    await publisher(fetchFn).publish(status);
    expect(calls[1]!.body.sha).toBe('abc');
    for (const c of calls) {
      expect(c.url.startsWith('https://api.github.com/')).toBe(true);
      expect(c.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(c.headers['X-GitHub-Api-Version']).toBe('2022-11-28');
      expect(c.redirect).toBe('manual');
      expect(c.hasSignal).toBe(true);
    }
  });

  it.each([409, 422])('on a %i sha conflict re-reads the sha once and retries', async (conflict) => {
    const { fetchFn, calls } = fakeFetch([json({ sha: 'old' }), json({ message: 'conflict' }, conflict), json({ sha: 'newer' }), json({}, 200)]);
    await publisher(fetchFn).publish(status);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT', 'GET', 'PUT']);
    expect(calls[3]!.body.sha).toBe('newer');
  });

  it('gives up after one conflict retry', async () => {
    const { fetchFn, calls } = fakeFetch([json({ sha: 'a' }), json({}, 409), json({ sha: 'b' }), json({}, 409)]);
    const err = await caught(publisher(fetchFn).publish(status));
    expect(err.kind).toBe('conflict');
    expect(calls).toHaveLength(4);
  });

  it.each([
    [401, {}, 'auth'],
    [403, {}, 'auth'],
    [403, { 'x-ratelimit-remaining': '0' }, 'rate-limited'],
    [429, {}, 'rate-limited'],
    [503, {}, 'server'],
    [301, { location: 'https://api.github.com/repositories/1' }, 'client'],
  ] as const)('classifies HTTP %i %o as %s', async (code, headers, kind) => {
    const { fetchFn } = fakeFetch([new Response('secret page body with ' + TOKEN, { status: code, headers })]);
    const err = await caught(publisher(fetchFn).publish(status));
    expect(err.kind).toBe(kind);
    expect(err.status).toBe(code);
    expect(isAuthFailure(err)).toBe(kind === 'auth');
  });

  it('treats a 404 on PUT as an auth failure (a private repo the token cannot see)', async () => {
    const { fetchFn } = fakeFetch([json({}, 404), json({ message: 'Not Found' }, 404)]);
    const err = await caught(publisher(fetchFn).publish(status));
    expect(err.kind).toBe('auth');
    expect(isAuthFailure(err)).toBe(true);
  });

  it('never puts the token or a response body in an error', async () => {
    const body = `{"message":"Bad credentials ${TOKEN}","documentation_url":"https://docs.example.com/leak"}`;
    const { fetchFn } = fakeFetch([new Response(body, { status: 401, headers: { 'content-type': 'application/json' } })]);
    const err = await caught(publisher(fetchFn).publish(status));
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain('Bad credentials');
    expect(err.message).not.toContain('docs.example.com');
    expect(JSON.stringify(err)).not.toContain(TOKEN);
  });

  it('checkAccess reads the repository and reports whether it is private, without writing', async () => {
    const { fetchFn, calls } = fakeFetch([json({ private: true, full_name: 'example-org/status-repo' })]);
    expect(await publisher(fetchFn).checkAccess()).toEqual({ private: true });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${GITHUB_API}/repos/example-org/status-repo`]);
  });

  it('checkAccess reports a refused token as an auth failure', async () => {
    const { fetchFn } = fakeFetch([json({}, 404)]);
    expect((await caught(publisher(fetchFn).checkAccess())).kind).toBe('auth');
  });

  it('refuses a repo or path that config validation would reject', () => {
    const fetchFn = fakeFetch([]).fetchFn;
    expect(() => new GitHubStatusPublisher({ repo: '../x', path: 'a.json', token: TOKEN, fetchFn })).toThrow(/Refusing/);
    expect(() => new GitHubStatusPublisher({ repo: 'o/r', path: '../a.json', token: TOKEN, fetchFn })).toThrow(/Refusing/);
    expect(() => new GitHubStatusPublisher({ repo: 'o/r', path: '/a.json', token: TOKEN, fetchFn })).toThrow(/Refusing/);
  });
});
