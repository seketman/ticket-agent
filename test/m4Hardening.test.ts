import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodeHostApiError } from '../src/core/ports.js';
import { openDatabase } from '../src/storage/db.js';
import { MetricsStore } from '../src/storage/metricsStore.js';
import { cleanupDirs, harness, ok, passed, ScriptedCodeHost } from './helpers/workflowHarness.js';

afterEach(cleanupDirs);

type H = Awaited<ReturnType<typeof harness>>;

const gate2 = (h: H) => h.outbox().filter((m) => m.subject.includes('Ready to merge'));
const blocked = (h: H, text: string) => h.outbox().filter((m) => m.subject.includes('Blocked') && m.body.includes(text));
const writes = (h: H, operation?: string) => h.host.list().filter((w) => !operation || w.operation === operation);
const logged = (h: H, event: string) => h.logger.lines.filter((l) => l.event === event);
const tracking = (r: Record<string, any>) => (r.codeHost.trackingIssue = { number: 5 });

async function atGate2(id: number, opts: Parameters<typeof harness>[0] = {}): Promise<H> {
  const h = await harness({ codeHost: true, ...opts });
  await h.approve(id);
  expect(h.store.get(String(id))!.state).toBe('AWAITING_MERGE');
  return h;
}

/** Throws once from store.saveWork when `when` matches the work being saved (a crash at that point). */
function crashOnce(h: H, when: (w: Parameters<H['store']['saveWork']>[1]) => boolean): { fired: boolean } {
  const save = h.store.saveWork.bind(h.store);
  const crash = { fired: false };
  h.store.saveWork = ((id: string, w: Parameters<typeof save>[1]) => {
    if (!crash.fired && when(w)) {
      crash.fired = true;
      throw new Error('crash');
    }
    return save(id, w);
  }) as typeof h.store.saveWork;
  return crash;
}

/** Restarts the harness "live": sandbox off, and another code host where nothing of the sandbox exists. */
function goLive(h: H): ScriptedCodeHost {
  (h.config as { sandbox: boolean }).sandbox = false;
  const live = new ScriptedCodeHost(openDatabase(':memory:'), 'example-org/example-repo', h.logger, h.clock);
  h.codeHostDeps.host = live;
  return live;
}

describe('M4 hardening: the merge target', () => {
  it('an open PR whose head branch or base changed is not merged: blocked at once', async () => {
    const h = await atGate2(200);
    h.host.patch(1, { base_branch: 'main' });
    h.reply(200, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('200')!).toMatchObject({ state: 'BLOCKED', failedStep: 'pr-target-mismatch' });
    expect(writes(h, 'mergePullRequest')).toEqual([]);
    expect(blocked(h, 'Nothing was merged: the agent did not merge pull request #1.')).toHaveLength(1);
  });

  it('a PR closed before the merge: the block email does not claim it is still open', async () => {
    const h = await atGate2(203);
    h.host.close(1);
    h.reply(203, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('203')!).toMatchObject({ state: 'BLOCKED', failedStep: 'pr-closed' });
    expect(blocked(h, 'Nothing was merged: the agent did not merge pull request #1.')).toHaveLength(1);
    expect(blocked(h, 'still open')).toEqual([]);
  });

  it('"already merged" needs the ticket branch, the approved head and the base: a PR merged with other code blocks', async () => {
    const h = await atGate2(201);
    h.host.patch(1, { state: 'merged', merge_sha: 'c'.repeat(40), head_sha: 'd'.repeat(40) });
    h.reply(201, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('201')!).toMatchObject({ state: 'BLOCKED', failedStep: 'pr-head-mismatch' });
    expect(h.writer.list('201').map((w) => w.operation)).not.toContain('logCompletedWork');
  });

  it('a merged PR from another branch is not taken for this ticket', async () => {
    const h = await atGate2(202);
    const head = h.store.get('202')!.work.smoke!.head;
    h.host.patch(1, { state: 'merged', merge_sha: 'c'.repeat(40), head_sha: head, head_branch: 'someone/else' });
    h.reply(202, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('202')!).toMatchObject({ state: 'BLOCKED', failedStep: 'pr-target-mismatch' });
    expect(h.writer.list('202').map((w) => w.operation)).not.toContain('logCompletedWork');
  });
});

