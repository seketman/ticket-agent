import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMailbox, localMailboxPaths, writeLocalReply } from '../src/adapters/local/mailbox.js';
import { SandboxWorkItemWriter } from '../src/adapters/sandbox/workItemWriter.js';
import { parseConfig } from '../src/config/load.js';
import type { Analysis } from '../src/core/analyze.js';
import type { ClaudeRunRequest, ClaudeRunResult } from '../src/core/claude.js';
import type { OutgoingMail, WorkItemDetail } from '../src/core/ports.js';
import { runClaude } from '../src/core/claude.js';
import type { ProcessRunner } from '../src/core/process.js';
import { Worker } from '../src/core/worker.js';
import { abortableRunner } from '../src/orchestrator.js';
import { TicketWorkflow } from '../src/core/workflow.js';
import { openDatabase } from '../src/storage/db.js';
import { Inbox } from '../src/storage/inbox.js';
import { MetricsStore } from '../src/storage/metricsStore.js';
import { TicketStore } from '../src/storage/ticketStore.js';
import { AGENT_COMMAND, MISSING_AGENT_COMMAND, silentLogger, validRawConfig, workItem } from './helpers/fixtures.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MONDAY_10 = new Date('2026-01-05T10:00:00Z');
const OWNER = 'owner@example.com';

function analysis(over: Partial<Analysis> = {}): Analysis {
  return { summary: 'Add a filter', estimateHours: 2, approach: 'Change the grid', questions: ['Which column?'], risks: [], sources: ['src/grid.ts'], ...over };
}

interface HarnessOptions {
  maxAttempts?: number;
  failSends?: number;
  maxAnswerRounds?: number;
  calibrationTickets?: number;
  /** Replaces the scripted model runs. */
  runModel?: (req: ClaudeRunRequest) => Promise<ClaudeRunResult>;
  stopTimeoutMs?: number;
  abortRunning?: () => void;
}

function harness(opts: HarnessOptions = {}) {
  const raw = validRawConfig();
  raw.sandbox = true;
  if (opts.maxAnswerRounds) raw.workflow.maxAnswerRounds = opts.maxAnswerRounds;
  if (opts.calibrationTickets !== undefined) raw.workflow.calibrationTickets = opts.calibrationTickets;
  /** Fault switches a test flips mid-flow. */
  const faults = { notify: false, listRepliesFor: null as string | null, crashAfterEstimateWrites: 0, failSetState: 0, crashAfterSend: 0 };
  const config = parseConfig(raw);
  const db = openDatabase(':memory:');
  let now = MONDAY_10;
  const clock = () => now;
  const inbox = new Inbox(db, clock, opts.maxAttempts ?? 3);
  const store = new TicketStore(db, clock);
  const logger = silentLogger();
  const sandboxWriter = new SandboxWorkItemWriter(db, logger, clock);
  // The process "dies" after the tracker accepted the writes, before the approve transaction.
  const writer = Object.assign(Object.create(sandboxWriter) as SandboxWorkItemWriter, {
    // The tracker refuses the state change: nothing is recorded.
    setState: async (...a: Parameters<SandboxWorkItemWriter['setState']>) => {
      if (faults.failSetState > 0) {
        faults.failSetState--;
        throw new Error('tracker refused the state change');
      }
      await sandboxWriter.setState(...a);
    },
    writeEstimate: async (...a: Parameters<SandboxWorkItemWriter['writeEstimate']>) => {
      await sandboxWriter.writeEstimate(...a);
      if (faults.crashAfterEstimateWrites > 0) {
        faults.crashAfterEstimateWrites--;
        throw new Error('crash after writes');
      }
    },
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'ta-wf-'));
  dirs.push(dir);
  const mailPaths = localMailboxPaths(dir);
  const local = new LocalMailbox(mailPaths, OWNER, logger, clock);
  let failSends = opts.failSends ?? 0;
  const sent: OutgoingMail[] = [];
  const mailbox = {
    whoAmI: () => local.whoAmI(),
    listReplies: async (c: string, s: string) => {
      if (faults.listRepliesFor === c) throw new Error('mailbox read failed');
      return local.listReplies(c, s);
    },
    searchThreads: () => local.searchThreads(),
    sendToOwner: async (mail: OutgoingMail) => {
      if (failSends > 0) {
        failSends--;
        throw new Error('send failed');
      }
      sent.push(mail);
      const result = await local.sendToOwner(mail);
      // The email went out, then the process "died" before the gate was marked sent.
      if (faults.crashAfterSend > 0) {
        faults.crashAfterSend--;
        throw new Error('crash after send');
      }
      return result;
    },
  };
  const notes: Array<{ kind: string; subject: string }> = [];
  const notifier = {
    notify: async (kind: string, subject: string) => {
      if (faults.notify) throw new Error('notify failed');
      notes.push({ kind, subject });
    },
  };
  const assignees = new Map<number, string>();
  const reader = {
    getWorkItem: async (id: number): Promise<WorkItemDetail> => ({
      ...workItem(id, { assignedTo: assignees.get(id) ?? OWNER }),
      description: 'desc',
      attachments: [],
      fields: {},
    }),
  };
  const runs: ClaudeRunRequest[] = [];
  const results: Array<() => ClaudeRunResult> = [];
  const runModel = async (req: ClaudeRunRequest) => {
    runs.push(req);
    if (opts.runModel) return opts.runModel(req);
    const next = results.shift();
    return next ? next() : ok(analysis(), `s-${runs.length}`);
  };
  let n = 0;
  let syncs = 0;
  let failSync = false;
  const workflow = new TicketWorkflow({
    config,
    db,
    store,
    inbox,
    reader,
    writer,
    mailbox,
    notifier: notifier as never,
    runModel,
    prepareRepo: async () => {
      syncs++;
      if (failSync) throw new Error('fetch failed');
      return { cwd: '/work/agent-clone', base: 'upstream/develop', commit: 'abcdef1234567890' };
    },
    logger,
    now: clock,
    nonce: () => `n${++n}`,
  });
  let modelProblem: string | null = null;
  const worker = new Worker({
    inbox,
    workflow,
    logger,
    notifier,
    subjectPrefix: config.mailbox.subjectPrefix,
    timezone: 'UTC',
    runWindow: { ...config.schedule.runWindow, holidays: [] },
    noNewPhaseAfter: config.schedule.noNewPhaseAfter,
    modelUnavailable: () => modelProblem,
    retryDelaysMs: [0],
    ...(opts.stopTimeoutMs ? { stopTimeoutMs: opts.stopTimeoutMs } : {}),
    ...(opts.abortRunning ? { abortRunning: opts.abortRunning } : {}),
    now: clock,
  });
  const reply = (id: number, text: string, from = OWNER, gateKind?: 'estimate' | 'block') => {
    const gate = store.openGateForTicket(String(id), gateKind)!;
    writeLocalReply(mailPaths, { gateMessageId: gate.gateMessageId!, conversationId: gate.conversationId!, subject: gate.subject! }, from, text, now);
  };
  return {
    config, db, inbox, store, writer, worker, logger, sent, notes, runs, results, assignees, reply, mailPaths,
    setNow: (d: Date) => (now = d),
    syncs: () => syncs,
    setFailSync: (v: boolean) => (failSync = v),
    setModelProblem: (v: string | null) => (modelProblem = v),
    setFailSends: (v: number) => (failSends = v),
    faults,
    workflow,
  };
}

