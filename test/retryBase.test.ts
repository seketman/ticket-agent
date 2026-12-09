import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupDirs, git, harness, passed } from './helpers/workflowHarness.js';

afterEach(cleanupDirs);

type H = Awaited<ReturnType<typeof harness>>;

/** Another team's commit on the upstream base branch (develop); returns its sha. */
function upstreamCommit(h: H, file: string, content: string): string {
  git(h.upstream, 'checkout', '-q', 'develop');
  writeFileSync(path.join(h.upstream, file), content);
  git(h.upstream, 'add', file);
  git(h.upstream, 'commit', '-qm', `Upstream ${file}`);
  const sha = git(h.upstream, 'rev-parse', 'HEAD');
  git(h.upstream, 'checkout', '-q', 'main');
  return sha;
}

const worktree = (h: H, id: string) => path.join(h.workspace, 'worktrees', id);
const headOf = (h: H, id: string) => git(worktree(h, id), 'rev-parse', 'HEAD');
const isAncestor = (dir: string, a: string, b: string) => {
  try {
    execFileSync('git', ['-C', dir, 'merge-base', '--is-ancestor', a, b]);
    return true;
  } catch {
    return false;
  }
};
/** The email of the ticket's open block gate (outbox file names do not sort by time). */
const blockMail = (h: H, id: string) => {
  const token = `[tok:${h.store.openGateForTicket(id, 'block')!.nonce}]`;
  return h.outbox().find((m) => m.subject.includes(token))!;
};
const loginStop = { ...passed(), passed: false, stopped: 'login-required' as const, criteria: [] };

