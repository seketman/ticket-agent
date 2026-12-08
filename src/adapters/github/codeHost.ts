import { GITHUB_REPO } from '../../config/schema.js';
import { isSafeBranchName, URL_WITH_CREDENTIALS } from '../../core/codeHostText.js';
import { SECOND_MS } from '../../core/time.js';
import { CodeHostApiError, type CodeHostOperations, type IssueSnapshot, type PullRequest } from '../../core/ports.js';
import type { ProcessResult, ProcessRunner } from '../../core/process.js';
import { MINUTE_MS } from '../../core/time.js';
import { excerpt } from '../../logging/redact.js';
import { safeGit } from '../git/agentClone.js';

const REPO = GITHUB_REPO;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const GH_TIMEOUT_MS = MINUTE_MS;
const PUSH_TIMEOUT_MS = 10 * MINUTE_MS;

/** A failed `gh api` call, with the HTTP status and headers gh printed (`--include`). */
export class GhApiError extends CodeHostApiError {
  constructor(message: string, status: number | null, options: CodeHostApiError['options'] = {}) {
    super(message, status, options);
    this.name = 'GhApiError';
  }
}

interface RawPr {
  number: number;
  html_url: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  title: string | null;
  body: string | null;
  state: 'open' | 'closed';
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
}

export interface GhCodeHostOptions {
  /** "<owner>/<name>" of the project repository (codeHost.repo). */
  repo: string;
  /** Runs `gh` (scrubbed environment; the owner's gh login). */
  gh: ProcessRunner;
  /** Runs git (the orchestrator's git environment: the owner's credential helper, no prompts). */
  git: ProcessRunner;
  /** The agent's workspace: hooks and fsmonitor are off in every git call (safeGit). */
  workspaceRoot: string;
  ghCommand?: string;
  /** The clock, for a rate limit's reset time (default: the system clock). */
  now?: () => Date;
}

/**
 * The live code host (M4): GitHub through the `gh` CLI (`gh api`, JSON bodies
 * on stdin, never on the command line) and git. Pushes go from the ticket's
 * worktree to an explicit URL, never through the clone's remote (whose push
 * URL is blocked), with hooks and fsmonitor off. The caller checks the gh
 * identity before every write and refuses protected targets; this adapter
 * only checks the shape of what it is given.
 */
export class GhCodeHost implements CodeHostOperations {
  private readonly gh: string;
  private readonly owner: string;

  constructor(private readonly opts: GhCodeHostOptions) {
    if (!REPO.test(opts.repo)) throw new Error(`"${opts.repo}" is not "<owner>/<name>" of a GitHub repository.`);
    this.gh = opts.ghCommand ?? 'gh';
    this.owner = opts.repo.split('/')[0]!;
  }

  private nowSeconds(): number {
    return (this.opts.now?.() ?? new Date()).getTime() / SECOND_MS;
  }

  async pushBranch(input: { dir: string; url: string; branch: string; sha: string }): Promise<void> {
    if (!SHA.test(input.sha)) throw new Error(`Refusing to push "${input.sha}": not a commit sha.`);
    if (!isSafeBranchName(input.branch)) throw new Error(`Refusing to push to "${input.branch}": not a safe branch name.`);
    if (URL_WITH_CREDENTIALS.test(input.url) || input.url.startsWith('-')) throw new Error('Refusing to push: the URL carries credentials or is not a URL.');
    // The exact verified commit, to the ticket branch only; no force, no tags, no hooks.
    const args = [...safeGit(this.opts.workspaceRoot), '-C', input.dir, 'push', '--porcelain', '--no-verify', '--', input.url, `${input.sha}:refs/heads/${input.branch}`];
    const res = await this.opts.git('git', args, { timeoutMs: PUSH_TIMEOUT_MS });
    if (res.code !== 0 || res.timedOut || res.aborted) throw pushFailure(res);
  }

  async findOpenPullRequest(headBranch: string, baseBranch: string): Promise<PullRequest | null> {
    const q = `state=open&head=${encodeURIComponent(`${this.owner}:${headBranch}`)}&base=${encodeURIComponent(baseBranch)}&per_page=10`;
    const list = await this.api<RawPr[]>('GET', `repos/${this.opts.repo}/pulls?${q}`);
    const pr = list.find((p) => p.head.ref === headBranch && p.base.ref === baseBranch);
    return pr ? toPr(pr) : null;
  }