const failRun = (): ClaudeRunResult => ({ exitCode: 1, isError: true, sessionId: null, turns: null, costUsd: null, resultText: '', structured: null, stderrTail: 'x', subtype: null, timedOut: false });

function ok(a: unknown, sessionId = 's-1'): ClaudeRunResult {
  return { exitCode: 0, isError: false, sessionId, turns: 5, costUsd: 0.1, resultText: '', structured: a, stderrTail: '', subtype: 'success', timedOut: false };
}

describe('M1 workflow (sandbox, local mailbox)', () => {
  it('new assignment → analysis → Gate 1 email with the estimate in hours, no range; APPROVE → Active, estimate + Start Date (approval time), no Finish Date, IMPLEMENTING', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(42));
    await h.worker.tick();

    expect(h.store.get('42')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]).toMatchObject({ cwd: '/work/agent-clone', allowedTools: ['Read', 'Grep', 'Glob'] });
    expect(h.runs[0]!.prompt).toContain('upstream/develop @ abcdef123456');
    expect(h.syncs()).toBe(1);
    expect(h.store.slot('42')).toBeNull(); // no range is planned at Gate 1
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.subject).toBe('[Ticket Agent] #42 Estimate — Item 42 [tok:n1]');
    expect(h.sent[0]!.body).toContain('Sandbox mode');
    expect(h.sent[0]!.body).toContain('Which column?');
    expect(h.sent[0]!.body).toContain('<strong>2 h</strong>');
    expect(h.sent[0]!.body).not.toMatch(/proposed range|→/);
    expect(readdirSync(h.mailPaths.outbox).some((f) => f.endsWith('.html'))).toBe(true);
    expect(h.writer.list()).toEqual([]); // nothing written before approval

    // A range proposed before range planning was retired is dropped at APPROVE, not reserved.
    h.store.propose('42', 2, { start: '2026-01-05T10:00:00.000Z', finish: '2026-01-05T12:00:00.000Z' });
    h.setNow(new Date('2026-01-05T10:37:00Z'));
    h.reply(42, 'APPROVE');
    await h.worker.tick();

    expect(h.store.get('42')!.state).toBe('IMPLEMENTING');
    expect(h.store.slot('42')).toBeNull();
    expect(h.writer.list('42').map((w) => [w.operation, w.payload])).toEqual([
      ['setState', { state: 'Active' }],
      ['writeEstimate', { hours: 2, startDate: '2026-01-05T10:37:00.000Z' }],
    ]);
    expect(h.store.openGateForTicket('42')).toBeNull();
    expect(h.inbox.pendingCount()).toBe(0);
  });

  it('Gate 1 plans no range: two tickets at the gate leave the time-slot ledger empty', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(1));
    h.inbox.recordNewAssignment(workItem(2));
    h.results.push(() => ok(analysis({ estimateHours: 2 })), () => ok(analysis({ estimateHours: 3 })));
    await h.worker.tick();
    expect(h.store.get('1')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.store.get('2')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.store.occupied()).toEqual([]);
    expect(h.sent.map((m) => /<strong>(\d+) h<\/strong>/.exec(m.body)?.[1])).toEqual(['2', '3']);
  });

  it('the analyze prompt gets the last workflow.calibrationTickets completed tickets\' metrics, newest first, and not the ticket itself', async () => {
    const h = harness({ calibrationTickets: 2 });
    const completed = (id: string, completedAt: string, estimateHours: number, insertTicket = true) => {
      // The prompt shows the title snapshotted at completion, not the live one.
      if (insertTicket) h.db.prepare("INSERT INTO tickets (id, title, state, created_at, updated_at) VALUES (?, ?, 'SMOKE_PASSED', 'x', 'x')").run(id, `Live ${id}`);
      new MetricsStore(h.db).upsert({
        ticketId: id, title: `Done ${id}`, estimateHours, completedAt, startedAt: null, elapsedMs: 4 * 3_600_000, analyzeMs: null, gateWaitMs: null, implementLoopMs: 3 * 3_600_000, implementWindowMs: 3.5 * 3_600_000, smokeMs: null,
        loc: { prodAdded: 120, prodDeleted: 10, testAdded: 60, testDeleted: 0, filesChanged: 5 },
      });
    };
    completed('80', '2026-01-02T10:00:00.000Z', 2);
    completed('81', '2026-01-03T10:00:00.000Z', 3);
    completed('82', '2026-01-01T10:00:00.000Z', 5);
    h.inbox.recordNewAssignment(workItem(83));
    // The analyzed ticket's own row (e.g. re-entering work later) is the newest, and still left out.
    completed('83', '2026-01-04T10:00:00.000Z', 8, false);
    await h.worker.tick();
    const prompt = h.runs[0]!.prompt;
    expect(prompt).toContain('Use them to calibrate estimateHours');
    const block = prompt.slice(prompt.indexOf('Recently completed tickets'));
    const ids = [...block.matchAll(/"id": "(\d+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(['81', '80']);
    expect(block).toContain('"title": "Done 81"');
    expect(block).not.toContain('Live 81');
    expect(block).toContain('"actualElapsedHours": 4');
    expect(block).toContain('"implementationLoopHours": 3');
    expect(block).toContain('"implementationWindowHours": 3.5');
  });

  it('no calibration section without history, or with workflow.calibrationTickets = 0', async () => {
    const none = harness();
    none.inbox.recordNewAssignment(workItem(84));
    await none.worker.tick();
    expect(none.runs[0]!.prompt).not.toContain('Recently completed tickets');
    const off = harness({ calibrationTickets: 0 });
    off.db.prepare("INSERT INTO tickets (id, title, state, created_at, updated_at) VALUES ('85', 't', 'SMOKE_PASSED', 'x', 'x')").run();
    new MetricsStore(off.db).upsert({ ticketId: '85', title: 't', estimateHours: 1, completedAt: '2026-01-02T10:00:00.000Z', startedAt: null, elapsedMs: null, analyzeMs: null, gateWaitMs: null, implementLoopMs: null, implementWindowMs: null, smokeMs: null, loc: null });
    off.inbox.recordNewAssignment(workItem(86));
    await off.worker.tick();
    expect(off.runs[0]!.prompt).not.toContain('Recently completed tickets');
  });

  it('the Start Date is the reply time only between the gate opening and now; otherwise now, with a warning', async () => {
    for (const [id, offsetMs] of [[90, -60_000], [91, 3_600_000]] as const) {
      const h = harness();
      h.inbox.recordNewAssignment(workItem(id));
      await h.worker.tick(); // gate opened at 10:00
      h.setNow(new Date('2026-01-05T10:20:00Z'));
      const gate = h.store.openGateForTicket(String(id))!;
      // A valid reply dated before the gate opened, or in the future (a wrong or forged header).
      const reply = {
        internetMessageId: `<r${id}@example.com>`, conversationId: gate.conversationId!, inReplyTo: [gate.gateMessageId!], from: OWNER,
        subject: gate.subject!, uniqueBody: 'APPROVE', receivedAt: new Date(MONDAY_10.getTime() + offsetMs).toISOString(), headers: {},
      };
      h.inbox.recordGateReply(reply.internetMessageId, { nonce: gate.nonce, reply });
      await h.worker.tick();
      expect(h.store.get(String(id))!.state).toBe('IMPLEMENTING');
      expect(h.writer.list(String(id)).find((w) => w.operation === 'writeEstimate')!.payload).toEqual({ hours: 2, startDate: '2026-01-05T10:20:00.000Z' });
      expect(h.logger.lines.find((l) => l.event === 'gate.reply-time-out-of-range')!.level).toBe('warn');
    }
  });

  it('free-text answers resume the analysis session and send a new gate; the old one is closed', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(7));
    await h.worker.tick();
    h.results.push(() => ok(analysis({ estimateHours: 3, questions: [] }), 's-1'));
    h.reply(7, 'The price column.\nKeep the old filter.');
    await h.worker.tick();

    expect(h.runs[1]!.resumeSessionId).toBe('s-1');
    expect(h.syncs()).toBe(2); // fetched again before the re-analysis
    expect(h.runs[1]!.prompt).toContain('Keep the old filter.');
    expect(h.store.get('7')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.sent.map((m) => m.subject)).toEqual([
      '[Ticket Agent] #7 Estimate — Item 7 [tok:n1]',
      '[Ticket Agent] #7 Estimate — Item 7 [tok:n2]',
    ]);
    expect(h.store.gateByNonce('n1')!.consumedAt).not.toBeNull();
    expect(h.sent[1]!.body).toContain('<strong>3 h</strong>');
    expect(h.store.slot('7')).toBeNull();
    expect(h.writer.list()).toEqual([]);
  });

  it('Gate 1 numbers the open questions, and the re-analysis sees them numbered next to the answers', async () => {
    const h = harness();
    h.results.push(() => ok(analysis({ questions: ['Which column?', 'Keep the old filter?'] }), 's-1'));
    h.inbox.recordNewAssignment(workItem(7));
    await h.worker.tick();
    expect(h.sent[0]!.body).toContain('<p>Answer by number (1., 2., …) in a free-text reply.</p><ol><li>Which column?</li><li>Keep the old filter?</li></ol>');

    h.results.push(() => ok(analysis({ questions: [] }), 's-1'));
    h.reply(7, '1. The price column.\n2. Yes.');
    await h.worker.tick();
    const prompt = h.runs[1]!.prompt;
    expect(prompt).toContain('1. Which column?\n2. Keep the old filter?');
    expect(prompt.indexOf('2. Keep the old filter?')).toBeLessThan(prompt.indexOf('1. The price column.'));
    // No question left: nothing to number, and no "answer by number" line.
    expect(h.sent[1]!.body).toContain('<h4>Open questions</h4><p><em>None.</em></p>');
    expect(h.sent[1]!.body).not.toContain('Answer by number');
  });

  it('REJECT releases the range and writes nothing', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(8));
    await h.worker.tick();
    h.reply(8, 'REJECT not ours');
    await h.worker.tick();
    expect(h.store.get('8')!.state).toBe('REJECTED');
    expect(h.store.slot('8')).toBeNull();
    expect(h.writer.list()).toEqual([]);
  });

  it('a ticket reassigned before approval goes to REASSIGNED with no writes', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(9));
    await h.worker.tick();
    h.assignees.set(9, 'someone@example.com');
    h.reply(9, 'APPROVE');
    await h.worker.tick();
    expect(h.store.get('9')!.state).toBe('REASSIGNED');
    expect(h.store.slot('9')).toBeNull();
    expect(h.writer.list()).toEqual([]);
    expect(h.notes.map((n) => n.kind)).toEqual(['reassigned']);
  });

  it('a ticket no longer assigned when analysis starts is never analyzed', async () => {
    const h = harness();
    h.assignees.set(3, 'someone@example.com');
    h.inbox.recordNewAssignment(workItem(3));
    await h.worker.tick();
    expect(h.store.get('3')!.state).toBe('REASSIGNED');
    expect(h.runs).toHaveLength(0);
  });

  it('a reply it cannot apply keeps the gate open and tells the owner', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(4));
    await h.worker.tick();
    h.reply(4, 'REJECT');
    await h.worker.tick();
    h.reply(4, 'APPROVE slot=2026-01-06 09:00');
    await h.worker.tick();
    expect(h.store.get('4')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.store.openGateForTicket('4')!.nonce).toBe('n1');
    expect(h.notes.map((n) => n.kind)).toEqual(['error', 'error']);
    h.reply(4, 'APPROVE');
    await h.worker.tick();
    expect(h.store.get('4')!.state).toBe('IMPLEMENTING');
  });

  it('ignores a reply that is not from the owner', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(5));
    await h.worker.tick();
    h.reply(5, 'APPROVE', 'attacker@example.com');
    await h.worker.tick();
    await h.worker.tick();
    expect(h.store.get('5')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.logger.lines.filter((l) => l.event === 'gate.reply-ignored')).toHaveLength(1);
  });

  it('APPROVE writes the approval time as the Start Date, even a day later and in the lunch gap between work blocks, and never a Finish Date', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(6));
    await h.worker.tick();
    h.setNow(new Date('2026-01-06T13:42:00Z'));
    h.reply(6, 'APPROVE');
    await h.worker.tick();
    expect(h.writer.list('6').map((w) => [w.operation, w.payload])).toEqual([
      ['setState', { state: 'Active' }],
      ['writeEstimate', { hours: 2, startDate: '2026-01-06T13:42:00.000Z' }],
    ]);
  });

  it('resumes a gate that was opened but not sent, without analyzing again', async () => {
    const h = harness({ failSends: 1 });
    h.inbox.recordNewAssignment(workItem(11));
    await h.worker.tick();
    expect(h.store.get('11')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.runs).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.logger.lines.some((l) => l.event === 'event.failed')).toBe(true);
  });

  it('blocks the ticket and tells the owner when analysis keeps failing', async () => {
    const h = harness({ maxAttempts: 2 });
    const fail = (): ClaudeRunResult => ({ exitCode: 1, isError: true, sessionId: null, turns: null, costUsd: null, resultText: '', structured: null, stderrTail: 'auth', subtype: null, timedOut: false });
    h.results.push(fail, fail);
    h.inbox.recordNewAssignment(workItem(12));
    await h.worker.tick();
    const t = h.store.get('12')!;
    expect(t).toMatchObject({ state: 'BLOCKED', previousState: 'ANALYZING', failedStep: 'analyze' });
    // A block gate: the email carries a token, so RETRY is validated like any reply.
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.subject).toMatch(/#12 Blocked — .*\[tok:n\d+\]/);
    expect(h.sent[0]!.body).toContain('«RETRY»');
    expect(h.inbox.pendingCount()).toBe(0);

    // RETRY: back to ANALYZING, the failed event enqueued again, and this time the run works.
    h.reply(12, 'RETRY');
    await h.worker.tick();
    expect(h.store.get('12')).toMatchObject({ state: 'AWAITING_ESTIMATE', failedStep: null, previousState: null });
    expect(h.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/Blocked/), expect.stringMatching(/Estimate/)]);
    expect(h.logger.lines.some((l) => l.event === 'ticket.retry')).toBe(true);
  });

  it('a second RETRY on a new block is not swallowed by dedupe', async () => {
    const h = harness({ maxAttempts: 1 });
    const fail = (): ClaudeRunResult => ({ exitCode: 1, isError: true, sessionId: null, turns: null, costUsd: null, resultText: '', structured: null, stderrTail: 'x', subtype: null, timedOut: false });
    h.results.push(fail, fail);
    h.inbox.recordNewAssignment(workItem(15));
    await h.worker.tick();
    h.reply(15, 'RETRY');
    await h.worker.tick();
    expect(h.store.get('15')!.state).toBe('BLOCKED'); // the retried run failed again
    h.reply(15, 'RETRY');
    await h.worker.tick();
    expect(h.store.get('15')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.runs).toHaveLength(3);
  });

  it('a non-RETRY reply to a block gate is answered with a notice and keeps the ticket blocked', async () => {
    const h = harness({ maxAttempts: 1 });
    h.results.push(failRun);
    h.inbox.recordNewAssignment(workItem(16));
    await h.worker.tick();
    expect(h.store.get('16')!.failedStep).toBe('analyze');
    h.reply(16, 'APPROVE');
    await h.worker.tick();
    expect(h.store.get('16')!.state).toBe('BLOCKED');
    expect(h.notes.map((n) => n.kind)).toEqual(['error']);
  });

  it('a dead-lettered event blocks its ticket and reaches the owner', async () => {
    const h = harness({ maxAttempts: 1 });
    h.inbox.recordNewAssignment(workItem(17));
    // The process died while handling the event: claimed once, never completed, lease expired.
    h.inbox.claimNext(0);
    await h.worker.tick();
    expect(h.store.get('17')).toMatchObject({ state: 'BLOCKED', failedStep: 'dead-letter' });
    expect(h.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/#17 Blocked/)]);
    expect(h.inbox.unhandledDeadLetters()).toHaveLength(0);
    // Reported once, not every tick.
    await h.worker.tick();
    expect(h.sent).toHaveLength(1);
    h.reply(17, 'RETRY');
    await h.worker.tick();
    expect(h.store.get('17')!.state).toBe('AWAITING_ESTIMATE');
  });

  it('a failed block email is sent again on the next tick', async () => {
    const h = harness({ maxAttempts: 1, failSends: 1 });
    h.results.push(failRun);
    h.inbox.recordNewAssignment(workItem(18));
    await h.worker.tick();
    expect(h.store.get('18')!.state).toBe('BLOCKED');
    expect(h.sent).toHaveLength(0);
    await h.worker.tick();
    expect(h.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/#18 Blocked/)]);
  });

  it('claims nothing while the Claude login cannot work, and resumes when it can', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(19));
    h.setModelProblem('expired');
    expect(await h.worker.tick()).toBe(0);
    await h.worker.tick();
    expect(h.runs).toHaveLength(0);
    expect(h.logger.lines.filter((l) => l.event === 'worker.paused')).toHaveLength(1);
    h.setModelProblem(null);
    expect(await h.worker.tick()).toBe(1);
    expect(h.store.get('19')!.state).toBe('AWAITING_ESTIMATE');
  });

  it('retries failed events with a capped exponential backoff', async () => {
    const { retryDelay, RETRY_DELAYS_MS } = await import('../src/core/worker.js');
    expect([1, 2, 3, 4, 5, 9].map((a) => retryDelay(a))).toEqual([60_000, 300_000, 900_000, 3_600_000, 3_600_000, 3_600_000]);
    expect(RETRY_DELAYS_MS).toHaveLength(4);
  });

  it('reports a timed-out run as such, and records every started run as finished', async () => {
    const h = harness({ maxAttempts: 1 });
    h.results.push(() => ({ exitCode: -1, isError: true, sessionId: null, turns: null, costUsd: null, resultText: '', structured: null, stderrTail: '', subtype: null, timedOut: true }));
    h.results.push(() => {
      throw new Error('spawn EACCES');
    });
    h.inbox.recordNewAssignment(workItem(20));
    await h.worker.tick();
    const failed = h.logger.lines.find((l) => l.event === 'event.failed')!.data as { error: string };
    expect(failed.error).toMatch(/timed out after 30 min/);
    h.reply(20, 'RETRY');
    await h.worker.tick();
    const runs = h.db.prepare('SELECT finished_at, result FROM runs ORDER BY id').all() as Array<{ finished_at: string | null; result: string }>;
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.finished_at !== null)).toBe(true);
    expect(JSON.parse(runs[0]!.result)).toMatchObject({ timedOut: true });
    expect(JSON.parse(runs[1]!.result)).toEqual({ error: 'runner failed' });
  });

  it('a clone that cannot reach the base branch pauses the worker with backoff, burns no attempt, and resumes after a sync works', async () => {
    const h = harness({ maxAttempts: 1 });
    h.setFailSync(true);
    h.inbox.recordNewAssignment(workItem(15));
    await h.worker.tick();
    // Not blocked, not dead-lettered: the attempt was given back and the event is held for the first backoff step.
    expect(h.store.get('15')!.state).toBe('ANALYZING');
    expect(h.runs).toHaveLength(0);
    expect(h.inbox.list()[0]).toMatchObject({ attempts: 0, processedAt: null, deadAt: null });
    expect(h.worker.snapshot().pausedFor).toBe('repo-unavailable');
    const at = (min: number) => new Date(MONDAY_10.getTime() + min * 60_000);
    // Inside the pause nothing is claimed; each failed retry doubles down on the backoff (1, 5, 15, 60 min).
    h.setNow(at(0.5));
    expect(await h.worker.tick()).toBe(0);
    for (const min of [1, 6, 21, 81]) {
      h.setNow(at(min));
      expect(await h.worker.tick()).toBe(1);
    }
    expect(h.syncs()).toBe(5);
    expect(h.store.get('15')!.state).toBe('ANALYZING');
    expect(h.inbox.deadLetters()).toHaveLength(0);
    // Paused after each failure, resumed when each backoff step passed to try the sync again.
    expect(h.logger.lines.filter((l) => l.event === 'worker.paused')).toHaveLength(5);
    // Over an hour down: the owner hears of it, once.
    expect(h.notes.filter((n) => /Code host unreachable/.test(n.subject))).toHaveLength(1);
    h.setFailSync(false);
    h.setNow(at(141));
    expect(await h.worker.tick()).toBe(1);
    expect(h.store.get('15')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.worker.snapshot()).toMatchObject({ pausedFor: null, lastHandledAt: at(141).toISOString() });
    await h.worker.tick();
    expect(h.logger.lines.filter((l) => l.event === 'worker.resumed')).toHaveLength(5);
    expect(h.logger.lines.find((l) => l.event === 'worker.repo-available')?.data).toMatchObject({ ended: 'synced' });
  });

  it('keeps handling gate replies during a repo outage, and such an event leaves the outage in place', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(50));
    await h.worker.tick();
    expect(h.store.get('50')!.state).toBe('AWAITING_ESTIMATE');
    h.setFailSync(true);
    h.inbox.recordNewAssignment(workItem(51));
    await h.worker.tick();
    expect(h.worker.snapshot().pausedFor).toBe('repo-unavailable');
    const syncs = h.syncs();
    // Inside the backoff: the APPROVE needs no git, so it is handled; the held assignment is not.
    h.setNow(new Date(MONDAY_10.getTime() + 30_000));
    h.reply(50, 'APPROVE');
    expect(await h.worker.tick()).toBe(1);
    expect(h.store.get('50')!.state).toBe('IMPLEMENTING');
    expect(h.syncs()).toBe(syncs);
    expect(h.store.get('51')!.state).toBe('ANALYZING');
    // No sync worked, and #51 still waits for one: the outage is intact.
    expect(h.worker.snapshot().pausedFor).toBe('repo-unavailable');
    expect(h.logger.lines.some((l) => l.event === 'worker.repo-available')).toBe(false);
  });

  it('ends a repo outage when no postponed event needs a sync any more, so a later outage starts afresh', async () => {
    const h = harness();
    h.setFailSync(true);
    h.inbox.recordNewAssignment(workItem(52));
    await h.worker.tick();
    expect(h.worker.snapshot().pausedFor).toBe('repo-unavailable');
    // Reassigned meanwhile: the retried event ends without reaching a sync.
    h.assignees.set(52, 'someone.else@example.com');
    h.setNow(new Date(MONDAY_10.getTime() + 60_000));
    expect(await h.worker.tick()).toBe(1);
    expect(h.store.get('52')!.state).toBe('REASSIGNED');
    expect(h.syncs()).toBe(1);
    expect(h.worker.snapshot().pausedFor).toBeNull();
    expect(h.logger.lines.find((l) => l.event === 'worker.repo-available')?.data).toMatchObject({ ended: 'nothing-waiting' });
    // Hours later a new outage: first backoff step again, and no immediate notice.
    h.setNow(new Date(MONDAY_10.getTime() + 3 * 3_600_000));
    h.inbox.recordNewAssignment(workItem(53));
    await h.worker.tick();
    const warns = h.logger.lines.filter((l) => l.event === 'worker.repo-unavailable').map((l) => l.data);
    expect(warns.at(-1)).toMatchObject({ failures: 1, retryInMs: 60_000 });
    expect(h.notes.filter((n) => /Code host unreachable/.test(n.subject))).toHaveLength(0);
  });

  it('stops refunding after a day of outage: the event fails, blocks its ticket at sync-repo, and the owner is re-notified daily', async () => {
    const h = harness({ maxAttempts: 2 });
    h.setFailSync(true);
    h.inbox.recordNewAssignment(workItem(54));
    const at = (min: number) => new Date(MONDAY_10.getTime() + min * 60_000);
    await h.worker.tick();
    for (const min of [1, 6, 21, 81]) {
      h.setNow(at(min));
      expect(await h.worker.tick()).toBe(1);
    }
    expect(h.notes).toHaveLength(1); // first notice after an hour
    // Next morning (outside the run window overnight), still under a day: refunded.
    h.setNow(at(1380));
    expect(await h.worker.tick()).toBe(1);
    expect(h.inbox.list()[0]).toMatchObject({ attempts: 0, processedAt: null });
    // Past a day: the attempt is spent.
    h.setNow(at(1441));
    expect(await h.worker.tick()).toBe(1);
    expect(h.inbox.list()[0]).toMatchObject({ attempts: 1, processedAt: null });
    expect(h.store.get('54')!.state).toBe('ANALYZING');
    // Last attempt: blocked behind a RETRY gate at step sync-repo; a day after the first notice, a second one.
    h.setNow(at(1521));
    expect(await h.worker.tick()).toBe(1);
    expect(h.store.get('54')).toMatchObject({ state: 'BLOCKED', failedStep: 'sync-repo' });
    expect(h.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/#54 Blocked/)]);
    expect(h.notes.filter((n) => /Code host unreachable/.test(n.subject))).toHaveLength(2);
    expect(h.inbox.deadLetters()).toHaveLength(0);
  });

  it('rejects a malformed analysis', async () => {
    const h = harness({ maxAttempts: 1 });
    h.results.push(() => ok({ estimateHours: -1 }));
    h.inbox.recordNewAssignment(workItem(13));
    await h.worker.tick();
    expect(h.store.get('13')!.state).toBe('BLOCKED');
    // Only the block gate went out, no estimate.
    expect(h.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/Blocked/)]);
  });

  it('replays an answer round that crashed after opening the new gate, without analyzing again', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(21));
    await h.worker.tick();
    h.setFailSends(1); // the new gate is opened (old one consumed), then its send fails
    h.reply(21, 'The price column.');
    await h.worker.tick();
    expect(h.runs).toHaveLength(2);
    expect(h.store.get('21')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.store.gateByNonce('n1')!.consumedAt).not.toBeNull();
    expect(h.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/tok:n1/), expect.stringMatching(/tok:n2/)]);
  });

  it('replays APPROVE after a crash between the tracker writes and the approve transaction', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(22));
    await h.worker.tick();
    h.faults.crashAfterEstimateWrites = 1;
    h.reply(22, 'APPROVE');
    // The replay runs later than the reply: the Start Date is still the reply's time.
    h.setNow(new Date('2026-01-05T10:05:00Z'));
    await h.worker.tick();
    expect(h.store.get('22')!.state).toBe('IMPLEMENTING');
    const ops = h.writer.list('22').map((w) => [w.operation, w.payload]);
    // The same writes, repeated: never skipped, never different.
    expect(ops.filter(([op]) => op === 'writeEstimate')).toHaveLength(2);
    expect(new Set(ops.filter(([op]) => op === 'writeEstimate').map(([, p]) => JSON.stringify(p))).size).toBe(1);
    expect(ops.find(([op]) => op === 'writeEstimate')![1]).toEqual({ hours: 2, startDate: '2026-01-05T10:00:00.000Z' });
  });

  it('a notice that fails after a committed state change is logged, and the event still completes', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(23));
    await h.worker.tick();
    h.assignees.set(23, 'someone@example.com');
    h.faults.notify = true;
    h.reply(23, 'APPROVE');
    await h.worker.tick();
    expect(h.store.get('23')!.state).toBe('REASSIGNED');
    expect(h.logger.lines.some((l) => l.event === 'notify.failed')).toBe(true);
    expect(h.logger.lines.some((l) => l.event === 'event.failed')).toBe(false);
    expect(h.inbox.pendingCount()).toBe(0);
  });

  it('tells the owner when a valid reply arrives in a state that cannot take it', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(24));
    await h.worker.tick();
    await h.workflow.blockTicket('24', 'test', null, 'stopped for the test');
    h.reply(24, 'APPROVE', OWNER, 'estimate');
    await h.worker.tick();
    expect(h.store.get('24')!.state).toBe('BLOCKED');
    expect(h.notes.map((n) => n.kind)).toEqual(['error']);
    expect(h.logger.lines.find((l) => l.event === 'gate.reply-rejected')!.data).toMatchObject({ message: expect.stringMatching(/blocked/) });
    expect(h.writer.list('24')).toEqual([]);
  });

  it('reuses an analysis a crash left stored before the gate was opened', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(25));
    // The run finished and was stored, then the process died before opening the gate.
    h.store.setState('25', 'ANALYZING');
    h.store.saveAnalysis('25', 's-9', analysis({ estimateHours: 4 }));
    await h.worker.tick();
    expect(h.runs).toHaveLength(0);
    expect(h.sent[0]!.body).toContain('<strong>4 h</strong>');
    expect(h.logger.lines.some((l) => l.event === 'analysis.reused')).toBe(true);
  });

  it('caps answer rounds and refuses a near-miss keyword without a paid re-analysis', async () => {
    const h = harness({ maxAnswerRounds: 1 });
    h.inbox.recordNewAssignment(workItem(26));
    await h.worker.tick();
    h.reply(26, 'Approved');
    await h.worker.tick();
    expect(h.runs).toHaveLength(1);
    expect(h.notes.map((n) => n.kind)).toEqual(['error']);
    h.reply(26, 'The price column.');
    await h.worker.tick();
    expect(h.runs).toHaveLength(2);
    h.reply(26, 'And the date column too.');
    await h.worker.tick();
    expect(h.runs).toHaveLength(2); // over the cap: no third run
    expect(h.store.get('26')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.logger.lines.some((l) => l.event === 'gate.answer-rounds-exhausted')).toBe(true);
    h.reply(26, 'APPROVE');
    await h.worker.tick();
    expect(h.store.get('26')!.state).toBe('IMPLEMENTING');
  });

  it('one gate whose replies cannot be read does not stop the others', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(27));
    h.inbox.recordNewAssignment(workItem(28));
    await h.worker.tick();
    h.faults.listRepliesFor = h.store.openGateForTicket('27')!.conversationId;
    h.reply(28, 'APPROVE');
    await h.worker.tick();
    expect(h.store.get('28')!.state).toBe('IMPLEMENTING');
    expect(h.logger.lines.some((l) => l.event === 'gate.replies-read-failed')).toBe(true);
  });

  it('a sent gate is never moved to the email a crash-replay sent again (first mark sticks)', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(30));
    await h.worker.tick();
    const gate = h.store.openGateForTicket('30')!;
    expect(h.store.markGateSent(gate.nonce, '<other@x>', 'other-conversation', 'other')).toBe(false);
    expect(h.store.gateByNonce(gate.nonce)).toMatchObject({ gateMessageId: gate.gateMessageId, conversationId: gate.conversationId, subject: gate.subject });
  });

  it('a crash between sending a gate and marking it sent replays as a second email (at-least-once), and the gate still works', async () => {
    const h = harness();
    h.faults.crashAfterSend = 1;
    h.inbox.recordNewAssignment(workItem(31));
    await h.worker.tick();
    expect(h.runs).toHaveLength(1); // the replay did not analyze again
    expect(h.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/tok:n1/), expect.stringMatching(/tok:n1/)]);
    expect(h.store.get('31')!.state).toBe('AWAITING_ESTIMATE');
    h.reply(31, 'APPROVE');
    await h.worker.tick();
    expect(h.store.get('31')!.state).toBe('IMPLEMENTING');
  });

  it('a sent gate left in ANALYZING without this round\'s analysis is analyzed again, not resumed', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(32));
    await h.worker.tick();
    // An answer round started (state ANALYZING, analysis cleared) and its run never finished; the old gate is still open and sent.
    h.store.setState('32', 'ANALYZING', 'AWAITING_ESTIMATE');
    h.store.clearAnalysis('32');
    h.inbox.recordRetry('32:replay', 'new-assignment', workItem(32));
    await h.worker.tick();
    expect(h.runs).toHaveLength(2);
    expect(h.store.get('32')!.analysis).not.toBeNull();
    expect(h.store.get('32')!.state).toBe('AWAITING_ESTIMATE');
    expect(h.store.openGateForTicket('32')!.nonce).toBe('n2');
  });

  it('APPROVE that loses a race inside its transaction commits nothing, and its replay applies it', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(33));
    await h.worker.tick();
    const setState = h.store.setState.bind(h.store);
    let lose = 1;
    h.store.setState = (id, state, from) => (state === 'IMPLEMENTING' && lose-- > 0 ? false : setState(id, state, from));
    h.reply(33, 'APPROVE');
    await h.worker.tick();
    // The first attempt lost the race: the gate was not consumed and the range not reserved by it; the replay applied it once.
    expect(h.logger.lines.find((l) => l.event === 'event.failed')!.data).toMatchObject({ error: expect.stringMatching(/APPROVE: the ticket or its gate changed/) });
    expect(h.store.get('33')!.state).toBe('IMPLEMENTING');
    expect(h.inbox.list().filter((e) => e.kind === 'phase')).toHaveLength(1); // the implement phase, enqueued once
  });

  it('APPROVE that loses a race leaves the gate open; the block remembers the ticket was at the gate', async () => {
    const h = harness({ maxAttempts: 1 });
    h.inbox.recordNewAssignment(workItem(34));
    await h.worker.tick();
    const setState = h.store.setState.bind(h.store);
    h.store.setState = (id, state, from) => (state === 'IMPLEMENTING' ? false : setState(id, state, from));
    h.reply(34, 'APPROVE');
    await h.worker.tick();
    expect(h.store.gateByNonce('n1')!.consumedAt).toBeNull();
    expect(h.store.get('34')).toMatchObject({ state: 'BLOCKED', previousState: 'AWAITING_ESTIMATE' });
  });

  it('an APPROVE whose tracker write keeps failing blocks the ticket; a second APPROVE waits for RETRY; RETRY applies the first exactly once', async () => {
    const h = harness({ maxAttempts: 3 });
    h.inbox.recordNewAssignment(workItem(35));
    await h.worker.tick();
    h.faults.failSetState = 3;
    h.reply(35, 'APPROVE');
    await h.worker.tick();
    const blocked = h.store.get('35')!;
    expect(blocked).toMatchObject({ state: 'BLOCKED', previousState: 'AWAITING_ESTIMATE', failedStep: 'gate-reply' });
    expect(blocked.failedEvent).toMatchObject({ kind: 'gate-reply', payload: { nonce: 'n1', reply: { uniqueBody: 'APPROVE' } } });
    expect(h.writer.list('35')).toEqual([]);

    h.reply(35, 'APPROVE', OWNER, 'estimate');
    await h.worker.tick();
    expect(h.store.get('35')!.state).toBe('BLOCKED');
    expect(h.logger.lines.filter((l) => l.event === 'gate.reply-rejected').at(-1)!.data).toMatchObject({ message: expect.stringMatching(/reply RETRY/) });
    expect(h.writer.list('35')).toEqual([]);

    h.reply(35, 'RETRY', OWNER, 'block');
    await h.worker.tick();
    expect(h.store.get('35')!.state).toBe('IMPLEMENTING');
    expect(h.writer.list('35').map((w) => w.operation)).toEqual(['setState', 'writeEstimate']);
    await h.worker.tick();
    expect(h.writer.list('35')).toHaveLength(2);
    expect(h.inbox.pendingCount()).toBe(0);
  });

  it('does nothing outside the run window or after noNewPhaseAfter', async () => {
    const h = harness();
    h.inbox.recordNewAssignment(workItem(14));
    h.setNow(new Date('2026-01-05T18:45:00Z')); // after 18:30
    expect(await h.worker.tick()).toBe(0);
    h.setNow(new Date('2026-01-10T10:00:00Z')); // Saturday
    expect(await h.worker.tick()).toBe(0);
    expect(h.runs).toHaveLength(0);
  });
});