describe('M4 hardening: code-host failures', () => {
  const api = (status: number | null, options: ConstructorParameters<typeof CodeHostApiError>[2] = {}) => new CodeHostApiError(`HTTP ${status}`, status, options);

  it('401 (or not logged in) blocks at once with a gh auth hint; the status is logged', async () => {
    const h = await harness({ codeHost: true });
    h.host.failWith.open = [api(401, { authFailed: true })];
    await h.approve(210);
    expect(h.store.get('210')!).toMatchObject({ state: 'BLOCKED', failedStep: 'code-host-auth' });
    expect(blocked(h, 'gh auth login')).toHaveLength(1);
    expect(logged(h, 'codehost.call-failed')[0]!.data).toMatchObject({ status: 401 });
    expect(h.host.calls.filter((c) => c === 'open')).toHaveLength(1);
  });

  it.each([403, 404, 422])('HTTP %i blocks at once with the status and what to check', async (status) => {
    const h = await harness({ codeHost: true });
    h.host.failWith.open = [api(status)];
    await h.approve(211);
    expect(h.store.get('211')!).toMatchObject({ state: 'BLOCKED', failedStep: 'pr' });
    expect(blocked(h, `HTTP ${status}:`)).toHaveLength(1);
    expect(h.host.calls.filter((c) => c === 'open')).toHaveLength(1);
  });

  it('429 and a 403 rate limit are retried after Retry-After (capped), then go on', async () => {
    const h = await harness({ codeHost: true, clockStepMs: 60_000 });
    h.host.failWith.open = [api(429, { rateLimited: true, retryAfterSeconds: 30 }), api(403, { rateLimited: true, retryAfterSeconds: 90 })];
    await h.approve(212);
    await h.drain();
    expect(h.store.get('212')!.state).toBe('AWAITING_MERGE');
    expect(h.host.calls.filter((c) => c === 'open')).toHaveLength(3);
    expect(logged(h, 'codehost.call-failed').map((l) => (l.data as { status: number }).status)).toEqual([429, 403]);
    expect(logged(h, 'event.failed')).toHaveLength(2);
    // A Retry-After past one hour is capped at one hour.
    const flow = (h.workflow as unknown as { mergeFlow: { codeHostFailure: (...a: unknown[]) => { retryAfterMs?: number; blockNow: boolean } } }).mergeFlow;
    expect(flow.codeHostFailure('212', 'pr', 'x', api(429, { retryAfterSeconds: 10 ** 9 }))).toMatchObject({ retryAfterMs: 3_600_000, blockNow: false });
  });

  it('gh not logged in at the identity read blocks at once with a login hint; nothing is written', async () => {
    const h = await harness({ codeHost: true });
    h.identity.activeLogin = async () => {
      throw new CodeHostApiError('gh: not logged in', 401, { authFailed: true });
    };
    await h.approve(213);
    expect(h.store.get('213')!).toMatchObject({ state: 'BLOCKED', failedStep: 'code-host-identity' });
    expect(writes(h)).toEqual([]);
    expect(blocked(h, 'gh auth login')).toHaveLength(1);
    expect(h.events()).toContain('codehost.identity-unreadable');
  });

  it('an identity read that times out or hits a network error is retried, not blocked', async () => {
    const h = await harness({ codeHost: true });
    const read = h.identity.activeLogin;
    let failures = 1;
    h.identity.activeLogin = async () => {
      if (failures-- > 0) throw new Error('"gh api user" failed (timed out): no output.');
      return read();
    };
    await h.approve(214);
    await h.drain();
    expect(h.store.get('214')!.state).toBe('AWAITING_MERGE');
    expect(h.events()).toContain('codehost.identity-unreadable');
    expect(writes(h, 'pushBranch')).toHaveLength(1);
  });

  it('a 405 at the merge saying the base moved is retried; one naming required checks blocks at once', async () => {
    const h = await atGate2(215);
    h.host.failWith.merge = [api(405, { answer: 'Base branch was modified. Review and try the merge again.' })];
    h.reply(215, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('215')!.state).toBe('RESOLVED');
    expect(h.host.calls.filter((c) => c === 'merge')).toHaveLength(2);

    const k = await atGate2(216);
    k.host.failWith.merge = [new CodeHostApiError('gh api PUT repos/o/r/pulls/1/merge failed (exit 1, HTTP 405)', 405, { answer: 'Required status check "ci" is expected.' })];
    k.reply(216, 'APPROVE', 'merge');
    await k.drain();
    expect(k.store.get('216')!).toMatchObject({ state: 'BLOCKED', failedStep: 'merge' });
    expect(k.host.calls.filter((c) => c === 'merge')).toHaveLength(1);
  });

  it("a 405 \"Base branch was modified. Review and try the merge again.\" is retried and merges; the repo path never decides", async () => {
    const h = await atGate2(217);
    // "Review" in GitHub's answer and "review" in the repository path must not read as a required review.
    h.host.failWith.merge = [
      new CodeHostApiError('gh api PUT repos/o/code-review/pulls/1/merge failed (exit 1, HTTP 405): Base branch was modified. Review and try the merge again.', 405, {
        answer: 'Base branch was modified. Review and try the merge again.',
      }),
    ];
    h.reply(217, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('217')!.state).toBe('RESOLVED');
    expect(h.host.calls.filter((c) => c === 'merge')).toHaveLength(2);

    const flow = (h.workflow as unknown as { mergeFlow: { codeHostFailure: (...a: unknown[]) => { blockNow: boolean } } }).mergeFlow;
    const at = (path: string, answer: string) => flow.codeHostFailure('217', 'merge', 'x', new CodeHostApiError(`gh api PUT repos/${path}/pulls/1/merge failed (HTTP 405)`, 405, { answer }));
    expect(at('o/code-review', 'Pull Request is not mergeable').blockNow).toBe(true);
    expect(at('o/required-status-check', 'Base branch was modified. Review and try the merge again.').blockNow).toBe(false);
    expect(at('o/r', 'At least 1 approving review is required by reviewers with write access.').blockNow).toBe(true);
    expect(at('o/merge-conflict', 'Head branch was modified. Review and try the merge again.').blockNow).toBe(false);
    // Unknown or permanent 405 answers block: the owner hears at once, not after the retry budget.
    expect(at('o/r', 'Squash merges are not allowed on this repository.').blockNow).toBe(true);
    expect(at('o/r', 'Repository rule violations found').blockNow).toBe(true);
    expect(at('o/r', '').blockNow).toBe(true);
  });
});

describe('M4 hardening: block emails in MERGING', () => {
  it('a failure after the merge says the PR is merged at its sha and RETRY never merges again', async () => {
    const h = await atGate2(220, { raw: tracking });
    h.host.onIssueRead = (n) => h.host.seedIssue('example-org/example-repo', 5, `edit ${n}\n`);
    h.reply(220, 'APPROVE', 'merge');
    await h.drain();
    const sha = h.store.get('220')!.work.merge!.mergeSha!;
    expect(blocked(h, `Pull request #1 is merged at ${sha.slice(0, 12)}`)).toHaveLength(1);
    expect(blocked(h, 'the merge is never repeated')).toHaveLength(1);
  });

  it('a merge whose outcome cannot be read says to check whether the PR merged', async () => {
    const h = await atGate2(221);
    h.host.mergePullRequest = async () => {
      h.host.failWith.get = [new Error('connection reset')];
      throw new Error('connection reset');
    };
    h.reply(221, 'APPROVE', 'merge');
    await h.drain(16);
    expect(h.store.get('221')!).toMatchObject({ state: 'BLOCKED', failedStep: 'merge-unconfirmed' });
    expect(blocked(h, 'Check whether pull request #1 merged')).toHaveLength(1);
  });
});

