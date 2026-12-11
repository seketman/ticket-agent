import { escapeHtml } from './html.js';
import type { Analysis } from './analyze.js';
import type { ReviewRecord, TestRun } from '../storage/ticketStore.js';
import type { OutgoingMail } from './ports.js';
import type { SmokeRecord } from './smoke.js';
import { gateToken, type Keyword, RETRY_BASE_WORD, RETRY_UNVERIFIED_WORD } from './replies.js';
import { HOUR_MS } from './time.js';

export interface Gate1Input {
  subjectPrefix: string;
  ticket: { id: number; title: string; url: string };
  analysis: Analysis;
  /** The tracker state APPROVE sets: the item type's `active` state. */
  activeState: string;
  /** The fields written with that state (`workItems.stateFields`), each value as text. */
  activeFields?: StateFieldText[];
  nonce: string;
  /** Accepted keyword sets; the first is English. */
  keywords: Array<Record<Keyword, string>>;
  sandbox: boolean;
}

export function gate1Subject(prefix: string, id: number, title: string, nonce: string): string {
  return `${prefix} #${id} Estimate — ${title} ${gateToken(nonce)}`;
}

const list = (items: string[]) =>
  items.length ? `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : '<p><em>None.</em></p>';

/** Open questions, numbered so the owner can answer "1. ..., 2. ...". */
const numbered = (items: string[]) =>
  items.length
    ? `<p>Answer by number (1., 2., …) in a free-text reply.</p><ol>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ol>`
    : '<p><em>None.</em></p>';

/** A field written with a state change, its value as text (e.g. "the merge date"). */
export interface StateFieldText {
  name: string;
  value: string;
}

/** ", writing <name> = <value> and … in the same update", or nothing. Escaped. */
function withFields(fields: StateFieldText[] | undefined): string {
  if (!fields?.length) return '';
  return `, writing ${fields.map((f) => `${escapeHtml(f.name)} = ${escapeHtml(f.value)}`).join(' and ')} in the same update`;
}

/**
 * Gate 1: estimate in hours and open questions. No date range: approving sets
 * the Start Date to the approval time, and the Finish Date is written when the
 * work is done. Reply examples are quoted («...») so they never parse as a reply.
 */
export function gate1Email(input: Gate1Input): OutgoingMail {
  const { analysis: a } = input;
  const words = input.keywords.map((k) => `«${k.approve}»`).join(' / ');
  const rejects = input.keywords.map((k) => `«${k.reject} &lt;reason&gt;»`).join(' / ');
  const body = [
    input.sandbox ? '<p><strong>Sandbox mode:</strong> nothing will be written to the work item; writes are only recorded locally.</p>' : '',
    `<p><a href="${escapeHtml(input.ticket.url)}">#${input.ticket.id} ${escapeHtml(input.ticket.title)}</a></p>`,
    `<h4>Summary</h4><p>${escapeHtml(a.summary)}</p>`,
    `<h4>Estimate</h4><p><strong>${a.estimateHours} h</strong></p>`,
    `<p>Approving sets the ticket to ${escapeHtml(input.activeState)}${withFields(input.activeFields)}, with this estimate and the approval time as its Start Date. The Finish Date is written when the work is done.</p>`,
    `<h4>Approach</h4><p>${escapeHtml(a.approach).replace(/\n/g, '<br>')}</p>`,
    `<h4>Open questions</h4>${numbered(a.questions)}`,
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
  /** Set when `RETRY base` is accepted for this ticket (it has a branch and is not merging): the base branch it would merge. */
  retryBase?: { baseBranch: string };
  /** Set when `RETRY unverified` is accepted for this ticket (a smoke-unverified block with its result stored for the branch HEAD). */
  retryUnverified?: boolean;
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
    ...(input.retryBase
      ? [
          `<p>Or reply ${input.keywords.map((k) => `«${k.retry} ${RETRY_BASE_WORD}»`).join(' / ')} to merge the latest ${escapeHtml(input.retryBase.baseBranch)} into the branch first (no rebase, no force-push), then review and acceptance-test it again; use it when the failure comes from the base branch, not from this ticket.</p>`,
        ]
      : []),
    ...(input.retryUnverified
      ? [
          `<p>Or reply ${input.keywords.map((k) => `«${k.retry} ${RETRY_UNVERIFIED_WORD}»`).join(' / ')} to accept this acceptance test as it is, when a browser cannot verify these criteria (e.g. a backend-only change): you check every criterion by hand, and the ticket goes on to the pull request and Gate 2, where the merge still needs your APPROVE.</p>`,
        ]
      : []),
  ].join('\n');
  return { subject: blockSubject(input.subjectPrefix, input.ticket.id, input.ticket.title, input.nonce), body };
}