describe('Worker.stop', () => {
  it('waits for the event in progress at most stopTimeoutMs, then kills its children and gives the event its attempt back', async () => {
    const db = openDatabase(':memory:');
    const inbox = new Inbox(db, () => MONDAY_10, 3);
    inbox.recordNewAssignment(workItem(40));
    const logger = silentLogger();
    let abortRun: (() => void) | undefined;
    const workflow = {
      // A model run that only ends when its process tree is killed.
      handle: () => new Promise<void>((_resolve, reject) => (abortRun = () => reject(new Error('run aborted')))),
      pollReplies: async () => 0,
      ticketIdOf: () => '40',
      blockTicket: async () => true,
      repoSyncCount: 0,
    };
    let aborted = 0;
    const worker = new Worker({
      inbox,
      workflow,
      logger,
      timezone: 'UTC',
      runWindow: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '08:00', end: '19:00', holidays: [] },
      noNewPhaseAfter: '18:30',
      stopTimeoutMs: 50,
      abortRunning: () => {
        aborted++;
        abortRun?.();
      },
      now: () => MONDAY_10,
    });
    worker.start();
    await new Promise((r) => setTimeout(r, 20)); // the tick claimed the event and is "running" it
    const started = Date.now();
    await worker.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(aborted).toBe(1);
    expect(logger.lines.some((l) => l.event === 'worker.stop-timeout')).toBe(true);
    // Neither completed nor failed: postponed with its attempt given back, available again at once, not blocked.
    expect(inbox.list()[0]).toMatchObject({ attempts: 0, processedAt: null, deadAt: null, lastError: 'abandoned at stop', leaseUntil: MONDAY_10.toISOString() });
    expect(logger.lines.some((l) => l.event === 'event.failed')).toBe(false);
    expect(logger.lines.some((l) => l.event === 'event.abandoned-at-stop')).toBe(true);
  });
});

