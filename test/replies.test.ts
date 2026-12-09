import { describe, expect, it } from 'vitest';
import type { IncomingReply } from '../src/core/ports.js';
import { gateToken, keywordsFor, parseReply, validateReply } from '../src/core/replies.js';

const en = keywordsFor('en');
const es = keywordsFor('es');

describe('parseReply (rule 6)', () => {
  it('accepts APPROVE in English and in the owner language, any case, on the first non-empty line', () => {
    expect(parseReply('\n\n  approve\nthanks', 'estimate', en)).toEqual({ kind: 'approve' });
    expect(parseReply('APROBAR', 'estimate', es)).toEqual({ kind: 'approve' });
    expect(parseReply('APPROVE', 'estimate', es)).toEqual({ kind: 'approve' });
  });

  it('does not take a longer word for a keyword, and refuses a near miss instead of treating it as answers', () => {
    for (const text of ['Approved, but the API needs a new field', 'rejected: out of scope', 'Approval pending']) {
      const r = parseReply(text, 'estimate', en);
      expect(r.kind).toBe('invalid');
      expect((r as { reason: string }).reason).toMatch(/APPROVE|REJECT/);
    }
    expect(parseReply('Aprobado', 'estimate', keywordsFor('es'))).toMatchObject({ kind: 'invalid', reason: expect.stringMatching(/APROBAR/) });
    // Ordinary answers that merely start with a long word are still answers.
    expect(parseReply('Approximately 3 columns, all numeric', 'estimate', en)).toEqual({ kind: 'answers', text: 'Approximately 3 columns, all numeric' });
  });

  it('parses slot= and refuses hours= at the estimate gate', () => {
    expect(parseReply('APPROVE slot=2026-01-05 10:00', 'estimate', en)).toEqual({ kind: 'approve', slot: '2026-01-05 10:00' });
    expect(parseReply('APPROVE hours=3', 'estimate', en)).toMatchObject({ kind: 'invalid' });
    expect(parseReply('APPROVE hours=2,5', 'merge', en)).toEqual({ kind: 'approve', hours: 2.5 });
  });

  it('REJECT needs a reason, which may span lines', () => {
    expect(parseReply('REJECT', 'estimate', en)).toMatchObject({ kind: 'invalid' });
    expect(parseReply('REJECT: duplicate\nof another item', 'estimate', en)).toEqual({ kind: 'reject', reason: 'duplicate\nof another item' });
    expect(parseReply('RECHAZAR duplicado', 'estimate', es)).toEqual({ kind: 'reject', reason: 'duplicado' });
  });

  it('only accepts the keywords of each gate', () => {
    expect(parseReply('RETRY', 'estimate', en)).toMatchObject({ kind: 'invalid' });
    expect(parseReply('just text', 'merge', en)).toMatchObject({ kind: 'invalid' });
    expect(parseReply('RETRY', 'block', en)).toEqual({ kind: 'retry' });
    expect(parseReply('CHANGES rename the button', 'merge', en)).toEqual({ kind: 'changes', text: 'rename the button' });
    expect(parseReply('   ', 'estimate', en)).toMatchObject({ kind: 'invalid' });
  });
});

describe('RETRY base', () => {
  it('is RETRY with the base word, in English and in the owner language; plain RETRY and other words stay plain', () => {
    expect(parseReply('RETRY base', 'block', en)).toEqual({ kind: 'retry', base: true });
    expect(parseReply('retry: Base.\nthe fix landed on develop', 'block', en)).toEqual({ kind: 'retry', base: true });
    expect(parseReply('REINTENTAR base', 'block', es)).toEqual({ kind: 'retry', base: true });
    expect(parseReply('RETRY base', 'block', es)).toEqual({ kind: 'retry', base: true });
    expect(parseReply('RETRY', 'block', es)).toEqual({ kind: 'retry' });
    expect(parseReply('RETRY baseline is fine now', 'block', en)).toEqual({ kind: 'retry' });
    expect(parseReply('RETRY please', 'block', en)).toEqual({ kind: 'retry' });
    expect(parseReply('RETRY base please', 'block', en)).toEqual({ kind: 'retry' });
    expect(parseReply('RETRY base, the fix landed', 'block', en)).toEqual({ kind: 'retry' });
    expect(parseReply('RETRY BASE!', 'block', en)).toEqual({ kind: 'retry', base: true });
    expect(parseReply('REINTENTAR base', 'block', en)).toMatchObject({ kind: 'invalid' });
    expect(parseReply('RETRY base', 'merge', en)).toMatchObject({ kind: 'invalid' });
  });
});