/** What the ticket went through before Gate 2: the reviewed, smoke-tested branch. */
export interface WorkSummaryInput {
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
}

/** Most test ids listed per list in the email. */
export const EMAIL_TEST_IDS = 20;

function idList(ids: readonly string[], total: number): string {
  const shown = ids.slice(0, EMAIL_TEST_IDS);
  const more = total - shown.length;
  return `<ul>${shown.map((id) => `<li><code>${escapeHtml(id)}</code></li>`).join('')}${more > 0 ? `<li>and ${more} more</li>` : ''}</ul>`;
}

/**
 * One test command in the Tests section. Issue #2: a command compared with
 * the base shows its new failures and the tests the ticket fixed, and the
 * failures already on the base as a count only.
 */
function testItem(t: TestRun): string {
  const e = escapeHtml;
  const head = `<code>${e(t.command)}</code>: ${t.passed ? 'passed' : t.timedOut ? 'failed (timed out)' : 'failed'}`;
  const c = t.comparison;
  if (c) {
    return [
      `<li>${head}`,
      ` — ${c.newFailureCount ? `<strong>${c.newFailureCount} new failing test(s)</strong>` : 'no new failing test'} against the base <code>${e(c.baseCommit.slice(0, 12))}</code>; ${c.preExisting} pre-existing failure(s) on the base.`,
      c.newFailureCount ? `<br>New failures:${idList(c.newFailures, c.newFailureCount)}` : '',
      c.fixedCount ? `<br>Fixed by this ticket:${idList(c.fixed, c.fixedCount)}` : '',
      c.flaky.length ? `<br>Failed once, passed on the retry (not counted): ${c.flaky.slice(0, EMAIL_TEST_IDS).map((id) => `<code>${e(id)}</code>`).join(', ')}` : '',
      '</li>',
    ].join('');
  }
  return `<li>${head}${t.fallback ? ` — judged by the exit code (${e(t.fallback.detail)})` : ''}</li>`;
}

/** The Tests section's content: one item per test command. */
export function testsHtml(tests: readonly TestRun[]): string {
  return tests.length ? `<ul>${tests.map(testItem).join('')}</ul>` : '<p><em>No test commands are configured.</em></p>';
}

/**
 * The smoke result (per criterion with evidence, the criteria to check by
 * hand, the screenshots), the commits, the review and the tests: the content
 * M3's "Smoke passed" notice had, now part of Gate 2.
 */