describe('Worker.abortNow (issue #1)', () => {
  it('ends a stop() waiting for the event in progress at once: its children are killed and the event is given back', async () => {
    const db = openDatabase(':memory:');
    const inbox = new Inbox(db, () => MONDAY_10, 3);
    inbox.recordNewAssignment(workItem(41));
    const logger = silentLogger();
    let abortRun: (() => void) | undefined;
    const workflow = {
      handle: () => new Promise<void>((_resolve, reject) => (abortRun = () => reject(new Error('run aborted')))),
      pollReplies: async () => 0,
      ticketIdOf: () => '41',
      blockTicket: async () => true,
      repoSyncCount: 0,
    };
    let aborted = 0;
    const worker = new Worker({
      inbox,
      workflow,
      logger,
      timezone: 'UTC',
      runWindow: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '08:00', end: '19:00', holidays: [] },
      noNewPhaseAfter: '18:30',
      // A drain bound far longer than the test: only abortNow can end the stop in time.
      stopTimeoutMs: 600_000,
      abortRunning: () => {
        aborted++;
        abortRun?.();
      },
      now: () => MONDAY_10,
    });
    worker.start();
    await new Promise((r) => setTimeout(r, 20));
    const started = Date.now();
    const stopping = worker.stop();
    worker.abortNow();
    await stopping;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(aborted).toBe(1);
    expect(logger.lines.some((l) => l.event === 'event.abandoned-at-stop')).toBe(true);
    expect(inbox.list()[0]).toMatchObject({ attempts: 0, processedAt: null, lastError: 'abandoned at stop' });
  });

  it('called before stop() (the console is closing), stop() does not wait at all', async () => {
    const db = openDatabase(':memory:');
    const inbox = new Inbox(db, () => MONDAY_10, 3);
    inbox.recordNewAssignment(workItem(42));
    let abortRun: (() => void) | undefined;
    let aborted = 0;
    const worker = new Worker({
      inbox,
      workflow: {
        handle: () => new Promise<void>((_resolve, reject) => (abortRun = () => reject(new Error('run aborted')))),
        pollReplies: async () => 0,
        ticketIdOf: () => '42',
        blockTicket: async () => true,
        repoSyncCount: 0,
      },
      logger: silentLogger(),
      timezone: 'UTC',
      runWindow: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '08:00', end: '19:00', holidays: [] },
      noNewPhaseAfter: '18:30',
      stopTimeoutMs: 600_000,
      abortRunning: () => {
        aborted++;
        abortRun?.();
      },
      now: () => MONDAY_10,
    });
    worker.start();
    await new Promise((r) => setTimeout(r, 20));
    worker.abortNow();
    const started = Date.now();
    await worker.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(aborted).toBe(1);
  });
});

