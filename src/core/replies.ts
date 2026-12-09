import type { Gate } from '../storage/ticketStore.js';
import type { IncomingReply } from './ports.js';

/** Reply keywords. English is always accepted; `language.owner` adds its own. */
export type Keyword = 'approve' | 'reject' | 'retry' | 'changes';

export const KEYWORDS: Record<string, Record<Keyword, string>> = {
  en: { approve: 'APPROVE', reject: 'REJECT', retry: 'RETRY', changes: 'CHANGES' },
  es: { approve: 'APROBAR', reject: 'RECHAZAR', retry: 'REINTENTAR', changes: 'CAMBIOS' },
};

/**
 * The word after RETRY (or the owner language's retry keyword) that asks the
 * orchestrator to merge the latest base branch into the ticket branch first:
 * `RETRY base`, `REINTENTAR base`, alone on the rest of the first line. The
 * same word in every language: it names the base branch, a git term.
 */
export const RETRY_BASE_WORD = 'base';
const RETRY_BASE_REST = new RegExp(`^${RETRY_BASE_WORD}[.,;:!]*$`, 'i');

/**
 * The word after RETRY that accepts an acceptance test which verified no
 * criterion (block step `smoke-unverified`): `RETRY unverified`,
 * `REINTENTAR unverified`, alone on the rest of the first line. The same word
 * in every language, like RETRY_BASE_WORD. The owner checks the criteria by
 * hand; the merge still needs APPROVE at Gate 2.
 */
export const RETRY_UNVERIFIED_WORD = 'unverified';
const RETRY_UNVERIFIED_REST = new RegExp(`^${RETRY_UNVERIFIED_WORD}[.,;:!]*$`, 'i');
/** Both words on the line, in either order: refused, never taken as a plain RETRY. */
const RETRY_BOTH_REST = new RegExp(
  `^(?:${RETRY_BASE_WORD}[\\s.,;:!]+${RETRY_UNVERIFIED_WORD}|${RETRY_UNVERIFIED_WORD}[\\s.,;:!]+${RETRY_BASE_WORD})[.,;:!]*$`,
  'i',
);

/** Keywords accepted for an owner language: English plus that language's, when known. */
export function keywordsFor(ownerLanguage: string | undefined): Array<Record<Keyword, string>> {
  const lang = (ownerLanguage ?? 'en').toLowerCase().split(/[-_]/)[0]!;
  const extra = lang !== 'en' ? KEYWORDS[lang] : undefined;
  return extra ? [KEYWORDS.en!, extra] : [KEYWORDS.en!];
}

export type ParsedReply =
  | { kind: 'approve'; slot?: string; hours?: number }
  | { kind: 'reject'; reason: string }
  | { kind: 'answers'; text: string }
  | { kind: 'changes'; text: string }
  | { kind: 'retry'; base?: true; unverified?: true }
  | { kind: 'invalid'; reason: string };

/** Which replies each gate accepts. */
const ACCEPTED: Record<Gate, Keyword[]> = {
  estimate: ['approve', 'reject'],
  merge: ['approve', 'changes'],
  block: ['retry'],
};

function matchKeyword(line: string, keywords: Array<Record<Keyword, string>>): { keyword: Keyword; rest: string } | null {
  for (const set of keywords) {
    for (const [keyword, word] of Object.entries(set) as Array<[Keyword, string]>) {
      // The keyword must be the whole first word: "APPROVED" or "approvement" do not count.
      const m = new RegExp(`^${word}(?=$|[\\s:,.;!-])[\\s:,.;!-]*(.*)$`, 'i').exec(line);
      if (m) return { keyword, rest: (m[1] ?? '').trim() };
    }
  }
  return null;
}

/**
 * A first word that is almost an accepted keyword ("Approved", "rejected:",
 * "Aprobado"): refused with a notice, so a typo never becomes a paid
 * re-analysis with the word taken as an answer.
 */
function nearMissKeyword(line: string, gate: Gate, keywords: Array<Record<Keyword, string>>): string | null {
  const word = /^[\p{L}]+/u.exec(line)?.[0]?.toLowerCase();
  if (!word || word.length < 5) return null;
  for (const set of keywords) {
    for (const k of ACCEPTED[gate]) {
      const target = set[k];
      // The keyword minus its last letter (at least 5): catches "approved", "rejected", "aprobado", not "approximately".
      if (word.startsWith(target.toLowerCase().slice(0, Math.max(5, target.length - 1)))) return target;
    }
  }
  return null;
}

const SLOT = /(?:^|\s)slot=(\S+(?:\s+\d{1,2}:\d{2}(?:-\d{1,2}:\d{2})?)?)/i;
const HOURS = /(?:^|\s)hours=(\d+(?:[.,]\d+)?)/i;

