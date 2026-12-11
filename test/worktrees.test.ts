import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentClone } from '../src/adapters/git/agentClone.js';
import { BaselineWorktree } from '../src/adapters/git/baselineWorktree.js';
import { BRANCH_PATTERN, branchName, slugify, TicketWorktrees } from '../src/adapters/git/worktrees.js';
import { runProcess } from '../src/core/process.js';
import { silentLogger } from './helpers/fixtures.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

/** An upstream with develop, the owner's checkout, the agent's clone synced to develop, and its worktrees. */
async function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'ta-wt-'));
  dirs.push(root);
  const upstream = path.join(root, 'upstream');
  mkdirSync(upstream);
  git(upstream, 'init', '-q');
  writeFileSync(path.join(upstream, 'a.txt'), 'base\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-qm', 'base');
  git(upstream, 'branch', 'develop');
  const owner = path.join(root, 'owner');
  git(root, 'clone', '-q', '--origin', 'mirror', upstream, owner);
  const workspace = path.join(root, 'workspace', 'h');
  const cloneDir = path.join(workspace, 'clone');
  const clone = new AgentClone(runProcess, { dir: cloneDir, workspaceRoot: workspace, url: upstream, remote: 'upstream', baseBranch: 'develop' }, silentLogger());
  const base = await clone.syncToBase();
  const logger = silentLogger();
  const wt = new TicketWorktrees(runProcess, { cloneDir, worktreesDir: path.join(workspace, 'worktrees'), workspaceRoot: workspace, remote: 'upstream' }, logger);
  const ownerSnapshot = () =>
    readdirSync(path.join(owner, '.git'), { recursive: true })
      .map(String)
      .sort()
      .map((f) => `${f}:${statSync(path.join(owner, '.git', f)).mtimeMs}`)
      .join('\n');
  return { root, upstream, owner, workspace, cloneDir, clone, base, wt, logger, ownerSnapshot };
}

const commit = (dir: string, file: string, text = 'x\n') => {
  writeFileSync(path.join(dir, file), text);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', `add ${file}`);
};

describe('branch names', () => {
  it('slugs titles to safe, capped ASCII', () => {
    expect(slugify('Añadir filtro de búsqueda — "Grid" (v2)!')).toBe('anadir-filtro-de-busqueda-grid-v2');
    expect(slugify('x'.repeat(60))).toHaveLength(40);
    expect(slugify('word '.repeat(20))).not.toMatch(/-$/);
    expect(slugify('¿?!')).toBe('ticket');
    expect(slugify('../../etc/passwd; rm -rf /')).toBe('etc-passwd-rm-rf');
  });

  it('fills the pattern and refuses unsafe results', () => {
    expect(branchName('reqs/{id}_{slug}', 42, 'Add the filter')).toBe('reqs/42_add-the-filter');
    expect(branchName('ticket-{id}', '7', 'whatever')).toBe('ticket-7');
    expect(() => branchName('-{id}', 1, 't')).toThrow(/not a safe branch name/);
    expect(() => branchName('a/{id}.lock', 1, 't')).toThrow(/not a safe branch name/);
    expect(BRANCH_PATTERN.test('reqs/{id}_{slug}')).toBe(true);
    for (const bad of ['../{id}', '/{id}', '{id}/', 'a//{id}', 'a {id}', 'a~{id}', '{id}.lock']) expect(BRANCH_PATTERN.test(bad)).toBe(false);
  });

  it('the slug separator is configurable (M4: "<prefix>/<task id>_<words_with_underscores>")', () => {
    expect(branchName('feat/{id}_{slug}', 42, 'Add the date filter', '_')).toBe('feat/42_add_the_date_filter');
    expect(slugify('a -- b', 40, '_')).toBe('a_b');
  });
});