describe('Worker.stop through runClaude', () => {
  it('an abort mid-run is not a failure: no event.failed, the attempt is given back, the run is recorded as aborted', async () => {
    const shutdown = new AbortController();
    // A model process that only ends when killed; its kill "fails" (it never exits), so the grace timer settles it.
    const run: ProcessRunner = (_command, _args, options = {}) =>
      new Promise((resolve) =>
        options.signal!.addEventListener('abort', () => resolve({ code: -1, stdout: '', stderr: '', timedOut: false, aborted: true, killFailed: true }), { once: true }),
      );
    const paths = { dataRoot: '/agent/data', credentials: ['/home/dev/.ssh'] };
    const h = harness({
      runModel: (req) => runClaude(abortableRunner(run, shutdown.signal), 'claude', req, paths, 'linux'),
      stopTimeoutMs: 50,
      abortRunning: () => shutdown.abort(),
    });
    h.inbox.recordNewAssignment(workItem(60));
    h.worker.start();
    await new Promise((r) => setTimeout(r, 30));
    await h.worker.stop();
    expect(h.runs).toHaveLength(1);
    expect(h.logger.lines.some((l) => l.event === 'event.failed')).toBe(false);
    expect(h.logger.lines.some((l) => l.event === 'event.abandoned-at-stop')).toBe(true);
    expect(h.logger.lines.some((l) => l.event === 'run.kill-failed')).toBe(true);
    expect(h.inbox.list()[0]).toMatchObject({ attempts: 0, processedAt: null, lastError: 'abandoned at stop' });
    expect(h.store.get('60')!.state).toBe('ANALYZING');
    const runs = h.db.prepare('SELECT finished_at, result FROM runs').all() as Array<{ finished_at: string | null; result: string }>;
    expect(runs[0]!.finished_at).not.toBeNull();
    expect(JSON.parse(runs[0]!.result)).toMatchObject({ aborted: true, killFailed: true });
  });
});