function workSummarySections(input: WorkSummaryInput): string[] {
  const { smoke, review } = input;
  const e = escapeHtml;
  const rows = smoke.criteria
    .map((c) => `<tr><td>${e(c.id)}</td><td>${e(c.text)}</td><td><strong>${e(c.status)}</strong></td><td>${e(c.evidence)}</td></tr>`)
    .join('');
  // Accepted with RETRY unverified: nothing was verified, so every criterion is checked by hand.
  const accepted = smoke.verdict === 'unverified' && smoke.acceptedByOwner === true;
  const unverified = accepted ? smoke.criteria : smoke.criteria.filter((c) => c.status === 'not-verified');
  const issues = smoke.issues.filter((i) => !i.blocking);
  // v0.22: an accepted unverified result may carry blocking issues (often the run's own limit); shown so the approver sees them.
  const blocking = accepted ? smoke.issues.filter((i) => i.blocking) : [];
  const shotsDir = smoke.artifactsDir.replace(/\\/g, '/');
  const shots = smoke.screenshots.length
    ? `<ul>${smoke.screenshots
        .map((s) => `<li><a href="file:///${e(`${shotsDir}/${s.file}`.replace(/^\/+/, ''))}">${e(s.file)}</a>${s.criterionId ? ` (${e(s.criterionId)})` : ''}: ${e(s.caption)}</li>`)
        .join('')}</ul>`
    : '<p><em>No screenshot was kept.</em></p>';
  const tests = testsHtml(review.tests);
  return [
    `<p>Branch <code>${e(input.branch)}</code> at <code>${e(input.head.slice(0, 12))}</code>, from ${e(input.base)}, in <code>${e(input.worktree)}</code>.</p>`,
    accepted
      ? `<h4>Acceptance test (run ${smoke.n}): not verified, accepted by the owner</h4><p><strong>The acceptance test verified no criterion</strong> in the browser; you accepted it with «RETRY ${RETRY_UNVERIFIED_WORD}». Every criterion is listed under Check by hand.</p>`
      : `<h4>Acceptance test (run ${smoke.n}): passed</h4><p>Acceptance criteria checked in the browser.</p>`,
    smoke.derived ? '<p><strong>No acceptance criteria were found</strong> on the ticket or its parent: the criteria below were derived from the description and the approach.</p>' : '',
    `<table border="1" cellpadding="4"><tr><th>Id</th><th>Criterion</th><th>Status</th><th>Evidence</th></tr>${rows}</table>`,
    accepted && !unverified.length ? '<h4>Check by hand</h4><p>The acceptance test returned no criteria: check the ticket\'s acceptance criteria by hand.</p>' : '',
    unverified.length ? `<h4>Check by hand</h4><p>Not verified in the browser:</p><ul>${unverified.map((c) => `<li>${e(c.id)}: ${e(c.text)} — ${e(c.evidence)}</li>`).join('')}</ul>` : '',
    blocking.length ? `<h4>Blocking issues reported by the acceptance test (accepted by the owner with «RETRY ${RETRY_UNVERIFIED_WORD}»)</h4><ul>${blocking.map((i) => `<li>${e(i.summary)}</li>`).join('')}</ul>` : '',
    issues.length ? `<h4>Other issues (not blocking)</h4><ul>${issues.map((i) => `<li>${e(i.summary)}</li>`).join('')}</ul>` : '',
    `<h4>Screenshots</h4>${shots}${input.screenshotsSkipped ? `<p>${input.screenshotsSkipped} listed screenshot(s) were not kept (see screenshots.json).</p>` : ''}`,
    `<p>Artifacts: <code>${e(smoke.artifactsDir)}</code></p>`,
    `<h4>Commits</h4>${input.commits.length ? `<ul>${input.commits.map((c) => `<li><code>${e(c)}</code></li>`).join('')}</ul>` : '<p><em>None.</em></p>'}`,
    `<h4>Review</h4><p>Clean after ${input.reviewRounds} review round(s) with findings and ${input.fixCycles} acceptance test fix cycle(s). Remaining findings below the threshold: ${review.findings.length}.</p>`,
    `<h4>Tests</h4>${tests}`,
  ];
}

