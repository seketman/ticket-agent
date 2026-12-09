import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../../logging/logger.js';
import type { CodeHostOperations, IssueSnapshot, PullRequest } from '../../core/ports.js';

export interface SandboxCodeHostWrite {
  id: number;
  operation: string;
  target: string;
  payload: unknown;
  recordedAt: string;
}

/** One ticket's records in the sandbox code host (see `recordsFor`). */
export interface SandboxTicketRecords {
  prs: number[];
  branches: string[];
  writeIds: number[];
}

interface RawPr {
  number: number;
  head_branch: string;
  base_branch: string;
  head_sha: string;
  title: string;
  body: string;
  state: 'open' | 'merged' | 'closed';
  merge_sha: string | null;
}

/**
 * Sandbox code host (M4): nothing leaves the machine. Every write (push, PR
 * open and edit, merge, issue edit) is stored in `sandbox_code_host_writes`
 * and logged as `sandbox.code-host-write` (bodies stored, not logged), and the
 * state it would have produced (the branch's sha, the PR, the merge commit,
 * the issue body) is kept in local tables, so the workflow's reads, replays
 * and idempotency checks behave as against a real code host. It refuses what
 * the real one would: a PR for a branch never pushed, a second open PR for the
 * same branch, a merge whose head moved.
 */
/** `updatedAt` of a sandbox issue nobody wrote yet. */
const NEVER_EDITED = '1970-01-01T00:00:00.000Z';