  async getPullRequest(prNumber: number): Promise<PullRequest> {
    return toPr(await this.api<RawPr>('GET', `repos/${this.opts.repo}/pulls/${checkNumber(prNumber)}`));
  }

  async openPullRequest(input: { headBranch: string; baseBranch: string; title: string; body: string }): Promise<PullRequest> {
    return toPr(await this.api<RawPr>('POST', `repos/${this.opts.repo}/pulls`, { title: input.title, head: input.headBranch, base: input.baseBranch, body: input.body }));
  }

  async editPullRequest(prNumber: number, input: { title: string; body: string }): Promise<void> {
    await this.api('PATCH', `repos/${this.opts.repo}/pulls/${checkNumber(prNumber)}`, { title: input.title, body: input.body });
  }

  async mergePullRequest(prNumber: number, input: { subject: string; body: string; expectedHeadSha: string }): Promise<{ mergeSha: string }> {
    // `sha`: GitHub refuses (409) when the head moved since it was verified, so only that commit is merged.
    const res = await this.api<{ sha?: string; merged?: boolean; message?: string }>('PUT', `repos/${this.opts.repo}/pulls/${checkNumber(prNumber)}/merge`, {
      merge_method: 'squash',
      commit_title: input.subject,
      commit_message: input.body,
      sha: input.expectedHeadSha,
    });
    if (!res.merged || !res.sha) throw new Error(`GitHub did not merge pull request #${prNumber}: ${excerpt(res.message ?? 'no reason given')}`);
    return { mergeSha: res.sha };
  }

  async closePullRequest(prNumber: number, comment: string): Promise<void> {
    await this.api('POST', `repos/${this.opts.repo}/issues/${checkNumber(prNumber)}/comments`, { body: comment });
    await this.api('PATCH', `repos/${this.opts.repo}/pulls/${checkNumber(prNumber)}`, { state: 'closed' });
  }

  async getIssue(repo: string, issueNumber: number): Promise<IssueSnapshot> {
    if (!REPO.test(repo)) throw new Error(`"${repo}" is not "<owner>/<name>" of a GitHub repository.`);
    const r = await this.api<{ body: string | null; updated_at: string }>('GET', `repos/${repo}/issues/${checkNumber(issueNumber)}`);
    return { body: r.body ?? '', updatedAt: r.updated_at };
  }

  async editIssueBody(repo: string, issueNumber: number, body: string): Promise<void> {
    if (!REPO.test(repo)) throw new Error(`"${repo}" is not "<owner>/<name>" of a GitHub repository.`);
    await this.api('PATCH', `repos/${repo}/issues/${checkNumber(issueNumber)}`, { body });
  }

  private async api<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, body?: Record<string, unknown>): Promise<T> {
    // --include: the status line and headers come first, so a failure has its status and Retry-After.
    const args = ['api', '--include', '--method', method, '-H', 'Accept: application/vnd.github+json', path];
    if (body) args.push('--input', '-');
    const res = await this.opts.gh(this.gh, args, { timeoutMs: GH_TIMEOUT_MS, ...(body ? { input: JSON.stringify(body) } : {}) });
    const where = `gh api ${method} ${path.split('?')[0]}`;
    const answer = parseIncluded(res.stdout);
    if (res.code !== 0 || res.timedOut || res.aborted) {
      const status = answer.status ?? Number(/HTTP (\d{3})/.exec(res.stderr)?.[1] ?? NaN);
      const known = Number.isFinite(status) ? status : null;
      const said = `${res.stderr}\n${answer.body}`;
      const remaining = answer.headers['x-ratelimit-remaining'];
      const reset = Number(answer.headers['x-ratelimit-reset']);
      // Retry-After when given; else, with the primary limit used up, the seconds until it resets.
      const retryAfter = answer.headers['retry-after'] !== undefined
        ? Number(answer.headers['retry-after'])
        : remaining === '0' && Number.isFinite(reset)
          ? Math.max(0, Math.ceil(reset - this.nowSeconds()))
          : NaN;
      throw new GhApiError(`${where} failed (${how(res)}${known ? `, HTTP ${known}` : ''}): ${excerpt(res.stderr || answer.body, 400)}`, known, {
        ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterSeconds: retryAfter } : {}),
        answer: hostAnswer(answer.body, res.stderr),
        rateLimited: known === 429 || (known === 403 && (/rate limit/i.test(said) || remaining === '0')),
        authFailed: known === 401 || /not logged in|gh auth login|bad credentials|authentication required/i.test(said),
      });
    }
    try {
      return (answer.body.trim() ? JSON.parse(answer.body) : {}) as T;
    } catch {
      throw new GhApiError(`${where} returned something that is not JSON.`, answer.status);
    }
  }

}

