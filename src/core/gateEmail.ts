import { escapeHtml } from './html.js';
import type { Analysis } from './analyze.js';
import type { ReviewRecord } from '../storage/ticketStore.js';
import type { OutgoingMail, TimeRange } from './ports.js';
import { gateToken, type Keyword } from './replies.js';

/** Formats an instant in `timeZone` with a pattern of yyyy, MM, dd, HH and mm tokens. */
export function formatLocal(iso: string, timeZone: string, pattern: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return pattern
    .replace(/yyyy/g, get('year'))
    .replace(/MM/g, get('month'))
    .replace(/dd/g, get('day'))
    .replace(/HH/g, get('hour'))
    .replace(/mm/g, get('minute'));
}

export interface Gate1Input {
  subjectPrefix: string;
  ticket: { id: number; title: string; url: string };
  analysis: Analysis;
  range: TimeRange;
  /** Start/Finish already on the ticket before the agent wrote it, if any. */
  existingRange: TimeRange | null;
  nonce: string;
  timeZone: string;
  dateFormat: string;
  /** Accepted keyword sets; the first is English. */
  keywords: Array<Record<Keyword, string>>;
  sandbox: boolean;
}

export function gate1Subject(prefix: string, id: number, title: string, nonce: string): string {
  return `${prefix} #${id} Estimate — ${title} ${gateToken(nonce)}`;
}

const list = (items: string[]) =>
  items.length ? `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : '<p><em>None.</em></p>';

/** Gate 1: estimate, proposed range, open questions. Reply examples are quoted («...») so they never parse as a reply. */
export function gate1Email(input: Gate1Input): OutgoingMail {
  const { analysis: a, range, timeZone: tz, dateFormat: fmt } = input;
  const show = (r: TimeRange) => `${formatLocal(r.start, tz, fmt)} → ${formatLocal(r.finish, tz, fmt)} (${tz})`;
  const words = input.keywords.map((k) => `«${k.approve}»`).join(' / ');
  const rejects = input.keywords.map((k) => `«${k.reject} &lt;reason&gt;»`).join(' / ');
  const body = [
    input.sandbox ? '<p><strong>Sandbox mode:</strong> nothing will be written to the work item; writes are only recorded locally.</p>' : '',
    `<p><a href="${escapeHtml(input.ticket.url)}">#${input.ticket.id} ${escapeHtml(input.ticket.title)}</a></p>`,
    `<h4>Summary</h4><p>${escapeHtml(a.summary)}</p>`,
    `<h4>Estimate</h4><p><strong>${a.estimateHours} h</strong> — proposed range ${escapeHtml(show(range))}</p>`,
    input.existingRange ? `<p>Dates already on the ticket: ${escapeHtml(show(input.existingRange))}. Approving overwrites them.</p>` : '',
    `<h4>Approach</h4><p>${escapeHtml(a.approach).replace(/\n/g, '<br>')}</p>`,
    `<h4>Open questions</h4>${list(a.questions)}`,
    `<h4>Risks</h4>${list(a.risks)}`,
    `<h4>Sources read</h4>${list(a.sources)}`,
    '<hr>',
    `<p>Reply with ${words} on the first line to approve, ${rejects} to reject, or write your answers to the questions as free text to get a new analysis.</p>`,
  ]
    .filter(Boolean)
    .join('\n');
  return { subject: gate1Subject(input.subjectPrefix, input.ticket.id, input.ticket.title, input.nonce), body };
}

export interface BlockEmailInput {
  subjectPrefix: string;
  ticket: { id: string; title: string };
  /** The step that failed: analyze, sync-repo, dead-letter, ... */
  step: string;
  /** Short, already redacted reason. */
  reason: string;
  nonce: string;
  keywords: Array<Record<Keyword, string>>;
}

export function blockSubject(prefix: string, id: string, title: string, nonce: string): string {
  return `${prefix} #${id} Blocked — ${title} ${gateToken(nonce)}`;
}

/** The block gate: why the agent stopped, and how to resume. */
export function blockEmail(input: BlockEmailInput): OutgoingMail {
  const words = input.keywords.map((k) => `«${k.retry}»`).join(' / ');
  const body = [
    `<p>The agent stopped working on #${escapeHtml(input.ticket.id)} ${escapeHtml(input.ticket.title)}: the step <strong>${escapeHtml(input.step)}</strong> kept failing.</p>`,
    `<pre>${escapeHtml(input.reason)}</pre>`,
    '<hr>',
    `<p>Fix the cause, then reply with ${words} on the first line to run the failed step again.</p>`,
  ].join('\n');
  return { subject: blockSubject(input.subjectPrefix, input.ticket.id, input.ticket.title, input.nonce), body };
}

export interface ReviewCleanInput {
  subjectPrefix: string;
  ticket: { id: string; title: string; url: string };
  branch: string;
  base: string;
  /** Where the branch is checked out on the runner. */
  worktree: string;
  /** "<sha> <subject>", newest first. */
  commits: string[];
  review: ReviewRecord;
  /** Review rounds that needed a fix before this clean one. */
  rounds: number;
  threshold: string;
  sandbox: boolean;
}

/** The owner's notice that a ticket reached a clean review (M2's end): branch, commits, review and tests. Not a gate. */
export function reviewCleanEmail(input: ReviewCleanInput): OutgoingMail {
  const { review } = input;
  const minutes = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);
  const tests = review.tests.length
    ? `<ul>${review.tests.map((t) => `<li><code>${escapeHtml(t.command)}</code>: ${t.passed ? 'passed' : t.timedOut ? 'timed out' : `failed (exit ${t.exitCode})`} in ${minutes(t.durationMs)}</li>`).join('')}</ul>`
    : '<p><em>No test commands are configured.</em></p>';
  const findings = review.findings.length
    ? `<ul>${review.findings.map((f) => `<li>[${escapeHtml(f.severity)}] ${escapeHtml(f.file)}${f.line !== null ? `:${f.line}` : ''} — ${escapeHtml(f.summary)}</li>`).join('')}</ul>`
    : '<p><em>None.</em></p>';
  const body = [
    input.sandbox ? '<p><strong>Sandbox mode:</strong> nothing was pushed and no work-item write was sent.</p>' : '',
    `<p><a href="${escapeHtml(input.ticket.url)}">#${escapeHtml(input.ticket.id)} ${escapeHtml(input.ticket.title)}</a>: the review is clean.</p>`,
    `<p>Branch <code>${escapeHtml(input.branch)}</code> from ${escapeHtml(input.base)}, in the agent's clone at <code>${escapeHtml(input.worktree)}</code>. Nothing was pushed.</p>`,
    `<h4>Commits</h4>${input.commits.length ? `<ul>${input.commits.map((c) => `<li><code>${escapeHtml(c)}</code></li>`).join('')}</ul>` : '<p><em>None.</em></p>'}`,
    `<h4>Review</h4><p>Clean after ${input.rounds} fix round(s); no finding at or above "${escapeHtml(input.threshold)}". Remaining findings:</p>${findings}`,
    `<h4>Tests</h4>${tests}`,
    '<p>The smoke test is not built yet (M3): the ticket waits in SMOKE_TESTING.</p>',
  ]
    .filter(Boolean)
    .join('\n');
  return { subject: `${input.subjectPrefix} #${input.ticket.id} Review clean — ${input.ticket.title}`, body };
}
