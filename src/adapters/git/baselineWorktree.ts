import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../../logging/logger.js';
import { excerpt } from '../../logging/redact.js';
import type { ProcessResult, ProcessRunner } from '../../core/process.js';
import { isInside } from '../../core/pathUtil.js';
import { MINUTE_MS } from '../../core/time.js';
import { safeGit } from './agentClone.js';

const GIT_TIMEOUT_MS = 2 * MINUTE_MS;
const WORKTREE_ADD_TIMEOUT_MS = 10 * MINUTE_MS;

/**
 * The scratch worktrees' name prefix. Ticket folders only hold `[0-9A-Za-z_-]`
 * (see TicketWorktrees.dirFor), so a name starting with "~" is never a
 * ticket's. Not ".": on Windows, Jest (react-scripts) finds no test at all
 * under a folder whose name starts with a dot, so the base run wrote no results.
 */
export const BASELINE_PREFIX = '~baseline-';

/** The prefix before 2026-12-11: leftovers with it are still swept. */
const LEGACY_PREFIX = '.baseline-';

/** Local config keys that would run a program during a checkout or hide one (`git config --local --list` does not follow includes, so any include is refused too): the base worktree is refused while any is set. */
const RISKY_CONFIG = /^(filter\.|include\.|includeif\.|core\.hookspath=|core\.fsmonitor=|core\.attributesfile=)/i;

export interface BaselineWorktreeOptions {
  /** The agent's own clone. */
  cloneDir: string;
  /** The ticket worktrees directory; each scratch worktree is a fresh `~baseline-<random>` folder in it. */
  worktreesDir: string;
  /** The agent's workspace (for `safeGit`). */
  workspaceRoot: string;
}

/** The base worktree was refused (risky clone config or attributes): the caller judges by the exit code. */
export class BaselineRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BaselineRefused';
  }
}

/**
 * Issue #2: a scratch worktree of the agent's clone, detached at a base
 * commit, where a test command runs to learn which tests already fail on the
 * base. `git worktree add --detach`: no branch or other ref is created, so
 * the clone's refs (checked for isolation around the test commands) do not
 * change.
 *
 * Hardening: every git call uses `safeGit` (no hooks, no fsmonitor), a
 * global attributes file that does not exist, and the caller's runner gives
 * it an environment without credentials and with `GIT_ATTR_NOSYSTEM`. The
 * checkout is refused when the clone has `.git/info/attributes` or a local
 * config key that runs or redirects programs (`filter.*`, `include.*`, `includeIf.*`, `core.hooksPath`,
 * `core.fsmonitor`, `core.attributesFile`).
 *
 * Windows keeps files locked for a while after a test run (testhost, build
 * servers): each add uses a fresh folder, older ones are swept best effort,
 * and a removal that fails is logged, never thrown, so a leftover never
 * blocks the next base run.
 */
export class BaselineWorktree {
  private readonly safe: string[];

  constructor(
    private readonly run: ProcessRunner,
    private readonly opts: BaselineWorktreeOptions,
    private readonly logger: Pick<Logger, 'info' | 'warn'>,
  ) {
    this.safe = [...safeGit(opts.workspaceRoot), '-c', `core.attributesFile=${path.join(opts.workspaceRoot, '.no-attributes')}`];
  }

  /** Creates a scratch worktree at `commit` and returns its directory. Throws BaselineRefused or a git error. */
  async add(commit: string): Promise<string> {
    await this.sweep();
    await this.refuseRisky();
    const dir = path.join(this.opts.worktreesDir, `${BASELINE_PREFIX}${randomBytes(4).toString('hex')}`);
    await this.git(['-C', this.opts.cloneDir, 'worktree', 'add', '--detach', dir, commit], WORKTREE_ADD_TIMEOUT_MS);
    this.logger.info('tests.baseline-worktree-added', { commit, dir });
    return dir;
  }

