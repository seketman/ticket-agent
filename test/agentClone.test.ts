import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentClone, NO_BACKGROUND_GC, NO_PUSH_URL, noHooks, safeGit } from '../src/adapters/git/agentClone.js';
import type { ProcessOptions, ProcessResult } from '../src/core/process.js';
import { runProcess } from '../src/core/process.js';
import { silentLogger } from './helpers/fixtures.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

/** An "upstream" repo with develop and a feature branch, the owner's clone of it checked out on the feature branch, and a workspace. */
function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'ta-clone-'));
  dirs.push(root);
  const upstream = path.join(root, 'upstream');
  mkdirSync(upstream);
  git(upstream, 'init', '-q');
  writeFileSync(path.join(upstream, 'a.txt'), 'base\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'base');
  git(upstream, 'branch', 'develop');
  git(upstream, 'checkout', '-qb', 'other-ticket');
  writeFileSync(path.join(upstream, 'b.txt'), 'wip\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'wip');
  const owner = path.join(root, 'owner');
  git(root, 'clone', '-q', '--origin', 'mirror', upstream, owner);
  git(owner, 'checkout', '-q', 'other-ticket');
  const ownerGitSnapshot = () =>
    readdirSync(path.join(owner, '.git'), { recursive: true })
      .map(String)
      .sort()
      .map((f) => `${f}:${statSync(path.join(owner, '.git', f)).mtimeMs}`)
      .join('\n');
  return { root, upstream, owner, dir: path.join(root, 'workspace', 'h', 'clone'), ownerGitSnapshot };
}

describe('agent clone', () => {
  it('clones with one remote, checks out the base detached, and never writes the reference clone', async () => {
    const s = setup();
    const before = s.ownerGitSnapshot();
    const clone = new AgentClone(runProcess, { dir: s.dir, url: s.upstream, workspaceRoot: path.join(s.root, 'workspace'), remote: 'upstream', baseBranch: 'develop', reference: s.owner }, silentLogger());
    const sha = await clone.syncToBase();
    expect(sha).toBe(git(s.upstream, 'rev-parse', 'develop'));
    expect(git(s.dir, 'remote')).toBe('upstream'); // the owner's other remotes do not exist here
    expect(git(s.dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD'); // detached
    expect(readdirSync(s.dir)).not.toContain('b.txt');
    expect(s.ownerGitSnapshot()).toBe(before);
    expect(git(s.owner, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('other-ticket');
    // --dissociate: no lasting dependency on the reference.
    expect(() => statSync(path.join(s.dir, '.git', 'objects', 'info', 'alternates'))).toThrow();
  });

  it('fetches new base commits and discards anything left in the tree', async () => {
    const s = setup();
    const clone = new AgentClone(runProcess, { dir: s.dir, url: s.upstream, workspaceRoot: path.join(s.root, 'workspace'), remote: 'upstream', baseBranch: 'develop' }, silentLogger());
    await clone.syncToBase();
    git(s.upstream, 'checkout', '-q', 'develop');
    writeFileSync(path.join(s.upstream, 'c.txt'), 'new\n');
    git(s.upstream, 'add', '.');
    git(s.upstream, 'commit', '-qm', 'new');
    writeFileSync(path.join(s.dir, 'a.txt'), 'dirty\n');
    writeFileSync(path.join(s.dir, 'stray.txt'), 'x\n');
    expect(await clone.syncToBase()).toBe(git(s.upstream, 'rev-parse', 'develop'));
    expect(readdirSync(s.dir).sort()).toEqual(['.git', 'a.txt', 'c.txt']);
    expect(git(s.dir, 'status', '--porcelain')).toBe('');
  });

  it('refuses a clone whose remote URL changed, a non-git folder, and an overlap with the reference', async () => {
    const s = setup();
    await new AgentClone(runProcess, { dir: s.dir, url: s.upstream, workspaceRoot: path.join(s.root, 'workspace'), remote: 'upstream', baseBranch: 'develop' }, silentLogger()).ensure();
    await expect(
      new AgentClone(runProcess, { dir: s.dir, url: s.owner, workspaceRoot: path.join(s.root, 'workspace'), remote: 'upstream', baseBranch: 'develop' }, silentLogger()).ensure(),
    ).rejects.toThrow(/not the configured URL/);
    const other = path.join(s.root, 'workspace', 'other');
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, 'x'), '');
    await expect(
      new AgentClone(runProcess, { dir: other, url: s.upstream, workspaceRoot: path.join(s.root, 'workspace'), remote: 'upstream', baseBranch: 'develop' }, silentLogger()).ensure(),
    ).rejects.toThrow(/not a git clone/);
    expect(
      () => new AgentClone(runProcess, { dir: path.join(s.owner, 'sub'), url: s.upstream, workspaceRoot: path.join(s.root, 'workspace'), remote: 'u', baseBranch: 'develop', reference: s.owner }, silentLogger()),
    ).toThrow(/must not overlap/);
  });

  it('reports a missing base branch as a git failure', async () => {
    const s = setup();
    const clone = new AgentClone(runProcess, { dir: s.dir, url: s.upstream, workspaceRoot: path.join(s.root, 'workspace'), remote: 'upstream', baseBranch: 'nope' }, silentLogger());
    await expect(clone.syncToBase()).rejects.toThrow(/git fetch failed/);
  });

  it('re-clones a half-made clone, but only inside its own workspace', async () => {
    const s = setup();
    mkdirSync(path.join(s.dir, '.git'), { recursive: true }); // a crash left .git without a usable repo
    const logger = silentLogger();
    const clone = new AgentClone(runProcess, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, logger);
    expect(await clone.syncToBase()).toBe(git(s.upstream, 'rev-parse', 'develop'));
    expect(logger.lines.some((l) => l.event === 'clone.half-made')).toBe(true);
    expect(
      () => new AgentClone(runProcess, { dir: s.owner, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, logger),
    ).toThrow(/inside its workspace/);
  });

  it('blocks pushing on every sync: invalid push URL, no other remote, no URL rewrites; a real push then fails', async () => {
    const s = setup();
    const logger = silentLogger();
    const clone = new AgentClone(runProcess, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, logger);
    await clone.syncToBase();
    expect(git(s.dir, 'config', '--get-all', 'remote.upstream.pushurl')).toBe(NO_PUSH_URL);
    expect(git(s.dir, 'remote', 'get-url', 'upstream')).toBe(s.upstream); // fetching still works
    // A model with a shell undid it: the next sync puts it back.
    git(s.dir, 'config', '--replace-all', 'remote.upstream.pushurl', s.upstream);
    git(s.dir, 'config', '--add', 'remote.upstream.pushurl', s.upstream);
    git(s.dir, 'remote', 'add', 'sneaky', s.upstream);
    git(s.dir, 'config', `url.${s.upstream}.pushInsteadOf`, 'no-push://');
    await clone.syncToBase();
    expect(git(s.dir, 'config', '--get-all', 'remote.upstream.pushurl')).toBe(NO_PUSH_URL);
    expect(git(s.dir, 'remote')).toBe('upstream');
    expect(() => git(s.dir, 'config', '--get-regexp', '^url\\.')).toThrow();
    expect(logger.lines.map((l) => l.event)).toEqual(expect.arrayContaining(['clone.extra-remote-removed', 'clone.url-rewrite-removed']));
    // A real push from the clone now fails before reaching the remote.
    git(s.dir, 'checkout', '-qb', 'reqs/1_x');
    writeFileSync(path.join(s.dir, 'new.txt'), 'x\n');
    git(s.dir, 'add', '.');
    git(s.dir, 'commit', '-qm', 'x');
    expect(() => git(s.dir, 'push', 'upstream', 'HEAD:develop')).toThrow(/no-push/);
    expect(git(s.upstream, 'rev-parse', 'develop')).not.toBe(git(s.dir, 'rev-parse', 'HEAD'));
  });

  it.skipIf(process.platform === 'win32')('never runs hooks planted in the clone during its own git calls', async () => {
    const s = setup();
    const clone = new AgentClone(runProcess, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, silentLogger());
    await clone.syncToBase();
    const marker = path.join(s.root, 'hook-ran');
    for (const hook of ['post-checkout', 'reference-transaction']) {
      writeFileSync(path.join(s.dir, '.git', 'hooks', hook), `#!/bin/sh\ntouch "${marker}"\n`);
      chmodSync(path.join(s.dir, '.git', 'hooks', hook), 0o755);
    }
    git(s.upstream, 'checkout', '-q', 'develop');
    writeFileSync(path.join(s.upstream, 'd.txt'), 'd\n');
    git(s.upstream, 'add', '.');
    git(s.upstream, 'commit', '-qm', 'd');
    await clone.syncToBase();
    expect(existsSync(marker)).toBe(false);
  });

  it('removes a stale index.lock in its own clone before checkout', async () => {
    const s = setup();
    const logger = silentLogger();
    const clone = new AgentClone(runProcess, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, logger);
    await clone.syncToBase();
    writeFileSync(path.join(s.dir, '.git', 'index.lock'), '');
    await clone.syncToBase();
    expect(logger.lines.some((l) => l.event === 'clone.stale-lock-removed')).toBe(true);
  });

  it('never deletes the clone when git could not answer: not on PATH, timed out, or the repo just lacks the remote', async () => {
    const s = setup();
    mkdirSync(path.join(s.dir, '.git'), { recursive: true });
    writeFileSync(path.join(s.dir, '.git', 'keep'), '');
    const opts = { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' };
    const missingGit = async (): Promise<never> => {
      throw new Error('"git" was not found on PATH');
    };
    await expect(new AgentClone(missingGit, opts, silentLogger()).ensure()).rejects.toThrow(/not found on PATH/);
    const slow = async () => ({ code: -1, stdout: '', stderr: '', timedOut: true });
    await expect(new AgentClone(slow, opts, silentLogger()).ensure()).rejects.toThrow(/timed out; the clone was left as is/);
    const aborted = async () => ({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true });
    await expect(new AgentClone(aborted, opts, silentLogger()).ensure()).rejects.toThrow(/aborted/);
    expect(existsSync(path.join(s.dir, '.git', 'keep'))).toBe(true);

    // A real repo whose remote is gone is not half-made: refused, not deleted.
    rmSync(s.dir, { recursive: true, force: true });
    await new AgentClone(runProcess, opts, silentLogger()).ensure();
    git(s.dir, 'remote', 'remove', 'upstream');
    const logger = silentLogger();
    await expect(new AgentClone(runProcess, opts, logger).ensure()).rejects.toThrow(/without remote "upstream"/);
    expect(existsSync(path.join(s.dir, '.git', 'HEAD'))).toBe(true);
    expect(logger.lines.some((l) => l.event === 'clone.half-made')).toBe(false);
  });

  describe('a failing remote probe deletes the clone only when git says the repository is broken', () => {
    /** A clone folder with a marker file, and a fake git whose probes fail with `stderr`; clone "succeeds" without writing. */
    function fakeProbe(stderr: string) {
      const s = setup();
      mkdirSync(path.join(s.dir, '.git'), { recursive: true });
      writeFileSync(path.join(s.dir, '.git', 'keep'), '');
      const calls: string[][] = [];
      const run = async (_c: string, args: string[]): Promise<ProcessResult> => {
        calls.push(args);
        if (args.includes('clone')) return { code: 0, stdout: '', stderr: '' };
        return { code: 128, stdout: '', stderr };
      };
      const logger = silentLogger();
      const clone = new AgentClone(run, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, logger);
      return { s, clone, logger, calls, kept: () => existsSync(path.join(s.dir, '.git', 'keep')) };
    }

    it.each([
      "fatal: detected dubious ownership in repository at 'C:/agent/clone'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory C:/agent/clone",
      "fatal: unsafe repository ('/agent/clone' is owned by someone else)",
      "fatal: could not open '.git/config': Permission denied",
      "fatal: Unable to create '/agent/clone/.git/config.lock': File exists.",
      'fatal: something else went wrong',
      '',
    ])('keeps it and throws on: %s', async (stderr) => {
      const t = fakeProbe(stderr);
      await expect(t.clone.ensure()).rejects.toThrow(/the clone was left as is/);
      expect(t.kept()).toBe(true);
      expect(t.logger.lines.some((l) => l.event === 'clone.half-made')).toBe(false);
      expect(t.calls.some((a) => a.includes('clone'))).toBe(false);
    });

    it.each([
      'fatal: not a git repository (or any of the parent directories): .git',
      'fatal: invalid gitfile format: /agent/clone/.git',
      'fatal: bad config line 1 in file .git/config',
    ])('re-clones on: %s', async (stderr) => {
      const t = fakeProbe(stderr);
      await t.clone.ensure();
      expect(t.kept()).toBe(false);
      expect(t.logger.lines.some((l) => l.event === 'clone.half-made')).toBe(true);
      expect(t.calls.some((a) => a.includes('clone'))).toBe(true);
    });
  });

  /** A fake git where every call succeeds; `remote get-url` answers `url`. */
  function okGit(url: string, calls: string[][], override?: (args: string[]) => ProcessResult | undefined) {
    return async (_c: string, args: string[], _o?: ProcessOptions): Promise<ProcessResult> => {
      calls.push(args);
      const special = override?.(args);
      if (special) return special;
      if (args.includes('get-url')) return { code: 0, stdout: `${url}\n`, stderr: '' };
      if (args.includes('--get-all')) return { code: 0, stdout: `${NO_PUSH_URL}\n`, stderr: '' };
      if (args.includes('--get-regexp')) return { code: 1, stdout: '', stderr: '' };
      if (args[args.length - 1] === 'remote') return { code: 0, stdout: 'upstream\n', stderr: '' };
      return { code: 0, stdout: 'abc123\n', stderr: '' };
    };
  }

  it('turns off background gc and maintenance on fetch and checkout, and hooks and fsmonitor on every git', async () => {
    const s = setup();
    mkdirSync(path.join(s.dir, '.git'), { recursive: true });
    const calls: string[][] = [];
    const clone = new AgentClone(okGit(s.upstream, calls), { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, silentLogger());
    expect(await clone.syncToBase()).toBe('abc123');
    for (const step of ['fetch', 'checkout']) {
      const args = calls.find((a) => a.includes(step))!;
      expect(args.slice(0, args.indexOf(step))).toEqual([...safeGit(path.join(s.root, 'workspace')), '-C', s.dir, ...NO_BACKGROUND_GC]);
    }
    for (const a of calls) expect(a.slice(0, 4)).toEqual(['-c', 'core.fsmonitor=false', ...noHooks(path.join(s.root, 'workspace'))]);
    expect(NO_BACKGROUND_GC).toEqual(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false']);
    // Errors still name the git step, not the -c option.
    const failing = new AgentClone(
      okGit(s.upstream, [], (a) => (a.includes('fetch') ? { code: 1, stdout: '', stderr: 'no route' } : undefined)),
      { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' },
      silentLogger(),
    );
    await expect(failing.syncToBase()).rejects.toThrow(/^git fetch failed \(exit 1\): no route/);
  });

  it('says so when a killed git did not exit (an orphan may hold locks)', async () => {
    const s = setup();
    mkdirSync(path.join(s.dir, '.git'), { recursive: true });
    const logger = silentLogger();
    const run = okGit(s.upstream, [], (a) => (a.includes('fetch') ? { code: -1, stdout: '', stderr: '', timedOut: true, killFailed: true } : undefined));
    const clone = new AgentClone(run, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, logger);
    await expect(clone.syncToBase()).rejects.toThrow(/timed out after 10 min.*could not be killed and may still be running/);
    expect(logger.lines.find((l) => l.event === 'clone.kill-failed')?.data).toEqual({ step: 'fetch' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a lock that cannot be removed is logged, not thrown', async () => {
    const s = setup();
    const lockedDir = path.join(s.dir, '.git', 'refs', 'locked');
    mkdirSync(lockedDir, { recursive: true });
    writeFileSync(path.join(lockedDir, 'x.lock'), '');
    chmodSync(lockedDir, 0o555); // the file cannot be unlinked
    try {
      const logger = silentLogger();
      const clone = new AgentClone(okGit(s.upstream, []), { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, logger);
      expect(await clone.syncToBase()).toBe('abc123');
      expect(logger.lines.filter((l) => l.event === 'clone.stale-lock-remove-failed').map((l) => (l.data as { file: string }).file)).toEqual([
        path.join('.git', 'refs', 'locked', 'x.lock'),
        path.join('.git', 'refs', 'locked', 'x.lock'),
      ]);
    } finally {
      chmodSync(lockedDir, 0o755);
    }
  });

  it('removes stale lock files anywhere under .git before fetch and checkout', async () => {
    const s = setup();
    const logger = silentLogger();
    const clone = new AgentClone(runProcess, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: s.upstream, remote: 'upstream', baseBranch: 'develop' }, logger);
    await clone.syncToBase();
    // A lock on the very ref the fetch updates would make it fail ("cannot lock ref").
    const locks = ['HEAD.lock', 'packed-refs.lock', 'shallow.lock', path.join('refs', 'remotes', 'upstream', 'develop.lock')];
    for (const l of locks) writeFileSync(path.join(s.dir, '.git', l), '');
    expect(await clone.syncToBase()).toBe(git(s.upstream, 'rev-parse', 'develop'));
    for (const l of locks) expect(existsSync(path.join(s.dir, '.git', l))).toBe(false);
    expect(logger.lines.filter((l) => l.event === 'clone.stale-lock-removed')).toHaveLength(locks.length);
  });

  it('redacts credentials from git errors and says when git timed out', async () => {
    const s = setup();
    const fake = async () => ({ code: 128, stdout: '', stderr: "fatal: unable to access 'https://user:s3cr3t-token@host.example/r.git/'", timedOut: false });
    const clone = new AgentClone(fake, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: 'https://host.example/r.git', remote: 'upstream', baseBranch: 'develop' }, silentLogger());
    const err = await clone.ensure().catch((e: Error) => e);
    expect(String(err)).toMatch(/git clone failed \(exit 128\)/);
    expect(String(err)).not.toContain('s3cr3t-token');
    const slow = async () => ({ code: -1, stdout: '', stderr: '', timedOut: true });
    const err2 = await new AgentClone(slow, { dir: s.dir, workspaceRoot: path.join(s.root, 'workspace'), url: 'https://host.example/r.git', remote: 'upstream', baseBranch: 'develop' }, silentLogger())
      .ensure()
      .catch((e: Error) => e);
    expect(String(err2)).toMatch(/timed out after 30 min/);
  });
});