/**
 * Parses the new text of a reply (rule 6): the first non-empty line must start
 * with a keyword the gate accepts, or, at the estimate gate only, the whole
 * text is taken as free-text answers to the open questions.
 */
export function parseReply(uniqueBody: string, gate: Gate, keywords: Array<Record<Keyword, string>>): ParsedReply {
  const text = uniqueBody.replace(/\r\n?/g, '\n').trim();
  const first = text.split('\n').find((l) => l.trim())?.trim();
  if (!first) return { kind: 'invalid', reason: 'empty reply' };
  const match = matchKeyword(first, keywords);
  if (!match) {
    const near = nearMissKeyword(first, gate, keywords);
    if (near) return { kind: 'invalid', reason: `the first word looks like ${near} but is not exactly it; start the first line with ${near}` };
    if (gate === 'estimate') return { kind: 'answers', text };
    return { kind: 'invalid', reason: 'the first line does not start with an accepted keyword' };
  }
  if (!ACCEPTED[gate].includes(match.keyword)) {
    return { kind: 'invalid', reason: `"${match.keyword}" is not accepted at the ${gate} gate` };
  }
  // The keyword's line after the keyword, plus every following line: REJECT's reason or CHANGES' text.
  const lines = text.split('\n');
  const continuation = [match.rest, ...lines.slice(lines.findIndex((l) => l.trim()) + 1)].join('\n').trim();
  switch (match.keyword) {
    case 'approve': {
      const slot = SLOT.exec(match.rest)?.[1];
      const hoursText = HOURS.exec(match.rest)?.[1];
      const hours = hoursText === undefined ? undefined : Number(hoursText.replace(',', '.'));
      if (hours !== undefined && !(hours > 0)) return { kind: 'invalid', reason: 'hours= must be a positive number' };
      if (hours !== undefined && gate !== 'merge') return { kind: 'invalid', reason: 'hours= is only accepted at the merge gate' };
      return { kind: 'approve', ...(slot ? { slot } : {}), ...(hours !== undefined ? { hours } : {}) };
    }
    case 'reject':
      return continuation ? { kind: 'reject', reason: continuation } : { kind: 'invalid', reason: 'REJECT needs a reason' };
    case 'changes':
      return continuation ? { kind: 'changes', text: continuation } : { kind: 'invalid', reason: 'CHANGES needs a description' };
    case 'retry':
      // RETRY base / RETRY unverified only when the rest of the first line is exactly the word (trailing punctuation
      // allowed); any other text is a plain RETRY, as before. The two words are mutually exclusive: both is refused.
      if (RETRY_BOTH_REST.test(match.rest)) {
        return { kind: 'invalid', reason: `${RETRY_BASE_WORD} and ${RETRY_UNVERIFIED_WORD} cannot be combined; reply with one of them` };
      }
      if (RETRY_BASE_REST.test(match.rest)) return { kind: 'retry', base: true };
      return RETRY_UNVERIFIED_REST.test(match.rest) ? { kind: 'retry', unverified: true } : { kind: 'retry' };
  }
}

/** The gate a reply is checked against. */
export interface OpenGate {
  nonce: string;
  gateMessageId: string | null;
  conversationId: string | null;
  consumedAt: string | null;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The token every gate subject carries, and a reply's subject must keep. */
export const gateToken = (nonce: string) => `[tok:${nonce}]`;

/**
 * Reply validation rules 1–5 from the design. Returns null when the reply is
 * acceptable, or the first rule it breaks. Rule 6 is `parseReply`.
 */
export function validateReply(reply: IncomingReply, gate: OpenGate, ownerEmail: string): string | null {
  if (!gate.gateMessageId || !gate.conversationId) return 'the gate email was never sent';
  if (reply.internetMessageId === gate.gateMessageId) return 'rule 1: this is the gate email itself';
  if (!reply.inReplyTo.includes(gate.gateMessageId)) return 'rule 1: not a reply to the gate email';
  if (reply.conversationId !== gate.conversationId) return 'rule 2: different conversation';
  if (!same(reply.from, ownerEmail)) return 'rule 3: not sent by the owner';
  // Rule 3, second half: when authentication results are present they must pass (open item 11 for in-tenant mail).
  const auth = Object.entries(reply.headers).find(([k]) => k.toLowerCase() === 'authentication-results')?.[1];
  if (auth !== undefined && !/\b(spf|dkim)=pass\b/i.test(auth)) return 'rule 3: SPF/DKIM did not pass';
  if (!reply.subject.includes(gateToken(gate.nonce))) return 'rule 4: the subject lost the gate token';
  if (gate.consumedAt !== null) return 'rule 5: the gate was already answered';
  return null;
}
