import { existsSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../../logging/logger.js';
import { excerpt } from '../../logging/redact.js';
import type { ProcessResult, ProcessRunner } from '../../core/process.js';
import { isSafeBranchName } from '../../core/codeHostText.js';
import { isInside } from '../../core/pathUtil.js';
import { MINUTE_MS } from '../../core/time.js';
import type { CloneTrust } from '../../storage/ticketStore.js';
import { HALF_MADE_STDERR, NO_PUSH_URL, safeGit } from './agentClone.js';

/** Longest slug taken from a ticket title. */
export const MAX_SLUG_CHARS = 40;

/**
 * A branch-safe slug of a ticket title: ASCII letters and digits only
 * (accents dropped), lowercase, words joined by `separator` ("-" or "_"), at
 * most `max` characters. Never empty.
 */
export function slugify(title: string, max = MAX_SLUG_CHARS, separator: '-' | '_' = '-'): string {
  const ascii = title.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const slug = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator)
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, max)
    .replace(/[-_]+$/g, '');
  return slug || 'ticket';
}

/** Characters a configured `branchPattern` may use, besides the `{id}` and `{slug}` placeholders. */
export const BRANCH_PATTERN = /^(?!\/)(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9/_.{}-]+$/;

/** The ticket branch: `pattern` with `{id}` and `{slug}` filled in. Throws when the result is not a safe branch name. */
export function branchName(pattern: string, id: string | number, title: string, separator: '-' | '_' = '-'): string {
  const name = pattern.replace(/\{id\}/g, String(id)).replace(/\{slug\}/g, slugify(title, MAX_SLUG_CHARS, separator));
  if (!isSafeBranchName(name)) {
    throw new Error(`"${name}" (from codeHost.git.branchPattern) is not a safe branch name.`);
  }
  return name;
}

/** What `isolation` compares: the state the model must not change outside its worktree (the clone's refs, checkout and whole local config). */
export type WorkSnapshot = CloneTrust;

export interface VerifyResult {
  head: string;
  /** The run reached outside its worktree (refs, the clone, its config, the branch): the ticket is blocked at once. */
  isolation: string[];
  /** The run did not leave usable work (no new commits, uncommitted changes): retried like any failure. */
  work: string[];
  /** The clone's state after the run. */
  current: WorkSnapshot;
}

/** What `mergeBase` did: merged (a new merge commit), nothing to merge, a conflict (aborted), refused (uncommitted changes), or failed otherwise (aborted). */
export type BaseMergeResult =
  | { status: 'merged'; head: string; previous: string }
  | { status: 'up-to-date'; head: string }
  | { status: 'conflict'; paths: string[] }
  | { status: 'dirty'; files: string[] }
  /** Any other refusal (untracked files in the way, a lock, a path too long): aborted, HEAD unchanged; a retry would fail the same way. */
  | { status: 'failed'; error: string };

export interface WorktreeOptions {
  /** The agent's own clone (`workspace/<owner-hash>/clone`). */
  cloneDir: string;
  /** Where ticket worktrees live (`workspace/<owner-hash>/worktrees`). Must not lie inside the clone. */
  worktreesDir: string;
  /** The agent's workspace; both directories lie inside it. */
  workspaceRoot: string;
  remote: string;
  /** The base and protected branches: never deleted from the clone, whatever a ticket records. */
  protectedBranches?: readonly string[];
}

/** Refs whose creation is an isolation problem, not just logged. */
const REWRITING_REFS = /^refs\/(replace|notes|original)\//;

/** Longest diff put into a review prompt; the model reads the files for the rest. */
export const MAX_DIFF_CHARS = 60_000;

const GIT_TIMEOUT_MS = 2 * MINUTE_MS;
const WORKTREE_ADD_TIMEOUT_MS = 10 * MINUTE_MS;
/** `RETRY base`'s merge: a large base update checks out many files. */
const MERGE_TIMEOUT_MS = 10 * MINUTE_MS;

/**
 * One git worktree per ticket, made from the agent's own clone (never the
 * owner's checkout): `<worktreesDir>/<ticket-id>` on the ticket branch.
 * Idempotent: an existing worktree on the branch is reused; a broken one is
 * removed and created again, only inside `worktreesDir`. The branch and its
 * commits live in the clone, so recreating a worktree loses no commit.
 *
 * Every git call here runs with `safeGit` flags (no hooks, no fsmonitor): a
 * model with a shell could have written hooks or config into the shared `.git`.
 */
