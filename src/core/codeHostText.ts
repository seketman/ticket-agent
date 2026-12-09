/**
 * M4: the text the orchestrator writes to the code host (pull request title
 * and body, squash commit subject and body, the tracking-issue block), the
 * hours to log, and the push-target checks. Pure functions. Every template
 * comes from config (`codeHost.pullRequest`, `codeHost.merge`,
 * `codeHost.trackingIssue`); the defaults below are generic Azure Boards
 * link forms (`AB#<id>`), and a project's own conventions go in
 * `config.local.json`. Template text is written as configured; only the
 * placeholder values (ticket and model text) are sanitized.
 */
import { HOUR_MS } from './time.js';
import { inWindowMs, type RunWindow } from './runWindow.js';

/** Placeholders a pull request title or body template may use. */
export const PR_PLACEHOLDERS = ['taskId', 'taskTitle', 'taskUrl', 'storyId', 'storyTitle', 'storyUrl', 'summary', 'branch', 'baseBranch', 'commits', 'criteria'] as const;

/** Placeholders a squash commit subject or body template may use. */
export const MERGE_PLACEHOLDERS = ['prTitle', 'prNumber', 'prUrl', 'taskId', 'taskTitle', 'storyId', 'storyTitle', 'branch', 'commits'] as const;

/** Placeholders a tracking-issue block template may use. */
export const TRACKING_PLACEHOLDERS = ['storyId', 'storyTitle', 'storyUrl', 'taskId', 'taskTitle', 'taskUrl', 'summary', 'shortSha', 'mergeSha', 'prNumber', 'prUrl', 'deployNote', 'date'] as const;

/** Optional values: a template line that uses one of them is left out when it is empty. */
export const OPTIONAL_LINE_PLACEHOLDERS: ReadonlySet<string> = new Set(['deployNote']);

/** The squash subject must end with this, so the merge commit names its PR. */
export const SUBJECT_PR_SUFFIX = ' (#{prNumber})';

export const DEFAULT_PR_TITLE_TEMPLATE = 'AB#{storyId} - {storyTitle}';
export const DEFAULT_PR_BODY_TEMPLATE = '{storyUrl}\n\n{taskUrl}\n\n{summary}';
export const DEFAULT_MERGE_SUBJECT_TEMPLATE = `{prTitle}${SUBJECT_PR_SUFFIX}`;
export const DEFAULT_MERGE_BODY_TEMPLATE = '{commits}';
export const DEFAULT_TRACKING_TEMPLATE = '- AB#{storyId} {storyTitle}: {shortSha} (task {taskId}) {summary}\n  - {deployNote}';

const PLACEHOLDER = /\{([A-Za-z_]+)\}/g;

/** Placeholders in `template` that `allowed` does not know (a typo would otherwise ship as literal text). */
export function unknownPlaceholders(template: string, allowed: readonly string[]): string[] {
  const known = new Set(allowed);
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((m) => m[1]!).filter((p) => !known.has(p)))];
}

/**
 * Fills `{name}` placeholders. A line that uses an optional placeholder
 * (`OPTIONAL_LINE_PLACEHOLDERS`) whose value is empty is dropped whole, so an
 * optional note leaves no empty bullet behind. Unknown placeholders stay as
 * written (config validation refuses them).
 */
export function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  const lines = template.replace(/\r\n?/g, '\n').split('\n');
  const kept = lines.filter((line) => ![...line.matchAll(PLACEHOLDER)].some((m) => OPTIONAL_LINE_PLACEHOLDERS.has(m[1]!) && !values[m[1]!]));
  return kept.join('\n').replace(PLACEHOLDER, (all, name: string) => (name in values ? values[name]! : all));
}

/** Control, bidi and zero-width characters (line breaks excepted): never written to the code host from ticket or model text. */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g;

/** Removes HTML comment delimiters until none is left, so nested forms (`<!<!---->--`) cannot rebuild one. */
function withoutCommentDelimiters(text: string): string {
  let out = text;
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out.replace(/<!--|-->/g, '');
  }
  return out;
}

/**
 * One line of untrusted text (a ticket title, a model's note): invisible
 * characters and line breaks become spaces, runs of spaces collapse, HTML
 * comment delimiters are removed until none is left, and the result is cut
 * to `max` characters.
 */
