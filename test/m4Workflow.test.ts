import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { measuredHours, trackingMarker } from '../src/core/codeHostText.js';
import { MetricsStore } from '../src/storage/metricsStore.js';
import { cleanupDirs, dirs, failed, harness, MONDAY_10, ok, passed, PNG } from './helpers/workflowHarness.js';
import { workItem } from './helpers/fixtures.js';

afterEach(cleanupDirs);

type H = Awaited<ReturnType<typeof harness>>;

const gate2 = (h: H) => h.outbox().filter((m) => m.subject.includes('Ready to merge'));
const OPS: Record<string, string> = { push: 'pushBranch', open: 'openPullRequest', edit: 'editPullRequest', merge: 'mergePullRequest', editIssue: 'editIssueBody' };
const writes = (h: H, op?: keyof typeof OPS) => h.host.list().filter((w) => !op || w.operation === OPS[op]);
const branches = (h: H) => execFileSync('git', ['-C', h.cloneDir, 'branch', '--format=%(refname:short)'], { encoding: 'utf8' }).split('\n').filter(Boolean);

/** A ticket taken to Gate 2 (AWAITING_MERGE). */
async function atGate2(id: number, opts: Parameters<typeof harness>[0] = {}): Promise<H> {
  const h = await harness({ codeHost: true, ...opts });
  await h.approve(id);
  expect(h.store.get(String(id))!.state).toBe('AWAITING_MERGE');
  return h;
}