describe('M4 hardening: a merged PR whose merge commit is not reported yet', () => {
  it('its own step, retried; the block email says the PR is merged, never that nothing was merged', async () => {
    const h = await atGate2(222);
    h.host.patch(1, { state: 'merged', merge_sha: null });
    h.reply(222, 'APPROVE', 'merge');
    await h.drain(16);
    expect(h.store.get('222')!).toMatchObject({ state: 'BLOCKED', failedStep: 'merge-sha-pending' });
    expect(blocked(h, 'Pull request #1 is merged')).toHaveLength(1);
    expect(blocked(h, 'Nothing was merged')).toEqual([]);
    expect(writes(h, 'mergePullRequest')).toEqual([]);
    expect(logged(h, 'event.failed').length).toBeGreaterThan(1);
  });
});

describe('M4 hardening: tracker writes, tracking issue, worktree cleanup', () => {
  it('the tracker writes come before the tracking issue; a jittered wait between attempts; the state stays MERGING until done', async () => {
    const h = await atGate2(230, { raw: tracking });
    h.host.onIssueRead = (n) => h.host.seedIssue('example-org/example-repo', 5, `edit ${n}\n`);
    h.reply(230, 'APPROVE', 'merge');
    await h.drain();
    const t = h.store.get('230')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'tracking-issue', previousState: 'MERGING' });
    expect(h.writer.list('230').map((w) => w.operation)).toEqual(['setState', 'writeEstimate', 'addHtmlComment', 'logCompletedWork', 'writeFinishDate', 'setState']);
    expect(t.work.merge).toMatchObject({ trackerDone: true });
    expect(t.work.merge!.issueDone).toBeUndefined();
    // Two waits per failed step (between its 3 attempts), each 2 s or more.
    expect(h.sleeps.length).toBeGreaterThanOrEqual(2);
    for (const ms of h.sleeps) expect(ms).toBeGreaterThanOrEqual(2000);
  });

  it('an issue body that would pass 65 000 characters blocks at once; nothing is written', async () => {
    const h = await atGate2(231, { raw: tracking });
    h.host.seedIssue('example-org/example-repo', 5, 'x'.repeat(64_990));
    h.reply(231, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('231')!).toMatchObject({ state: 'BLOCKED', failedStep: 'tracking-issue' });
    expect(writes(h, 'editIssueBody')).toEqual([]);
    expect(blocked(h, '65000')).toHaveLength(1);
  });

  it('a worktree that cannot be removed: retried, a warning, cleanupFailed; the startup sweep removes it later', async () => {
    const h = await atGate2(232);
    const remove = h.work.worktrees.remove.bind(h.work.worktrees);
    let fails = 3;
    h.work.worktrees.remove = async (...args: Parameters<typeof remove>) => {
      if (fails-- > 0) throw new Error('file in use');
      return remove(...args);
    };
    h.reply(232, 'APPROVE', 'merge');
    await h.drain();
    const t = h.store.get('232')!;
    expect(t.state).toBe('RESOLVED');
    expect(t.work.merge).toMatchObject({ cleanupFailed: true });
    expect(t.work.merge!.cleanup).toBeUndefined();
    expect(logged(h, 'worktree.remove-failed')[0]!.level).toBe('warn');
    expect(existsSync(path.join(h.workspace, 'worktrees', '232'))).toBe(true);
    // Still failing at a start: the count left is logged.
    fails = 3;
    expect(await h.workflow.sweepResolvedWorktrees()).toBe(0);
    expect(logged(h, 'worktree.cleanup-pending').at(-1)!.data).toMatchObject({ count: 1 });
    expect(await h.workflow.sweepResolvedWorktrees()).toBe(1);
    expect(h.store.get('232')!.work.merge).toMatchObject({ cleanup: true });
    expect(existsSync(path.join(h.workspace, 'worktrees', '232'))).toBe(false);
    expect(await h.workflow.sweepResolvedWorktrees()).toBe(0);
  });

  /** A RESOLVED ticket whose worktree is still to remove (written directly: only the sweep is under test). */
  const resolved = (h: H, id: string, branch: string, merge: Record<string, unknown> = {}) => {
    const ts = h.clock().toISOString();
    h.db.prepare("INSERT INTO tickets (id, title, state, created_at, updated_at) VALUES (?, ?, 'RESOLVED', ?, ?)").run(id, `Item ${id}`, ts, ts);
    h.store.setWorkBase(id, branch, 'a'.repeat(40));
    h.store.saveWork(id, { merge: { head: 'a'.repeat(40), hours: 1, hoursOverridden: false, mergeSha: 'b'.repeat(40), ...merge } });
  };

  it('the sweep is not starved: tickets never tried go first, then the oldest failures; permanent failures do not hold back the rest', async () => {
    const h = await harness({ codeHost: true });
    // Eleven earlier failures that keep failing, ahead of a fresh one in id order.
    for (let i = 0; i < 11; i++) resolved(h, `5${String(i).padStart(2, '0')}`, `feat/5${i}`, { cleanupFailed: true });
    resolved(h, '599', 'feat/599');
    const tried: string[] = [];
    h.work.worktrees.remove = async (ticketId: string) => {
      tried.push(ticketId);
      if (ticketId !== '599') throw new Error('file in use');
    };
    expect(await h.workflow.sweepResolvedWorktrees()).toBe(1);
    expect(tried[0]).toBe('599');
    expect(h.store.get('599')!.work.merge).toMatchObject({ cleanup: true });
    // Ten tickets per start: the one failure left out this time goes first next time.
    const first = [...new Set(tried.filter((t) => t !== '599'))];
    expect(first).toHaveLength(9);
    expect(h.store.get(first[0]!)!.work.merge!.cleanupFailedAt).toBeDefined();
    tried.length = 0;
    await h.workflow.sweepResolvedWorktrees();
    expect(tried[0]).toBe('509');
    expect(logged(h, 'worktree.cleanup-pending').at(-1)!.data).toMatchObject({ count: 11 });
  });

  it('a removal its own safety check refuses is tried once, logged, and marked failed; a shutdown stops the sweep', async () => {
    const h = await harness({ codeHost: true });
    resolved(h, '600', 'bad..branch');
    expect(await h.workflow.sweepResolvedWorktrees()).toBe(0);
    expect(h.sleeps).toEqual([]);
    expect(logged(h, 'worktree.remove-refused')).toHaveLength(1);
    expect(logged(h, 'worktree.remove-failed')).toEqual([]);
    expect(h.store.get('600')!.work.merge).toMatchObject({ cleanupFailed: true });

    resolved(h, '601', 'feat/601');
    const shutdown = new AbortController();
    shutdown.abort();
    h.codeHostDeps.signal = shutdown.signal;
    let calls = 0;
    h.work.worktrees.remove = async () => void calls++;
    expect(await h.workflow.sweepResolvedWorktrees()).toBe(0);
    expect(calls).toBe(0);
  });
});

