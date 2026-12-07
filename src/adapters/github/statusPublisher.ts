/**
 * Heartbeat publisher over the GitHub REST Contents API. Authenticates with a
 * dedicated fine-grained PAT scoped to the status repository only; never the
 * `gh` CLI, whose identity is the owner's code-host account.
 */
import { GITHUB_REPO, REPO_FILE_PATH } from '../../config/schema.js';
import type { HeartbeatStatus, StatusPublisher, StatusPublisherAccess } from '../../core/ports.js';

export type FetchFn = typeof fetch;

/** Fixed on purpose: the token is only ever sent to GitHub's API. */
export const GITHUB_API = 'https://api.github.com';
export const GITHUB_API_VERSION = '2022-11-28';

/**
 * `kind` tells callers how to react:
 * - `auth`: the token was refused (401/403), or the repository is not visible
 *   to it (GitHub answers 404 for a private repo the token cannot see). Retrying will not help.
 * - `conflict`: the file changed between reading its sha and writing (409/422).
 * - `rate-limited`: 429, or 403 with an exhausted rate limit.
 * - `server`: 5xx; a GitHub outage, not a credential problem.
 * - `client`: any other unexpected status, redirects included.
 * - `protocol`: the response could not be read as the expected JSON.
 */
export type GitHubErrorKind = 'auth' | 'conflict' | 'rate-limited' | 'server' | 'client' | 'protocol';

/** Messages carry the method, path and status only: never a response body or the token. */
export class GitHubHttpError extends Error {
  /** Read through `isAuthFailure` to back off instead of retrying every interval. */
  readonly authFailure: boolean;

  constructor(
    message: string,
    readonly status: number,
    readonly kind: GitHubErrorKind,
  ) {
    super(message);
    this.name = 'GitHubHttpError';
    this.authFailure = kind === 'auth';
  }
}

export interface GitHubStatusPublisherOptions {
  /** "<owner>/<name>". */
  repo: string;
  /** File path inside the repository. */
  path: string;
  token: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}

export class GitHubStatusPublisher implements StatusPublisher, StatusPublisherAccess {
  private readonly repoPath: string;
  private readonly contentsPath: string;
  private readonly authHeader: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;

  constructor(options: GitHubStatusPublisherOptions) {
    // Config validation already checks these; re-checked here because this is where the token leaves the process.
    if (!GITHUB_REPO.test(options.repo)) throw new Error(`Refusing to publish to "${options.repo}": expected "<owner>/<name>".`);
    if (!REPO_FILE_PATH.test(options.path)) throw new Error(`Refusing to publish to path "${options.path}": expected a relative path.`);
    const [owner, name] = options.repo.split('/') as [string, string];
    this.repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    this.contentsPath = `${this.repoPath}/contents/${options.path.split('/').map(encodeURIComponent).join('/')}`;
    this.authHeader = `Bearer ${options.token}`;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** GET the repository: proves the token can read it, without writing anything. */
  async checkAccess(): Promise<{ private: boolean }> {
    const res = await this.request('GET', this.repoPath);
    if (res.status !== 200) return this.fail(res, 'GET', this.repoPath);
    const body = (await this.json(res, 'GET', this.repoPath)) as { private?: unknown };
    return { private: body.private === true };
  }

  /** Creates or replaces the status file. On a sha conflict, re-reads the sha and retries once. */
  async publish(status: HeartbeatStatus): Promise<void> {
    const content = Buffer.from(JSON.stringify(status, null, 2) + '\n', 'utf8').toString('base64');
    const message = `heartbeat: ${status.state}`;
    try {
      await this.put(content, message, await this.currentSha());
    } catch (err) {
      if (!(err instanceof GitHubHttpError) || err.kind !== 'conflict') throw err;
      await this.put(content, message, await this.currentSha());
    }
  }

  /** The blob sha of the existing file, or undefined when it does not exist yet. */
  private async currentSha(): Promise<string | undefined> {
    const res = await this.request('GET', this.contentsPath);
    if (res.status === 404) {
      await discardBody(res);
      return undefined;
    }
    if (res.status !== 200) return this.fail(res, 'GET', this.contentsPath);
    const body = (await this.json(res, 'GET', this.contentsPath)) as { sha?: unknown };
    if (typeof body.sha !== 'string') throw new GitHubHttpError(`GET ${this.contentsPath}: response has no sha`, res.status, 'protocol');
    return body.sha;
  }

  private async put(content: string, message: string, sha: string | undefined): Promise<void> {
    const res = await this.request('PUT', this.contentsPath, { message, content, ...(sha ? { sha } : {}) });
    if (res.status === 200 || res.status === 201) {
      await discardBody(res);
      return;
    }
    return this.fail(res, 'PUT', this.contentsPath);
  }

  private request(method: 'GET' | 'PUT', path: string, body?: unknown): Promise<Response> {
    return this.fetchFn(GITHUB_API + path, {
      method,
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': 'ticket-agent-heartbeat',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private async json(res: Response, method: string, path: string): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      throw new GitHubHttpError(`${method} ${path}: response body is not valid JSON`, res.status, 'protocol');
    }
  }

  private async fail(res: Response, method: string, path: string): Promise<never> {
    await discardBody(res);
    const { kind, hint } = classify(res, method);
    throw new GitHubHttpError(`${method} ${path}: HTTP ${res.status}; ${hint}`, res.status, kind);
  }
}

function classify(res: Response, method: string): { kind: GitHubErrorKind; hint: string } {
  const s = res.status;
  if (s === 429 || (s === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')))) {
    return { kind: 'rate-limited', hint: 'rate limited by GitHub' };
  }
  if (s === 401 || s === 403) {
    return { kind: 'auth', hint: 'the token was refused; check it, its repository access, its permissions and its expiry' };
  }
  // A private repository the token cannot see answers 404, like one that does not exist.
  if (s === 404) return { kind: 'auth', hint: 'repository not found or not accessible with this token' };
  // 409 is the documented sha conflict. 422 is kept as one too: for a stale or
  // missing sha GitHub answers 422 ("... does not match ..." / "sha wasn't supplied"),
  // and bodies are discarded unread, so the message cannot narrow it. A 422 for any
  // other reason costs one extra GET+PUT before failing with the same status.
  if (method === 'PUT' && (s === 409 || s === 422)) return { kind: 'conflict', hint: 'the file changed since its sha was read' };
  if (s >= 500) return { kind: 'server', hint: 'GitHub is unavailable or failing; not a credential problem' };
  if (s >= 300 && s < 400) return { kind: 'client', hint: 'unexpected redirect (was the repository renamed or moved?)' };
  return { kind: 'client', hint: 'unexpected response' };
}

/** Releases the connection without reading a body we won't use. */
async function discardBody(res: Response): Promise<void> {
  if (res.bodyUsed || !res.body) return;
  await res.body.cancel().catch(() => {});
}