describe('M4 workflow: PR, Gate 2 and merge (sandbox code host, real git)', () => {
  it('end to end with two approvals: push, PR from templates, Gate 2, squash merge, tracker writes, metrics, worktree removed', async () => {
    const h = await atGate2(60);
    const t = h.store.get('60')!;
    const head = t.work.smoke!.head;
    // One push of the reviewed and smoke-tested HEAD to the ticket branch, at the explicit URL.
    expect(writes(h, 'push').map((w) => w.payload)).toEqual([{ url: h.upstream, branch: t.branch, sha: head }]);
    expect(t.work.pushedHead).toBe(head);
    // The PR from the default templates.
    const pr = await h.host.getPullRequest(1);
    expect(pr).toMatchObject({ state: 'open', headBranch: t.branch, baseBranch: 'develop', headSha: head, title: 'AB#60 - Item 60' });
    expect(pr.body).toContain('/_workitems/edit/60');
    expect(pr.body).toContain('Add a filter');
    expect(t.work.pr).toEqual({ number: 1, url: pr.url });
    // Gate 2: the PR link, the hours to log, the replies; no separate notices.
    expect(h.notes).toEqual([]);
    const [mail] = gate2(h);
    expect(mail!.subject).toMatch(/^\[Ticket Agent\] #60 Ready to merge — Item 60 \[tok:[^\]]+\]$/);
    expect(mail!.body).toContain(pr.url);
    expect(mail!.body).toContain('0.25');
    expect(mail!.body).toContain('APPROVE hours=');
    expect(mail!.body).toContain('CHANGES');
    expect(mail!.body).toContain('sets the ticket to Resolved.');
    expect(h.outbox().find((m) => m.subject.includes('Estimate'))!.body).toContain('Approving sets the ticket to Active,');

    h.reply(60, 'APPROVE', 'merge');
    await h.drain();
    const done = h.store.get('60')!;
    expect(done.state).toBe('RESOLVED');
    // The squash merge, pinned to the tested HEAD, subject ending with the PR number.
    const [merge] = writes(h, 'merge');
    expect(merge!.payload).toMatchObject({ subject: 'AB#60 - Item 60 (#1)', expectedHeadSha: head });
    expect((await h.host.getPullRequest(1)).state).toBe('merged');
    // Tracker: Completed Work with Remaining Work 0, the Finish Date (the merge), Resolved, in that order after the Gate 1 writes.
    expect(h.writer.list('60').map((w) => [w.operation, w.operation === 'addHtmlComment' ? 'html' : w.payload])).toEqual([
      ['setState', { state: 'Active' }],
      ['writeEstimate', { hours: 2, startDate: MONDAY_10.toISOString() }],
      // The acceptance test evidence (no screenshot kept in this run: no upload), then the resolution.
      ['addHtmlComment', 'html'],
      ['logCompletedWork', { hours: 0.25, remainingWork: 0 }],
      ['writeFinishDate', { finishDate: MONDAY_10.toISOString() }],
      ['setState', { state: 'Resolved' }],
    ]);
    expect(new MetricsStore(h.db).get('60')).toMatchObject({ completedAt: MONDAY_10.toISOString(), loc: { prodAdded: 1, filesChanged: 1 } });
    // Open item 26: the worktree and its local branch are gone.
    expect(existsSync(path.join(h.workspace, 'worktrees', '60'))).toBe(false);
    expect(branches(h)).not.toContain(done.branch);
    // The identity was checked before every write (push, open, merge).
    expect(h.identity.calls).toBeGreaterThanOrEqual(writes(h).length);
    expect(h.events()).toEqual(expect.arrayContaining(['pr.pushed', 'pr.opened', 'gate.sent', 'ticket.merge-approved', 'merge.merged', 'ticket.resolved']));
    expect(h.inbox.pendingCount()).toBe(0);
  });

  it('a type with its own states: Gate 1 APPROVE writes its active state and the completion its resolved state, and the gate emails name them', async () => {
    const h = await atGate2(61, {
      raw: (r) => (r.workItems.types = { bug: { states: { new: 'Backlog', active: 'Approved', resolved: 'PRD' } } }),
      detail: { type: 'Bug' },
    });
    const gate1 = h.outbox().find((m) => m.subject.includes('Estimate'))!;
    expect(gate1.body).toContain('Approving sets the ticket to Approved,');
    expect(gate2(h)[0]!.body).toContain('sets the ticket to PRD.');
    h.reply(61, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('61')!.state).toBe('RESOLVED');
    expect(h.writer.list('61').filter((w) => w.operation === 'setState').map((w) => w.payload)).toEqual([{ state: 'Approved' }, { state: 'PRD' }]);
  });

  it('APPROVE hours=<n> overrides the measured hours; with a moving clock the measured hours come from the Start Date to Gate 2', async () => {
    // One minute per clock reading: the gate opens well past the Start Date, inside the run window.
    const h = await atGate2(61, { clockStepMs: 60_000 });
    const gate = h.store.openGateForTicket('61', 'merge')!;
    const start = h.store.approvalStart('61')!;
    // The harness clock starts Monday 10:00 UTC and moves a minute per reading: all inside the weekday window.
    const measured = measuredHours(start, gate.sentAt, { window: { ...h.config.schedule.runWindow, holidays: h.config.schedule.holidays }, timeZone: h.config.timezone });
    expect(measured.hours).toBeGreaterThan(0.25);
    expect(gate2(h)[0]!.body).toContain(String(measured.hours));
    h.reply(61, 'APPROVE hours=3.5', 'merge');
    await h.drain();
    expect(h.store.get('61')!.state).toBe('RESOLVED');
    expect(h.writer.list('61').find((w) => w.operation === 'logCompletedWork')!.payload).toEqual({ hours: 3.5, remainingWork: 0 });
    expect(h.store.get('61')!.work.merge).toMatchObject({ hours: 3.5, hoursOverridden: true });
  });

  /**
   * Ticket `id` taken to Gate 2 across a night, with a runner-like window: weekdays 08:00-19:00 in Buenos Aires
   * (UTC-3, no DST), no holidays. Gate 1 APPROVE (the Start Date) at Tue 2026-12-08 13:32:25 local; the
   * orchestrator is off overnight, so once the approval is recorded the clock reads Wed 08:37:44 local, when the
   * work goes on and Gate 2 opens. In the window: Tue 13:32:25-19:00:00 (5 h 27 min 35 s = 19 655 s) + Wed
   * 08:00:00-08:37:44 (37 min 44 s = 2 264 s) = 21 919 s = 6.09 h -> 6 h at the nearest quarter (wall clock:
   * 19 h 05 min -> 19 h).
   */
  async function overnightAtGate2(id: number): Promise<H> {
    const approvedAt = new Date('2026-12-08T16:32:25Z');
    const gate2At = new Date('2026-12-09T11:37:44Z');
    let approved = (): boolean => false;
    const h = await harness({
      codeHost: true,
      now: () => (approved() ? gate2At : approvedAt),
      raw: (raw) => {
        raw.timezone = 'America/Argentina/Buenos_Aires';
        raw.schedule.runWindow = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '08:00', end: '19:00' };
        raw.schedule.holidays = [];
      },
    });
    approved = () => h.store.approvalStart(String(id)) !== null;
    h.inbox.recordNewAssignment(workItem(id));
    await h.worker.tick();
    h.reply(id, 'APPROVE', 'estimate');
    await h.drain();
    expect(h.store.approvalStart(String(id))).toBe(approvedAt.toISOString());
    expect(h.store.get(String(id))!.state).toBe('AWAITING_MERGE');
    expect(h.store.openGateForTicket(String(id), 'merge')!.sentAt).toBe(gate2At.toISOString());
    return h;
  }

  const loggedHours = (h: H, id: number) => h.writer.list(String(id)).find((w) => w.operation === 'logCompletedWork')!.payload;

  it('the measured hours count only run-window time: a night between Gate 1 and Gate 2 is left out', async () => {
    const h = await overnightAtGate2(63);
    const mail = gate2(h)[0]!;
    expect(mail.body).toContain('<strong>6 h</strong>');
    expect(mail.body).toContain('measured: 6.09 h of run-window time');
    const gate = h.store.openGateForTicket('63', 'merge')!;
    expect(h.store.get('63')!.work.gate2Hours).toEqual({ nonce: gate.nonce, hours: 6, ms: 21_919_000, start: '2026-12-08T16:32:25.000Z', end: gate.sentAt });
    h.reply(63, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('63')!.state).toBe('RESOLVED');
    expect(loggedHours(h, 63)).toEqual({ hours: 6, remainingWork: 0 });
    expect(h.store.get('63')!.work.merge).toMatchObject({ hours: 6, hoursOverridden: false });
  });

  it('APPROVE logs the hours frozen at Gate 2 even when the run window or holidays change in between', async () => {
    const h = await overnightAtGate2(64);
    expect(gate2(h)[0]!.body).toContain('<strong>6 h</strong>');
    // After the email: Tue 2026-12-08 becomes a holiday and the window shrinks. Recomputing would now give
    // Wed 08:00-08:30 only (0.5 h); the emailed 6 h must still be what is logged.
    h.config.schedule.holidays.push('2026-12-08');
    h.config.schedule.runWindow.end = '08:30';
    h.reply(64, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('64')!.state).toBe('RESOLVED');
    expect(loggedHours(h, 64)).toEqual({ hours: 6, remainingWork: 0 });
    expect(h.events()).not.toContain('gate.hours-recomputed');
  });

  it('a Gate 2 opened before the hours were stored (no frozen value): APPROVE measures with the current window', async () => {
    const h = await overnightAtGate2(65);
    // As left by a version that did not store the measurement.
    const { gate2Hours: _dropped, ...legacy } = h.store.get('65')!.work;
    h.store.saveWork('65', legacy);
    // With Tue 2026-12-08 a holiday by now, only Wed 08:00:00-08:37:44 counts: 2 264 s = 0.63 h -> 0.75 h.
    h.config.schedule.holidays.push('2026-12-08');
    h.reply(65, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('65')!.state).toBe('RESOLVED');
    expect(loggedHours(h, 65)).toEqual({ hours: 0.75, remainingWork: 0 });
    expect(h.events()).toContain('gate.hours-recomputed');
  });

  it('APPROVE slot= and hours= above the limit are refused; the gate stays open', async () => {
    const h = await atGate2(62);
    h.reply(62, 'APPROVE slot=1', 'merge');
    await h.drain();
    h.reply(62, 'APPROVE hours=999', 'merge');
    await h.drain();
    expect(h.store.get('62')!.state).toBe('AWAITING_MERGE');
    expect(h.store.openGateForTicket('62', 'merge')).not.toBeNull();
    expect(writes(h, 'merge')).toEqual([]);
  });

  it('a gh account that is not owner.githubAccount blocks before any write; RETRY after switching back continues', async () => {
    const h = await harness({ codeHost: true });
    h.identity.login = 'someone-else';
    await h.approve(63);
    expect(h.store.get('63')!).toMatchObject({ state: 'BLOCKED', failedStep: 'code-host-identity' });
    expect(writes(h)).toEqual([]);
    expect(h.events()).toContain('codehost.identity-mismatch');
    h.identity.login = 'example-owner';
    h.reply(63, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('63')!.state).toBe('AWAITING_MERGE');
    expect(writes(h, 'push')).toHaveLength(1);
  });

  it('an identity mismatch at the merge blocks without merging; RETRY merges once', async () => {
    const h = await atGate2(64);
    h.identity.login = 'someone-else';
    h.reply(64, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('64')!).toMatchObject({ state: 'BLOCKED', failedStep: 'code-host-identity' });
    expect(writes(h, 'merge')).toEqual([]);
    h.identity.login = 'example-owner';
    h.reply(64, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('64')!.state).toBe('RESOLVED');
    expect(writes(h, 'merge')).toHaveLength(1);
  });

  it('a push URL that is a protected remote is refused at once: nothing pushed', async () => {
    const h = await harness({ codeHost: true });
    h.codeHostDeps.protectedUrls = [`${h.upstream}/`];
    await h.approve(65);
    expect(h.store.get('65')!).toMatchObject({ state: 'BLOCKED', failedStep: 'protected-remote' });
    expect(writes(h)).toEqual([]);
    expect(h.events()).toContain('push.refused');
  });

  it('a PR head that is not the tested HEAD blocks the merge; restored, RETRY merges', async () => {
    const h = await atGate2(66);
    const head = h.store.get('66')!.work.smoke!.head;
    h.host.moveHead(1, 'f'.repeat(40));
    h.reply(66, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('66')!).toMatchObject({ state: 'BLOCKED', failedStep: 'pr-head-mismatch' });
    expect(writes(h, 'merge')).toEqual([]);
    h.host.moveHead(1, head);
    h.reply(66, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('66')!.state).toBe('RESOLVED');
  });

  it('a PR closed without merging blocks at once', async () => {
    const h = await atGate2(67);
    h.host.close(1);
    h.reply(67, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('67')!).toMatchObject({ state: 'BLOCKED', failedStep: 'pr-closed' });
    expect(writes(h, 'merge')).toEqual([]);
  });

  it('a reassignment found at APPROVE: REASSIGNED, nothing merged, nothing written to the tracker', async () => {
    const h = await atGate2(68);
    h.assignee.email = 'someone@example.com';
    h.reply(68, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('68')!.state).toBe('REASSIGNED');
    expect(writes(h, 'merge')).toEqual([]);
    expect(h.writer.list('68').map((w) => w.operation)).not.toContain('logCompletedWork');
  });

  it('a repository workflow that rewrites the title and body: re-set until stable, logged, and checked again before the merge', async () => {
    const h = await harness({ codeHost: true });
    h.host.rewrites = 2;
    await h.approve(69);
    expect(h.store.get('69')!.state).toBe('AWAITING_MERGE');
    const pr = await h.host.getPullRequest(1);
    expect(pr.title).toBe('AB#69 - Item 69');
    expect(h.logger.lines.filter((l) => l.event === 'pr.reasserted')).toHaveLength(2);
    expect(h.events()).toContain('pr.text-settled');
    expect(h.sleeps.length).toBeGreaterThan(0);
    expect(gate2(h)[0]!.body).not.toContain('kept rewriting');
    // Rewritten again while the gate waited: set back right before the merge.
    h.host.rewrite(1, 'Workflow title', 'Workflow body');
    h.reply(69, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('69')!.state).toBe('RESOLVED');
    expect(h.logger.lines.some((l) => l.event === 'pr.reasserted' && (l.data as { when?: string }).when === 'before-merge')).toBe(true);
    expect((await h.host.getPullRequest(1)).title).toBe('AB#69 - Item 69');
  });

  it('a title that never settles within reassertMinutes: Gate 2 says so, the wait is bounded', async () => {
    const h = await harness({ codeHost: true, raw: (r) => (r.codeHost.pullRequest = { reassertMinutes: 1, settleSeconds: 30 }) });
    h.host.rewrites = 1000;
    await h.approve(70);
    expect(h.store.get('70')!.state).toBe('AWAITING_MERGE');
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(60_000);
    expect(h.events()).toContain('pr.text-unsettled');
    expect(gate2(h)[0]!.body).toContain('kept rewriting');
  });

  it('a merge whose answer is lost is detected by reading the PR: merged once, never twice', async () => {
    const h = await atGate2(71);
    h.host.loseMergeAnswer = true;
    h.reply(71, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('71')!.state).toBe('RESOLVED');
    expect(writes(h, 'merge')).toHaveLength(1);
    expect(h.events()).toContain('merge.merged-despite-error');
  });

  it('a crash after the merge and before its sha was saved: the replay takes the sha of the merged PR, no second merge', async () => {
    const h = await atGate2(72);
    const save = h.store.saveWork.bind(h.store);
    let crashed = false;
    h.store.saveWork = ((id: string, w: Parameters<typeof save>[1]) => {
      if (w.merge?.mergeSha && !crashed) {
        crashed = true;
        throw new Error('crash after the merge');
      }
      return save(id, w);
    }) as typeof h.store.saveWork;
    h.reply(72, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('72')!.state).toBe('RESOLVED');
    expect(writes(h, 'merge')).toHaveLength(1);
    expect(h.events()).toContain('merge.already-merged');
    expect(h.store.get('72')!.work.merge!.mergeSha).toBe((await h.host.getPullRequest(1)).mergeSha);
  });

  it('a failed tracker write after the merge: the replay continues from it (no second merge, the Finish Date once)', async () => {
    const h = await atGate2(73, { failWrites: { setState: 1 } });
    h.reply(73, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('73')!.state).toBe('RESOLVED');
    expect(writes(h, 'merge')).toHaveLength(1);
    expect(h.events()).toContain('event.failed');
    // The writes before the failed one are idempotent; the Finish Date is written once.
    expect(h.writer.list('73').filter((w) => w.operation === 'writeFinishDate')).toHaveLength(1);
  });

  it('state fields: the resolved state carries the merge date in the same write, and a retry after a refused state change writes the recorded merge date, not the retry time', async () => {
    const DUE = 'Microsoft.VSTS.Scheduling.DueDate';
    const h = await atGate2(76, {
      clockStepMs: 1000,
      failWrites: { setState: 1 },
      raw: (r) => (r.workItems.types = { Bug: { states: { new: 'Backlog', active: 'Approved', resolved: 'DEV' }, stateFields: { resolved: { [DUE]: '{mergeDate}' } } } }),
      detail: { type: 'Bug' },
    });
    expect(gate2(h)[0]!.body).toContain(`sets the ticket to DEV, writing ${DUE} = the merge date in the same update.`);
    expect(h.outbox().find((m) => m.subject.includes('Estimate'))!.body).toContain('Approving sets the ticket to Approved, with');
    h.reply(76, 'APPROVE', 'merge');
    await h.drain();
    const t = h.store.get('76')!;
    expect(t.state).toBe('RESOLVED');
    expect(h.events()).toContain('event.failed');
    expect(writes(h, 'merge')).toHaveLength(1);
    const mergedAt = t.work.merge!.mergedAt!;
    expect(mergedAt).toBe(t.work.completedAt);
    const states = h.writer.list('76').filter((w) => w.operation === 'setState');
    // Gate 1 has no fields configured; the refused attempt is not recorded; the retry sends the state and the field together.
    expect(states.map((w) => w.payload)).toEqual([{ state: 'Approved' }, { state: 'DEV', fields: { [DUE]: mergedAt } }]);
    expect(Date.parse(states[1]!.recordedAt)).toBeGreaterThan(Date.parse(mergedAt));
  });

  it('state fields: the active state at Gate 1 APPROVE carries the approval date (the Start Date), and Gate 1 names the field', async () => {
    const h = await atGate2(78, { raw: (r) => (r.workItems.stateFields = { active: { 'Custom.Approved': '{approvalDate}' } }) });
    expect(h.outbox().find((m) => m.subject.includes('Estimate'))!.body).toContain('Approving sets the ticket to Active, writing Custom.Approved = the approval date in the same update, with');
    expect(h.writer.list('78').find((w) => w.operation === 'setState')!.payload).toEqual({ state: 'Active', fields: { 'Custom.Approved': h.store.approvalStart('78') } });
  });

  it('state fields: a merge recorded before v0.21 (no mergedAt) gets the time of its first resolved write, kept for later retries', async () => {
    const DUE = 'Microsoft.VSTS.Scheduling.DueDate';
    const h = await atGate2(77, { clockStepMs: 1000, failWrites: { setState: 2 }, raw: (r) => (r.workItems.stateFields = { resolved: { [DUE]: '{mergeDate}' } }) });
    h.reply(77, 'APPROVE', 'merge');
    // Merge done, then drop mergedAt as an older version would have recorded it.
    const realSave = h.store.saveWork.bind(h.store);
    let dropped = false;
    h.store.saveWork = ((id: string, work: Parameters<typeof realSave>[1]) => {
      if (!dropped && work.merge?.mergeSha && work.merge.mergedAt) {
        dropped = true;
        return realSave(id, { ...work, merge: { ...work.merge, mergedAt: undefined } });
      }
      return realSave(id, work);
    }) as typeof h.store.saveWork;
    await h.drain();
    const t = h.store.get('77')!;
    expect(t.state).toBe('RESOLVED');
    // Two refused attempts, then the accepted one: all three send the time persisted by the first, though the clock moved.
    const sent = h.setStateAttempts.filter((a) => a.state === 'Resolved').map((a) => a.fields?.[DUE]);
    expect(sent).toHaveLength(3);
    expect(Date.parse(sent[0]!)).toBeGreaterThan(Date.parse(t.work.completedAt!));
    expect(sent).toEqual([sent[0], sent[0], sent[0]]);
    expect(t.work.merge!.mergedAt).toBe(sent[0]);
    expect(h.writer.list('77').filter((w) => w.operation === 'setState').at(-1)!.payload).toEqual({ state: 'Resolved', fields: { [DUE]: sent[0] } });
  });

  it('state fields: a Gate 1 APPROVE whose state write is refused sends the same {approvalDate} on the retry', async () => {
    const h = await atGate2(79, { clockStepMs: 1000, failWrites: { setStateActive: 1 }, raw: (r) => (r.workItems.stateFields = { active: { 'Custom.Approved': '{approvalDate}' } }) });
    expect(h.events()).toContain('event.failed');
    const start = h.store.approvalStart('79')!;
    expect(h.setStateAttempts.filter((a) => a.state === 'Active')).toEqual([
      { state: 'Active', fields: { 'Custom.Approved': start } },
      { state: 'Active', fields: { 'Custom.Approved': start } },
    ]);
    expect(h.writer.list('79').find((w) => w.operation === 'setState')!.payload).toEqual({ state: 'Active', fields: { 'Custom.Approved': start } });
  });

  it('with a moving clock, the Finish Date and the metrics end at the merge, after Gate 2', async () => {
    const h = await atGate2(74, { clockStepMs: 1000 });
    const sentAt = h.store.openGateForTicket('74', 'merge')!.sentAt;
    h.reply(74, 'APPROVE', 'merge');
    await h.drain();
    const t = h.store.get('74')!;
    expect(Date.parse(t.work.completedAt!)).toBeGreaterThan(Date.parse(sentAt));
    expect(h.writer.list('74').find((w) => w.operation === 'writeFinishDate')!.payload).toEqual({ finishDate: t.work.completedAt });
    const m = new MetricsStore(h.db).get('74')!;
    expect(m.completedAt).toBe(t.work.completedAt);
    expect(m.elapsedMs).toBe(Date.parse(m.completedAt) - Date.parse(m.startedAt!));
  });

  it('a metrics store that cannot be written is a warning; the ticket still resolves', async () => {
    const h = await atGate2(75);
    h.db.exec('DROP TABLE ticket_metrics');
    h.reply(75, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('75')!.state).toBe('RESOLVED');
    expect(h.logger.lines.find((l) => l.event === 'metrics.failed')!.level).toBe('warn');
  });
});

