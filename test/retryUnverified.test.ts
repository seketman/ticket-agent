import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SmokeResult } from '../src/core/smoke.js';
import { cleanupDirs, git, harness, passed } from './helpers/workflowHarness.js';

afterEach(cleanupDirs);

type H = Awaited<ReturnType<typeof harness>>;

const headOf = (h: H, id: string) => git(path.join(h.workspace, 'worktrees', id), 'rev-parse', 'HEAD');
/** The email of the ticket's open block gate (outbox file names do not sort by time). */
const blockMail = (h: H, id: string) => {
  const token = `[tok:${h.store.openGateForTicket(id, 'block')!.nonce}]`;
  return h.outbox().find((m) => m.subject.includes(token))!;
};
/** A backend-only ticket: the browser can verify none of its criteria. */
const unverifiedRun = (): SmokeResult => ({
  passed: false,
  stopped: null,
  criteria: [{ id: 'T1', text: 'Stores the record through the API', status: 'not-verified', evidence: 'backend only: nothing to see in the browser' }],
  issues: [],
  screenshots: [],
});
const loginStop = { ...passed(), passed: false, stopped: 'login-required' as const, criteria: [] };

describe('RETRY unverified: the owner accepts an acceptance test that verified no criterion (real git)', () => {
  it('stores the unverified result when blocking, offers RETRY unverified, and on it goes on to Gate 2 and the merge without a new run', async () => {
    const h = await harness({ codeHost: true, smokes: [unverifiedRun()] });
    await h.approve(120);
    let t = h.store.get('120')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-unverified', previousState: 'SMOKE_TESTING' });
    expect(t.work.smoke).toBeUndefined();
    expect(t.work.smokeUnverified).toMatchObject({ verdict: 'unverified', n: 1, head: headOf(h, '120'), criteria: [{ id: 'T1', status: 'not-verified' }] });
    expect(t.work.smokeUnverified!.acceptedByOwner).toBeUndefined();
    const block = blockMail(h, '120').body;
    expect(block).toContain('«RETRY unverified»');
    expect(block).toContain('the merge still needs your APPROVE');
    expect(block).toContain('reply RETRY unverified');

    h.reply(120, 'RETRY unverified', 'block');
    await h.drain();
    t = h.store.get('120')!;
    expect(t.state).toBe('AWAITING_MERGE');
    // No second run: the stored result was reused on the same HEAD.
    expect(h.count.smoke).toBe(1);
    expect(t.work.smoke).toMatchObject({ verdict: 'unverified', acceptedByOwner: true, n: 1, head: headOf(h, '120') });
    expect(t.work.smokeUnverified).toBeUndefined();
    expect(h.events()).toEqual(expect.arrayContaining(['smoke.unverified-accepted', 'smoke.reused', 'ticket.smoke-passed', 'pr.opened']));
    expect(h.logger.lines.find((l) => l.event === 'smoke.reused')!.data).toMatchObject({ verdict: 'unverified', acceptedByOwner: true });
    expect(h.store.gateSummary('120').filter((g) => g.gate === 'block')).toEqual([{ gate: 'block', consumed: true, reply: 'retry' }]);

    // Gate 2 says plainly that nothing was verified and the owner accepted it; every criterion is under Check by hand.
    const gate2 = h.outbox().find((m) => m.subject.includes('Ready to merge'))!.body;
    expect(gate2).toContain('Acceptance test (run 1): not verified, accepted by the owner');
    expect(gate2).toContain('The acceptance test verified no criterion');
    expect(gate2).toContain('«RETRY unverified»');
    expect(gate2).toContain('<h4>Check by hand</h4><p>Not verified in the browser:</p><ul><li>T1: Stores the record through the API');
    expect(gate2).not.toContain('): passed</h4>');
    expect(gate2).not.toContain('Blocking issues reported');

    // The merge still needs APPROVE; the evidence comment carries the accepted verdict.
    h.reply(120, 'APPROVE', 'merge');
    await h.drain();
    expect(h.store.get('120')!.state).toBe('RESOLVED');
    const html = (h.writer.list('120').find((w) => w.operation === 'addHtmlComment')!.payload as { html: string }).html;
    expect(html).toContain('Verdict: <strong>not verified (accepted by the owner)</strong>');
    expect(html).toContain('Not verified (check by hand)');
  });

  it('REINTENTAR unverified works with the Spanish owner language, and the block email offers it', async () => {
    const h = await harness({ smokes: [unverifiedRun()], raw: (r) => (r.language.owner = 'es') });
    await h.approve(121);
    expect(blockMail(h, '121').body).toContain('«RETRY unverified» / «REINTENTAR unverified»');
    h.reply(121, 'REINTENTAR unverified', 'block');
    await h.drain();
    expect(h.store.get('121')!).toMatchObject({ state: 'OPENING_PR', work: { smoke: { verdict: 'unverified', acceptedByOwner: true } } });
    expect(h.count.smoke).toBe(1);
  });

  it('is refused (ticket still blocked, gate open) at another block step; the email does not offer it', async () => {
    const h = await harness({ smokes: [loginStop, passed()] });
    await h.approve(122);
    expect(h.store.get('122')!.failedStep).toBe('smoke-login');
    expect(blockMail(h, '122').body).not.toContain('unverified');
    h.reply(122, 'RETRY unverified', 'block');
    await h.drain(1);
    expect(h.notes.at(-1)!.body).toContain('RETRY unverified was not applied: the ticket is blocked at smoke-login, not at smoke-unverified');
    expect(h.store.get('122')!).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-login' });
    expect(h.store.openGateForTicket('122', 'block')).not.toBeNull();
    expect(h.events()).not.toContain('smoke.unverified-accepted');
  });

  it('is refused when no unverified result is stored, or when it tested another HEAD; a plain RETRY then runs the test again', async () => {
    const h = await harness({ smokes: [unverifiedRun(), unverifiedRun(), passed()] });
    await h.approve(123);
    const stored = h.store.get('123')!.work.smokeUnverified!;
    // Another HEAD than the trusted branch HEAD.
    h.store.saveWork('123', { ...h.store.get('123')!.work, smokeUnverified: { ...stored, head: 'e'.repeat(40) } });
    expect(blockMail(h, '123').body).toContain('«RETRY unverified»');
    h.reply(123, 'RETRY unverified', 'block');
    await h.drain(1);
    expect(h.notes.at(-1)!.body).toContain(`RETRY unverified was not applied: the stored result tested ${'e'.repeat(12)}, but the ticket branch is now at ${headOf(h, '123').slice(0, 12)}`);
    expect(h.store.get('123')!.state).toBe('BLOCKED');
    // Nothing stored.
    h.store.saveWork('123', { ...h.store.get('123')!.work, smokeUnverified: undefined });
    h.reply(123, 'RETRY unverified', 'block');
    await h.drain(1);
    expect(h.notes.at(-1)!.body).toContain('RETRY unverified was not applied: no unverified acceptance test result is stored for this ticket');
    expect(h.store.openGateForTicket('123', 'block')).not.toBeNull();
    // A plain RETRY runs the acceptance test again: still unverified, stored again with the new run.
    h.reply(123, 'RETRY', 'block');
    await h.drain();
    expect(h.count.smoke).toBe(2);
    expect(h.store.get('123')!).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-unverified', work: { smokeUnverified: { n: 2 } } });
    // That result is accepted.
    h.reply(123, 'RETRY unverified', 'block');
    await h.drain();
    expect(h.store.get('123')!).toMatchObject({ state: 'OPENING_PR', work: { smoke: { n: 2, acceptedByOwner: true } } });
    expect(h.count.smoke).toBe(2);
  });

  it('a new smoke run clears the stored unverified result; a passed run is stored as usual', async () => {
    const h = await harness({ smokes: [unverifiedRun(), passed()] });
    await h.approve(124);
    expect(h.store.get('124')!.work.smokeUnverified).toBeDefined();
    h.reply(124, 'RETRY', 'block');
    await h.drain();
    const t = h.store.get('124')!;
    expect(t.state).toBe('OPENING_PR');
    expect(t.work.smokeUnverified).toBeUndefined();
    expect(t.work.smoke).toMatchObject({ verdict: 'passed', n: 2 });
    expect(t.work.smoke!.acceptedByOwner).toBeUndefined();
  });

  it('a blocking environment issue with nothing verified blocks with smoke-unverified, not a fix', async () => {
    const run: SmokeResult = { ...unverifiedRun(), issues: [{ summary: 'Cannot trigger the report generation in this environment', blocking: true, criterionId: null }] };
    const h = await harness({ smokes: [run] });
    await h.approve(126);
    const t = h.store.get('126')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-unverified', previousState: 'SMOKE_TESTING', fixCycles: 0 });
    expect(t.work.smokeUnverified).toMatchObject({ verdict: 'unverified', crashedProcesses: 0 });
    expect(blockMail(h, '126').body).toContain('Cannot trigger the report generation in this environment');
    expect(h.count.fix).toBe(0);
  });

  it('recovers a ticket sent to a fix by a stored failed record that verified nothing: back to the acceptance test, smoke-unverified block, RETRY unverified accepted', async () => {
    const h = await harness({ codeHost: true, smokes: [unverifiedRun()] });
    await h.approve(127);
    // The state a build before the unverified rule left: the record stored as failed (one blocking environment
    // issue, no crashedProcesses field), the ticket in FIXING with a pending smoke fix event.
    const blocked = h.store.get('127')!;
    const legacy = { ...blocked.work.smokeUnverified!, verdict: 'failed' as const, issues: [{ summary: 'Cannot trigger the report generation in this environment', blocking: true, criterionId: null }] };
    delete (legacy as { crashedProcesses?: number }).crashedProcesses;
    h.store.consumeGate(h.store.openGateForTicket('127', 'block')!.nonce, { kind: 'retry' });
    h.store.unblock('127');
    h.store.setState('127', 'FIXING', 'SMOKE_TESTING');
    h.store.addFixCycle('127');
    h.store.saveWork('127', { ...h.store.get('127')!.work, smoke: legacy, smokeUnverified: undefined, fixSource: 'smoke', smokeFixCycle: 1 });
    h.inbox.recordPhase('127', { ticketId: '127', phase: 'fix' });

    await h.drain();
    let t = h.store.get('127')!;
    expect(t).toMatchObject({ state: 'BLOCKED', failedStep: 'smoke-unverified', previousState: 'SMOKE_TESTING', fixCycles: 1 });
    // Settled: another drain changes nothing.
    await h.drain();
    expect(h.store.get('127')!).toEqual(t);
    expect(h.count.fix).toBe(0);
    expect(h.count.smoke).toBe(1);
    expect(t.work.smoke).toBeUndefined();
    expect(t.work.smokeUnverified).toMatchObject({ verdict: 'unverified', n: 1, head: headOf(h, '127') });
    expect(t.work.fixSource).toBeUndefined();
    expect(h.events()).toEqual(expect.arrayContaining(['fix.smoke-unverified', 'smoke.reused', 'smoke.reclassified']));
    expect(blockMail(h, '127').body).toContain('«RETRY unverified»');

    h.reply(127, 'RETRY unverified', 'block');
    await h.drain();
    t = h.store.get('127')!;
    expect(t.state).toBe('AWAITING_MERGE');
    expect(t.work.smoke).toMatchObject({ verdict: 'unverified', acceptedByOwner: true, n: 1 });
    expect(h.count).toMatchObject({ smoke: 1, fix: 0 });
    expect(h.events()).toContain('smoke.unverified-accepted');
    // Gate 2 keeps the blocking issue the owner accepted, under its own heading.
    const gate2 = h.outbox().find((m) => m.subject.includes('Ready to merge'))!.body;
    expect(gate2).toContain(
      '<h4>Blocking issues reported by the acceptance test (accepted by the owner with «RETRY unverified»)</h4><ul><li>Cannot trigger the report generation in this environment</li></ul>',
    );
    // So does the evidence comment on the ticket after the merge.
    h.reply(127, 'APPROVE', 'merge');
    await h.drain();
    const html = (h.writer.list('127').find((w) => w.operation === 'addHtmlComment')!.payload as { html: string }).html;
    expect(html).toContain('<h4>Blocking issues reported by the acceptance test (accepted by the owner with RETRY unverified)</h4><ul><li>Cannot trigger the report generation in this environment</li></ul>');
  });

  it('a new branch HEAD (RETRY base merging a newer base) clears the stored unverified result', async () => {
    const h = await harness({ smokes: [unverifiedRun(), passed()] });
    await h.approve(125);
    expect(h.store.get('125')!.work.smokeUnverified).toBeDefined();
    git(h.upstream, 'checkout', '-q', 'develop');
    writeFileSync(path.join(h.upstream, 'fix-build.txt'), 'fixed\n');
    git(h.upstream, 'add', 'fix-build.txt');
    git(h.upstream, 'commit', '-qm', 'Upstream fix');
    git(h.upstream, 'checkout', '-q', 'main');
    // What the work state holds when RETRY base sends the merged HEAD back to review (before any new smoke run).
    const atReview: unknown[] = [];
    const setState = h.store.setState.bind(h.store);
    vi.spyOn(h.store, 'setState').mockImplementation((id, state, from) => {
      if (state === 'REVIEWING') atReview.push(h.store.get(id)!.work.smokeUnverified);
      return setState(id, state, from);
    });
    h.reply(125, 'RETRY base', 'block');
    await h.drain();
    expect(h.events()).toContain('base.updated');
    expect(atReview).toEqual([undefined]);
    expect(h.store.get('125')!).toMatchObject({ state: 'OPENING_PR', work: { smoke: { verdict: 'passed' } } });
    expect(h.store.get('125')!.work.smokeUnverified).toBeUndefined();
  });
});
