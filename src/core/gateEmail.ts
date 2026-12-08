import { escapeHtml } from './html.js';
import type { Analysis } from './analyze.js';
import type { ReviewRecord } from '../storage/ticketStore.js';
import type { OutgoingMail, TimeRange } from './ports.js';
import type { SmokeRecord } from './smoke.js';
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

export interface SmokePassedInput {
  subjectPrefix: string;
  ticket: { id: string; title: string; url: string };
  branch: string;
  base: string;
  head: string;
  worktree: string;
  /** "<sha> <subject>", newest first. */
  commits: string[];
  review: ReviewRecord;
  reviewRounds: number;
  fixCycles: number;
  smoke: SmokeRecord;
  /** Screenshots the run listed but the orchestrator did not copy. */
  screenshotsSkipped: number;
  sandbox: boolean;
}

/**
 * The owner's notice that a ticket passed its smoke test (M3's end): the
 * per-criterion result with evidence, the criteria to check by hand, the
 * screenshots, and what the clean review found. Not a gate: M4 opens the PR.
 */
export function smokePassedEmail(input: SmokePassedInput): OutgoingMail {
  const { smoke, review } = input;
  const e = escapeHtml;
  const rows = smoke.criteria
    .map((c) => `<tr><td>${e(c.id)}</td><td>${e(c.text)}</td><td><strong>${e(c.status)}</strong></td><td>${e(c.evidence)}</td></tr>`)
    .join('');
  const unverified = smoke.criteria.filter((c) => c.status === 'not-verified');
  const issues = smoke.issues.filter((i) => !i.blocking);
  const shotsDir = smoke.artifactsDir.replace(/\\/g, '/');
  const shots = smoke.screenshots.length
    ? `<ul>${smoke.screenshots
        .map((s) => `<li><a href="file:///${e(`${shotsDir}/${s.file}`.replace(/^\/+/, ''))}">${e(s.file)}</a>${s.criterionId ? ` (${e(s.criterionId)})` : ''}: ${e(s.caption)}</li>`)
        .join('')}</ul>`
    : '<p><em>No screenshot was kept.</em></p>';
  const tests = review.tests.length
    ? `<ul>${review.tests.map((t) => `<li><code>${e(t.command)}</code>: ${t.passed ? 'passed' : 'failed'}</li>`).join('')}</ul>`
    : '<p><em>No test commands are configured.</em></p>';
  const body = [
    input.sandbox ? '<p><strong>Sandbox mode:</strong> nothing was pushed and no work-item write was sent.</p>' : '',
    `<p><a href="${e(input.ticket.url)}">#${e(input.ticket.id)} ${e(input.ticket.title)}</a>: the smoke test passed (run ${smoke.n}).</p>`,
    `<p>Branch <code>${e(input.branch)}</code> at <code>${e(input.head.slice(0, 12))}</code>, from ${e(input.base)}, in <code>${e(input.worktree)}</code>. Nothing was pushed; M4 will open the pull request.</p>`,
    smoke.derived ? '<p><strong>No acceptance criteria were found</strong> on the ticket or its parent: the criteria below were derived from the description and the approach.</p>' : '',
    `<h4>Acceptance criteria</h4><table border="1" cellpadding="4"><tr><th>Id</th><th>Criterion</th><th>Status</th><th>Evidence</th></tr>${rows}</table>`,
    unverified.length ? `<h4>Check by hand</h4><p>Not verified in the browser:</p><ul>${unverified.map((c) => `<li>${e(c.id)}: ${e(c.text)} — ${e(c.evidence)}</li>`).join('')}</ul>` : '',
    issues.length ? `<h4>Other issues (not blocking)</h4><ul>${issues.map((i) => `<li>${e(i.summary)}</li>`).join('')}</ul>` : '',
    `<h4>Screenshots</h4>${shots}${input.screenshotsSkipped ? `<p>${input.screenshotsSkipped} listed screenshot(s) were not kept (see screenshots.json).</p>` : ''}`,
    `<p>Artifacts: <code>${e(smoke.artifactsDir)}</code></p>`,
    `<h4>Commits</h4>${input.commits.length ? `<ul>${input.commits.map((c) => `<li><code>${e(c)}</code></li>`).join('')}</ul>` : '<p><em>None.</em></p>'}`,
    `<h4>Review</h4><p>Clean after ${input.reviewRounds} review fix round(s) and ${input.fixCycles} smoke fix cycle(s). Remaining findings: ${review.findings.length}.</p>`,
    `<h4>Tests</h4>${tests}`,
  ]
    .filter(Boolean)
    .join('\n');
  return { subject: `${input.subjectPrefix} #${input.ticket.id} Smoke passed — ${input.ticket.title}`, body };
}