describe('M4 workflow: CHANGES at Gate 2', () => {
  it('CHANGES → FIXING with the owner text → review → smoke → the same PR updated → a new Gate 2; completion cleared', async () => {
    const h = await atGate2(80);
    const firstHead = h.store.get('80')!.work.smoke!.head;
    const firstPr = h.store.get('80')!.work.pr;
    const saved: Array<Record<string, unknown>> = [];
    const save = h.store.saveWork.bind(h.store);
    h.store.saveWork = ((id: string, w: Parameters<typeof save>[1]) => (saved.push({ ...w }), save(id, w))) as typeof h.store.saveWork;
    h.reply(80, 'CHANGES Make the button blue', 'merge');
    await h.drain();
    const t = h.store.get('80')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.ownerChanges).toBe(1);
    const fix = h.runs.find((r) => r.prompt.startsWith('You are making the changes the owner asked for'))!;
    expect(fix.prompt).toContain('Make the button blue');
    expect(fix.prompt).toContain('change request 1');
    // Reviewed and smoke-tested again; the new HEAD pushed to the same PR.
    expect(h.count.review).toBe(2);
    expect(h.count.smoke).toBe(2);
    const pushes = writes(h, 'push').map((w) => (w.payload as { sha: string }).sha);
    expect(pushes).toEqual([firstHead, t.work.smoke!.head]);
    expect(writes(h, 'open')).toHaveLength(1);
    expect((await h.host.getPullRequest(1)).headSha).toBe(t.work.smoke!.head);
    expect(gate2(h)).toHaveLength(2);
    // The local outbox orders same-time emails by a random id: find the new one.
    expect(gate2(h).filter((m) => m.body.includes('Changes requested so far: 1 of 2'))).toHaveLength(1);
    expect(t.work.completedAt).toBeUndefined();
    // The same PR kept, the new HEAD pushed, no merge recorded; the owner change recorded for the fix, then cleared by the review.
    expect(t.work.pr).toEqual(firstPr);
    expect(t.work.pushedHead).toBe(t.work.smoke!.head);
    expect(t.work.merge).toBeUndefined();
    expect(saved.some((w) => w.fixSource === 'owner' && (w.ownerChange as { text: string } | undefined)?.text === 'Make the button blue')).toBe(true);
    expect(t.work.fixSource).toBeUndefined();
    expect(t.work.ownerChange).toBeUndefined();
    h.reply(80, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('80')!.state).toBe('RESOLVED');
  });

  it('past workflow.maxOwnerChanges a CHANGES reply blocks; RETRY resets the count and applies it', async () => {
    const h = await atGate2(81, { raw: (r) => (r.workflow.maxOwnerChanges = 0) });
    h.reply(81, 'CHANGES Rename the label', 'merge');
    await h.drain();
    expect(h.store.get('81')!).toMatchObject({ state: 'BLOCKED', failedStep: 'owner-changes-limit' });
    expect(h.count.fix).toBe(0);
    // The merge gate is not consumed by the refused change request.
    const gate = h.store.openGateForTicket('81', 'merge')!;
    expect(gate).not.toBeNull();
    h.reply(81, 'RETRY', 'block');
    await h.drain();
    const t = h.store.get('81')!;
    expect(t.state).toBe('AWAITING_MERGE');
    // The count started again with the replayed request; the waiver was used up by it.
    expect(t.ownerChanges).toBe(1);
    expect(t.work.ownerChangeWaived).toBeUndefined();
    expect(h.store.gateByNonce(gate.nonce)!.consumedAt).not.toBeNull();
    expect(h.runs.some((r) => r.prompt.includes('Rename the label'))).toBe(true);
  });

  it('a failed smoke after CHANGES goes through a smoke fix before the new Gate 2', async () => {
    const h = await atGate2(82, { smokes: [passed(), failed(), passed()] });
    h.reply(82, 'CHANGES Add a tooltip', 'merge');
    await h.drain();
    expect(h.store.get('82')!.state).toBe('AWAITING_MERGE');
    expect(h.count.smoke).toBe(3);
    expect(gate2(h)).toHaveLength(2);
  });
});