export function inlineText(text: string, max = 200): string {
  const flat = withoutCommentDelimiters(text.replace(/\r\n?|\n/g, ' ').replace(INVISIBLE, ' ')).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Multi-line untrusted text: invisible characters removed (line breaks kept), comment delimiters removed until none is left, cut to `max`. */
export function blockText(text: string, max = 4000): string {
  const clean = withoutCommentDelimiters(text.replace(/\r\n?/g, '\n').replace(INVISIBLE, '')).trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** A manual deployment step a model run reported: one bounded line, or undefined (which clears a previous note). */
export function deployNoteText(raw: string | null | undefined): string | undefined {
  const note = raw ? inlineText(raw, 300) : '';
  return note || undefined;
}

/**
 * Neutralizes what GitHub acts on in untrusted text: `@mentions` (which
 * notify people) and closing keywords with an issue reference (`fixes #12`,
 * `closes owner/repo#3`, `fixes GH-12`, an issue URL: they close issues at
 * the merge) are put in code spans, where GitHub does neither. The text's own backticks
 * become `'` first, so a stray one cannot pair with a span and expose a
 * mention. Apply once, to untrusted values only.
 */
export function neutralizeReferences(text: string): string {
  return text
    .replace(/`/g, "'")
    .replace(/(^|[^\w@])@([A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\/[A-Za-z0-9_.-]+)?)/g, '$1`@$2`')
    .replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:?\s+)((?:[\w.-]+\/[\w.-]+)?#\d+|GH-\d+\b|https?:\/\/\S+\/(?:issues|pull)\/\d+)/gi, '$1$2`$3`');
}

/**
 * Lines of untrusted text that git or GitHub would read as commit trailers
 * (`Co-authored-by:`, `Signed-off-by:`, any `Token: value`) are indented, so
 * a squash body built from model commits cannot add co-authors or sign-offs.
 */
export function neutralizeTrailers(text: string): string {
  return text.replace(/^([A-Za-z][A-Za-z0-9-]*:[ \t])/gm, '    $1');
}

/** Untrusted text inside markdown (PR body, issue): `&`, `<` and `>` escaped (no HTML, no comment, no forged marker), references neutralized. */
export function markdownValue(text: string): string {
  return neutralizeReferences(text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
}

/** A branch commit: subject and body. */
export interface CommitMessage {
  subject: string;
  body: string;
}

/**
 * Commit details as a squash body lists them (GitHub's own form): `* <subject>`,
 * then the body, one entry per commit, oldest first, separated by a blank line.
 */
export function formatCommits(commits: readonly CommitMessage[]): string {
  return commits
    .map((c) => {
      const body = c.body.replace(/\r\n?/g, '\n').trim();
      return body ? `* ${c.subject.trim()}\n\n${body}` : `* ${c.subject.trim()}`;
    })
    .join('\n\n');
}

/** The work item and its parent story, as the templates name them. Without a parent, the task stands in for the story. */
export interface TicketRefs {
  taskId: string;
  taskTitle: string;
  taskUrl: string;
  storyId: string;
  storyTitle: string;
  storyUrl: string;
}

export function ticketRefs(item: { id: number | string; title: string; url: string; parent?: { id: number; title: string; url: string } }): TicketRefs {
  const story = item.parent ?? item;
  return {
    taskId: String(item.id),
    taskTitle: inlineText(item.title),
    taskUrl: item.url,
    storyId: String(story.id),
    storyTitle: inlineText(story.title),
    storyUrl: story.url,
  };
}

/** Longest PR title written (the code host's own limit is 256). */
export const PR_TITLE_MAX = 250;

export interface PullRequestText {
  title: string;
  body: string;
}

/**
 * A one-line text cut to `max` (inlineText) whose cut never leaves an
 * unpaired backtick: an odd count after the cut drops the text from the last
 * backtick on, so a neutralized `@mention` is never exposed by an open span.
 */
export function cutLine(text: string, max: number): string {
  const cut = inlineText(text, max);
  if (cut === inlineText(text, Number.MAX_SAFE_INTEGER) || (cut.match(/`/g)?.length ?? 0) % 2 === 0) return cut;
  return `${cut.slice(0, cut.lastIndexOf('`')).trimEnd()}…`;
}