/** A removal refused by its own safety checks (a path outside the worktrees directory, an unsafe or protected branch): a retry cannot fix it. */
export class WorktreeRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeRefusal';
  }
}

export class TicketWorktrees {
  private readonly safe: string[];

  constructor(
    private readonly run: ProcessRunner,
    private readonly opts: WorktreeOptions,
    private readonly logger: Pick<Logger, 'info' | 'warn'>,
  ) {
    if (!isInside(opts.worktreesDir, opts.workspaceRoot) || path.resolve(opts.worktreesDir) === path.resolve(opts.workspaceRoot)) {
      throw new Error(`The worktrees directory "${opts.worktreesDir}" must lie inside the workspace "${opts.workspaceRoot}".`);
    }
    if (isInside(opts.worktreesDir, opts.cloneDir) || isInside(opts.cloneDir, opts.worktreesDir)) {
      throw new Error(`The worktrees directory "${opts.worktreesDir}" must not overlap the clone "${opts.cloneDir}".`);
    }
    this.safe = safeGit(opts.workspaceRoot);
  }

  /** The worktree directory of a ticket. */
  dirFor(ticketId: string): string {
    const safe = ticketId.replace(/[^0-9A-Za-z_-]/g, '_');
    return path.join(this.opts.worktreesDir, safe);
  }