export class SandboxCodeHost implements CodeHostOperations {
  constructor(
    private readonly db: DatabaseSync,
    private readonly repo: string,
    private readonly logger: Pick<Logger, 'info'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async pushBranch(input: { dir: string; url: string; branch: string; sha: string }): Promise<void> {
    this.db
      .prepare('INSERT INTO sandbox_branches (branch, sha) VALUES (?, ?) ON CONFLICT(branch) DO UPDATE SET sha = excluded.sha')
      .run(input.branch, input.sha);
    this.db.prepare("UPDATE sandbox_pull_requests SET head_sha = ? WHERE head_branch = ? AND state = 'open'").run(input.sha, input.branch);
    this.record('pushBranch', `branch ${input.branch}`, { url: input.url, branch: input.branch, sha: input.sha });
  }

  async findOpenPullRequest(headBranch: string, baseBranch: string): Promise<PullRequest | null> {
    const r = this.db
      .prepare("SELECT * FROM sandbox_pull_requests WHERE head_branch = ? AND base_branch = ? AND state = 'open' ORDER BY number DESC LIMIT 1")
      .get(headBranch, baseBranch) as RawPr | undefined;
    return r ? this.toPr(r) : null;
  }

  async getPullRequest(prNumber: number): Promise<PullRequest> {
    return this.toPr(this.raw(prNumber));
  }

  async openPullRequest(input: { headBranch: string; baseBranch: string; title: string; body: string }): Promise<PullRequest> {
    const branch = this.db.prepare('SELECT sha FROM sandbox_branches WHERE branch = ?').get(input.headBranch) as { sha: string } | undefined;
    if (!branch) throw new Error(`Sandbox code host: the branch "${input.headBranch}" was never pushed.`);
    if (await this.findOpenPullRequest(input.headBranch, input.baseBranch)) throw new Error(`Sandbox code host: a pull request for "${input.headBranch}" is already open.`);
    const row = this.db
      .prepare("INSERT INTO sandbox_pull_requests (head_branch, base_branch, head_sha, title, body, state) VALUES (?, ?, ?, ?, ?, 'open') RETURNING number")
      .get(input.headBranch, input.baseBranch, branch.sha, input.title, input.body) as { number: number };
    const n = Number(row.number);
    this.record('openPullRequest', `pr #${n}`, input);
    return this.toPr(this.raw(n));
  }

  async editPullRequest(prNumber: number, input: { title: string; body: string }): Promise<void> {
    this.raw(prNumber);
    this.db.prepare('UPDATE sandbox_pull_requests SET title = ?, body = ? WHERE number = ?').run(input.title, input.body, prNumber);
    this.record('editPullRequest', `pr #${prNumber}`, input);
  }

  async mergePullRequest(prNumber: number, input: { subject: string; body: string; expectedHeadSha: string }): Promise<{ mergeSha: string }> {
    const pr = this.raw(prNumber);
    if (pr.state !== 'open') throw new Error(`Sandbox code host: pull request #${prNumber} is ${pr.state}, not open.`);
    if (pr.head_sha !== input.expectedHeadSha) throw new Error(`Sandbox code host: the head of pull request #${prNumber} was modified (expected ${input.expectedHeadSha.slice(0, 12)}).`);
    const mergeSha = createHash('sha1').update(`sandbox-merge\n${prNumber}\n${pr.head_sha}\n${input.subject}\n${input.body}`).digest('hex');
    this.db.prepare("UPDATE sandbox_pull_requests SET state = 'merged', merge_sha = ? WHERE number = ?").run(mergeSha, prNumber);
    this.record('mergePullRequest', `pr #${prNumber}`, { method: 'squash', ...input, mergeSha });
    return { mergeSha };
  }

  async closePullRequest(prNumber: number, comment: string): Promise<void> {
    const pr = this.raw(prNumber);
    if (pr.state !== 'open') throw new Error(`Sandbox code host: pull request #${prNumber} is ${pr.state}, not open.`);
    this.db.prepare("UPDATE sandbox_pull_requests SET state = 'closed' WHERE number = ?").run(prNumber);
    this.record('closePullRequest', `pr #${prNumber}`, { comment });
  }

  async getIssue(repo: string, issueNumber: number): Promise<IssueSnapshot> {
    const r = this.db.prepare('SELECT body, updated_at FROM sandbox_issues WHERE repo = ? AND number = ?').get(repo, issueNumber) as { body: string; updated_at: string } | undefined;
    // An issue the sandbox never wrote reads as empty (nothing is stored by a read).
    return r ? { body: r.body, updatedAt: r.updated_at } : { body: '', updatedAt: NEVER_EDITED };
  }

  async editIssueBody(repo: string, issueNumber: number, body: string): Promise<void> {
    this.seedIssue(repo, issueNumber, body);
    this.record('editIssueBody', `issue ${repo}#${issueNumber}`, { body });
  }

  /**
   * Simulation and test helper, not a code-host operation: sets a sandbox
   * issue's body as another person's edit would, without recording a write.
   */
  seedIssue(repo: string, issueNumber: number, body: string): void {
    this.db
      .prepare('INSERT INTO sandbox_issues (repo, number, body, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(repo, number) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at')
      .run(repo, issueNumber, body, this.stamp());
  }

  /**
   * `reset`: one ticket's simulated records. Its PRs are the ones whose head branch it owns
   * (`ownsBranch`) plus `prNumbers`; its branches are the pushed ones it owns plus the PRs'
   * heads; its writes are those whose target names one of them. Issue edits are not included:
   * the tracking issue is shared by every ticket.
   */
  recordsFor(ownsBranch: (branch: string) => boolean, prNumbers: readonly number[] = []): SandboxTicketRecords {
    const prs = (this.db.prepare('SELECT number, head_branch FROM sandbox_pull_requests ORDER BY number').all() as Array<{ number: number; head_branch: string }>)
      .filter((r) => ownsBranch(r.head_branch) || prNumbers.includes(Number(r.number)));
    const pushed = (this.db.prepare('SELECT branch FROM sandbox_branches ORDER BY branch').all() as Array<{ branch: string }>).map((r) => r.branch);
    const branches = [...new Set([...pushed.filter(ownsBranch), ...prs.map((r) => r.head_branch)])].sort();
    const targets = new Set([...branches.map((b) => `branch ${b}`), ...prs.map((r) => `pr #${r.number}`)]);
    return {
      prs: prs.map((r) => Number(r.number)),
      branches,
      writeIds: this.list()
        .filter((w) => targets.has(w.target))
        .map((w) => w.id),
    };
  }

  /** `reset`: deletes the records `recordsFor` returned, so a re-run neither finds nor reuses them. */
  forget(records: SandboxTicketRecords): void {
    for (const n of records.prs) this.db.prepare('DELETE FROM sandbox_pull_requests WHERE number = ?').run(n);
    for (const b of records.branches) this.db.prepare('DELETE FROM sandbox_branches WHERE branch = ?').run(b);
    for (const id of records.writeIds) this.db.prepare('DELETE FROM sandbox_code_host_writes WHERE id = ?').run(id);
  }

  /** Every recorded write, oldest first. */
  list(): SandboxCodeHostWrite[] {
    const rows = this.db.prepare('SELECT * FROM sandbox_code_host_writes ORDER BY id').all() as Array<{ id: number; operation: string; target: string; payload: string; recorded_at: string }>;
    return rows.map((r) => ({ id: Number(r.id), operation: r.operation, target: r.target, payload: JSON.parse(r.payload), recordedAt: r.recorded_at }));
  }

  /** A strictly increasing time stamp, so a re-read after an edit always sees a new updatedAt. */
  private stamp(): string {
    const last = this.db.prepare('SELECT MAX(updated_at) AS t FROM sandbox_issues').get() as { t: string | null };
    const now = this.now().getTime();
    const prev = last.t ? Date.parse(last.t) : 0;
    return new Date(Math.max(now, prev + 1)).toISOString();
  }

  private raw(prNumber: number): RawPr {
    const r = this.db.prepare('SELECT * FROM sandbox_pull_requests WHERE number = ?').get(prNumber) as RawPr | undefined;
    if (!r) throw new Error(`Sandbox code host: no pull request #${prNumber}.`);
    return r;
  }

  private toPr(r: RawPr): PullRequest {
    return {
      number: Number(r.number),
      url: `sandbox://${this.repo}/pull/${r.number}`,
      headBranch: r.head_branch,
      baseBranch: r.base_branch,
      headSha: r.head_sha,
      title: r.title,
      body: r.body,
      state: r.state,
      mergeSha: r.merge_sha,
    };
  }

  private record(operation: string, target: string, payload: Record<string, unknown>): void {
    this.db
      .prepare('INSERT INTO sandbox_code_host_writes (operation, target, payload, recorded_at) VALUES (?, ?, ?, ?)')
      .run(operation, target, JSON.stringify(payload), this.now().toISOString());
    // Titles and bodies carry ticket text: stored, not logged.
    this.logger.info('sandbox.code-host-write', { operation, target, ...(operation === 'pushBranch' ? { sha: payload.sha } : {}), ...(operation === 'mergePullRequest' ? { mergeSha: payload.mergeSha } : {}) });
  }
}