describe('M4 hardening: ownership at the merge gate', () => {
  it('a ticket reassigned before APPROVE goes REASSIGNED: the gate is not consumed by a merge, nothing merged', async () => {
    const h = await atGate2(240);
    h.assignee.email = 'someone@example.com';
    h.reply(240, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('240')!.state).toBe('REASSIGNED');
    expect(writes(h, 'mergePullRequest')).toEqual([]);
    expect(h.writer.list('240').map((w) => w.operation)).not.toContain('logCompletedWork');
  });

  it('a reassignment found after the merge blocks (never REASSIGNED); the email says the PR is merged; nothing written to the tracker', async () => {
    const h = await atGate2(241);
    h.host.afterMerge = () => (h.assignee.email = 'someone@example.com');
    h.reply(241, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('241')!).toMatchObject({ state: 'BLOCKED', failedStep: 'reassigned-while-merging' });
    expect(writes(h, 'mergePullRequest')).toHaveLength(1);
    expect(h.writer.list('241').map((w) => w.operation)).not.toContain('logCompletedWork');
    expect(blocked(h, 'is merged at')).toHaveLength(1);
  });

  it('a Gate 2 reply while BLOCKED: told to RETRY the block first; the merge gate stays open', async () => {
    const h = await atGate2(243);
    const gate = h.store.openGateForTicket('243', 'merge')!;
    await h.workflow.blockTicket('243', 'merge', null, 'test block');
    h.reply(243, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('243')!.state).toBe('BLOCKED');
    expect(h.store.openGateForTicket('243', 'merge')!.nonce).toBe(gate.nonce);
    expect(logged(h, 'gate.reply-rejected').map((l) => String((l.data as { message: string }).message))).toEqual([expect.stringContaining('reply RETRY to the "Blocked" email first')]);
  });

  it('a Gate 2 reply while the ticket is not AWAITING_MERGE is not applied: the owner is told, the gate stays open', async () => {
    const h = await atGate2(242);
    const gate = h.store.openGateForTicket('242', 'merge')!;
    h.store.setState('242', 'OPENING_PR', 'AWAITING_MERGE');
    h.reply(242, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.openGateForTicket('242', 'merge')!.nonce).toBe(gate.nonce);
    expect(writes(h, 'mergePullRequest')).toEqual([]);
    expect(logged(h, 'gate.reply-rejected').map((l) => String((l.data as { message: string }).message))).toEqual([expect.stringContaining('OPENING_PR')]);
  });
});

describe('M4 hardening: the deploy note', () => {
  it('a run that reports no deploy note clears the previous one (owner CHANGES included)', async () => {
    const opts: Parameters<typeof harness>[0] = { codeHost: true, raw: tracking, deployNote: 'Run the migration first' };
    const h = await harness(opts);
    await h.approve(250);
    expect(h.store.get('250')!.work.deployNote).toBe('Run the migration first');
    expect(gate2(h)[0]!.body).toContain('Run the migration first');
    opts.deployNote = null;
    h.reply(250, 'CHANGES Make it blue', 'merge');
    await h.drain();
    expect(h.store.get('250')!.state).toBe('AWAITING_MERGE');
    expect(h.store.get('250')!.work.deployNote).toBeUndefined();
    expect(gate2(h).filter((m) => m.body.includes('Run the migration first'))).toHaveLength(1);
  });
});

describe('M4 hardening: crashes between a code-host write and its record', () => {
  it('between the push and saving pushedHead: the replay pushes the same commit again, one PR', async () => {
    const h = await harness({ codeHost: true });
    const crash = crashOnce(h, (w) => !!w.pushedHead);
    await h.approve(260);
    await h.drain();
    expect(crash.fired).toBe(true);
    expect(h.store.get('260')!.state).toBe('AWAITING_MERGE');
    const head = h.store.get('260')!.work.smoke!.head;
    expect(writes(h, 'pushBranch').map((w) => (w.payload as { sha: string }).sha)).toEqual([head, head]);
    expect(writes(h, 'openPullRequest')).toHaveLength(1);
    expect(gate2(h)).toHaveLength(1);
  });

  it('between opening the PR and saving it: the replay finds it by its branch, no second PR', async () => {
    const h = await harness({ codeHost: true });
    const crash = crashOnce(h, (w) => !!w.pr);
    await h.approve(261);
    await h.drain();
    expect(crash.fired).toBe(true);
    expect(h.store.get('261')!.state).toBe('AWAITING_MERGE');
    expect(writes(h, 'openPullRequest')).toHaveLength(1);
    const t = h.store.get('261')!;
    // The replay found the open PR by its branch and recorded it.
    expect(await h.host.findOpenPullRequest(t.branch!, 'develop')).toMatchObject({ number: 1 });
    expect(t.work.pr!.number).toBe(1);
  });

  it('between opening Gate 2 and sending it: the replay sends it with the same nonce and hours, once', async () => {
    const h = await harness({ codeHost: true });
    const mailbox = (h.workflow as unknown as { deps: { mailbox: { sendToOwner: (m: { subject: string }) => Promise<unknown> } } }).deps.mailbox;
    const send = mailbox.sendToOwner.bind(mailbox);
    let failed = false;
    mailbox.sendToOwner = async (m) => {
      if (!failed && m.subject.includes('Ready to merge')) {
        failed = true;
        throw new Error('crash before the send');
      }
      return send(m);
    };
    await h.approve(262);
    await h.drain();
    expect(failed).toBe(true);
    expect(h.store.get('262')!.state).toBe('AWAITING_MERGE');
    const gates = h.db.prepare("SELECT nonce FROM approvals WHERE ticket_id = '262' AND gate = 'merge'").all() as Array<{ nonce: string }>;
    expect(gates).toHaveLength(1);
    const [mail] = gate2(h);
    expect(gate2(h)).toHaveLength(1);
    expect(mail!.subject).toContain(`[tok:${gates[0]!.nonce}]`);
    expect(mail!.body).toContain('0.25');
  });
});

