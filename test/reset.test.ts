import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/load.js';
import { acquireLock } from '../src/core/lock.js';
import { dataPaths } from '../src/core/ownerHash.js';
import type { TicketWorktrees } from '../src/adapters/git/worktrees.js';
import { applyReset, describeResetPlan, planReset, ResetError, type ResetDeps } from '../src/core/reset.js';
import { runResetCommand } from '../src/resetCommand.js';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, SCHEMA_VERSION } from '../src/storage/db.js';
import { SandboxCodeHost } from '../src/adapters/sandbox/codeHost.js';
import { Inbox, NEW_ASSIGNMENT, RESET_SOURCE } from '../src/storage/inbox.js';
import { MetricsStore } from '../src/storage/metricsStore.js';
import { TicketStore } from '../src/storage/ticketStore.js';
import { silentLogger, validRawConfig, workItem } from './helpers/fixtures.js';
import { cleanupDirs, dirs, harness } from './helpers/workflowHarness.js';

afterEach(cleanupDirs);

type H = Awaited<ReturnType<typeof harness>>;

const branches = (h: H) => execFileSync('git', ['-C', h.cloneDir, 'branch', '--format=%(refname:short)'], { encoding: 'utf8' }).split('\n').filter(Boolean);
const estimateMails = (h: H) => h.outbox().filter((m) => m.subject.includes(' Estimate — '));
const gate2Mails = (h: H) => h.outbox().filter((m) => m.subject.includes('Ready to merge'));
const count = (h: H, sql: string, ...args: string[]) => Number((h.db.prepare(sql).get(...args) as { n: number }).n);

function resetDeps(h: H, over: Partial<ResetDeps> = {}): ResetDeps {
  return { config: h.config, db: h.db, worktrees: h.work.worktrees as unknown as TicketWorktrees, artifactsRoot: h.artifactsRoot, logger: h.logger, now: h.clock, sleep: async () => {}, ...over };
}

/** The real worktrees with one method replaced (the methods use `this`, so no spread). */
function worktreesWith(h: H, patch: Partial<TicketWorktrees>): TicketWorktrees {
  return Object.assign(Object.create(h.work.worktrees as unknown as TicketWorktrees) as TicketWorktrees, patch);
}

const logged = (h: H, event: string) => h.logger.lines.filter((l) => l.event === event).map((l) => l.data as Record<string, any>);

async function reset(h: H, id: string) {
  const plan = planReset(resetDeps(h), id)!;
  expect(plan.refusal).toBeNull();
  return applyReset(resetDeps(h), plan);
}

/** A ticket taken through the whole sandbox circuit to Gate 2 (AWAITING_MERGE, sandbox PR #1). */
async function atGate2(id: number, raw?: (r: Record<string, any>) => void): Promise<H> {
  const h = await harness({ codeHost: true, ...(raw ? { raw } : {}) });
  await h.approve(id);
  expect(h.store.get(String(id))!.state).toBe('AWAITING_MERGE');
  return h;
}