describe('buildWorker', () => {
  const adapters = () =>
    ({
      workItems: {} as never,
      workItemDetails: { getWorkItem: async () => ({}) as never },
      codeHost: {} as never,
    }) as import('../src/orchestrator.js').Adapters;

  async function build(mutate: (raw: any) => void) {
    const { buildWorker } = await import('../src/orchestrator.js');
    const { dataPaths } = await import('../src/core/ownerHash.js');
    const raw = validRawConfig();
    mutate(raw);
    const config = parseConfig(raw);
    const baseDir = mkdtempSync(path.join(tmpdir(), 'ta-bw-'));
    dirs.push(baseDir);
    const db = openDatabase(':memory:');
    const logger = silentLogger();
    const built = buildWorker({ config, baseDir, paths: dataPaths(baseDir, config.owner.email), adapters: adapters(), db, inbox: new Inbox(db), logger, deps: {} });
    return { built, logger, db };
  }

  it('keeps M0 behavior when the mailbox is graph', async () => {
    const { built, logger } = await build((raw) => {
      raw.mailbox = { adapter: 'graph', tenantId: '<t>', appId: '<a>', subjectPrefix: '[TA]', auth: { secretRef: 'dpapi:graph' } };
    });
    expect(built).toBeUndefined();
    expect(logger.lines.some((l) => l.event === 'workflow.disabled')).toBe(true);
  });

  it('builds in sandbox mode, and refuses live mode without a writer', async () => {
    const local = (raw: any) => {
      raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' };
      raw.codeHost.clone = { url: 'https://example.com/r.git' };
      raw.agent.command = AGENT_COMMAND;
    };
    expect((await build((raw) => (local(raw), (raw.sandbox = true)))).built).toBeDefined();
    await expect(build((raw) => (local(raw), (raw.sandbox = false)))).rejects.toThrow(/set "sandbox": true/);
  });

  it('logs a heartbeat read failure once, not every beat', async () => {
    const { built, logger, db } = await build((raw) => {
      raw.sandbox = true;
      raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' };
      raw.codeHost.clone = { url: 'https://example.com/r.git' };
      raw.agent.command = AGENT_COMMAND;
    });
    expect(built!.heartbeat()).toMatchObject({ blockedCount: 0, deadLetterCount: 0 });
    db.close();
    expect(built!.heartbeat()).toBeNull();
    expect(built!.heartbeat()).toBeNull();
    expect(logger.lines.filter((l) => l.event === 'heartbeat.worker-read-failed')).toHaveLength(1);
  });

  it('needs the agent clone settings, a reference that exists, and an existing agent.command path', async () => {
    await expect(build((raw) => (raw.sandbox = true, raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' }))).rejects.toThrow(/codeHost.clone.url/);
    const local = (raw: any) => {
      raw.sandbox = true;
      raw.mailbox = { adapter: 'local', subjectPrefix: '[TA]' };
      raw.codeHost.clone = { url: 'https://example.com/r.git' };
      raw.agent.command = AGENT_COMMAND;
    };
    expect((await build(local)).built).toBeDefined();
    await expect(build((raw) => (local(raw), (raw.codeHost.clone.reference = '/no/such/dir')))).rejects.toThrow(/not a directory/);
    await expect(build((raw) => (local(raw), (raw.agent.command = MISSING_AGENT_COMMAND)))).rejects.toThrow(/does not exist/);
  });
});