  /** Removes a scratch worktree made by `add`; failures are logged, never thrown. */
  async remove(dir: string): Promise<void> {
    if (!this.isScratch(dir)) {
      this.logger.warn('tests.baseline-worktree-remove-refused', { dir });
      return;
    }
    await this.removeOne(dir);
    await this.prune();
  }

  /** Leftover scratch worktrees (an interrupted run, a folder Windows kept locked): removed best effort. */
  private async sweep(): Promise<void> {
    let names: string[] = [];
    try {
      names = existsSync(this.opts.worktreesDir) ? readdirSync(this.opts.worktreesDir).filter((n) => n.startsWith(BASELINE_PREFIX) || n.startsWith(LEGACY_PREFIX)) : [];
    } catch (err) {
      this.logger.warn('tests.baseline-sweep-failed', { error: excerpt(err instanceof Error ? err.message : String(err), 300) });
    }
    for (const name of names) await this.removeOne(path.join(this.opts.worktreesDir, name));
    await this.prune();
  }

  private isScratch(dir: string): boolean {
    return path.basename(dir).startsWith(BASELINE_PREFIX) && isInside(dir, this.opts.worktreesDir) && path.resolve(path.dirname(dir)) === path.resolve(this.opts.worktreesDir);
  }

  private async removeOne(dir: string): Promise<void> {
    try {
      const res = await this.run('git', [...this.safe, '-C', this.opts.cloneDir, 'worktree', 'remove', '--force', dir], { timeoutMs: GIT_TIMEOUT_MS });
      // Not fatal: the folder is removed below and `worktree prune` drops the registration.
      if (res.code !== 0 || res.timedOut) this.logger.warn('tests.baseline-worktree-remove-git-failed', { dir, code: res.code, stderr: excerpt(res.stderr, 300) });
    } catch (err) {
      this.logger.warn('tests.baseline-worktree-remove-git-failed', { dir, error: excerpt(err instanceof Error ? err.message : String(err), 300) });
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
    } catch (err) {
      this.logger.warn('tests.baseline-worktree-remove-failed', { dir, error: excerpt(err instanceof Error ? err.message : String(err), 300) });
    }
  }

  private async prune(): Promise<void> {
    try {
      const res = await this.run('git', [...this.safe, '-C', this.opts.cloneDir, 'worktree', 'prune'], { timeoutMs: GIT_TIMEOUT_MS });
      if (res.code !== 0 || res.timedOut) this.logger.warn('tests.baseline-prune-failed', { code: res.code, stderr: excerpt(res.stderr, 300) });
    } catch (err) {
      this.logger.warn('tests.baseline-prune-failed', { error: excerpt(err instanceof Error ? err.message : String(err), 300) });
    }
  }

  private async refuseRisky(): Promise<void> {
    if (existsSync(path.join(this.opts.cloneDir, '.git', 'info', 'attributes'))) {
      throw new BaselineRefused("the agent's clone has .git/info/attributes");
    }
    const cfg = await this.git(['-C', this.opts.cloneDir, 'config', '--local', '--list']);
    const risky = cfg.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => RISKY_CONFIG.test(l))
      .map((l) => l.split('=')[0]!);
    if (risky.length) throw new BaselineRefused(`the agent's clone has local config that runs programs (${risky.length} key(s); see git config --local --list)`);
  }

  private async git(args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<ProcessResult> {
    const res = await this.run('git', [...this.safe, ...args], { timeoutMs });
    const step = args[args.indexOf('-C') + 2] === 'worktree' ? `worktree ${args[args.indexOf('worktree') + 1]}` : (args[args.indexOf('-C') + 2] ?? 'git');
    if (res.aborted) {
      // Shutdown: never taken for a missing baseline (a verdict by the exit code).
      const err = new Error(`git ${step} was aborted (shutdown).`);
      err.name = 'AbortError';
      throw err;
    }
    if (res.code !== 0 || res.timedOut) {
      throw new Error(`git ${step} failed (${res.timedOut ? 'timed out' : `exit ${res.code}`}): ${excerpt(res.stderr)}`);
    }
    return res;
  }
}