describe('RETRY base: merge the latest base branch into a blocked ticket branch (real git)', () => {
  it('merges the new base (--no-ff), records it, trusts the new branch head, and reviews and acceptance-tests again with fresh budgets', async () => {
    const h = await harness({ smokes: [loginStop, passed()] });
    await h.approve(90);
    const before = h.store.get('90')!;
    expect(before).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-login', previousState: 'SMOKE_TESTING' });
    // The block email offers RETRY base.
    expect(blockMail(h, '90').body).toContain('«RETRY base»');
    expect(blockMail(h, '90').body).toContain('merge the latest develop into the branch first');
    h.db.prepare('UPDATE tickets SET review_rounds = 2, fix_cycles = 1 WHERE id = ?').run('90');
    const oldHead = headOf(h, '90');
    const newBase = upstreamCommit(h, 'fix-build.txt', 'fixed\n');

    h.reply(90, 'RETRY base', 'block');
    await h.drain();
    const t = h.store.get('90')!;
    expect(t.baseCommit).toBe(newBase);
    expect(t).toMatchObject({ reviewRounds: 0, fixCycles: 0, failedStep: null });
    const mergeCommit = headOf(h, '90');
    // A merge commit whose first parent is the old HEAD and second the new base: no rebase, no force.
    expect(git(worktree(h, '90'), 'rev-list', '--parents', '-n', '1', mergeCommit).split(' ').slice(1)).toEqual([oldHead, newBase]);
    expect(git(worktree(h, '90'), 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s')).toBe(
      'Ticket Agent <owner@example.com>|Ticket Agent <owner@example.com>|Merge upstream/develop (' + newBase.slice(0, 12) + ') into ' + t.branch,
    );
    // The trusted state follows the orchestrator's own write: the branch ref and the synced base.
    const trust = h.store.trustedClone()!;
    expect(trust.refs[`refs/heads/${t.branch}`]).toBe(mergeCommit);
    expect(trust.refs['refs/remotes/upstream/develop']).toBe(newBase);
    expect(h.events()).toEqual(expect.arrayContaining(['base.update-started', 'base.updated']));
    expect(h.logger.lines.find((l) => l.event === 'base.updated')!.data).toMatchObject({ oldBase: before.baseCommit, newBase, mergeCommit, state: 'REVIEWING', mergeMs: expect.any(Number) });
    expect(h.store.openGateForTicket('90', 'block')).toBeNull();
    expect(h.store.gateSummary('90').filter((g) => g.gate === 'block')).toEqual([{ gate: 'block', consumed: true, reply: 'retry' }]);
    // Review on the merged HEAD, then the acceptance test passes.
    expect(h.count.review).toBe(2);
    expect(h.count.smoke).toBe(2);
    const done = h.store.get('90')!;
    expect(done.state).toBe('OPENING_PR');
    expect(done.work.smoke!.head).toBe(mergeCommit);
    // The review saw only the ticket's own changes against the new base.
    const reviewPrompt = h.runs.filter((r) => r.prompt.startsWith('You are reviewing')).at(-1)!.prompt;
    expect(reviewPrompt).toContain(newBase.slice(0, 12));
    expect(reviewPrompt).toContain('feature.txt');
    expect(reviewPrompt).not.toContain('fix-build.txt');
  });

  it('already up to date: logged, then a plain RETRY (the failed step runs again, nothing merged)', async () => {
    const h = await harness({ smokes: [loginStop, passed()] });
    await h.approve(91);
    const before = h.store.get('91')!;
    const head = headOf(h, '91');
    h.reply(91, 'REINTENTAR base', 'block');
    // English is always accepted; the Spanish keyword only with language.owner "es" (see replies.test.ts).
    await h.drain(1);
    expect(h.notes.at(-1)!.body).toContain('Reply not understood');
    h.reply(91, 'RETRY base', 'block');
    await h.drain();
    expect(h.events()).toContain('base.up-to-date');
    expect(h.events()).not.toContain('base.updated');
    expect(h.events()).toContain('ticket.retry');
    expect(headOf(h, '91')).toBe(head);
    const t = h.store.get('91')!;
    expect(t.baseCommit).toBe(before.baseCommit);
    expect(h.count.smoke).toBe(2);
    expect(h.count.review).toBe(1);
    expect(t.state).toBe('OPENING_PR');
  });

  it('a conflict aborts the merge and blocks again with base-update-conflict, listing the paths; nothing changed; plain RETRY continues on the old base', async () => {
    const h = await harness({ smokes: [loginStop, passed()] });
    await h.approve(92);
    const before = h.store.get('92')!;
    const head = headOf(h, '92');
    const trustBefore = h.store.trustedClone()!;
    upstreamCommit(h, 'feature.txt', 'someone else\n');
    h.reply(92, 'RETRY base', 'block');
    await h.drain(1);
    const t = h.store.get('92')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'base-update-conflict', previousState: 'SMOKE_TESTING', baseCommit: before.baseCommit });
    expect(t.failedEvent).toEqual(before.failedEvent);
    expect(headOf(h, '92')).toBe(head);
    expect(existsSync(path.join(worktree(h, '92'), '.git'))).toBe(true);
    expect(git(worktree(h, '92'), 'status', '--porcelain')).toBe('');
    expect(h.store.trustedClone()!.refs[`refs/heads/${t.branch}`]).toBe(trustBefore.refs[`refs/heads/${t.branch}`]);
    expect(h.events()).toContain('base.update-conflict');
    const mail = blockMail(h, '92');
    expect(mail.body).toContain('base-update-conflict');
    expect(mail.body).toContain('feature.txt');
    expect(mail.body).toContain('«RETRY base»');
    // The old block gate is answered; the new one is the open one.
    expect(h.store.gateCounts('92').open).toBe(1);

    h.reply(92, 'RETRY', 'block');
    await h.drain();
    expect(h.count.smoke).toBe(2);
    expect(h.store.get('92')!).toMatchObject({ state: 'OPENING_PR', baseCommit: before.baseCommit });
  });

  it('after a conflict the owner merges by hand; RETRY base then only records the new base and reviews again', async () => {
    const h = await harness({ smokes: [loginStop, passed()] });
    await h.approve(96);
    const newBase = upstreamCommit(h, 'feature.txt', 'someone else\n');
    h.reply(96, 'RETRY base', 'block');
    await h.drain(1);
    expect(h.store.get('96')!.failedStep).toBe('base-update-conflict');
    const dir = worktree(h, '96');
    try {
      git(dir, 'merge', '-q', '--no-ff', newBase);
    } catch {
      // The conflict, resolved by hand.
    }
    writeFileSync(path.join(dir, 'feature.txt'), 'both\n');
    git(dir, 'add', 'feature.txt');
    git(dir, 'commit', '-qm', 'Merge develop by hand');
    const manual = headOf(h, '96');
    h.reply(96, 'RETRY base', 'block');
    await h.drain();
    expect(h.logger.lines.find((l) => l.event === 'base.updated')!.data).toMatchObject({ newBase, mergeCommit: manual });
    expect(headOf(h, '96')).toBe(manual);
    expect(h.store.get('96')!).toMatchObject({ state: 'OPENING_PR', baseCommit: newBase });
    expect(h.count.review).toBe(2);
  });

  it('refused before a verified implementation, and during the fix of an owner change request', async () => {
    const h = await harness({ codeHost: true });
    h.inbox.recordNewAssignment({ id: 97, title: 'Item 97' } as never);
    await h.worker.tick();
    h.guard.works = false;
    h.reply(97, 'APPROVE', 'estimate');
    await h.drain();
    expect(h.store.get('97')!).toMatchObject({ state: 'BLOCKED', failedStep: 'guard', previousState: 'IMPLEMENTING' });
    expect(blockMail(h, '97').body).not.toContain('RETRY base');
    upstreamCommit(h, 'fix-build.txt', 'fixed\n');
    h.reply(97, 'RETRY base', 'block');
    await h.drain(1);
    expect(h.notes.at(-1)!.body).toContain('the implementation never finished; reply RETRY first');
    expect(h.store.get('97')!.state).toBe('BLOCKED');

    // At Gate 2, CHANGES; the owner-change fix is blocked before it ran.
    h.guard.works = true;
    h.reply(97, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('97')!.state).toBe('AWAITING_MERGE');
    h.guard.works = false;
    h.reply(97, 'CHANGES rename the button', 'merge');
    await h.drain();
    expect(h.store.get('97')!).toMatchObject({ state: 'BLOCKED', failedStep: 'guard', previousState: 'FIXING' });
    expect(h.store.get('97')!.work.fixSource).toBe('owner');
    expect(blockMail(h, '97').body).not.toContain('RETRY base');
    h.reply(97, 'RETRY base', 'block');
    await h.drain(1);
    expect(h.notes.at(-1)!.body).toContain('a change request is waiting, and RETRY applies it');
    expect(h.events()).not.toContain('base.update-started');
  });

  it('a conflict keeps the step blocked before it: a later plain RETRY of a review-limit block still grants fresh rounds', async () => {
    const finding = [{ severity: 'major', file: 'feature.txt', line: 1, summary: 'wrong' }];
    const h = await harness({ reviews: [finding, finding, finding, finding] });
    await h.approve(98);
    expect(h.store.get('98')!).toMatchObject({ state: 'BLOCKED', failedStep: 'review-limit', reviewRounds: 3 });
    expect(h.count.fix).toBe(3);
    upstreamCommit(h, 'feature.txt', 'someone else\n');
    h.reply(98, 'RETRY base', 'block');
    await h.drain(1);
    expect(h.store.get('98')!).toMatchObject({ state: 'BLOCKED', failedStep: 'base-update-conflict' });
    expect(h.store.get('98')!.work.blockedStepBeforeBaseUpdate).toBe('review-limit');
    h.reply(98, 'RETRY', 'block');
    await h.drain(1);
    const t = h.store.get('98')!;
    expect(t.work.blockedStepBeforeBaseUpdate).toBeUndefined();
    // The stored review is reused, the rounds start again: the next findings go to a fix, not straight back to review-limit.
    expect(h.count.fix).toBeGreaterThanOrEqual(4);
    expect(h.events()).toContain('ticket.retry');
    expect(h.logger.lines.filter((l) => l.event === 'ticket.review-findings').length).toBeGreaterThanOrEqual(4);
  });

  it('a merge refused for another reason (an untracked file in the way) blocks again at once with step base-update and the error', async () => {
    const h = await harness({ smokes: [loginStop, passed()] });
    await h.approve(99);
    const head = headOf(h, '99');
    upstreamCommit(h, 'generated.txt', 'upstream\n');
    writeFileSync(path.join(worktree(h, '99'), 'generated.txt'), 'local build output\n');
    h.reply(99, 'RETRY base', 'block');
    await h.drain(1);
    expect(h.store.get('99')!).toMatchObject({ state: 'BLOCKED', failedStep: 'base-update' });
    expect(headOf(h, '99')).toBe(head);
    expect(blockMail(h, '99').body).toContain('generated.txt');
    expect(h.events()).toContain('base.update-failed');
  });

  it('refused while merging and without a branch: a notice, the block and its gate stay', async () => {
    const h = await harness({ codeHost: true });
    await h.approve(93);
    expect(h.store.get('93')!.state).toBe('AWAITING_MERGE');
    h.identity.login = 'someone-else';
    h.reply(93, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('93')!).toMatchObject({ state: 'BLOCKED', previousState: 'MERGING' });
    expect(blockMail(h, '93').body).not.toContain('RETRY base');
    upstreamCommit(h, 'other.txt', 'x\n');
    h.reply(93, 'RETRY base', 'block');
    await h.drain();
    expect(h.notes.at(-1)!.body).toContain('blocked while merging');
    expect(h.store.get('93')!.state).toBe('BLOCKED');
    expect(h.store.openGateForTicket('93', 'block')).not.toBeNull();
    expect(h.events()).not.toContain('base.update-started');

    // No branch yet: blocked at the estimate gate.
    h.inbox.recordNewAssignment({ id: 94, title: 'Item 94' } as never);
    await h.worker.tick();
    expect(h.store.get('94')!.state).toBe('AWAITING_ESTIMATE');
    await h.workflow.blockTicket('94', 'analyze', null, 'the tracker was down');
    expect(blockMail(h, '94').body).not.toContain('RETRY base');
    h.reply(94, 'RETRY base', 'block');
    await h.drain(1);
    expect(h.notes.at(-1)!.body).toContain('no branch yet');
    expect(h.store.get('94')!.state).toBe('BLOCKED');
  });

  it('from Gate 2: the open merge gate is superseded, and the merged HEAD is pushed as a fast-forward of what was pushed (same branch, same PR)', async () => {
    const h = await harness({ codeHost: true });
    await h.approve(95);
    const before = h.store.get('95')!;
    expect(before.state).toBe('AWAITING_MERGE');
    const pushed = before.work.pushedHead!;
    const merge = h.store.openGateForTicket('95', 'merge')!;
    await h.workflow.blockTicket('95', 'app-start', null, 'the app does not build: the base branch is broken');
    const newBase = upstreamCommit(h, 'fix-build.txt', 'fixed\n');
    h.reply(95, 'RETRY base', 'block');
    await h.drain();
    expect(h.store.gateByNonce(merge.nonce)!.consumedAt).not.toBeNull();
    const t = h.store.get('95')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.baseCommit).toBe(newBase);
    const head = headOf(h, '95');
    expect(head).not.toBe(pushed);
    expect(t.work.pushedHead).toBe(head);
    expect(isAncestor(worktree(h, '95'), pushed, head)).toBe(true);
    expect(t.work.pushBranch).toBeUndefined();
    expect(t.work.pr).toEqual(before.work.pr);
    expect(h.events()).not.toContain('pr.branch-diverged');
    const pushes = h.host.list().filter((w) => w.operation === 'pushBranch').map((w) => w.payload as { branch: string; sha: string });
    expect(pushes.map((p) => p.branch)).toEqual([t.branch, t.branch]);
    expect(pushes.at(-1)!.sha).toBe(head);
    expect(h.host.list().filter((w) => w.operation === 'openPullRequest')).toHaveLength(1);
    // A new Gate 2 for the merged HEAD.
    expect(h.store.openGateForTicket('95', 'merge')!.nonce).not.toBe(merge.nonce);
    // The orchestrator's merge commit is not listed as the ticket's work: not in the PR body, not in Gate 2.
    const gate = h.outbox().find((m) => m.subject.includes(`[tok:${h.store.openGateForTicket('95', 'merge')!.nonce}]`))!;
    expect(gate.body).toContain('feature.txt');
    expect(gate.body).not.toContain('Merge upstream/develop');
    expect((await h.host.getPullRequest(t.work.pr!.number)).body).not.toContain('Merge upstream/develop');
  });
});