describe('M4 hardening: open item 37, sandbox progress at a live startup', () => {
  const writeEstimates = (h: H, id: string) => h.writer.list(id).filter((w) => w.operation === 'writeEstimate').map((w) => (w.payload as { startDate: string }).startDate);

  it('detected and blocked at once; RETRY redoes the Gate 1 writes, the push, a real PR and a new Gate 2 that notes the sandbox wait (once)', async () => {
    const h = await atGate2(270);
    const sandboxHead = h.store.get('270')!.work.smoke!.head;
    expect(h.store.get('270')!.work).toMatchObject({ hostMode: 'sandbox', trackerMode: 'sandbox' });
    // Nothing to do in sandbox mode.
    expect(await h.workflow.blockSandboxCarryover()).toBe(0);
    const live = goLive(h);
    expect(await h.workflow.blockSandboxCarryover()).toBe(1);
    // Already blocked: not counted again.
    expect(await h.workflow.blockSandboxCarryover()).toBe(0);
    expect(h.store.get('270')!).toMatchObject({ state: 'BLOCKED', failedStep: 'sandbox-carryover' });
    expect(blocked(h, 'existed only in the sandbox')).toHaveLength(1);
    expect(blocked(h, 'nothing exists on GitHub')).toHaveLength(1);
    const startDate = h.store.approvalStart('270');
    h.reply(270, 'RETRY', 'block');
    await h.drain();
    const t = h.store.get('270')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.work).toMatchObject({ hostMode: 'live', trackerMode: 'live', pr: { number: 1 } });
    // The note is for this Gate 2 only.
    expect(t.work.sandboxCarryover).toBeUndefined();
    // The Gate 1 writes again, for real, with the original Start Date.
    expect(writeEstimates(h, '270')).toEqual([startDate, startDate]);
    expect(live.list().map((w) => w.operation)).toEqual(['pushBranch', 'openPullRequest']);
    expect((live.list()[0]!.payload as { sha: string }).sha).toBe(sandboxHead);
    const mails = gate2(h).filter((m) => m.body.includes('redone live'));
    expect(mails).toHaveLength(1);
    expect(mails[0]!.body).toContain('APPROVE hours=');
    // One merge gate is open: the sandbox one was closed.
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE ticket_id = '270' AND gate = 'merge' AND consumed_at IS NULL").get() as { n: number }).n).toBe(1);
    // A later Gate 2 does not repeat the note (the CHANGES loop runs shell phases: sandbox mode until open item 28).
    (h.config as { sandbox: boolean }).sandbox = true;
    const gate2Before = gate2(h).length;
    h.reply(270, 'CHANGES Make it blue', 'merge');
    await h.drain();
    expect(h.store.get('270')!.state).toBe('AWAITING_MERGE');
    // A second Gate 2 was sent (else the check below is vacuous), and only the first carries the note.
    expect(gate2(h).length - gate2Before).toBe(1);
    expect(gate2(h).filter((m) => m.body.includes('redone live'))).toHaveLength(1);
    h.reply(270, 'APPROVE hours=2', 'merge');
    await h.drain();
    expect(h.store.get('270')!.state).toBe('RESOLVED');
    expect(live.list().map((w) => w.operation)).toContain('mergePullRequest');
  });

  it('RETRY redoes the Gate 1 state write with the active state of the item type', async () => {
    const h = await atGate2(272, {
      raw: (r) => (r.workItems.types = { Bug: { states: { new: 'Backlog', active: 'Approved', resolved: 'PRD' } } }),
      detail: { type: 'Bug' },
    });
    goLive(h);
    expect(await h.workflow.blockSandboxCarryover()).toBe(1);
    h.reply(272, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('272')!.state).toBe('AWAITING_MERGE');
    // The sandbox Gate 1 write, then the one redone for real: both the Bug's active state.
    expect(h.writer.list('272').filter((w) => w.operation === 'setState').map((w) => w.payload)).toEqual([{ state: 'Approved' }, { state: 'Approved' }]);
  });

  it('RETRY redoes the Gate 1 state write with its state fields, valued from the stored Start Date', async () => {
    const h = await atGate2(275, { clockStepMs: 1000, raw: (r) => (r.workItems.stateFields = { active: { 'Custom.Approved': '{approvalDate}' } }) });
    const start = h.store.approvalStart('275')!;
    goLive(h);
    expect(await h.workflow.blockSandboxCarryover()).toBe(1);
    h.reply(275, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('275')!.state).toBe('AWAITING_MERGE');
    // The sandbox Gate 1 write, then the one redone for real: both carry the original Start Date, not the RETRY time.
    expect(h.writer.list('275').filter((w) => w.operation === 'setState').map((w) => w.payload)).toEqual([
      { state: 'Active', fields: { 'Custom.Approved': start } },
      { state: 'Active', fields: { 'Custom.Approved': start } },
    ]);
  });

  it('a ticket blocked in MERGING after a sandbox merge is redone the same way', async () => {
    const h = await atGate2(271, { failWrites: { logCompletedWork: 10 } });
    h.reply(271, 'APPROVE', 'merge');
    await h.drain(16);
    expect(h.store.get('271')!).toMatchObject({ state: 'BLOCKED', previousState: 'MERGING' });
    expect(h.store.get('271')!.work.merge!.mergeSha).toBeDefined();
    const live = goLive(h);
    // Already blocked: its own block gate stays, and its RETRY redoes the code-host work.
    expect(await h.workflow.blockSandboxCarryover()).toBe(0);
    h.failWrites.logCompletedWork = 0;
    h.reply(271, 'RETRY', 'block');
    await h.drain();
    const t = h.store.get('271')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.work.merge).toBeUndefined();
    expect(live.list().map((w) => w.operation)).toEqual(['pushBranch', 'openPullRequest']);
  });

  it('a ticket parked in SMOKE_PASSED, approved in sandbox (no push yet): blocked live; RETRY makes the Gate 1 writes, the push and the PR for real', async () => {
    const h = await harness({ codeHost: true });
    const deps = (h.workflow as unknown as { deps: { codeHost?: unknown } }).deps;
    const codeHost = deps.codeHost;
    deps.codeHost = undefined;
    await h.approve(273);
    h.store.setState('273', 'SMOKE_PASSED', 'OPENING_PR');
    deps.codeHost = codeHost;
    expect(h.store.get('273')!.work.hostMode).toBeUndefined();
    const live = goLive(h);
    expect(await h.workflow.blockSandboxCarryover()).toBe(1);
    expect(h.store.get('273')!).toMatchObject({ state: 'BLOCKED', failedStep: 'sandbox-carryover', previousState: 'SMOKE_PASSED' });
    // Resuming parked tickets after the check finds nothing to resume.
    expect(h.workflow.resumeParked()).toBe(0);
    h.reply(273, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('273')!.state).toBe('AWAITING_MERGE');
    expect(writeEstimates(h, '273')).toHaveLength(2);
    expect(live.list().map((w) => w.operation)).toEqual(['pushBranch', 'openPullRequest']);
  });

  it('RETRY in sandbox mode is refused (the block stays); a reassigned ticket goes REASSIGNED with nothing written', async () => {
    const h = await atGate2(274);
    const live = goLive(h);
    await h.workflow.blockSandboxCarryover();
    (h.config as { sandbox: boolean }).sandbox = true;
    h.reply(274, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('274')!).toMatchObject({ state: 'BLOCKED', failedStep: 'sandbox-carryover' });
    expect(h.store.openGateForTicket('274', 'block')).not.toBeNull();
    expect(logged(h, 'gate.reply-rejected').map((l) => String((l.data as { message: string }).message))).toEqual([expect.stringContaining('live mode')]);
    (h.config as { sandbox: boolean }).sandbox = false;
    h.assignee.email = 'someone@example.com';
    h.reply(274, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('274')!.state).toBe('REASSIGNED');
    expect(writeEstimates(h, '274')).toHaveLength(1);
    expect(live.list()).toEqual([]);
  });

  it('a Gate 1 write that fails during the RETRY: the replay completes with one live push and one live PR', async () => {
    const h = await atGate2(275);
    const live = goLive(h);
    await h.workflow.blockSandboxCarryover();
    h.failWrites.writeEstimate = 1;
    h.reply(275, 'RETRY', 'block');
    await h.drain();
    expect(h.events()).toContain('event.failed');
    expect(h.store.get('275')!.state).toBe('AWAITING_MERGE');
    expect(live.list().map((w) => w.operation)).toEqual(['pushBranch', 'openPullRequest']);
  });
});