export interface Gate2Input extends WorkSummaryInput {
  subjectPrefix: string;
  ticket: { id: string; title: string; url: string };
  pr: { number: number; url: string; title: string };
  /** The measured hours to log and how they were computed (`ms`: the run-window time counted, before rounding). */
  hours: { hours: number; start: string; end: string; ms: number };
  /** The tracker state APPROVE sets after the merge: the item type's `resolved` state. */
  resolvedState: string;
  /** The fields written with that state (`workItems.stateFields`), each value as text. */
  resolvedFields?: StateFieldText[];
  /** The CHANGES replies so far, and the limit. */
  ownerChanges: { used: number; max: number };
  /** The block that will be appended to the tracking issue after the merge, or null when none is configured. */
  tracking: { issue: string; preview: string } | null;
  /** True when the PR's title or body could not be seen stable after a repository workflow rewrote them. */
  textUnsettled: boolean;
  /** The ticket's code-host progress was made in sandbox mode and redone live (open item 37). */
  sandboxCarryover?: boolean;
  nonce: string;
  keywords: Array<Record<Keyword, string>>;
  sandbox: boolean;
}

export function gate2Subject(prefix: string, id: string, title: string, nonce: string): string {
  return `${prefix} #${id} Ready to merge — ${title} ${gateToken(nonce)}`;
}

/**
 * Gate 2: the pull request, what the ticket went through (review rounds, fix
 * cycles, the smoke result with screenshots), the hours to log as measured,
 * and the tracking-issue block preview. One APPROVE authorizes the squash
 * merge, the tracker writes and the tracking-issue edit.
 */
export function gate2Email(input: Gate2Input): OutgoingMail {
  const e = escapeHtml;
  const approve = input.keywords.map((k) => `«${k.approve}»`).join(' / ');
  const withHours = input.keywords.map((k) => `«${k.approve} hours=&lt;n&gt;»`).join(' / ');
  const changes = input.keywords.map((k) => `«${k.changes} &lt;what to change&gt;»`).join(' / ');
  const measured = (input.hours.ms / HOUR_MS).toFixed(2);
  const body = [
    input.sandbox ? '<p><strong>Sandbox mode:</strong> nothing was pushed or merged on the code host and no work-item write was sent; they are only recorded locally.</p>' : '',
    `<p><a href="${e(input.ticket.url)}">#${e(input.ticket.id)} ${e(input.ticket.title)}</a> is ready to merge.</p>`,
    `<h4>Pull request</h4><p><a href="${e(input.pr.url)}">#${input.pr.number} ${e(input.pr.title)}</a></p>`,
    input.sandboxCarryover
      ? '<p><strong>Note:</strong> this ticket was worked in sandbox mode and its pull request was redone live, so the measured hours include the time it waited in sandbox mode inside the run window. Reply «APPROVE hours=&lt;n&gt;» to log the hours the work really took.</p>'
      : '',
    input.textUnsettled ? '<p><strong>Note:</strong> a repository workflow kept rewriting the pull request title or body; the agent sets them again right before the merge.</p>' : '',
    `<h4>Hours to log</h4><p><strong>${input.hours.hours} h</strong> (measured: ${measured} h of run-window time from the Start Date ${e(input.hours.start)} to this email ${e(input.hours.end)}; only time inside the run window counts, your waits at the gates inside it included, while nights, days outside the run window and holidays are left out; rounded to the nearest quarter hour). Approving writes them as Completed Work, sets Remaining Work to 0, writes the Finish Date and sets the ticket to ${e(input.resolvedState)}${withFields(input.resolvedFields)}.</p>`,
    input.tracking
      ? `<h4>Tracking issue</h4><p>After the merge this block is appended to the end of ${e(input.tracking.issue)} (the merge commit fills in the sha):</p><pre>${e(input.tracking.preview)}</pre>`
      : '',
    ...workSummarySections(input),
    `<p>Changes requested so far: ${input.ownerChanges.used} of ${input.ownerChanges.max}.</p>`,
    '<hr>',
    `<p>Reply with ${approve} on the first line to squash-merge the pull request${input.tracking ? ', update the tracking issue' : ''} and resolve the ticket with these hours, ${withHours} to log other hours, or ${changes} to send it back for changes.</p>`,
  ]
    .filter(Boolean)
    .join('\n');
  return { subject: gate2Subject(input.subjectPrefix, input.ticket.id, input.ticket.title, input.nonce), body };
}