describe('M4 workflow: tracking issue', () => {
  const tracking = (r: Record<string, any>) => (r.codeHost.trackingIssue = { number: 5 });

  it('Gate 2 previews the block; after the merge it is appended to the end, the existing text kept, with its marker', async () => {
    const h = await harness({ codeHost: true, raw: tracking, deployNote: 'Run the migration first' });
    h.host.seedIssue('example-org/example-repo', 5, '# Changes\n\nSomeone else wrote this.\n');
    await h.approve(90);
    const mail = gate2(h)[0]!.body;
    expect(mail).toContain('example-org/example-repo#5');
    expect(mail).toContain('&lt;merge sha&gt;');
    expect(mail).toContain('Run the migration first');
    h.reply(90, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('90')!.state).toBe('RESOLVED');
    const mergeSha = h.store.get('90')!.work.merge!.mergeSha!;
    const issue = await h.host.getIssue('example-org/example-repo', 5);
    expect(issue.body.startsWith('# Changes\n\nSomeone else wrote this.\n')).toBe(true);
    expect(issue.body.split(trackingMarker('90', mergeSha))).toHaveLength(2);
    expect(issue.body).toContain(mergeSha.slice(0, 7));
    expect(issue.body).toContain('Run the migration first');
  });

  it('without a deploy note the optional line is left out', async () => {
    const h = await atGate2(91, { raw: tracking });
    h.reply(91, 'APPROVE', 'merge');
    await h.drain();
    const issue = await h.host.getIssue('example-org/example-repo', 5);
    expect(issue.body).not.toMatch(/^\s*-\s*$/m);
    expect(issue.body.trim().split('\n')).toHaveLength(2);
  });

  it('idempotent: a tracker write failing before the issue step leaves one issue edit after the replay', async () => {
    const h = await atGate2(92, { raw: tracking, failWrites: { logCompletedWork: 1 } });
    h.reply(92, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('92')!.state).toBe('RESOLVED');
    expect(writes(h, 'editIssue')).toHaveLength(1);
  });

  it('a replay after an edit whose result was not recorded writes nothing (marker found)', async () => {
    const h = await atGate2(93, { raw: tracking });
    const save = h.store.saveWork.bind(h.store);
    let crashed = false;
    h.store.saveWork = ((id: string, w: Parameters<typeof save>[1]) => {
      if (w.merge?.issueDone && !crashed) {
        crashed = true;
        throw new Error('crash after the issue edit');
      }
      return save(id, w);
    }) as typeof h.store.saveWork;
    h.reply(93, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('93')!.state).toBe('RESOLVED');
    expect(writes(h, 'editIssue')).toHaveLength(1);
    expect(h.events()).toContain('tracking.already-appended');
  });

  it("another person's edit between the read and the write: the attempt starts over and keeps their text", async () => {
    const h = await atGate2(94, { raw: tracking });
    h.host.seedIssue('example-org/example-repo', 5, 'Intro\n');
    h.host.onIssueRead = (n) => {
      if (n === 2) h.host.seedIssue('example-org/example-repo', 5, 'Intro\nTheir line\n');
    };
    h.reply(94, 'APPROVE', 'merge');
    await h.drain();
    expect(h.events()).toContain('tracking.issue-changed');
    const body = (await h.host.getIssue('example-org/example-repo', 5)).body;
    expect(body.startsWith('Intro\nTheir line\n')).toBe(true);
    expect(body).toContain(trackingMarker('94', h.store.get('94')!.work.merge!.mergeSha!));
  });

  it('an issue that keeps changing fails the step after 3 attempts; nothing is written', async () => {
    const h = await atGate2(95, { raw: tracking });
    h.host.onIssueRead = (n) => h.host.seedIssue('example-org/example-repo', 5, `edit ${n}\n`);
    h.reply(95, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('95')!).toMatchObject({ state: 'BLOCKED', failedStep: 'tracking-issue' });
    expect(writes(h, 'editIssue')).toEqual([]);
    // Merged once, even across the retries.
    expect(writes(h, 'merge')).toHaveLength(1);
  });
});