  /**
   * The ticket's worktree on `branch`, created from `baseCommit` when the
   * branch does not exist yet. Returns its directory.
   */
  async ensure(ticketId: string, branch: string, baseCommit: string): Promise<string> {
    const dir = this.dirFor(ticketId);
    const clone = this.opts.cloneDir;
    if (existsSync(dir)) {
      if (await this.isTicketWorktree(dir, branch)) {
        this.logger.info('worktree.reused', { ticketId, branch });
        return dir;
      }
      // Safe to delete: dirFor() keeps it inside worktreesDir, which the constructor checked.
      if (!isInside(dir, this.opts.worktreesDir)) throw new WorktreeRefusal(`Refusing to remove "${dir}": it is outside the worktrees directory.`);
      this.logger.warn('worktree.recreated', { ticketId, branch });
      const res = await this.probe(['-C', clone, 'worktree', 'remove', '--force', dir]);
      // Not fatal: the folder is removed below and `worktree prune` drops the registration.
      if (res.code !== 0) this.logger.warn('worktree.remove-git-failed', { ticketId, code: res.code, stderr: excerpt(res.stderr, 300) });
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await this.git(['-C', clone, 'worktree', 'prune']);
    const exists = (await this.probe(['-C', clone, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
    const args = exists
      ? ['-C', clone, 'worktree', 'add', dir, branch]
      : ['-C', clone, 'worktree', 'add', '--no-track', '-b', branch, dir, baseCommit];
    await this.git(args, WORKTREE_ADD_TIMEOUT_MS);
    this.logger.info('worktree.created', { ticketId, branch, existingBranch: exists });
    return dir;
  }

  /** True when the clone has the branch (false too when the clone itself is missing). */
  async branchExists(branch: string): Promise<boolean> {
    if (!existsSync(path.join(this.opts.cloneDir, '.git'))) return false;
    const res = await this.probe(['-C', this.opts.cloneDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (res.code === 0) return true;
    // Only exit 1 means "no such ref"; anything else is an error, never a lost branch.
    if (res.code === 1) return false;
    throw new Error(`git rev-parse failed (exit ${res.code}): ${excerpt(res.stderr)}`);
  }

  /** The commit the clone's branch points at; null when there is no such branch, the clone is missing or unreadable. */
  async branchHead(branch: string): Promise<string | null> {
    if (!existsSync(path.join(this.opts.cloneDir, '.git'))) return null;
    const res = await this.probe(['-C', this.opts.cloneDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
    return res.code === 0 ? res.stdout.trim() || null : null;
  }

  /**
   * True only when the clone is missing (no `.git`) or half-made by the rule
   * AgentClone uses to delete and re-clone it (`HALF_MADE_STDERR` from
   * `remote get-url`, and no `.git` of this folder found by `rev-parse`).
   * Any other state, broken or not, is false.
   */
  async cloneMissingOrHalfMade(): Promise<boolean> {
    const dir = this.opts.cloneDir;
    if (!existsSync(path.join(dir, '.git'))) return true;
    const url = await this.probe(['-C', dir, 'remote', 'get-url', this.opts.remote]);
    if (url.code === 0 || !HALF_MADE_STDERR.test(url.stderr)) return false;
    const gitDir = await this.probe(['-C', dir, 'rev-parse', '--git-dir']);
    return !(gitDir.code === 0 && real(path.resolve(dir, gitDir.stdout.trim())) === real(path.join(dir, '.git')));
  }

  /**
   * Removes the files a run left untracked and not ignored (`git clean -fd`,
   * no `-x`: ignored build output stays), so tests and the review see exactly
   * the commits. Returns their names.
   */
  async removeUntracked(dir: string): Promise<string[]> {
    const status = await this.git(['-C', dir, 'status', '--porcelain', '--untracked-files=all']);
    const files = status.stdout
      .split(/\r?\n/)
      .filter((l) => l.startsWith('?? '))
      .map((l) => l.slice(3));
    if (files.length) await this.git(['-C', dir, 'clean', '-fd', '--quiet']);
    return files;
  }

  /** HEAD of a worktree. */
  async head(dir: string): Promise<string> {
    return (await this.git(['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
  }

  /** Commits on the branch since `baseCommit` (merge commits left out), newest first, as "<sha> <subject>". */
  async log(dir: string, baseCommit: string, max = 50): Promise<string[]> {
    // --no-merges: a `RETRY base` merge commit is the orchestrator's, not the ticket's work (PR text, Gate 2, prompts).
    const out = await this.git(['-C', dir, 'log', '--no-decorate', '--no-merges', '--format=%h %s', `-${max}`, `${baseCommit}..HEAD`]);
    return out.stdout.split(/\r?\n/).filter(Boolean);
  }

  /** M4: the branch's commits since `baseCommit` (merge commits left out), oldest first, with subject and body (the squash commit's body). */
  async messages(dir: string, baseCommit: string, max = 200): Promise<Array<{ subject: string; body: string }>> {
    // Record and field separators: a subject or body cannot hold them.
    // --no-merges: a `RETRY base` merge commit stays out of the PR body and the squash body.
    const out = await this.git(['-C', dir, 'log', '--no-decorate', '--no-merges', '--reverse', '--format=%x1e%s%x1f%b', `-${max}`, `${baseCommit}..HEAD`]);
    return out.stdout
      .split('\x1e')
      .filter((r) => r.trim())
      .map((r) => {
        const [subject, body] = r.split('\x1f');
        return { subject: (subject ?? '').trim(), body: (body ?? '').trim() };
      });
  }

  /**
   * M4: whether `ancestor` is in the history of `descendant` (a push of
   * `descendant` over `ancestor` fast-forwards). A commit the clone does not
   * have (it went with a re-created clone) is not an ancestor.
   */
  async isAncestor(dir: string, ancestor: string, descendant: string): Promise<boolean> {
    if ((await this.probe(['-C', dir, 'cat-file', '-e', `${ancestor}^{commit}`])).code !== 0) return false;
    const res = await this.probe(['-C', dir, 'merge-base', '--is-ancestor', ancestor, descendant]);
    if (res.code === 0 || res.code === 1) return res.code === 0;
    throw new Error(`git merge-base --is-ancestor failed (exit ${res.code}): ${excerpt(res.stderr, 300)}`);
  }

  /**
   * M4, at RESOLVED (open item 26): removes the ticket's worktree and then
   * its local branch from the clone. Only inside `worktreesDir`. The caller
   * drops the branch from the clone's trusted state first, so the deletion is
   * never taken for an isolation problem.
   */
  async remove(ticketId: string, branch: string): Promise<void> {
    const dir = this.dirFor(ticketId);
    const clone = this.opts.cloneDir;
    if (!isInside(dir, this.opts.worktreesDir)) throw new WorktreeRefusal(`Refusing to remove "${dir}": it is outside the worktrees directory.`);
    // The recorded branch is state the agent reads back: checked again before anything is removed.
    if (!isSafeBranchName(branch) || this.opts.protectedBranches?.includes(branch)) {
      throw new WorktreeRefusal(`Refusing to delete the branch "${branch}": not a safe ticket branch name, or the base or a protected branch.`);
    }
    if (existsSync(dir)) {
      const res = await this.probe(['-C', clone, 'worktree', 'remove', '--force', dir]);
      // Not fatal: the folder is removed below and `worktree prune` drops the registration.
      if (res.code !== 0) this.logger.warn('worktree.remove-git-failed', { ticketId, code: res.code, stderr: excerpt(res.stderr, 300) });
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await this.git(['-C', clone, 'worktree', 'prune']);
    const exists = (await this.probe(['-C', clone, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
    if (exists) await this.git(['-C', clone, 'branch', '-D', branch]);
    this.logger.info('worktree.removed', { ticketId, branch, branchDeleted: exists });
  }

  /** `git diff <base>...HEAD`, its stat, and whether the diff was cut at `MAX_DIFF_CHARS`. */
  async diff(dir: string, baseCommit: string): Promise<{ stat: string; diff: string; truncated: boolean }> {
    const range = `${baseCommit}...HEAD`;
    // --no-ext-diff / --no-textconv: no diff driver from the config runs.
    const stat = (await this.git(['-C', dir, 'diff', '--no-ext-diff', '--no-textconv', '--stat', range])).stdout.trim();
    const full = (await this.git(['-C', dir, 'diff', '--no-ext-diff', '--no-textconv', range])).stdout;
    return { stat, diff: full.slice(0, MAX_DIFF_CHARS), truncated: full.length > MAX_DIFF_CHARS };
  }

  /**
   * `git diff --numstat -z --no-renames <base>...HEAD`, raw, for the ticket
   * metrics: NUL-separated records, so no path is quoted; no renames, so each
   * record names one path.
   */
  async numstat(dir: string, baseCommit: string): Promise<string> {
    return (await this.git(['-C', dir, 'diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', '--no-renames', `${baseCommit}...HEAD`])).stdout;
  }

  /** The state a shell run must not change outside its worktree. */
  async snapshot(): Promise<WorkSnapshot> {
    const clone = this.opts.cloneDir;
    const refs: Record<string, string> = {};
    for (const line of (await this.git(['-C', clone, 'for-each-ref', '--format=%(refname) %(objectname)'])).stdout.split(/\r?\n/)) {
      const [ref, sha] = line.trim().split(' ');
      if (ref && sha) refs[ref] = sha;
    }
    const cloneHead = (await this.git(['-C', clone, 'rev-parse', 'HEAD'])).stdout.trim();
    const cfg = await this.probe(['-C', clone, 'config', '--local', '--list']);
    if (cfg.code !== 0) throw new Error(`git config --local --list failed (exit ${cfg.code}): ${excerpt(cfg.stderr)}`);
    const config = cfg.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .sort();
    return { refs, cloneHead, config };
  }

  /**
   * Compares the clone with `trusted`: every ref except the ticket's own
   * branch unchanged (new refs are only logged), the clone's checkout at the
   * same commit and clean, its whole local config unchanged, and the push URL
   * still blocked. Returns the current state and the problems found (keys
   * only, never config values: a URL may carry a token).
   */
  async isolation(trusted: WorkSnapshot, ownBranch: string | null): Promise<{ current: WorkSnapshot; problems: string[] }> {
    const problems: string[] = [];
    const current = await this.snapshot();
    const own = ownBranch ? `refs/heads/${ownBranch}` : null;
    for (const [name, sha] of Object.entries(trusted.refs)) {
      if (name === own) continue;
      if (!(name in current.refs)) problems.push(`ref ${name} was deleted`);
      else if (current.refs[name] !== sha) problems.push(`ref ${name} was moved`);
    }
    const added = Object.keys(current.refs).filter((r) => !(r in trusted.refs) && r !== own);
    // Replace objects, notes and filter-branch backups change what git shows or keeps: never just logged.
    for (const r of added.filter((x) => REWRITING_REFS.test(x))) problems.push(`ref ${r} was created`);
    if (added.length) this.logger.warn('worktree.new-refs', { refs: added.slice(0, 20) });
    if (current.cloneHead !== trusted.cloneHead) problems.push("the agent's clone was checked out at another commit");
    const cloneStatus = await this.git(['-C', this.opts.cloneDir, 'status', '--porcelain']);
    if (cloneStatus.stdout.trim()) problems.push("files in the agent's clone checkout were changed");
    const changed = configKeysChanged(trusted.config, current.config);
    if (changed.length) problems.push(`the clone's local git config changed (${changed.slice(0, 10).join(', ')})`);
    if (!current.config.some((l) => l.toLowerCase() === `remote.${this.opts.remote.toLowerCase()}.pushurl=${NO_PUSH_URL}`)) {
      problems.push('the push block (push URL) of the clone is gone');
    }
    return { current, problems };
  }

  /**
   * Checks a worktree after a shell run (implement or fix). Isolation: HEAD is
   * still the ticket branch and `isolation(trusted)` finds nothing. Work: the
   * branch still contains `baseCommit`, HEAD moved past `mustMoveFrom` (not
   * checked when null), no
   * change to a tracked file was left uncommitted (untracked files are
   * removed by the caller, see `removeUntracked`). `current` is the clone's state after the run: the next trusted
   * state when isolation is empty.
   */
  async verify(dir: string, branch: string, baseCommit: string, trusted: WorkSnapshot, mustMoveFrom: string | null): Promise<VerifyResult> {
    const work: string[] = [];
    const ref = await this.probe(['-C', dir, 'symbolic-ref', '-q', 'HEAD']);
    const { current, problems: isolation } = await this.isolation(trusted, branch);
    if (ref.code !== 0 || ref.stdout.trim() !== `refs/heads/${branch}`) {
      isolation.unshift(`HEAD is no longer on the ticket branch ${branch} (${ref.code === 0 ? ref.stdout.trim() : 'detached'})`);
    }
    const head = await this.head(dir);
    const ancestor = await this.probe(['-C', dir, 'merge-base', '--is-ancestor', baseCommit, 'HEAD']);
    if (ancestor.code !== 0) work.push(`the branch no longer contains its base commit ${baseCommit.slice(0, 12)}`);
    if (mustMoveFrom !== null && head === mustMoveFrom) work.push('no new commit on the ticket branch');
    const dirty = (await this.git(['-C', dir, 'status', '--porcelain', '--untracked-files=no'])).stdout.trim();
    if (dirty) work.push(`uncommitted changes to tracked files: ${excerpt(dirty, 200)}`);
    return { head, isolation, work, current };
  }

  /**
   * `RETRY base`: merges `base` (a commit of the synced base branch) into the
   * ticket branch checked out in `dir`, as the orchestrator, never a model:
   * `git merge --no-ff --no-edit` with hooks and fsmonitor off (`safeGit`),
   * no signing prompt, and `committer` as author and committer. Never a rebase
   * or a reset: the old HEAD stays the merge commit's first parent, so a push
   * of the result fast-forwards whatever was pushed before. A merge state left
   * by an earlier attempt (killed mid-merge) is aborted first. A conflict, or
   * any other failure, is aborted (`git merge --abort`), leaving the branch
   * and the worktree as they were: conflicts return their paths, other
   * refusals the error, and a timeout or kill throws after the abort.
   * Uncommitted changes to tracked files refuse the merge before it starts.
   */
  async mergeBase(dir: string, branch: string, base: string, message: string, committer: { name: string; email: string }): Promise<BaseMergeResult> {
    const ref = await this.probe(['-C', dir, 'symbolic-ref', '-q', 'HEAD']);
    if (ref.code !== 0 || ref.stdout.trim() !== `refs/heads/${branch}`) {
      throw new Error(`the worktree ${dir} is not on the ticket branch ${branch} (${ref.code === 0 ? ref.stdout.trim() : 'detached'})`);
    }
    if (await this.inMerge(dir)) {
      await this.git(['-C', dir, 'merge', '--abort']);
      this.logger.warn('base.merge-aborted-leftover', { dir });
    }
    // Not trimmed before splitting: each porcelain line starts with its two status columns (" M file").
    const dirty = (await this.git(['-C', dir, 'status', '--porcelain', '--untracked-files=no'])).stdout.split(/\r?\n/).filter((l) => l.trim());
    if (dirty.length) return { status: 'dirty', files: dirty.map((l) => l.slice(3)) };
    const before = await this.head(dir);
    const identity = ['-c', `user.name=${committer.name}`, '-c', `user.email=${committer.email}`];
    let res: ProcessResult;
    try {
      res = await this.probe(['-C', dir, ...identity, 'merge', '--no-ff', '--no-edit', '--no-verify', '--no-gpg-sign', '-m', message, base], MERGE_TIMEOUT_MS);
    } catch (err) {
      // Timed out or killed: never leave the worktree mid-merge (best effort; the next attempt aborts a leftover too).
      await this.abortMerge(dir);
      throw err;
    }
    if (res.code === 0) {
      const head = await this.head(dir);
      return head === before ? { status: 'up-to-date', head } : { status: 'merged', head, previous: before };
    }
    const unmerged = (await this.git(['-C', dir, 'diff', '--name-only', '-z', '--diff-filter=U'])).stdout.split('\0').filter(Boolean);
    if (await this.inMerge(dir)) await this.git(['-C', dir, 'merge', '--abort']);
    const after = await this.head(dir);
    if (after !== before) throw new Error(`the merge of ${base.slice(0, 12)} failed and HEAD moved from ${before.slice(0, 12)} to ${after.slice(0, 12)}`);
    if (unmerged.length) return { status: 'conflict', paths: unmerged };
    return { status: 'failed', error: `git merge failed (exit ${res.code}): ${excerpt(res.stderr || res.stdout)}` };
  }

  /** True while the worktree has a merge in progress (MERGE_HEAD). */
  private async inMerge(dir: string): Promise<boolean> {
    return (await this.probe(['-C', dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  }

  /** Aborts a merge in progress, if any; a failure is logged, never thrown (the caller is already failing). */
  private async abortMerge(dir: string): Promise<void> {
    try {
      if (await this.inMerge(dir)) {
        await this.git(['-C', dir, 'merge', '--abort']);
        this.logger.warn('base.merge-aborted', { dir });
      }
    } catch (err) {
      this.logger.warn('base.merge-abort-failed', { dir, error: excerpt(err instanceof Error ? err.message : String(err)) });
    }
  }

  /** True when `dir` is a worktree of the agent's clone with HEAD on `branch`. */
  private async isTicketWorktree(dir: string, branch: string): Promise<boolean> {
    const top = await this.probe(['-C', dir, 'rev-parse', '--show-toplevel', '--git-common-dir']);
    if (top.code !== 0) return false;
    const [toplevel, commonDir] = top.stdout.split(/\r?\n/).map((l) => l.trim());
    if (!toplevel || !commonDir) return false;
    // git looks upwards for a repository: only this folder, as a worktree of the agent's clone, counts.
    if (real(toplevel) !== real(dir) || real(path.resolve(dir, commonDir)) !== real(path.join(this.opts.cloneDir, '.git'))) return false;
    const ref = await this.probe(['-C', dir, 'symbolic-ref', '-q', 'HEAD']);
    return ref.code === 0 && ref.stdout.trim() === `refs/heads/${branch}`;
  }

  private async probe(args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<ProcessResult> {
    const res = await this.run('git', [...this.safe, ...args], { timeoutMs });
    if (res.timedOut || res.aborted) throw new Error(`git ${gitStep(args)} ${res.aborted ? 'was aborted' : 'timed out'}.`);
    return res;
  }

  private async git(args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<ProcessResult> {
    const res = await this.run('git', [...this.safe, ...args], { timeoutMs });
    if (res.code !== 0 || res.timedOut || res.aborted) {
      const how = res.aborted ? 'aborted' : res.timedOut ? 'timed out' : `exit ${res.code}`;
      throw new Error(`git ${gitStep(args)} failed (${how}): ${excerpt(res.stderr)}`);
    }
    return res;
  }
}

function real(p: string): string {
  let r: string;
  try {
    r = realpathSync.native(p);
  } catch {
    r = path.resolve(p);
  }
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function gitStep(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-C' || args[i] === '-c') i++;
    else return args[i]!;
  }
  return 'git';
}

/** Config keys whose lines differ between two sorted `config --local --list` outputs. */
export function configKeysChanged(before: readonly string[], after: readonly string[]): string[] {
  const a = new Set(before);
  const b = new Set(after);
  const keys = new Set<string>();
  for (const l of before) if (!b.has(l)) keys.add(l.split('=')[0]!);
  for (const l of after) if (!a.has(l)) keys.add(l.split('=')[0]!);
  return [...keys].sort();
}