describe('M4 hardening: open item 37, a live phase never continues from sandbox records', () => {
  it('APPROVE in live mode on a sandbox PR blocks at once (sandbox-carryover); nothing merged', async () => {
    const h = await atGate2(272);
    const live = goLive(h);
    h.reply(272, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('272')!).toMatchObject({ state: 'BLOCKED', failedStep: 'sandbox-carryover' });
    expect(live.list()).toEqual([]);
  });
});

describe('M4 hardening: open item 38, a rebuilt branch is never force-pushed', () => {
  it('a history that no longer contains what was pushed goes to <branch>-2 and a new PR; the old PR is closed once', async () => {
    const h = await atGate2(280);
    const t0 = h.store.get('280')!;
    const branch = t0.branch!;
    // The ticket's work was rebuilt elsewhere: what was pushed is no longer in its history.
    h.store.saveWork('280', { ...t0.work, pushedHead: 'e'.repeat(40) });
    const crash = crashOnce(h, (w) => w.pushBranch !== undefined && w.supersededPrs === undefined && w.pr?.number === 2);
    h.reply(280, 'CHANGES Make it blue', 'merge');
    await h.drain();
    const t = h.store.get('280')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.work).toMatchObject({ pushBranch: `${branch}-2`, branchGeneration: 2, pr: { number: 2 } });
    expect(crash.fired).toBe(true);
    expect(t.work.supersededPrs).toBeUndefined();
    const pushes = writes(h, 'pushBranch').map((w) => w.payload as { branch: string; force?: unknown });
    expect(pushes.map((p) => p.branch)).toEqual([branch, `${branch}-2`]);
    expect(pushes.every((p) => p.force === undefined)).toBe(true);
    expect((await h.host.getPullRequest(2)).headBranch).toBe(`${branch}-2`);
    // Closed once, with a pointer to the new PR, despite the crash after the close.
    const closes = writes(h, 'closePullRequest');
    expect(closes).toHaveLength(1);
    expect((closes[0]!.payload as { comment: string }).comment).toContain('#2');
    expect((await h.host.getPullRequest(1)).state).toBe('closed');
    expect(h.events()).toContain('pr.branch-diverged');
    h.reply(280, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('280')!.state).toBe('RESOLVED');
    expect((await h.host.getPullRequest(2)).state).toBe('merged');
  });

  it('a crash between saving the new PR and closing the old one: the replay closes it once', async () => {
    const h = await atGate2(282);
    h.store.saveWork('282', { ...h.store.get('282')!.work, pushedHead: 'e'.repeat(40) });
    h.host.failWith.close = [new Error('crash before the close')];
    h.reply(282, 'CHANGES Make it blue', 'merge');
    await h.drain();
    expect(h.store.get('282')!.state).toBe('AWAITING_MERGE');
    expect(writes(h, 'openPullRequest')).toHaveLength(2);
    expect(writes(h, 'closePullRequest')).toHaveLength(1);
    expect(h.host.calls.filter((c) => c === 'close')).toHaveLength(2);
    expect((await h.host.getPullRequest(1)).state).toBe('closed');
  });

  /** Makes the next CHANGES reply rebuild the branch: what was pushed is no longer in the ticket's history. */
  const diverge = (h: H, id: string) => h.store.saveWork(id, { ...h.store.get(id)!.work, pushedHead: 'e'.repeat(40) });
  const api = (status: number, options: ConstructorParameters<typeof CodeHostApiError>[2] = {}) => new CodeHostApiError(`HTTP ${status}`, status, options);

  it("a superseded PR from a branch that is not the ticket's is never closed: logged and dropped", async () => {
    const h = await atGate2(283);
    diverge(h, '283');
    h.host.patch(1, { head_branch: 'someone/else' });
    h.reply(283, 'CHANGES Make it blue', 'merge');
    await h.drain();
    const t = h.store.get('283')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.work.supersededPrs).toBeUndefined();
    expect(writes(h, 'closePullRequest')).toEqual([]);
    expect((await h.host.getPullRequest(1)).state).toBe('open');
    expect(logged(h, 'pr.superseded-skipped')[0]!.data).toMatchObject({ pr: 1, headBranch: 'someone/else' });
  });

  it.each([
    ['closing', 'close', 403],
    ['reading', 'get', 404],
  ])('a permanent refusal %s a superseded PR is logged and dropped; the new PR and Gate 2 go on', async (_what, op, status) => {
    const h = await atGate2(284);
    diverge(h, '284');
    h.host.failWith[op] = [api(status)];
    h.reply(284, 'CHANGES Make it blue', 'merge');
    await h.drain();
    const t = h.store.get('284')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.work).toMatchObject({ pr: { number: 2 } });
    expect(t.work.supersededPrs).toBeUndefined();
    expect(logged(h, 'pr.superseded-close-failed')[0]).toMatchObject({ level: 'warn', data: { pr: 1, status } });
    expect(gate2(h)).toHaveLength(2);
  });

  it('an auth failure while closing a superseded PR still blocks', async () => {
    const h = await atGate2(285);
    diverge(h, '285');
    h.host.failWith.close = [api(401, { authFailed: true })];
    h.reply(285, 'CHANGES Make it blue', 'merge');
    await h.drain();
    expect(h.store.get('285')!).toMatchObject({ state: 'BLOCKED', failedStep: 'code-host-auth' });
    expect(h.store.get('285')!.work.supersededPrs).toEqual([expect.objectContaining({ number: 1 })]);
  });

  it('two superseded PRs, one already closed, and the new PR itself in the list: only the open old one is closed', async () => {
    const h = await atGate2(286);
    const t0 = h.store.get('286')!;
    const branch = t0.branch!;
    // An older rebuild's PR (#2), closed since; the new PR will be #3.
    await h.host.pushBranch({ dir: '/w', url: 'u', branch: `${branch}-7`, sha: 'f'.repeat(40) });
    const older = await h.host.openPullRequest({ headBranch: `${branch}-7`, baseBranch: 'develop', title: 't', body: '' });
    h.host.close(older.number);
    h.store.saveWork('286', {
      ...t0.work,
      pushedHead: 'e'.repeat(40),
      supersededPrs: [
        { number: older.number, url: older.url },
        { number: 3, url: 'sandbox://example-org/example-repo/pull/3' },
      ],
    });
    h.reply(286, 'CHANGES Make it blue', 'merge');
    await h.drain();
    const t = h.store.get('286')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.work.pr!.number).toBe(3);
    expect(t.work.supersededPrs).toBeUndefined();
    expect(writes(h, 'closePullRequest').map((w) => w.target)).toEqual(['pr #1']);
    expect((await h.host.getPullRequest(1)).state).toBe('closed');
    expect((await h.host.getPullRequest(3)).state).toBe('open');
  });

  it('a live ticket whose branch was lost before its first push keeps its modes on RETRY: the pr phase is not taken for sandbox carryover', async () => {
    let h!: H;
    let live: ScriptedCodeHost | undefined;
    // The re-implemented work's smoke test switches to live mode, so the pr phase after it runs live.
    h = await harness({
      codeHost: true,
      smokes: [
        passed(),
        () => {
          live = goLive(h);
          return ok(passed());
        },
      ],
    });
    const deps = (h.workflow as unknown as { deps: { codeHost?: unknown; writer: { writeEstimate: (...a: never[]) => Promise<void> } } }).deps;
    const codeHost = deps.codeHost;
    deps.codeHost = undefined;
    // Gate 1 approved live (its tracker writes are real); the shell phases after it run in sandbox mode (open item 28).
    const config = h.config as { sandbox: boolean };
    const writeEstimate = deps.writer.writeEstimate;
    deps.writer.writeEstimate = async (...a) => {
      await writeEstimate(...a);
      config.sandbox = false;
    };
    const save = h.store.saveWork.bind(h.store);
    h.store.saveWork = (id, w) => {
      save(id, w);
      if (w.trackerMode) config.sandbox = true;
    };
    await h.approve(287);
    h.store.saveWork = save;
    expect(h.store.get('287')!.work.trackerMode).toBe('live');
    // No code host yet: parked before the push.
    expect(h.store.get('287')!.state).toBe('OPENING_PR');
    expect(h.store.get('287')!.work.pushedHead).toBeUndefined();
    deps.codeHost = codeHost;
    const branch = h.store.get('287')!.branch!;
    execFileSync('git', ['-C', h.cloneDir, 'worktree', 'remove', '--force', path.join(h.workspace, 'worktrees', '287')]);
    execFileSync('git', ['-C', h.cloneDir, 'branch', '-D', branch]);
    const trusted = h.store.trustedClone()!;
    const refs = { ...trusted.refs };
    delete refs[`refs/heads/${branch}`];
    h.store.setTrustedClone({ ...trusted, refs });
    h.inbox.recordPhase('287:pr:again', { ticketId: '287', phase: 'pr' });
    await h.drain();
    expect(h.store.get('287')!).toMatchObject({ state: 'BLOCKED', failedStep: 'worktree', work: { branchLost: true, trackerMode: 'live' } });
    h.reply(287, 'RETRY', 'block');
    await h.drain(16);
    const t = h.store.get('287')!;
    expect(live).toBeDefined();
    expect(t.failedStep).not.toBe('sandbox-carryover');
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.work).toMatchObject({ trackerMode: 'live', hostMode: 'live' });
    expect(live!.list().map((w) => w.operation)).toEqual(['pushBranch', 'openPullRequest']);
    expect(blocked(h, 'nothing exists on GitHub')).toEqual([]);
    expect(gate2(h).filter((m) => m.body.includes('redone live'))).toEqual([]);
  });

  it('a lost branch: RETRY implements again from the base; the new history goes to <branch>-2 with a new PR, the old PR closed', async () => {
    const h = await atGate2(281);
    const t0 = h.store.get('281')!;
    const branch = t0.branch!;
    // The branch goes with a re-created clone (its trusted state starts again without it).
    execFileSync('git', ['-C', h.cloneDir, 'worktree', 'remove', '--force', path.join(h.workspace, 'worktrees', '281')]);
    execFileSync('git', ['-C', h.cloneDir, 'branch', '-D', branch]);
    const trusted = h.store.trustedClone()!;
    const refs = { ...trusted.refs };
    delete refs[`refs/heads/${branch}`];
    h.store.setTrustedClone({ ...trusted, refs });
    h.reply(281, 'CHANGES Make it blue', 'merge');
    await h.drain();
    expect(h.store.get('281')!).toMatchObject({ state: 'BLOCKED', failedStep: 'worktree' });
    expect(h.store.get('281')!.work.branchLost).toBe(true);
    // Another commit time, so the re-implemented commit differs from the pushed one.
    process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = '2026-02-02T10:00:00Z';
    try {
      h.reply(281, 'RETRY', 'block');
      await h.drain(16);
    } finally {
      delete process.env.GIT_AUTHOR_DATE;
      delete process.env.GIT_COMMITTER_DATE;
    }
    const t = h.store.get('281')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(h.count.implement).toBe(2);
    expect(t.work).toMatchObject({ pushBranch: `${branch}-2`, pr: { number: 2 } });
    expect(writes(h, 'pushBranch').map((w) => (w.payload as { branch: string }).branch)).toEqual([branch, `${branch}-2`]);
    expect(writes(h, 'closePullRequest')).toHaveLength(1);
    expect((await h.host.getPullRequest(1)).state).toBe('closed');
  });
});