describe('M4 workflow: tickets M3 parked', () => {
  it('SMOKE_PASSED from M3 goes on to the PR at startup, keeps its Finish Date and completion time (no second Finish Date)', async () => {
    const h = await harness({ codeHost: true });
    const deps = (h.workflow as unknown as { deps: { codeHost?: unknown } }).deps;
    const codeHost = deps.codeHost;
    deps.codeHost = undefined;
    await h.approve(96);
    expect(h.store.get('96')!.state).toBe('OPENING_PR');
    expect(h.events()).toContain('workflow.phase-unavailable');
    // What M3 left: SMOKE_PASSED, the Finish Date written, completedAt set.
    const m3CompletedAt = '2026-03-01T12:00:00.000Z';
    h.store.setState('96', 'SMOKE_PASSED', 'OPENING_PR');
    h.store.saveWork('96', { ...h.store.get('96')!.work, completedAt: m3CompletedAt });
    deps.codeHost = codeHost;
    expect(h.workflow.resumeParked()).toBe(1);
    expect(h.workflow.resumeParked()).toBe(0);
    await h.drain();
    expect(h.store.get('96')!.state).toBe('AWAITING_MERGE');
    h.reply(96, 'APPROVE', 'merge');
    await h.drain();
    const t = h.store.get('96')!;
    expect(t.state).toBe('RESOLVED');
    expect(t.work.completedAt).toBe(m3CompletedAt);
    expect(h.writer.list('96').map((w) => w.operation)).not.toContain('writeFinishDate');
    expect(h.writer.list('96').map((w) => w.operation)).toContain('logCompletedWork');
  });

  it('SMOKE_PASSED from M3, then CHANGES at Gate 2: a new Finish Date is written at RESOLVED', async () => {
    const h = await harness({ codeHost: true });
    const deps = (h.workflow as unknown as { deps: { codeHost?: unknown } }).deps;
    const codeHost = deps.codeHost;
    deps.codeHost = undefined;
    await h.approve(97);
    const m3CompletedAt = '2026-03-01T12:00:00.000Z';
    h.store.setState('97', 'SMOKE_PASSED', 'OPENING_PR');
    h.store.saveWork('97', { ...h.store.get('97')!.work, completedAt: m3CompletedAt, finishDateWritten: true });
    deps.codeHost = codeHost;
    h.workflow.resumeParked();
    await h.drain();
    h.reply(97, 'CHANGES Rename the label', 'merge');
    await h.drain();
    expect(h.store.get('97')!.work.completedAt).toBeUndefined();
    h.reply(97, 'APPROVE', 'merge');
    await h.drain();
    const t = h.store.get('97')!;
    expect(t.state).toBe('RESOLVED');
    expect(t.work.completedAt).not.toBe(m3CompletedAt);
    expect(h.writer.list('97').filter((w) => w.operation === 'writeFinishDate').map((w) => w.payload)).toEqual([{ finishDate: t.work.completedAt }]);
  });
});