describe('reset (sandbox): a ticket back to the start, as if newly assigned', () => {
  it('from AWAITING_MERGE with a sandbox PR: everything of the old run goes, the next start re-analyzes, sends a new Gate 1, and later opens a new PR', async () => {
    const h = await atGate2(80);
    const before = h.store.get('80')!;
    const branch = before.branch!;
    expect(before.work.pr!.number).toBe(1);
    // Sandbox mode never sets the live-write marker.
    expect(before.work.liveWrites).toBeUndefined();
    expect(existsSync(path.join(h.artifactsRoot, '80', 'smoke-1'))).toBe(true);
    expect(h.store.trustedClone()!.refs[`refs/heads/${branch}`]).toBeDefined();
    const oldRuns = count(h, 'SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ?', '80');
    expect(oldRuns).toBeGreaterThan(0);
    // A careless late APPROVE to the old Gate 2, already picked up into the inbox but not handled.
    h.reply(80, 'APPROVE', 'merge');
    await h.workflow.pollReplies();
    expect(new Inbox(h.db).unprocessedForTicket('80').map((e) => e.kind)).toEqual(['gate-reply']);

    const plan = planReset(resetDeps(h), '80')!;
    expect(plan).toMatchObject({ state: 'AWAITING_MERGE', refusal: null, branch, metrics: false, runs: oldRuns });
    expect(plan.gates).toEqual({ total: 2, open: 1 });
    expect(plan.codeHost.prs).toEqual([1]);
    expect(plan.codeHost.branches).toEqual([branch]);
    expect(plan.trackerWrites).toBe(2);
    await applyReset(resetDeps(h), plan);

    const t = h.store.get('80')!;
    expect(t).toMatchObject({ state: 'NEW', branch: null, baseCommit: null, sessionId: null, analysis: null, work: {}, reviewRounds: 0, fixCycles: 0, ownerChanges: 0 });
    expect(count(h, 'SELECT COUNT(*) AS n FROM approvals WHERE ticket_id = ?', '80')).toBe(0);
    expect(h.writer.list('80')).toEqual([]);
    expect(h.host.list()).toEqual([]);
    await expect(h.host.getPullRequest(1)).rejects.toThrow(/no pull request #1/);
    // Runs stay for audit, marked; the metrics no longer see them.
    expect(count(h, 'SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND reset_at IS NOT NULL', '80')).toBe(oldRuns);
    expect(new MetricsStore(h.db).runs('80')).toEqual([]);
    // The worktree, the local branch and its trusted ref are gone; the artifacts were moved aside.
    expect(existsSync(path.join(h.workspace, 'worktrees', '80'))).toBe(false);
    expect(branches(h)).not.toContain(branch);
    expect(h.store.trustedClone()!.refs[`refs/heads/${branch}`]).toBeUndefined();
    expect(existsSync(path.join(h.artifactsRoot, '80'))).toBe(false);
    expect(readdirSync(h.artifactsRoot).filter((d) => d.startsWith('80.reset-'))).toHaveLength(1);
    // The late reply was discarded, and one new assignment waits.
    const pending = h.db.prepare('SELECT source, kind FROM inbox WHERE processed_at IS NULL').all();
    expect(pending).toEqual([{ source: RESET_SOURCE, kind: NEW_ASSIGNMENT }]);
    expect(h.events()).toContain('ticket.reset');
    // Audit: each irreversible step, then the summary with the deleted gates, discarded events and the branch head.
    expect(logged(h, 'ticket.reset-step').map((d) => d.step)).toEqual(['worktree-removed', 'artifacts-moved']);
    expect(logged(h, 'ticket.reset-step')[0]).toMatchObject({ branch, head: before.work.smoke!.head });
    const audit = logged(h, 'ticket.reset')[0]!;
    expect(audit).toMatchObject({ branchHead: before.work.smoke!.head, gates: 2, events: 1 });
    expect(audit.gateList.items).toEqual([
      { gate: 'estimate', consumed: true, reply: 'approve' },
      { gate: 'merge', consumed: false, reply: null },
    ]);
    expect(audit.eventList.items).toEqual([expect.objectContaining({ kind: 'gate-reply', source: 'mailbox', deadLetter: false })]);

    // Next start: analyzed again (owner checked), a new Gate 1; the old Gate 2 reply changes nothing.
    await h.drain();
    expect(h.store.get('80')!.state).toBe('AWAITING_ESTIMATE');
    expect(estimateMails(h)).toHaveLength(2);
    expect(h.store.openGateForTicket('80')!.gate).toBe('estimate');
    expect(count(h, "SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND reset_at IS NULL AND phase = 'analyze'", '80')).toBe(1);

    // Approved again: a new implementation on a new worktree, and a new PR (#2), never the old simulated one.
    h.reply(80, 'APPROVE', 'estimate');
    await h.drain(12);
    const again = h.store.get('80')!;
    expect(again.state).toBe('AWAITING_MERGE');
    expect(again.work.pr!.number).toBe(2);
    expect(h.host.list().map((w) => [w.operation, w.target])).toEqual(
      expect.arrayContaining([
        ['pushBranch', `branch ${again.branch}`],
        ['openPullRequest', 'pr #2'],
      ]),
    );
    expect(h.host.list().some((w) => w.target === 'pr #1')).toBe(false);
    expect(gate2Mails(h)).toHaveLength(2);
    expect(h.writer.list('80').map((w) => w.operation)).toEqual(['setState', 'writeEstimate']);
  });

  it('the re-run checks the owner again: reassigned meanwhile, the ticket goes to REASSIGNED and nothing is analyzed', async () => {
    const h = await atGate2(81);
    await reset(h, '81');
    h.assignee.email = 'someone@example.com';
    await h.drain();
    expect(h.store.get('81')!.state).toBe('REASSIGNED');
    expect(count(h, "SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND reset_at IS NULL", '81')).toBe(0);
    expect(estimateMails(h)).toHaveLength(1);
  });

  it('is idempotent: reset twice leaves one new assignment, and the next start analyzes once', async () => {
    const h = await atGate2(82);
    await reset(h, '82');
    await reset(h, '82');
    expect(h.db.prepare('SELECT source FROM inbox WHERE processed_at IS NULL').all()).toEqual([{ source: RESET_SOURCE }]);
    await h.drain();
    expect(h.store.get('82')!.state).toBe('AWAITING_ESTIMATE');
    expect(count(h, "SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND reset_at IS NULL AND phase = 'analyze'", '82')).toBe(1);
    expect(estimateMails(h)).toHaveLength(2);
  });

  it('a RESOLVED sandbox ticket: its metrics are deleted, so it never calibrates an estimate; the tracking block stays, with a warning', async () => {
    const h = await atGate2(83, (r) => (r.codeHost.trackingIssue = { number: 5 }));
    h.reply(83, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('83')!.state).toBe('RESOLVED');
    expect(new MetricsStore(h.db).recent(10)).toHaveLength(1);
    const plan = planReset(resetDeps(h), '83')!;
    expect(plan.metrics).toBe(true);
    // RESOLVED already removed the worktree and branch: nothing left to remove there.
    expect(plan.worktreeExists).toBe(false);
    expect(plan.trackingBlockKept).toBe(true);
    expect(describeResetPlan(plan).join('\n')).toMatch(/warning: the sandbox tracking-issue block of this ticket stays/);
    await applyReset(resetDeps(h), plan);
    expect(new MetricsStore(h.db).recent(10)).toEqual([]);
    expect(h.host.list().filter((w) => w.operation !== 'editIssueBody')).toEqual([]);
  });

  it('refuses a ticket with live progress, and changes nothing', async () => {
    const h = await atGate2(84);
    for (const work of [{ hostMode: 'live' as const }, { trackerMode: 'live' as const }, { sandboxCarryover: true }]) {
      h.store.saveWork('84', { ...h.store.get('84')!.work, hostMode: 'sandbox', trackerMode: 'sandbox', sandboxCarryover: false, ...work });
      const plan = planReset(resetDeps(h), '84')!;
      expect(plan.refusal).toMatch(/live mode/);
      await expect(applyReset(resetDeps(h), plan)).rejects.toThrow(/cannot be reset/);
    }
    // An approval with no recorded mode and no sandbox write cannot be told apart from a live one.
    h.store.saveWork('84', { ...h.store.get('84')!.work, hostMode: 'sandbox', trackerMode: undefined, sandboxCarryover: false });
    h.db.prepare("DELETE FROM sandbox_writes WHERE ticket_id = '84'").run();
    expect(planReset(resetDeps(h), '84')!.refusal).toMatch(/no recorded mode/);
    expect(h.store.get('84')!.state).toBe('AWAITING_MERGE');
    expect(h.host.list().length).toBeGreaterThan(0);
  });
  it('a live Gate 1 APPROVE whose second write fails before trackerMode is saved: the live-write marker stays and reset refuses', async () => {
    const h = await harness({ raw: (r) => (r.sandbox = false), failWrites: { writeEstimate: 10 } });
    h.inbox.recordNewAssignment(workItem(85));
    await h.worker.tick();
    expect(h.store.get('85')!.state).toBe('AWAITING_ESTIMATE');
    h.reply(85, 'APPROVE', 'estimate');
    await h.worker.tick();
    // The write kept failing: blocked on the gate reply, never having reached the transaction that records the mode.
    const t = h.store.get('85')!;
    expect(t).toMatchObject({ state: 'BLOCKED', previousState: 'AWAITING_ESTIMATE', failedStep: 'gate-reply' });
    // The Active state went out (the writer stands in for the live tracker); the mode was never recorded.
    expect(h.writer.list('85').map((w) => w.operation)).toContain('setState');
    expect(t.work.trackerMode).toBeUndefined();
    expect(t.work.liveWrites).toBe(true);
    const plan = planReset(resetDeps(h, { config: { ...h.config, sandbox: true } }), '85')!;
    expect(plan.refusal).toMatch(/live tracker or code-host write was attempted/);
    await expect(applyReset(resetDeps(h, { config: { ...h.config, sandbox: true } }), plan)).rejects.toThrow(ResetError);
    expect(h.store.get('85')!.state).toBe('BLOCKED');
  });

  it('a sandbox-carryover RETRY in live mode that fails mid-write: marked, trackerMode still sandbox, reset refuses; the marker survives later saves', async () => {
    const h = await atGate2(86);
    h.config.sandbox = false;
    expect(await h.workflow.blockSandboxCarryover()).toBe(1);
    h.failWrites.writeEstimate = 10;
    h.reply(86, 'RETRY', 'block');
    await h.drain(2);
    const t = h.store.get('86')!;
    expect(t.state).toBe('BLOCKED');
    expect(t.work.trackerMode).toBe('sandbox');
    expect(t.work.liveWrites).toBe(true);
    // Sticky: a later save from a stale copy without the marker keeps it.
    h.store.saveWork('86', { ...t.work, liveWrites: undefined });
    expect(h.store.get('86')!.work.liveWrites).toBe(true);
    h.config.sandbox = true;
    expect(planReset(resetDeps(h), '86')!.refusal).toMatch(/live tracker or code-host write was attempted/);
  });

  it('a BLOCKED ticket: its dead letter, phase event, RETRY re-enqueue and a reply linked only through an answered gate are discarded; other tickets are untouched', async () => {
    const h = await harness();
    h.inbox.recordNewAssignment(workItem(87));
    h.inbox.recordNewAssignment(workItem(88));
    h.db.prepare("UPDATE inbox SET processed_at = 'x' WHERE source_id = '87'").run();
    h.store.setState('87', 'IMPLEMENTING');
    h.store.saveWork('87', { trackerMode: 'sandbox' });
    h.store.openGate('87', 'estimate', 'g1');
    h.store.consumeGate('g1', { kind: 'approve' });
    h.store.block('87', 'implement', { kind: 'phase', payload: { ticketId: '87', phase: 'implement' } });
    h.store.openGate('87', 'block', 'g2');
    h.inbox.recordPhase('87:implement:a', { ticketId: '87', phase: 'implement' });
    h.inbox.recordRetry('87:g2', 'phase', { ticketId: '87', phase: 'review' });
    h.inbox.recordGateReply('msg-1', { nonce: 'g1', reply: {} });
    h.inbox.recordPhase('87:fix:b', { ticketId: '87', phase: 'fix' });
    h.db.prepare("UPDATE inbox SET dead_at = 'x', attempts = 3, last_error = 'boom at https://user:secret@example.com/r' WHERE source_id = '87:fix:b'").run();

    const plan = planReset(resetDeps(h), '87')!;
    expect(plan.refusal).toBeNull();
    expect(plan.events.map((e) => [e.kind, e.source, e.deadLetter])).toEqual([
      ['phase', 'workflow', false],
      ['phase', 'retry', false],
      ['gate-reply', 'mailbox', false],
      ['phase', 'workflow', true],
    ]);
    await applyReset(resetDeps(h), plan);
    expect(h.store.get('87')!.state).toBe('NEW');
    const rows = h.db.prepare('SELECT source_id, processed_at, dead_handled_at FROM inbox ORDER BY id').all() as Array<Record<string, string | null>>;
    const by = Object.fromEntries(rows.map((r) => [r.source_id, r]));
    for (const id of ['87:implement:a', '87:g2', 'msg-1', '87:fix:b']) expect(by[id]!.processed_at).not.toBeNull();
    expect(by['87:fix:b']!.dead_handled_at).not.toBeNull();
    expect(by['88']!.processed_at).toBeNull();
    expect(h.inbox.unhandledDeadLetters()).toEqual([]);
    const audit = logged(h, 'ticket.reset')[0]!;
    expect(audit.eventList.items).toHaveLength(4);
    expect(audit.eventList.items[3].lastError).toMatch(/^boom/);
    expect(audit.eventList.items[3].lastError).not.toContain('secret');
    expect(audit.gateList.items).toEqual([
      { gate: 'estimate', consumed: true, reply: 'approve' },
      { gate: 'block', consumed: false, reply: null },
    ]);
  });

  it('a worktree that cannot be removed: nothing changes in the database, the artifacts stay, the trusted ref is restored', async () => {
    const h = await atGate2(89);
    const branch = h.store.get('89')!.branch!;
    const trustedSha = h.store.trustedClone()!.refs[`refs/heads/${branch}`];
    const deps = resetDeps(h, { worktrees: worktreesWith(h, { remove: async () => { throw new Error('file is busy'); } }) });
    await expect(applyReset(deps, planReset(deps, '89')!)).rejects.toThrow(/could not be removed[\s\S]*database was not reset and the artifacts were not moved/);
    expect(h.store.get('89')!.state).toBe('AWAITING_MERGE');
    expect(h.store.openGateForTicket('89', 'merge')).not.toBeNull();
    expect(existsSync(path.join(h.artifactsRoot, '89', 'smoke-1'))).toBe(true);
    expect(h.store.trustedClone()!.refs[`refs/heads/${branch}`]).toBe(trustedSha);
    expect(branches(h)).toContain(branch);
    expect(logged(h, 'ticket.reset-step')).toEqual([]);
  });

  it('a database failure after the files were handled: rolled back, and the error says what was already done and not to start the agent', async () => {
    const h = await atGate2(90);
    const plan = planReset(resetDeps(h), '90')!;
    h.db.exec('DROP TABLE ticket_metrics');
    await expect(applyReset(resetDeps(h), plan)).rejects.toThrow(
      /database could not be reset[\s\S]*local branch \S+ \(at [0-9a-f]+\) were already removed[\s\S]*artifacts were already moved[\s\S]*NOT reset: run reset again[\s\S]*do not start the agent/,
    );
    expect(h.store.get('90')!.state).toBe('AWAITING_MERGE');
    expect(h.writer.list('90')).not.toEqual([]);
    expect(logged(h, 'ticket.reset-step').map((d) => d.step)).toEqual(['worktree-removed', 'artifacts-moved']);
    expect(h.events()).toContain('ticket.reset-failed');
  });

  it('a missing clone with the worktree folder gone too: nothing to remove, the reset goes on', async () => {
    const h = await atGate2(91);
    rmSync(path.join(h.workspace, 'worktrees', '91'), { recursive: true, force: true });
    rmSync(h.cloneDir, { recursive: true, force: true });
    await reset(h, '91');
    expect(h.store.get('91')!.state).toBe('NEW');
    expect(logged(h, 'ticket.reset-step')[0]).toMatchObject({ step: 'worktree-removed', alreadyGone: true });
  });

  it('branch ownership with "{slug}-{id}": the derived name only exactly, generations only of recorded names, never a branch another ticket recorded', async () => {
    const h = await harness({ raw: (r) => (r.codeHost.git.branchPattern = '{slug}-{id}') });
    h.inbox.recordNewAssignment(workItem(1, { title: 'X' }));
    h.inbox.recordNewAssignment(workItem(2, { title: 'X 1' }));
    h.store.setWorkBase('2', 'x-1-2', 'base');
    const host = new SandboxCodeHost(h.db, h.config.codeHost.repo, h.logger, h.clock);
    for (const b of ['x-1', 'x-1-2', 'x-1-3']) {
      await host.pushBranch({ dir: '.', url: 'u', branch: b, sha: 'a'.repeat(40) });
      await host.openPullRequest({ headBranch: b, baseBranch: 'develop', title: b, body: '' });
    }
    // Ticket 1 recorded no branch: only the name the pattern gives now, exactly.
    expect(planReset(resetDeps(h), '1')!.codeHost).toMatchObject({ branches: ['x-1'], prs: [1] });
    // Recorded: its -<n> generations too, but never ticket 2's branch.
    h.store.setWorkBase('1', 'x-1', 'base');
    expect(planReset(resetDeps(h), '1')!.codeHost).toMatchObject({ branches: ['x-1', 'x-1-3'], prs: [1, 3] });
    expect(planReset(resetDeps(h), '2')!.codeHost).toMatchObject({ branches: ['x-1-2'], prs: [2] });
  });
});

describe('reset command', () => {
  function setup(sandbox = true) {
    const baseDir = mkdtempSync(path.join(tmpdir(), 'ta-reset-'));
    dirs.push(baseDir);
    const raw = validRawConfig();
    raw.sandbox = sandbox;
    const config = parseConfig(raw);
    const paths = dataPaths(baseDir, config.owner.email);
    const db = openDatabase(paths.stateDb);
    new Inbox(db).recordNewAssignment(workItem(90));
    db.prepare("UPDATE tickets SET state = 'AWAITING_ESTIMATE' WHERE id = '90'").run();
    new TicketStore(db).openGate('90', 'estimate', 'g1');
    db.prepare('UPDATE inbox SET processed_at = ?').run(new Date().toISOString());
    db.close();
    const out: string[] = [];
    const err: string[] = [];
    const worktrees = { dirFor: (id: string) => path.join(paths.worktrees, id), branchExists: async () => false, branchHead: async () => null, remove: async () => {} };
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t), worktrees, logger: silentLogger() };
    const state = () => {
      const d = openDatabase(paths.stateDb);
      try {
        return { ticket: new TicketStore(d).get('90'), gate: new TicketStore(d).openGateForTicket('90'), pending: new Inbox(d).pendingCount() };
      } finally {
        d.close();
      }
    };
    return { baseDir, config, paths, io, out, err, state };
  }

  it('refuses outside sandbox mode', async () => {
    const s = setup(false);
    expect(await runResetCommand(s.config, s.baseDir, '90', true, s.io)).toBe(1);
    expect(s.err.join('')).toMatch(/only in sandbox mode/);
    expect(s.state().ticket!.state).toBe('AWAITING_ESTIMATE');
  });

  it('refuses while the agent holds the owner lock, and changes nothing', async () => {
    const s = setup();
    const release = acquireLock(s.paths.lockFile);
    try {
      expect(await runResetCommand(s.config, s.baseDir, '90', true, s.io)).toBe(1);
    } finally {
      release();
    }
    expect(s.err.join('')).toMatch(/already running[\s\S]*must be stopped first/);
    expect(s.state()).toMatchObject({ ticket: { state: 'AWAITING_ESTIMATE' }, pending: 0 });
  });

  it('an unknown work item: exit 1, nothing to reset', async () => {
    const s = setup();
    expect(await runResetCommand(s.config, s.baseDir, '999', true, s.io)).toBe(1);
    expect(s.err.join('')).toMatch(/999 is not known/);
  });

  it('dry run by default; --yes resets; the lock is released afterwards', async () => {
    const s = setup();
    expect(await runResetCommand(s.config, s.baseDir, '90', false, s.io)).toBe(0);
    expect(s.out.join('')).toMatch(/Would reset:[\s\S]*gates: 1 deleted \(1 open\)[\s\S]*Dry run: the state database \(opened read-only\)/);
    expect(s.state()).toMatchObject({ ticket: { state: 'AWAITING_ESTIMATE' }, gate: { nonce: 'g1' }, pending: 0 });

    expect(await runResetCommand(s.config, s.baseDir, '90', true, s.io)).toBe(0);
    expect(s.out.join('')).toMatch(/is back to NEW/);
    expect(s.state()).toMatchObject({ ticket: { state: 'NEW' }, gate: null, pending: 1 });
    acquireLock(s.paths.lockFile)();
  });

  it('a database at the previous schema (v7, runs without reset_at): the dry run reads it read-only and writes no log; --yes migrates it and marks the runs', async () => {
    const s = setup();
    const raw = new DatabaseSync(s.paths.stateDb);
    raw.prepare("INSERT INTO runs (ticket_id, phase, started_at) VALUES ('90', 'analyze', '2026-01-05T10:00:00.000Z')").run();
    raw.exec('DROP TABLE test_baselines; ALTER TABLE approvals DROP COLUMN questions; ALTER TABLE runs DROP COLUMN reset_at; PRAGMA user_version = 7;');
    raw.close();
    const version = () => {
      const d = new DatabaseSync(s.paths.stateDb, { readOnly: true });
      try {
        return Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      } finally {
        d.close();
      }
    };
    const io = { ...s.io, logger: undefined };
    expect(await runResetCommand(s.config, s.baseDir, '90', false, io)).toBe(0);
    expect(s.out.join('')).toMatch(/runs: 1 kept[\s\S]*schema: the state database predates this build; --yes migrates it/);
    expect(version()).toBe(7);
    expect(existsSync(s.paths.logs)).toBe(false);

    expect(await runResetCommand(s.config, s.baseDir, '90', true, io)).toBe(0);
    expect(version()).toBe(SCHEMA_VERSION);
    const d = new DatabaseSync(s.paths.stateDb, { readOnly: true });
    try {
      expect(d.prepare("SELECT COUNT(*) AS n FROM runs WHERE ticket_id = '90' AND reset_at IS NOT NULL").get()).toEqual({ n: 1 });
    } finally {
      d.close();
    }
    expect(existsSync(path.join(s.paths.logs, 'orchestrator.jsonl'))).toBe(true);
  });
});