describe('M4 hardening: metrics and the Finish Date at the merge', () => {
  it('a failed Finish Date write: the replay writes the same date (the merge time), once', async () => {
    const h = await atGate2(290, { failFinishDate: 1, clockStepMs: 60_000 });
    h.reply(290, 'APPROVE', 'merge');
    await h.drain();
    const t = h.store.get('290')!;
    expect(t.state).toBe('RESOLVED');
    expect(h.finishDateAttempts).toEqual([t.work.completedAt, t.work.completedAt]);
    expect(h.writer.list('290').filter((w) => w.operation === 'writeFinishDate').map((w) => w.payload)).toEqual([{ finishDate: t.work.completedAt }]);
    expect(writes(h, 'mergePullRequest')).toHaveLength(1);
  });

  it('a diff that cannot be read leaves the line counts null; the ticket resolves', async () => {
    const h = await atGate2(291);
    h.work.worktrees.numstat = async () => {
      throw new Error('git diff failed');
    };
    h.reply(291, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('291')!.state).toBe('RESOLVED');
    expect(new MetricsStore(h.db).get('291')).toMatchObject({ loc: null, estimateHours: 2 });
    expect(logged(h, 'metrics.loc-failed')[0]!.level).toBe('warn');
  });

  it('a worktree that cannot be prepared after the merge: metrics with null line counts, the ticket resolves', async () => {
    const h = await atGate2(292);
    h.host.afterMerge = () => {
      h.work.worktrees.ensure = async () => {
        throw new Error('disk full');
      };
    };
    h.reply(292, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('292')!.state).toBe('RESOLVED');
    expect(new MetricsStore(h.db).get('292')).toMatchObject({ loc: null });
    expect(h.events()).toContain('merge.worktree-unavailable');
  });

  it('with a moving clock, the durations are non-zero and consistent at the merge', async () => {
    const h = await atGate2(293, { clockStepMs: 60_000 });
    h.reply(293, 'APPROVE', 'merge');
    await h.drain();
    const m = new MetricsStore(h.db).get('293')!;
    for (const v of [m.elapsedMs, m.analyzeMs, m.gateWaitMs, m.implementLoopMs, m.smokeMs]) expect(v).toBeGreaterThan(0);
    expect(m.elapsedMs).toBe(Date.parse(m.completedAt) - Date.parse(m.startedAt!));
    expect(m.elapsedMs!).toBeGreaterThan(m.analyzeMs! + m.gateWaitMs! + m.smokeMs!);
  });
});