describe('RETRY unverified', () => {
  it('is RETRY with the unverified word, in English and in the owner language; anything else on the line stays a plain RETRY', () => {
    expect(parseReply('RETRY unverified', 'block', en)).toEqual({ kind: 'retry', unverified: true });
    expect(parseReply('retry: Unverified.\nchecked the API by hand', 'block', en)).toEqual({ kind: 'retry', unverified: true });
    expect(parseReply('REINTENTAR unverified', 'block', es)).toEqual({ kind: 'retry', unverified: true });
    expect(parseReply('RETRY unverified', 'block', es)).toEqual({ kind: 'retry', unverified: true });
    expect(parseReply('RETRY UNVERIFIED!', 'block', en)).toEqual({ kind: 'retry', unverified: true });
    // The same word in every language: the Spanish translation is not a keyword.
    expect(parseReply('REINTENTAR no-verificada', 'block', es)).toEqual({ kind: 'retry' });
    expect(parseReply('RETRY unverified please', 'block', en)).toEqual({ kind: 'retry' });
    expect(parseReply('RETRY unverifiedx', 'block', en)).toEqual({ kind: 'retry' });
    expect(parseReply('REINTENTAR unverified', 'block', en)).toMatchObject({ kind: 'invalid' });
    expect(parseReply('RETRY unverified', 'merge', en)).toMatchObject({ kind: 'invalid' });
  });

  it('is mutually exclusive with base: both words on the line are refused, never taken as a plain RETRY', () => {
    for (const text of ['RETRY base unverified', 'RETRY unverified base', 'RETRY base, unverified.', 'REINTENTAR unverified base']) {
      const parsed = parseReply(text, 'block', es);
      expect(parsed).toMatchObject({ kind: 'invalid' });
      expect(parsed.kind === 'invalid' && parsed.reason).toContain('cannot be combined');
    }
    expect(parseReply('RETRY base', 'block', en)).not.toHaveProperty('unverified');
    expect(parseReply('RETRY unverified', 'block', en)).not.toHaveProperty('base');
  });
});

describe('validateReply (rules 1-5)', () => {
  const gate = { nonce: 'abc123', gateMessageId: '<gate@x>', conversationId: 'conv-1', consumedAt: null };
  const reply = (over: Partial<IncomingReply> = {}): IncomingReply => ({
    internetMessageId: '<r1@x>',
    conversationId: 'conv-1',
    inReplyTo: ['<gate@x>'],
    from: 'Owner@Example.com',
    subject: `RE: [Ticket Agent] #1 Estimate — t ${gateToken('abc123')}`,
    uniqueBody: 'APPROVE',
    receivedAt: '2026-01-05T10:00:00Z',
    headers: {},
    ...over,
  });
  const owner = 'owner@example.com';

  it('accepts a proper reply', () => {
    expect(validateReply(reply(), gate, owner)).toBeNull();
  });

  it('never reads the gate email itself as a reply', () => {
    expect(validateReply(reply({ internetMessageId: '<gate@x>' }), gate, owner)).toMatch(/rule 1/);
  });

  it.each([
    [{ inReplyTo: ['<other@x>'] }, /rule 1/],
    [{ conversationId: 'conv-2' }, /rule 2/],
    [{ from: 'someone@example.com' }, /rule 3/],
    [{ headers: { 'Authentication-Results': 'spf=fail; dkim=none' } }, /rule 3/],
    [{ subject: 'RE: no token' }, /rule 4/],
  ] as Array<[Partial<IncomingReply>, RegExp]>)('rejects %o', (over, rule) => {
    expect(validateReply(reply(over), gate, owner)).toMatch(rule);
  });

  it('accepts passing authentication results, and rejects an answered gate', () => {
    expect(validateReply(reply({ headers: { 'authentication-results': 'spf=pass' } }), gate, owner)).toBeNull();
    expect(validateReply(reply(), { ...gate, consumedAt: '2026-01-05T10:00:00Z' }, owner)).toMatch(/rule 5/);
  });
});