describe('ticket worktrees', () => {
  it('creates the worktree from the agent clone at the base commit, never touching the owner checkout; reuses it afterwards', async () => {
    const s = await setup();
    const before = s.ownerSnapshot();
    const dir = await s.wt.ensure('42', 'reqs/42_x', s.base);
    expect(dir).toBe(path.join(s.workspace, 'worktrees', '42'));
    expect(git(dir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/reqs/42_x');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(s.base);
    expect(() => git(dir, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow(); // --no-track
    expect(s.ownerSnapshot()).toBe(before);
    commit(dir, 'b.txt');
    expect(await s.wt.ensure('42', 'reqs/42_x', s.base)).toBe(dir);
    expect(s.logger.lines.map((l) => l.event)).toEqual(['worktree.created', 'worktree.reused']);
    expect(await s.wt.log(dir, s.base)).toEqual([expect.stringMatching(/^[0-9a-f]+ add b\.txt$/)]);
    const diff = await s.wt.diff(dir, s.base);
    expect(diff.stat).toMatch(/b\.txt/);
    expect(diff.diff).toMatch(/\+x/);
    expect(diff.truncated).toBe(false);
  });

  it('messages: the branch commits oldest first, with subject and body (M4 squash body)', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('43', 'reqs/43_x', s.base);
    commit(dir, 'b.txt');
    writeFileSync(path.join(dir, 'c.txt'), 'c\n');
    git(dir, 'add', 'c.txt');
    git(dir, 'commit', '-qm', 'Second change', '-m', 'Why it changed.\n\nMore lines.');
    expect(await s.wt.messages(dir, s.base)).toEqual([
      { subject: 'add b.txt', body: '' },
      { subject: 'Second change', body: 'Why it changed.\n\nMore lines.' },
    ]);
  });

  it('remove: the worktree and its local branch go (M4, at RESOLVED); a second call is a no-op', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('44', 'reqs/44_x', s.base);
    commit(dir, 'b.txt');
    await s.wt.remove('44', 'reqs/44_x');
    expect(existsSync(dir)).toBe(false);
    expect(git(s.cloneDir, 'branch', '--list', 'reqs/44_x')).toBe('');
    expect(git(s.cloneDir, 'worktree', 'list')).not.toContain('44');
    await s.wt.remove('44', 'reqs/44_x');
    expect(s.logger.lines.map((l) => l.event)).toContain('worktree.removed');
  });

  it('remove never deletes the base, a protected branch, or an unsafe name', async () => {
    const s = await setup();
    const wt = new TicketWorktrees(runProcess, { cloneDir: s.cloneDir, worktreesDir: path.join(s.workspace, 'worktrees'), workspaceRoot: s.workspace, remote: 'upstream', protectedBranches: ['main', 'qa'] }, silentLogger());
    await expect(wt.remove('45', 'main')).rejects.toThrow(/Refusing to delete/);
    await expect(wt.remove('45', '-D')).rejects.toThrow(/Refusing to delete/);
    expect(git(s.cloneDir, 'branch', '--list', 'main')).not.toBe('');
  });

  it('numstat: one NUL-separated record per changed file against the base, renames as delete + add, binaries as "-"', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('43', 'reqs/43_x', s.base);
    mkdirSync(path.join(dir, 'src'));
    commit(dir, 'src/grid.ts', 'a\nb\nc\n');
    commit(dir, 'src/grid.test.ts', 'it\n');
    writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0]));
    git(dir, 'add', 'logo.png');
    git(dir, 'mv', 'a.txt', 'renamed "quoted" é.txt');
    git(dir, 'commit', '-qm', 'binary and rename');
    const out = await s.wt.numstat(dir, s.base);
    expect(out.split('\0').filter(Boolean).sort()).toEqual(
      ['-\t-\tlogo.png', '0\t1\ta.txt', '1\t0\trenamed "quoted" é.txt', '1\t0\tsrc/grid.test.ts', '3\t0\tsrc/grid.ts'].sort(),
    );
  });

  it('recreates a broken worktree inside its directory, keeping the branch and its commits', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('5', 'reqs/5_y', s.base);
    commit(dir, 'c.txt');
    const head = git(dir, 'rev-parse', 'HEAD');
    rmSync(path.join(dir, '.git'));
    writeFileSync(path.join(dir, 'junk'), 'x');
    expect(await s.wt.ensure('5', 'reqs/5_y', s.base)).toBe(dir);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(path.join(dir, 'junk'))).toBe(false);
    expect(s.logger.lines.some((l) => l.event === 'worktree.recreated')).toBe(true);
    // A worktree switched to another branch is not the ticket's: recreated on the ticket branch.
    git(dir, 'checkout', '-q', '-b', 'elsewhere');
    expect(await s.wt.ensure('5', 'reqs/5_y', s.base)).toBe(dir);
    expect(git(dir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/reqs/5_y');
  });

  it('refuses a worktrees directory outside the workspace or overlapping the clone', async () => {
    const s = await setup();
    const opts = { cloneDir: s.cloneDir, workspaceRoot: s.workspace, remote: 'upstream' };
    expect(() => new TicketWorktrees(runProcess, { ...opts, worktreesDir: path.join(s.root, 'elsewhere') }, silentLogger())).toThrow(/inside the workspace/);
    expect(() => new TicketWorktrees(runProcess, { ...opts, worktreesDir: path.join(s.cloneDir, 'wt') }, silentLogger())).toThrow(/overlap/);
  });

  it('verify passes for commits on the ticket branch only', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('1', 'reqs/1_a', s.base);
    const snap = await s.wt.snapshot();
    commit(dir, 'feature.txt');
    git(dir, 'branch', 'scratch'); // a new ref is only logged
    const v = await s.wt.verify(dir, 'reqs/1_a', s.base, snap, s.base);
    expect(v).toMatchObject({ head: git(dir, 'rev-parse', 'HEAD'), isolation: [], work: [] });
    // The state after the run, to become the trusted one: the new commit and ref included.
    expect(v.current.refs['refs/heads/reqs/1_a']).toBe(v.head);
    expect(v.current.refs['refs/heads/scratch']).toBeDefined();
    expect(s.logger.lines.some((l) => l.event === 'worktree.new-refs')).toBe(true);
  });

  it('verify reports work problems: no new commit, uncommitted changes, base commit lost', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('1', 'reqs/1_a', s.base);
    const snap = await s.wt.snapshot();
    writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const v = await s.wt.verify(dir, 'reqs/1_a', s.base, snap, s.base);
    expect(v.isolation).toEqual([]);
    expect(v.work).toEqual(['no new commit on the ticket branch', expect.stringMatching(/^uncommitted changes to tracked files/)]);
    git(dir, 'checkout', '-q', '--', 'a.txt');
    git(dir, 'checkout', '-q', '--orphan', 'tmp');
    git(dir, 'commit', '-qm', 'orphan');
    git(dir, 'branch', '-q', '-f', 'reqs/1_a', 'tmp');
    git(dir, 'checkout', '-q', 'reqs/1_a');
    git(dir, 'branch', '-q', '-D', 'tmp');
    expect((await s.wt.verify(dir, 'reqs/1_a', s.base, snap, s.base)).work).toEqual([expect.stringMatching(/no longer contains its base commit/)]);
  });

  it('removeUntracked removes untracked files that are not ignored, and keeps ignored ones; verify no longer fails on them', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('1', 'reqs/1_a', s.base);
    const snap = await s.wt.snapshot();
    commit(dir, 'feature.txt');
    writeFileSync(path.join(dir, '.gitignore'), 'build/\n');
    mkdirSync(path.join(dir, 'build'));
    writeFileSync(path.join(dir, 'build', 'out.js'), 'x');
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src', 'helper.ts'), 'x');
    const v = await s.wt.verify(dir, 'reqs/1_a', s.base, snap, s.base);
    expect(v.isolation).toEqual([]);
    expect(v.work).toEqual([]);
    expect(await s.wt.removeUntracked(dir)).toEqual(['.gitignore', 'src/helper.ts']);
    expect(existsSync(path.join(dir, 'src', 'helper.ts'))).toBe(false);
    expect(existsSync(path.join(dir, '.gitignore'))).toBe(false);
    expect(await s.wt.removeUntracked(dir)).toEqual(['build/out.js']); // .gitignore gone: build/ is no longer ignored
  });

  it('new refs under refs/replace, refs/notes and refs/original are isolation problems, not only logged', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('1', 'reqs/1_a', s.base);
    const snap = await s.wt.snapshot();
    commit(dir, 'feature.txt');
    git(dir, 'replace', s.base, 'HEAD');
    git(dir, 'notes', 'add', '-m', 'n', 'HEAD');
    git(dir, 'update-ref', 'refs/original/refs/heads/main', 'HEAD');
    git(dir, 'branch', 'scratch'); // still only logged
    const { problems } = await s.wt.isolation(snap, 'reqs/1_a');
    // (The replace object also makes the clone's checkout look changed.)
    expect(problems).toEqual(expect.arrayContaining([`ref refs/notes/commits was created`, `ref refs/original/refs/heads/main was created`, `ref refs/replace/${s.base} was created`]));
    expect(problems.join()).not.toContain('scratch');
  });

  it('branchExists: only exit 1 means missing; any other failure throws (never a lost branch)', async () => {
    const s = await setup();
    await s.wt.ensure('1', 'reqs/1_a', s.base);
    expect(await s.wt.branchExists('reqs/1_a')).toBe(true);
    expect(await s.wt.branchExists('reqs/9_none')).toBe(false);
    const failing: typeof runProcess = async () => ({ code: 128, stdout: '', stderr: 'fatal: unable to read index', timedOut: false, aborted: false });
    const wt = new TicketWorktrees(failing, { cloneDir: s.cloneDir, worktreesDir: path.join(s.workspace, 'worktrees'), workspaceRoot: s.workspace, remote: 'upstream' }, silentLogger());
    await expect(wt.branchExists('reqs/1_a')).rejects.toThrow(/exit 128/);
    const timedOut: typeof runProcess = async () => ({ code: -1, stdout: '', stderr: '', timedOut: true, aborted: false });
    const wt2 = new TicketWorktrees(timedOut, { cloneDir: s.cloneDir, worktreesDir: path.join(s.workspace, 'worktrees'), workspaceRoot: s.workspace, remote: 'upstream' }, silentLogger());
    await expect(wt2.branchExists('reqs/1_a')).rejects.toThrow(/timed out/);
  });

  it('cloneMissingOrHalfMade: true without .git or for a half-made clone, false for a clone with a dangling HEAD', async () => {
    const s = await setup();
    expect(await s.wt.cloneMissingOrHalfMade()).toBe(false);
    writeFileSync(path.join(s.cloneDir, '.git', 'HEAD'), 'ref: refs/heads/nope\n');
    expect(await s.wt.cloneMissingOrHalfMade()).toBe(false);
    rmSync(path.join(s.cloneDir, '.git'), { recursive: true, force: true });
    expect(await s.wt.cloneMissingOrHalfMade()).toBe(true);
  });

  it('compares the whole local config: keys that run programs are isolation problems, named without values', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('1', 'reqs/1_a', s.base);
    const snap = await s.wt.snapshot();
    for (const [k, v] of [['core.fsmonitor', '/tmp/x'], ['alias.p', '!curl'], ['diff.x.command', '/tmp/x'], ['filter.f.smudge', '/tmp/x'], ['core.pager', 'x']]) git(dir, 'config', k!, v!);
    const { problems } = await s.wt.isolation(snap, 'reqs/1_a');
    expect(problems).toEqual(["the clone's local git config changed (alias.p, core.fsmonitor, core.pager, diff.x.command, filter.f.smudge)"]);
    expect(problems.join()).not.toContain('/tmp/x');
  });

  it('runs every git with hooks and fsmonitor off, and diffs without external drivers', async () => {
    const s = await setup();
    const calls: string[][] = [];
    const spy: typeof runProcess = (cmd, args, o) => {
      calls.push(args);
      return runProcess(cmd, args, o);
    };
    const wt = new TicketWorktrees(spy, { cloneDir: s.cloneDir, worktreesDir: path.join(s.workspace, 'worktrees'), workspaceRoot: s.workspace, remote: 'upstream' }, silentLogger());
    const dir = await wt.ensure('1', 'reqs/1_a', s.base);
    await wt.diff(dir, s.base);
    await wt.verify(dir, 'reqs/1_a', s.base, await wt.snapshot(), s.base);
    expect(calls.length).toBeGreaterThan(5);
    for (const a of calls) expect(a.slice(0, 4)).toEqual(['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${path.join(s.workspace, '.no-hooks')}`]);
    for (const a of calls.filter((c) => c.includes('diff'))) expect(a).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv']));
  });

  it('verify reports isolation problems: branch switched, other refs moved or deleted, clone checkout or config changed, push block gone', async () => {
    const s = await setup();
    const other = await s.wt.ensure('2', 'reqs/2_other', s.base);
    commit(other, 'o.txt');
    const dir = await s.wt.ensure('1', 'reqs/1_a', s.base);
    const snap = await s.wt.snapshot();
    commit(dir, 'f.txt');
    git(dir, 'checkout', '-q', '-b', 'side');
    git(other, 'reset', '-q', '--hard', s.base); // moves another ticket's branch
    git(dir, 'update-ref', '-d', 'refs/remotes/upstream/develop');
    writeFileSync(path.join(s.cloneDir, 'a.txt'), 'tampered\n');
    git(dir, 'config', 'remote.upstream.pushurl', s.upstream);
    const v = await s.wt.verify(dir, 'reqs/1_a', s.base, snap, s.base);
    expect(v.isolation).toEqual([
      'HEAD is no longer on the ticket branch reqs/1_a (refs/heads/side)',
      'ref refs/heads/reqs/2_other was moved',
      'ref refs/remotes/upstream/develop was deleted',
      "files in the agent's clone checkout were changed",
      "the clone's local git config changed (remote.upstream.pushurl)",
      'the push block (push URL) of the clone is gone',
    ]);
  });
});