/** The PR title (one line) and body from their templates. */
export function pullRequestText(
  templates: { titleTemplate: string; bodyTemplate: string },
  values: TicketRefs & { summary: string; branch: string; baseBranch: string; commits: string; criteria: string },
): PullRequestText {
  const plain = (t: string) => neutralizeReferences(inlineText(t));
  const titleValues: Record<string, string> = { ...values, taskTitle: plain(values.taskTitle), storyTitle: plain(values.storyTitle), summary: plain(values.summary) };
  const bodyValues: Record<string, string> = {
    ...values,
    taskTitle: markdownValue(values.taskTitle),
    storyTitle: markdownValue(values.storyTitle),
    summary: markdownValue(blockText(values.summary, 2000)),
    commits: markdownValue(blockText(values.commits, 20_000)),
    criteria: markdownValue(values.criteria),
  };
  return {
    title: cutLine(renderTemplate(templates.titleTemplate, titleValues), PR_TITLE_MAX),
    body: renderTemplate(templates.bodyTemplate, bodyValues).trim(),
  };
}

/** The checked criteria of a passed smoke test, one line each (`- [x]` passed, `- [ ]` not verified in the browser). */
export function formatCriteria(criteria: ReadonlyArray<{ id: string; text: string; status: string }>): string {
  return criteria.map((c) => `- [${c.status === 'pass' ? 'x' : ' '}] ${inlineText(c.id, 20)}: ${inlineText(c.text, 300)}`).join('\n');
}

/** The squash commit subject (one line) and body. */
export function squashText(
  templates: { subjectTemplate: string; bodyTemplate: string },
  values: { prTitle: string; prNumber: number; prUrl: string; branch: string; commits: string } & Pick<TicketRefs, 'taskId' | 'taskTitle' | 'storyId' | 'storyTitle'>,
): { subject: string; body: string } {
  const plain = (t: string, max = 200) => neutralizeReferences(inlineText(t, max));
  const v: Record<string, string> = {
    ...values,
    prNumber: String(values.prNumber),
    // The PR title is pullRequestText's output: its values are neutralized already, its template text is kept.
    prTitle: cutLine(values.prTitle, PR_TITLE_MAX),
    taskTitle: plain(values.taskTitle),
    storyTitle: plain(values.storyTitle),
    commits: neutralizeTrailers(neutralizeReferences(blockText(values.commits, 20_000))),
  };
  return { subject: cutLine(renderTemplate(templates.subjectTemplate, v), 500), body: renderTemplate(templates.bodyTemplate, v).trim() };
}

// ------------------------------------------------------------- tracking issue

/** The hidden marker that identifies the agent's block for one ticket and merge, so a replay never appends it twice. */
export function trackingMarker(ticketId: string, mergeSha: string): string {
  return `<!-- ticket-agent:${inlineText(ticketId, 40).replace(/[^0-9A-Za-z_-]/g, '_')}:${mergeSha.replace(/[^0-9a-f]/gi, '')} -->`;
}

/** What the tracking block shows before the merge (Gate 2's preview): the sha is not known yet. */
export const PREVIEW_SHA = '<merge sha>';

/** The block appended to the tracking issue for one merged ticket. */
export function trackingBlock(
  template: string,
  values: TicketRefs & { summary: string; mergeSha: string; prNumber: number; prUrl: string; deployNote?: string; date: string },
): string {
  const sha = values.mergeSha;
  return renderTemplate(template, {
    ...values,
    taskTitle: markdownValue(inlineText(values.taskTitle)),
    storyTitle: markdownValue(inlineText(values.storyTitle)),
    summary: markdownValue(inlineText(values.summary, 200)),
    deployNote: markdownValue(deployNoteText(values.deployNote) ?? ''),
    mergeSha: sha,
    shortSha: sha === PREVIEW_SHA ? sha : sha.slice(0, 7),
    prNumber: String(values.prNumber),
  }).trim();
}

/**
 * The issue body with the agent's block appended at the end: the existing
 * text is kept byte for byte as a prefix (never edited), then a blank line,
 * the hidden marker and the block.
 */
export function appendTrackingBlock(body: string, marker: string, block: string): string {
  const sep = body.length === 0 ? '' : body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n';
  return `${body}${sep}${marker}\n${block}\n`;
}

// ----------------------------------------------------------------------- hours

/** Completed Work is rounded to this many hours (a quarter hour). */
export const HOURS_STEP = 0.25;

/** The run window a measurement counts, in its time zone (see `measuredHours`). */
export interface MeasuringWindow {
  window: RunWindow;
  timeZone: string;
}