describe('M4 workflow: acceptance test evidence comment at the merge', () => {
  /** A ticket at Gate 2 whose passed smoke kept two screenshots (T1 and unassigned). */
  async function withShots(id: number, opts: Parameters<typeof harness>[0] = {}): Promise<H> {
    const shotsDir = mkdtempSync(path.join(tmpdir(), 'ta-shots-'));
    dirs.push(shotsDir);
    return atGate2(id, {
      screenshotDirs: [shotsDir],
      smokes: [
        () => {
          writeFileSync(path.join(shotsDir, 'a.png'), PNG);
          writeFileSync(path.join(shotsDir, 'b.png'), PNG);
          return ok(passed([{ path: path.join(shotsDir, 'a.png'), criterionId: 'T1', caption: 'filtered <rows>' }, { path: path.join(shotsDir, 'b.png'), criterionId: null, caption: 'overview' }]));
        },
      ],
      ...opts,
    });
  }
  const ops = (h: H, id: number) => h.writer.list(String(id)).map((w) => w.operation);
  const logged = (h: H, event: string) => h.logger.lines.filter((l) => l.event === event);

  it('right after the merge and before the resolution: uploads the kept shots, links them, posts one HTML comment embedding them', async () => {
    const h = await withShots(110);
    h.reply(110, 'APPROVE', 'merge');
    await h.drain();
    const t = h.store.get('110')!;
    expect(t.state).toBe('RESOLVED');
    expect(ops(h, 110)).toEqual(['setState', 'writeEstimate', 'uploadAttachment', 'uploadAttachment', 'addAttachmentRelations', 'addHtmlComment', 'logCompletedWork', 'writeFinishDate', 'setState']);
    const list = h.writer.list('110');
    expect(list.filter((w) => w.operation === 'uploadAttachment').map((w) => w.payload)).toEqual([
      { fileName: '110-acceptance-1-shot-01.png', size: PNG.length },
      { fileName: '110-acceptance-1-shot-02.png', size: PNG.length },
    ]);
    const urls = t.work.merge!.evidence!.uploads.map((u) => u.url);
    expect((list.find((w) => w.operation === 'addAttachmentRelations')!.payload as { attachments: Array<{ url: string }> }).attachments.map((a) => a.url)).toEqual(urls);
    const html = (list.find((w) => w.operation === 'addHtmlComment')!.payload as { html: string }).html;
    // The sandbox code host's PR URL is not http(s): shown as text, not as a link.
    expect(html).toContain(`Pull request #${t.work.pr!.number} (<code>${t.work.pr!.url}</code>)`);
    expect(html).toContain(t.work.smoke!.head.slice(0, 12));
    expect(html).toContain('Verdict: <strong>passed</strong>');
    expect(html).toContain('<td>Filter by date</td>');
    expect(html).toContain('Not verified (check by hand)');
    expect(html).toContain('Label is misaligned');
    expect(html).toContain(`<img src="${urls[0]!.replace(/&/g, '&amp;')}" alt="T1: filtered &lt;rows&gt;">`);
    expect(html.indexOf(urls[0]!)).toBeLessThan(html.indexOf('Other screenshots'));
    expect(html.indexOf('Other screenshots')).toBeLessThan(html.indexOf(urls[1]!));
    expect(html).toContain('Sandbox mode');
    expect(t.work.merge!.evidence).toMatchObject({ outcome: 'posted', relations: 'added', comment: 'posted' });
    expect(logged(h, 'evidence.comment-posted')).toHaveLength(1);
  });

  it('a replay of the merge (a block after the comment, then RETRY) neither uploads again nor posts a second comment', async () => {
    const h = await withShots(111, { failWrites: { logCompletedWork: 10 } });
    h.reply(111, 'APPROVE', 'merge');
    await h.drain(16);
    expect(h.store.get('111')!).toMatchObject({ state: 'BLOCKED', previousState: 'MERGING' });
    h.failWrites.logCompletedWork = 0;
    h.reply(111, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('111')!.state).toBe('RESOLVED');
    expect(ops(h, 111).filter((o) => o === 'uploadAttachment')).toHaveLength(2);
    expect(ops(h, 111).filter((o) => o === 'addAttachmentRelations')).toHaveLength(1);
    expect(ops(h, 111).filter((o) => o === 'addHtmlComment')).toHaveLength(1);
  });

  it('a failed comment never blocks the resolution, is not retried, and is mentioned in a block email of the merge', async () => {
    const h = await withShots(112, { failWrites: { addHtmlComment: 1, logCompletedWork: 10 } });
    h.reply(112, 'APPROVE', 'merge');
    await h.drain(16);
    expect(h.store.get('112')!).toMatchObject({ state: 'BLOCKED', previousState: 'MERGING' });
    expect(logged(h, 'evidence.comment-failed')).toHaveLength(1);
    expect(logged(h, 'evidence.comment-failed')[0]!.level).toBe('warn');
    expect(h.store.get('112')!.work.merge!.evidence).toMatchObject({ outcome: 'failed', error: expect.stringContaining('addHtmlComment') });
    expect(h.outbox().filter((m) => m.subject.includes('Blocked') && m.body.includes('evidence comment could not be posted'))).toHaveLength(1);
    h.failWrites.logCompletedWork = 0;
    h.reply(112, 'RETRY', 'block');
    await h.drain();
    expect(h.store.get('112')!.state).toBe('RESOLVED');
    // One attempt: the uploads are not repeated and no comment is posted later.
    expect(ops(h, 112).filter((o) => o === 'uploadAttachment')).toHaveLength(2);
    expect(ops(h, 112)).not.toContain('addHtmlComment');
    expect(logged(h, 'evidence.comment-failed')).toHaveLength(1);
  });

  it('a failed upload alone: the ticket still resolves', async () => {
    const h = await withShots(113, { failWrites: { uploadAttachment: 1 } });
    h.reply(113, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('113')!.state).toBe('RESOLVED');
    expect(ops(h, 113)).toEqual(['setState', 'writeEstimate', 'logCompletedWork', 'writeFinishDate', 'setState']);
    expect(h.store.get('113')!.work.merge!.evidence!.outcome).toBe('failed');
  });
});
