import { type Dirent, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../../logging/logger.js';
import { excerpt } from '../../logging/redact.js';
import type { ProcessResult, ProcessRunner } from '../../core/process.js';
import { isInside } from '../../core/pathUtil.js';
import { MINUTE_MS } from '../../core/time.js';

/** Timeouts per git step. A checkout or clean of a large tree on a slow disk takes minutes. */
export const GIT_TIMEOUTS_MS = {
  clone: 30 * MINUTE_MS,
  fetch: 10 * MINUTE_MS,
  checkout: 10 * MINUTE_MS,
  clean: 10 * MINUTE_MS,
  default: 2 * MINUTE_MS,
} as const;

/**
 * Background housekeeping off in the agent's clone (`-c` on fetch and
 * checkout): a detached `git gc --auto` or `git maintenance run --auto` could
 * still hold `packed-refs.lock` or another lock when the next sync sweeps
 * stale locks, and the sweep would delete a live lock.
 */
export const NO_BACKGROUND_GC = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'] as const;

/**
 * The push URL of the agent's clone: a scheme git has no transport for, so a
 * a plain `git push <remote>` fails before it reaches the network (layer 2 of
 * the push block). It stops accidental and plain pushes only: a push to an
 * explicit URL never reads it (design: Shell runs; M4 pushes that way too).
 */
export const NO_PUSH_URL = 'no-push://disabled';

/**
 * `-c core.hooksPath=<dir that does not exist>` for every git the
 * orchestrator runs in the clone or a worktree: a model with a shell could
 * write hooks into the shared `.git/hooks`, and they must never run in the
 * orchestrator's own git calls (post-checkout, reference-transaction, ...).
 */
export function noHooks(workspaceRoot: string): string[] {
  return ['-c', `core.hooksPath=${path.join(workspaceRoot, '.no-hooks')}`];
}

/**
 * Flags for every git the orchestrator runs in the clone or a worktree: no
 * hooks (`noHooks`) and no fsmonitor program, both of which a model with a
 * shell could have configured. The runner also sets GIT_CONFIG_NOSYSTEM=1
 * (see the orchestrator). Other config that runs programs (aliases, diff
 * drivers, filters) is caught by comparing the clone's whole local config
 * with its trusted state before every shell run and every sync.
 */
export function safeGit(workspaceRoot: string): string[] {
  return ['-c', 'core.fsmonitor=false', ...noHooks(workspaceRoot)];
}

/**
 * What git prints when the folder's `.git` is not a usable repository: the
 * only answers that let `ensure` delete a clone as half-made. Anything else
 * (dubious ownership / safe.directory, permissions, locks, other exit-128
 * errors) is an error, never a deletion.
 */
export const HALF_MADE_STDERR = /not a git repository|invalid gitfile|bad config (line|file)|unable to (read|resolve) HEAD|HEAD (is )?(missing|invalid)|missing HEAD/i;

export interface AgentCloneOptions {
  /** The agent's own clone: `workspace/<owner-hash>/clone`. Never the owner's checkout. */
  dir: string;
  /** URL of the code-host repo (`codeHost.clone.url`). */
  url: string;
  /** Remote name inside the agent's clone (`codeHost.git.remote`); the only remote it has. */
  remote: string;
  baseBranch: string;
  /** Optional existing clone to borrow objects from. Only read, never written. */
  reference?: string;
  /**
   * The agent's workspace (`workspace/<owner-hash>`). `dir` must lie inside it;
   * a half-made clone is deleted and cloned again only there.
   */
  workspaceRoot: string;
  cloneTimeoutMs?: number;
  fetchTimeoutMs?: number;
  /**
   * Called right after a clone was created (never cloned before, removed by
   * hand, or re-cloned because it was half-made): the orchestrator starts a
   * new trusted baseline (`clone_trust`), since every old ref is gone.
   */
  onCreated?: () => void;
}

/**
 * The agent's own clone of the project repo. It is created once with a single
 * remote (`--origin <remote>`), so a protected remote such as a downstream
 * mirror does not even exist in it. Before each analysis it fetches the base
 * branch and checks it out detached, discarding anything left in the tree.
 *
 * With `reference`, objects are borrowed from an existing clone to save
 * bandwidth (`--reference-if-able ... --dissociate`): git only reads the
 * reference, and `--dissociate` copies what it borrowed, so the agent's clone
 * does not depend on it afterwards. The owner's clone is never written:
 * no `git worktree add`, no checkout, no fetch into it.
 */
export class AgentClone {
  constructor(
    private readonly run: ProcessRunner,
    private readonly opts: AgentCloneOptions,
    private readonly logger: Pick<Logger, 'info' | 'warn'>,
  ) {
    if (opts.reference && (isInside(opts.dir, opts.reference) || isInside(opts.reference, opts.dir))) {
      throw new Error(`The agent's clone "${opts.dir}" must not overlap the reference clone "${opts.reference}".`);
    }
    if (!isInside(opts.dir, opts.workspaceRoot) || path.resolve(opts.dir) === path.resolve(opts.workspaceRoot)) {
      throw new Error(`The agent's clone "${opts.dir}" must lie inside its workspace "${opts.workspaceRoot}".`);
    }
  }

  /** Clones if missing; otherwise checks the clone still points at the configured URL. */
  async ensure(): Promise<void> {
    const { dir, url, remote, reference } = this.opts;
    if (existsSync(path.join(dir, '.git'))) {
      const current = await this.readRemoteUrl();
      if (current === null) {
        this.logger.warn('clone.half-made', { dir });
        // Safe to delete: the constructor checked that dir lies inside the agent's own workspace.
        // Retries: on Windows an antivirus scan or indexer briefly holds files open.
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        return this.ensure();
      }
      if (current !== url) {
        throw new Error(`The agent's clone at "${dir}" has remote "${remote}" = "${excerpt(current)}", not the configured URL. Remove the folder to re-clone.`);
      }
      return;
    }
    // A folder without .git: refuse rather than clone over unknown content.
    if (existsSync(dir) && readdirSync(dir).length) {
      throw new Error(`"${dir}" exists and is not a git clone; remove it to let the agent clone.`);
    }
    mkdirSync(path.dirname(dir), { recursive: true });
    const args = ['clone', '--no-checkout', '--origin', remote];
    if (reference) args.push('--reference-if-able', reference, '--dissociate');
    args.push('--', url, dir);
    await this.git(args, this.opts.cloneTimeoutMs ?? GIT_TIMEOUTS_MS.clone);
    this.logger.info('clone.created', { dir, withReference: !!reference });
    this.opts.onCreated?.();
  }

  /**
   * Fetches the base branch and checks it out detached. Returns the commit
   * analyzed. Also re-applies the push block on every sync (see `blockPush`).
   */
  async syncToBase(): Promise<string> {
    await this.ensure();
    const { dir, remote, baseBranch } = this.opts;
    this.removeStaleLocks();
    await this.blockPush();
    await this.git(
      ['-C', dir, ...NO_BACKGROUND_GC, 'fetch', '--prune', remote, `+refs/heads/${baseBranch}:refs/remotes/${remote}/${baseBranch}`],
      this.opts.fetchTimeoutMs ?? GIT_TIMEOUTS_MS.fetch,
    );
    this.removeStaleLocks();
    await this.git(['-C', dir, ...NO_BACKGROUND_GC, 'checkout', '--force', '--detach', `refs/remotes/${remote}/${baseBranch}`], GIT_TIMEOUTS_MS.checkout);
    await this.git(['-C', dir, 'clean', '-fdx', '--quiet'], GIT_TIMEOUTS_MS.clean);
    const sha = (await this.git(['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
    this.logger.info('clone.synced', { base: `${remote}/${baseBranch}`, commit: sha });
    return sha;
  }

  /**
   * Blocks plain `git push` in the clone and its worktrees (not a push to an
   * explicit URL; design: Shell runs), idempotently:
   * the remote's push URL is set to `NO_PUSH_URL` (and read back), any other
   * remote is removed (the clone has exactly one), and local `url.*` rewrites
   * (`insteadOf` / `pushInsteadOf`, which could map the push URL back to a real
   * one) are dropped. Runs on every sync, so a change a model made is undone
   * before the next phase.
   */
  async blockPush(): Promise<void> {
    const { dir, remote } = this.opts;
    const remotes = (await this.git(['-C', dir, 'remote'])).stdout.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
    for (const other of remotes.filter((r) => r !== remote)) {
      await this.git(['-C', dir, 'remote', 'remove', other]);
      this.logger.warn('clone.extra-remote-removed', { remote: other });
    }
    const rewrites = await this.probe(['-C', dir, 'config', '--local', '--name-only', '--get-regexp', '^url\\.']);
    for (const key of new Set(rewrites.code === 0 ? rewrites.stdout.split(/\r?\n/).map((k) => k.trim()).filter(Boolean) : [])) {
      await this.git(['-C', dir, 'config', '--local', '--unset-all', key]);
      this.logger.warn('clone.url-rewrite-removed', { key });
    }
    await this.git(['-C', dir, 'config', '--local', '--replace-all', `remote.${remote}.pushurl`, NO_PUSH_URL]);
    const urls = (await this.git(['-C', dir, 'config', '--local', '--get-all', `remote.${remote}.pushurl`])).stdout.split(/\r?\n/).map((u) => u.trim()).filter(Boolean);
    if (urls.length !== 1 || urls[0] !== NO_PUSH_URL) {
      throw new Error(`The push block of the agent's clone did not hold: remote.${remote}.pushurl is ${JSON.stringify(urls)}.`);
    }
  }

  /**
   * The remote's URL, or null when `.git` exists but is not a usable repo (a
   * clone a crash or timeout left half-made), which is the only case that
   * lets `ensure` delete the folder. That needs `remote get-url` to fail with
   * a stderr git only prints for a broken repository (`HALF_MADE_STDERR`),
   * and `rev-parse --git-dir` not to find this folder's own `.git`. Any other
   * failure (dubious ownership, permissions, a lock, git missing from PATH, a
   * timeout, an abort) throws: none of them says the clone is broken, and
   * deleting it would cost a full re-clone. The worker treats the error as a
   * repo outage.
   */
  private async readRemoteUrl(): Promise<string | null> {
    const { dir, remote } = this.opts;
    const url = await this.probe(['-C', dir, 'remote', 'get-url', remote]);
    if (url.code === 0) return url.stdout.trim();
    if (!HALF_MADE_STDERR.test(url.stderr)) {
      if (/no such remote/i.test(url.stderr)) {
        throw new Error(`The agent's clone at "${dir}" is a git repo without remote "${remote}": ${excerpt(url.stderr)}. Remove the folder to re-clone.`);
      }
      throw new Error(`git remote failed (exit ${url.code}) in the agent's clone at "${dir}"; the clone was left as is: ${excerpt(url.stderr)}`);
    }
    const gitDir = await this.probe(['-C', dir, 'rev-parse', '--git-dir']);
    // git looks upwards for a repo: an answer that is not this folder's .git does not count.
    const norm = (p: string) => (process.platform === 'win32' ? path.resolve(dir, p).toLowerCase() : path.resolve(dir, p));
    const ownGitDir = gitDir.code === 0 && norm(gitDir.stdout.trim()) === norm('.git');
    if (ownGitDir) {
      throw new Error(`The agent's clone at "${dir}" is a git repo without remote "${remote}": ${excerpt(url.stderr)}. Remove the folder to re-clone.`);
    }
    return null;
  }

  /** Runs a git probe whose exit code is the answer. Throws only when it did not really run (not started, timed out, aborted). */
  private async probe(args: string[]): Promise<ProcessResult> {
    const res = await this.run('git', [...safeGit(this.opts.workspaceRoot), ...args], { timeoutMs: GIT_TIMEOUTS_MS.default });
    this.warnIfKillFailed(args, res);
    if (res.timedOut || res.aborted) {
      throw new Error(`git ${gitStep(args)} ${res.aborted ? 'was aborted' : 'timed out'}; the clone was left as is.${orphanNote(res)}`);
    }
    return res;
  }

  /** A git that survived its kill may still hold locks in the clone: logged so the orphan is visible. */
  private warnIfKillFailed(args: string[], res: ProcessResult): void {
    if (res.killFailed) this.logger.warn('clone.kill-failed', { step: gitStep(args) });
  }

  /**
   * A git killed mid-operation (timeout, shutdown, power loss) leaves lock
   * files (`index.lock`, `HEAD.lock`, `shallow.lock`, `packed-refs.lock`,
   * and any `.lock` under `refs/`), and every later fetch or checkout fails on them.
   * Only the agent's own clone is touched, only one worker runs git in it, and
   * no git child is running when this is called, so any lock here is stale.
   * `objects/` is skipped: it holds no locks and is by far the largest part.
   */
  private removeStaleLocks(): void {
    const gitDir = path.join(this.opts.dir, '.git');
    const walk = (dir: string): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!(dir === gitDir && e.name === 'objects')) walk(full);
        } else if (e.isFile() && e.name.endsWith('.lock')) {
          const file = path.relative(this.opts.dir, full);
          try {
            // Retries: on Windows an antivirus scan or indexer briefly holds files open.
            rmSync(full, { force: true, maxRetries: 5, retryDelay: 200 });
            this.logger.warn('clone.stale-lock-removed', { file });
          } catch (err) {
            // Not fatal here: if the lock still matters, the git step that needs it fails and says so.
            this.logger.warn('clone.stale-lock-remove-failed', { file, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
    };
    walk(gitDir);
  }

  /** Runs git; a failure becomes an error with a short, redacted stderr excerpt (a URL may carry a token). */
  private async git(args: string[], timeoutMs: number = GIT_TIMEOUTS_MS.default): Promise<ProcessResult> {
    // Every git here gets safeGit: no hooks and no fsmonitor, whatever a model wrote into the clone's config.
    const res = await this.run('git', [...safeGit(this.opts.workspaceRoot), ...args], { timeoutMs });
    this.warnIfKillFailed(args, res);
    if (res.code !== 0 || res.timedOut || res.aborted) {
      const how = res.aborted ? 'aborted' : res.timedOut ? `timed out after ${Math.round(timeoutMs / MINUTE_MS)} min` : `exit ${res.code}`;
      throw new Error(`git ${gitStep(args)} failed (${how}): ${excerpt(res.stderr)}${orphanNote(res)}`);
    }
    return res;
  }
}

/** The git subcommand in `args`, skipping `-C <dir>` and `-c <key=value>`. */
function gitStep(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-C' || args[i] === '-c') i++;
    else return args[i]!;
  }
  return 'git';
}

function orphanNote(res: ProcessResult): string {
  return res.killFailed ? ' The git process could not be killed and may still be running.' : '';
}