/**
 * The hours to log (owner decision, closes open item 7; refined in design
 * v0.9): the time from `start` (the Start Date: the Gate 1 approval) to `end`
 * (when the Gate 2 email was sent) that falls inside the run window
 * (`schedule.runWindow` with `schedule.holidays`, in the config time zone),
 * owner gate waits inside it included; nights, non-run days and holidays are
 * left out. Rounded to the nearest quarter hour (half up), at least a quarter
 * hour. `ms` is the counted time before rounding. The window is required:
 * there is no wall-clock measurement.
 */
export function measuredHours(start: string, end: string, measuring: MeasuringWindow): { hours: number; ms: number } {
  const from = Date.parse(start);
  const to = Date.parse(end);
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error(`Cannot measure hours between "${start}" and "${end}".`);
  const ms = inWindowMs(measuring.window, new Date(from), new Date(to), measuring.timeZone);
  const quarters = Math.round(ms / HOUR_MS / HOURS_STEP);
  return { hours: Math.max(HOURS_STEP, quarters * HOURS_STEP), ms };
}

// ------------------------------------------------------------------ push target

/** GitHub's other names for github.com (the www alias, ssh over port 443). */
const GITHUB_ALIASES: ReadonlySet<string> = new Set(['www.github.com', 'ssh.github.com']);

/**
 * A comparable form of a git URL: scheme, credentials, a trailing "/" or
 * ".git" and a default port dropped, scp-like `user@host:path` read as
 * `host/path`, and the whole URL lower-cased (GitHub owner and repository
 * names are case-insensitive; refusing too much is the safe side). Two URLs
 * of the same repository over https and ssh compare equal.
 */
export function normalizeGitUrl(url: string): string {
  let u = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(u);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = `${scp[1]}/${scp[2]}`;
  else u = u.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]*@/, '');
  u = u.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  // Lower-cased whole: GitHub owner and repository names are case-insensitive, and refusing too much is the safe side.
  const slash = u.indexOf('/');
  const host = (slash < 0 ? u : u.slice(0, slash)).replace(/:(22|443)$/, '').replace(/\.$/, '').toLowerCase();
  // The fully qualified form (a trailing dot) and GitHub's aliases name github.com too.
  const name = GITHUB_ALIASES.has(host) ? 'github.com' : host;
  return `${name}${slash < 0 ? '' : u.slice(slash)}`.toLowerCase();
}

/**
 * The path of a github.com URL in any form, lower-cased: `owner/repo` for a
 * repository URL; any other path (extra segments, none) is returned as it
 * is, so the startup check refuses it instead of skipping it. Null only for
 * another host or a local path.
 */
export function githubRepoOf(url: string): string | null {
  const m = /^github\.com(?:\/(.*))?$/.exec(normalizeGitUrl(url));
  return m ? (m[1] ?? '') : null;
}

/** A URL with credentials in it (`scheme://user@` or `scheme://user:token@`): they would land in logs and errors. */
export const URL_WITH_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*@/i;

/** A branch name the agent creates or pushes: ASCII letters, digits, `/ _ . -`, starting with a letter or digit; no `..`, `//`, trailing `/`, `.lock` or `@{`. */
export function isSafeBranchName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(name) && !/\.\.|\/\/|\/$|\.lock$|@\{/.test(name);
}

/**
 * Why `url` may not be pushed to, or null when it may: it is a protected
 * remote by name (an entry of `codeHost.git.protectedRemotes`), by URL (an
 * entry that is a URL), or by a URL a protected remote name resolves to
 * (`protectedUrls`, read from the reference clone at startup).
 */
export function protectedRemoteRefusal(url: string, protectedRemotes: readonly string[], protectedUrls: readonly string[] = []): string | null {
  const target = normalizeGitUrl(url);
  for (const p of [...protectedRemotes, ...protectedUrls]) {
    if (url.trim() === p.trim() || target === normalizeGitUrl(p)) return 'the push URL is a protected remote (codeHost.git.protectedRemotes)';
  }
  return null;
}

/** Why a push of `branch` to `url` is refused (the base or a protected branch, or a protected remote, see protectedRemoteRefusal); null when it may go. */
export function pushRefusal(
  url: string,
  branch: string,
  cfg: { baseBranch: string; protectedBranches: readonly string[]; protectedRemotes: readonly string[] },
  protectedUrls: readonly string[] = [],
): string | null {
  if (branch === cfg.baseBranch || cfg.protectedBranches.includes(branch)) return `the branch "${branch}" is the base or a protected branch`;
  return protectedRemoteRefusal(url, cfg.protectedRemotes, protectedUrls);
}