function toPr(r: RawPr): PullRequest {
  const merged = r.merged === true || !!r.merged_at;
  return {
    number: Number(r.number),
    url: r.html_url,
    headBranch: r.head.ref,
    baseBranch: r.base.ref,
    headSha: r.head.sha,
    title: r.title ?? '',
    body: r.body ?? '',
    state: merged ? 'merged' : r.state,
    mergeSha: merged ? (r.merge_commit_sha ?? null) : null,
  };
}

function checkNumber(n: number): number {
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid number: ${n}`);
  return n;
}

/**
 * What GitHub answered on a failed `gh api` call: the `message` of a JSON
 * body, else the body, else gh's stderr without its `gh: ` prefix and
 * `(HTTP nnn)` suffix. Never the request line, so a repository path cannot
 * change how the failure is read.
 */
export function hostAnswer(body: string, stderr: string): string {
  const raw = body.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { message?: unknown };
      if (typeof parsed.message === 'string') return parsed.message;
    } catch {
      // Not JSON: the body as it is.
    }
    return raw;
  }
  return stderr.trim().replace(/^gh:\s*/i, '').replace(/\s*\(HTTP \d{3}\)\s*$/, '');
}

/** Reasons in a `[remote rejected]` line that a retry cannot fix; others ("failed to update ref", "internal error") are retried. */
const PERMANENT_REMOTE_REJECTION = /protected branch|non-fast-forward|push protection|secret|rule violation|workflow.*scope|scope.*workflow|refusing to allow|hook declined|pre-receive|\bdeclined\b|\bdenied\b|GH0\d\d/i;

/** A failed `git push`, classified from its output: refused credentials and refused updates need the owner; the rest is retried. */
export function pushFailure(res: ProcessResult): Error {
  const said = `${res.stderr}\n${res.stdout}`;
  const text = `git push failed (${how(res)}): ${excerpt(res.stderr || res.stdout)}`;
  if (res.timedOut || res.aborted) return new Error(text);
  if (/authentication failed|permission denied|could not read username|(?:returned error|error): 403\b|\bHTTP 403\b|denied to /i.test(said)) {
    return new GhApiError(text, 403, { authFailed: true });
  }
  const remoteRejected = /\[remote rejected\][^\n]*?\(([^\n]*)\)/i.exec(said);
  const refused = remoteRejected
    ? PERMANENT_REMOTE_REJECTION.test(remoteRejected[1]!)
    : /non-fast-forward|\[rejected\]|protected branch|fetch first/i.test(said);
  if (refused) {
    const reason = remoteRejected?.[1] ?? /\[rejected\][^\n]*?\(([^\n]*)\)/i.exec(said)?.[1] ?? 'not a fast-forward, or a branch rule';
    return new GhApiError(text, null, {
      refusal: `the code host refused the update of the ticket branch: ${excerpt(reason, 200)}; check that branch and its rules on the code host.`,
    });
  }
  return new Error(text);
}

function how(res: ProcessResult): string {
  return res.aborted ? 'aborted' : res.timedOut ? 'timed out' : `exit ${res.code}`;
}

/** `gh api --include` output: the status line and headers (lower-cased names), then the body. Output without them is all body. */
export function parseIncluded(stdout: string): { status: number | null; headers: Record<string, string>; body: string } {
  const text = stdout.replace(/\r\n/g, '\n');
  if (!/^HTTP\/[\d.]+ \d{3}/.test(text)) return { status: null, headers: {}, body: stdout };
  const end = text.indexOf('\n\n');
  const head = end < 0 ? text : text.slice(0, end);
  const body = end < 0 ? '' : text.slice(end + 2);
  const [statusLine, ...lines] = head.split('\n');
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const at = line.indexOf(':');
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return { status: Number(/ (\d{3})/.exec(statusLine!)?.[1]), headers, body };
}