describe('mergeBase (RETRY base)', () => {
  const who = { name: 'Ticket Agent', email: 'owner@example.com' };
  const upstreamDevelop = (s: Awaited<ReturnType<typeof setup>>, file: string, text: string) => {
    git(s.upstream, 'checkout', '-q', 'develop');
    commit(s.upstream, file, text);
    git(s.upstream, 'checkout', '-q', 'main');
    return s.clone.syncToBase();
  };

  it('merges with a merge commit whose first parent is the old HEAD; up to date the second time; hooks never run', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('1', 'reqs/1_x', s.base);
    commit(dir, 'feature.txt');
    const old = git(dir, 'rev-parse', 'HEAD');
    // A hook a model could have planted in the shared .git: it would fail the merge if it ran (safeGit turns hooks off).
    mkdirSync(path.join(s.cloneDir, '.git', 'hooks'), { recursive: true });
    for (const hook of ['pre-merge-commit', 'commit-msg', 'post-merge']) writeFileSync(path.join(s.cloneDir, '.git', 'hooks', hook), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const next = await upstreamDevelop(s, 'b.txt', 'upstream\n');
    const res = await s.wt.mergeBase(dir, 'reqs/1_x', next, 'Merge upstream/develop', who);
    expect(res).toMatchObject({ status: 'merged', previous: old });
    const head = (res as { head: string }).head;
    expect(git(dir, 'rev-list', '--parents', '-n', '1', head).split(' ').slice(1)).toEqual([old, next]);
    expect(git(dir, 'log', '-1', '--format=%an <%ae> %s')).toBe('Ticket Agent <owner@example.com> Merge upstream/develop');
    expect(await s.wt.mergeBase(dir, 'reqs/1_x', next, 'again', who)).toEqual({ status: 'up-to-date', head });
  });

  it('a conflict is aborted with its paths, leaving HEAD and the worktree as they were; uncommitted changes refuse the merge', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('2', 'reqs/2_x', s.base);
    commit(dir, 'feature.txt', 'mine\n');
    const old = git(dir, 'rev-parse', 'HEAD');
    const next = await upstreamDevelop(s, 'feature.txt', 'theirs\n');
    expect(await s.wt.mergeBase(dir, 'reqs/2_x', next, 'm', who)).toEqual({ status: 'conflict', paths: ['feature.txt'] });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(old);
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(() => git(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow();
    // A merge left half-done (an attempt killed mid-merge) is aborted first, then the merge runs again.
    expect(() => git(dir, 'merge', '-q', '--no-ff', next)).toThrow();
    expect(git(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toBe(next);
    expect(await s.wt.mergeBase(dir, 'reqs/2_x', next, 'm', who)).toEqual({ status: 'conflict', paths: ['feature.txt'] });
    expect(s.logger.lines.map((l) => l.event)).toContain('base.merge-aborted-leftover');
    expect(git(dir, 'status', '--porcelain')).toBe('');
    writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
    expect(await s.wt.mergeBase(dir, 'reqs/2_x', next, 'm', who)).toEqual({ status: 'dirty', files: ['a.txt'] });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(old);
  });

  it('any other refusal (an untracked file the merge would overwrite) is returned as failed with the error, HEAD unchanged', async () => {
    const s = await setup();
    const dir = await s.wt.ensure('3', 'reqs/3_x', s.base);
    commit(dir, 'feature.txt');
    const old = git(dir, 'rev-parse', 'HEAD');
    const next = await upstreamDevelop(s, 'generated.txt', 'theirs\n');
    writeFileSync(path.join(dir, 'generated.txt'), 'local\n');
    const res = await s.wt.mergeBase(dir, 'reqs/3_x', next, 'm', who);
    expect(res).toMatchObject({ status: 'failed', error: expect.stringContaining('generated.txt') });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(old);
  });
});

describe('baseline worktree (issue #2)', () => {
  it('adds a fresh detached worktree at the base commit without touching the clone refs, removes it, and sweeps leftovers', async () => {
    const s = await setup();
    const worktreesDir = path.join(s.workspace, 'worktrees');
    const ticketDir = await s.wt.ensure('7', 'reqs/7', s.base);
    commit(ticketDir, 'change.txt');
    const before = await s.wt.snapshot();
    const bw = new BaselineWorktree(runProcess, { cloneDir: s.cloneDir, worktreesDir, workspaceRoot: s.workspace }, s.logger);
    const dir = await bw.add(s.base);
    expect(path.basename(dir)).toMatch(/^~baseline-[0-9a-f]{8}$/);
    expect(path.dirname(dir)).toBe(worktreesDir);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(s.base);
    expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    expect(existsSync(path.join(dir, 'change.txt'))).toBe(false);
    expect((await s.wt.isolation(before, 'reqs/7')).problems).toEqual([]);
    // A leftover (an interrupted run, a folder Windows kept locked) is swept by the next add; the new one has another name.
    writeFileSync(path.join(dir, 'leftover.txt'), 'x');
    const next = await bw.add(s.base);
    expect(next).not.toBe(dir);
    expect(existsSync(dir)).toBe(false);
    await bw.remove(next);
    expect(existsSync(next)).toBe(false);
    expect(git(s.cloneDir, 'worktree', 'list')).not.toContain('~baseline-');
    expect((await s.wt.isolation(before, 'reqs/7')).problems).toEqual([]);
    // Never removes anything but its own scratch folders.
    await bw.remove(ticketDir);
    expect(existsSync(ticketDir)).toBe(true);
  });

  it('sweeps stale scratch folders of both prefixes, registered or not, but never a ticket folder', async () => {
    const s = await setup();
    const worktreesDir = path.join(s.workspace, 'worktrees');
    // dirFor keeps ticket folders out of both prefixes, whatever the ticket id.
    for (const id of ['~baseline-1', '.baseline-1']) {
      const name = path.basename(s.wt.dirFor(id));
      expect(name.startsWith('~baseline-') || name.startsWith('.baseline-')).toBe(false);
    }
    const ticketDirs = [await s.wt.ensure('~baseline-7', 'reqs/t7', s.base), await s.wt.ensure('baseline-8', 'reqs/t8', s.base)];
    // Registered leftovers of each prefix, and unregistered stray folders (git prune alone would not remove these).
    const registered = [path.join(worktreesDir, '~baseline-0badc0de'), path.join(worktreesDir, '.baseline-0badc0de')];
    for (const dir of registered) git(s.cloneDir, 'worktree', 'add', '--detach', dir, s.base);
    const strays = [path.join(worktreesDir, '~baseline-stray'), path.join(worktreesDir, '.baseline-stray')];
    for (const dir of strays) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'x.txt'), 'x');
    }
    const bw = new BaselineWorktree(runProcess, { cloneDir: s.cloneDir, worktreesDir, workspaceRoot: s.workspace }, s.logger);
    const dir = await bw.add(s.base);
    for (const old of [...registered, ...strays]) expect(existsSync(old)).toBe(false);
    expect(git(s.cloneDir, 'worktree', 'list')).not.toContain('0badc0de');
    for (const t of ticketDirs) expect(existsSync(t)).toBe(true);
    await bw.remove(dir);
    for (const t of ticketDirs) expect(existsSync(t)).toBe(true);
  });

  it('refuses the checkout while the clone has attributes or config that would run programs', async () => {
    const s = await setup();
    const worktreesDir = path.join(s.workspace, 'worktrees');
    const bw = new BaselineWorktree(runProcess, { cloneDir: s.cloneDir, worktreesDir, workspaceRoot: s.workspace }, s.logger);
    git(s.cloneDir, 'config', '--local', 'filter.evil.smudge', 'touch pwned');
    await expect(bw.add(s.base)).rejects.toThrow(/local config that runs programs \(1 key\(s\)/);
    git(s.cloneDir, 'config', '--local', '--unset', 'filter.evil.smudge');
    mkdirSync(path.join(s.cloneDir, '.git', 'info'), { recursive: true });
    writeFileSync(path.join(s.cloneDir, '.git', 'info', 'attributes'), '* filter=evil\n');
    await expect(bw.add(s.base)).rejects.toThrow(/info\/attributes/);
    expect(existsSync(worktreesDir) ? readdirSync(worktreesDir).filter((n) => n.startsWith('~baseline-')) : []).toEqual([]);
  });
});
