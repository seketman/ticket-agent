import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GhApiError, GhCodeHost, pushFailure } from '../src/adapters/github/codeHost.js';
import { SandboxCodeHost } from '../src/adapters/sandbox/codeHost.js';
import { parseConfig } from '../src/config/load.js';
import type { Day } from '../src/config/schema.js';
import {
  appendTrackingBlock,
  blockText,
  deployNoteText,
  formatCommits,
  githubRepoOf,
  inlineText,
  measuredHours,
  neutralizeReferences,
  normalizeGitUrl,
  pullRequestText,
  pushRefusal,
  renderTemplate,
  squashText,
  ticketRefs,
  trackingBlock,
  trackingMarker,
  unknownPlaceholders,
} from '../src/core/codeHostText.js';
import { CodeHostApiError } from '../src/core/ports.js';
import type { ProcessResult } from '../src/core/process.js';
import { runProcess } from '../src/core/process.js';
import { protectedRemoteUrls } from '../src/orchestrator.js';
import { openDatabase } from '../src/storage/db.js';
import { silentLogger, validRawConfig } from './helpers/fixtures.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const story = { id: 500, title: 'Weekly report', url: 'https://tracker.example/500' };
const task = { id: 501, title: 'Add the date filter', url: 'https://tracker.example/501', parent: story };

describe('code-host text (templates)', () => {
  it('the task under its story; a task without a parent stands in for the story', () => {
    expect(ticketRefs(task)).toMatchObject({ taskId: '501', storyId: '500', storyTitle: 'Weekly report', storyUrl: story.url });
    expect(ticketRefs({ id: 7, title: 'Alone', url: 'u' })).toMatchObject({ taskId: '7', storyId: '7', storyTitle: 'Alone' });
  });

  it('PR title and body from the default-shaped templates; the title is one bounded line', () => {
    const text = pullRequestText(
      { titleTemplate: 'feat AB#{storyId} - {storyTitle}', bodyTemplate: '{storyUrl}\n\n{taskUrl}\n\n{summary}' },
      { ...ticketRefs({ ...task, parent: { ...story, title: `Long\n${'x'.repeat(400)}` } }), summary: 'Adds a filter.', branch: 'b', baseBranch: 'develop', commits: '', criteria: '' },
    );
    expect(text.title.startsWith('feat AB#500 - Long x')).toBe(true);
    expect(text.title).not.toContain('\n');
    expect(text.title.length).toBeLessThanOrEqual(250);
    expect(text.body).toBe(`${story.url}\n\n${task.url}\n\nAdds a filter.`);
  });

  it('unknown placeholders are reported; a line whose optional placeholder is empty is dropped', () => {
    expect(unknownPlaceholders('{storyId} {nope} {taskId}', ['storyId', 'taskId'])).toEqual(['nope']);
    expect(renderTemplate('a {x}\n  - {deployNote}\nb', { x: '1', deployNote: '' })).toBe('a 1\nb');
    expect(renderTemplate('a {x}\n  - {deployNote}', { x: '1', deployNote: 'run it' })).toBe('a 1\n  - run it');
  });

  it('squash subject ends with the PR number; the body lists the branch commits', () => {
    const commits = formatCommits([
      { subject: 'Add filter', body: 'Details.' },
      { subject: 'Fix review findings', body: '' },
    ]);
    expect(commits).toBe('* Add filter\n\nDetails.\n\n* Fix review findings');
    const out = squashText({ subjectTemplate: '{prTitle} (#{prNumber})', bodyTemplate: '{commits}' }, { ...ticketRefs(task), prTitle: 'T', prNumber: 12, prUrl: 'u', branch: 'b', commits });
    expect(out).toEqual({ subject: 'T (#12)', body: commits });
  });

  it('tracking block: short sha, the marker carries ticket id and merge sha, appended after the existing text byte for byte', () => {
    const block = trackingBlock('- AB#{storyId} {storyTitle}: {shortSha} (task {taskId}) {summary}\n  - {deployNote}', {
      ...ticketRefs(task),
      summary: 'Adds a filter.',
      mergeSha: 'a'.repeat(40),
      prNumber: 3,
      prUrl: 'u',
      date: '2026-01-05',
    });
    expect(block).toBe(`- AB#500 Weekly report: aaaaaaa (task 501) Adds a filter.`);
    const marker = trackingMarker('501', 'a'.repeat(40));
    expect(marker).toBe(`<!-- ticket-agent:501:${'a'.repeat(40)} -->`);
    expect(appendTrackingBlock('Intro', marker, block)).toBe(`Intro\n\n${marker}\n${block}\n`);
    expect(appendTrackingBlock('Intro\r\n', marker, block).startsWith('Intro\r\n')).toBe(true);
    expect(appendTrackingBlock('', marker, block)).toBe(`${marker}\n${block}\n`);
  });

  it('untrusted text cannot open an HTML comment or forge the marker, even nested', () => {
    expect(inlineText('a <!<!---->-- b --!>-->> c')).not.toMatch(/<!--|-->/);
    expect(blockText('x\n<!<!--- -->-- y')).not.toMatch(/<!--|-->/);
    const forged = `<!-- ticket-agent:501:${'a'.repeat(40)} -->`;
    const block = trackingBlock('{storyTitle}: {summary} {deployNote}', {
      ...ticketRefs({ ...task, parent: { ...story, title: forged } }),
      summary: `<!<!---->-- ticket-agent:501:${'a'.repeat(40)} --!>`,
      deployNote: forged,
      mergeSha: 'b'.repeat(40),
      prNumber: 3,
      prUrl: 'u',
      date: '2026-01-05',
    });
    expect(block).not.toContain('<');
    expect(block).not.toContain('ticket-agent:501:aaaa -->');
    const pr = pullRequestText(
      { titleTemplate: '{taskTitle}', bodyTemplate: '<!-- template comment stays -->\n{summary}\n{commits}' },
      { ...ticketRefs(task), summary: '<script>x</script> & <!-- hidden -->', branch: 'b', baseBranch: 'develop', commits: '* <b>bold</b>', criteria: '' },
    );
    expect(pr.body).toBe('<!-- template comment stays -->\n&lt;script&gt;x&lt;/script&gt; &amp;  hidden\n* &lt;b&gt;bold&lt;/b&gt;');
  });

  it('mentions and closing keywords in untrusted values are put in code spans; template text is untouched', () => {
    expect(neutralizeReferences('ping @alice and @org/team, mail a@b.com')).toBe('ping `@alice` and `@org/team`, mail a@b.com');
    expect(neutralizeReferences('Fixes #12, closes other/repo#3 and resolved: https://github.com/o/r/issues/9')).toBe(
      'Fixes `#12`, closes `other/repo#3` and resolved: `https://github.com/o/r/issues/9`',
    );
    // A stray backtick cannot pair with a span; a mention after "." or "/" is caught too.
    expect(neutralizeReferences('x `@v')).toBe("x '`@v`");
    expect(neutralizeReferences('a ` @v')).toBe("a ' `@v`");
    expect(neutralizeReferences('see.@v and path/@w')).toBe('see.`@v` and path/`@w`');
    const pr = pullRequestText(
      { titleTemplate: 'Fixes #1 {summary}', bodyTemplate: 'cc @owner\n{summary}\n{commits}' },
      { ...ticketRefs(task), summary: 'closes #7 for @eve', branch: 'b', baseBranch: 'develop', commits: '* fix #8', criteria: '' },
    );
    expect(pr.title).toBe('Fixes #1 closes `#7` for `@eve`');
    expect(pr.body).toBe('cc @owner\ncloses `#7` for `@eve`\n* fix `#8`');
    // GitHub's GH-<n> form after a closing keyword is neutralized too.
    expect(neutralizeReferences('Fixes GH-12 and resolves: gh-3, not GH-4 alone')).toBe('Fixes `GH-12` and resolves: `gh-3`, not GH-4 alone');
  });

  it('a truncated PR title never ends inside a code span (no unpaired backtick)', () => {
    const long = pullRequestText(
      { titleTemplate: `${'x'.repeat(240)} {summary}`, bodyTemplate: '{summary}' },
      { ...ticketRefs(task), summary: '@evelyn-long-name', branch: 'b', baseBranch: 'develop', commits: '', criteria: '' },
    );
    expect(long.title.length).toBeLessThanOrEqual(250);
    expect(long.title).toBe(`${'x'.repeat(240)}…`);
    // A cut that leaves the spans paired is kept as it is.
    const paired = pullRequestText(
      { titleTemplate: `{summary} ${'y'.repeat(300)}`, bodyTemplate: '' },
      { ...ticketRefs(task), summary: '@eve', branch: 'b', baseBranch: 'develop', commits: '', criteria: '' },
    );
    expect(paired.title.startsWith('`@eve` yyy')).toBe(true);
    expect(paired.title.endsWith('…')).toBe(true);
  });

  it('squash body: trailer-like lines from commits are indented (no co-author or sign-off can be added); references neutralized', () => {
    const commits = formatCommits([{ subject: 'Add filter', body: 'Co-authored-by: Mallory <m@example.com>\nSigned-off-by: x\nFixes #4' }]);
    const out = squashText(
      { subjectTemplate: '{prTitle} (#{prNumber})', bodyTemplate: '{commits}\n\nReviewed-by: template' },
      { ...ticketRefs(task), prTitle: 'Close `#9` `@bob`', prNumber: 12, prUrl: 'u', branch: 'b', commits },
    );
    // The PR title comes neutralized from pullRequestText and is not touched again.
    expect(out.subject).toBe('Close `#9` `@bob` (#12)');
    expect(out.body).not.toMatch(/^Co-authored-by:/m);
    expect(out.body).not.toMatch(/^Signed-off-by:/m);
    expect(out.body).toContain('    Co-authored-by: Mallory');
    expect(out.body).toContain('Fixes `#4`');
    expect(out.body.endsWith('\nReviewed-by: template')).toBe(true);
  });

  it('a deploy note: one bounded line; empty or null clears it', () => {
    expect(deployNoteText('  run\nthe script  ')).toBe('run the script');
    expect(deployNoteText('')).toBeUndefined();
    expect(deployNoteText(null)).toBeUndefined();
    expect(deployNoteText('x'.repeat(500))!.length).toBe(300);
  });

  it('measured hours: nearest quarter hour, at least a quarter', () => {
    // Monday 10:00 UTC onwards, all inside a weekday 08:00-19:00 UTC window (the last span ends at 18:07), so the
    // window clips nothing and these check the rounding alone.
    const measuring = { window: { days: ['mon', 'tue', 'wed', 'thu', 'fri'] as Day[], start: '08:00', end: '19:00' }, timeZone: 'UTC' };
    const at = (min: number) => new Date(Date.UTC(2026, 0, 5, 10, min)).toISOString();
    expect(measuredHours(at(0), at(0), measuring).hours).toBe(0.25);
    expect(measuredHours(at(0), at(52), measuring).hours).toBe(0.75);
    expect(measuredHours(at(0), at(53), measuring).hours).toBe(1);
    expect(measuredHours(at(0), at(8 * 60 + 7), measuring)).toEqual({ hours: 8, ms: (8 * 60 + 7) * 60_000 });
  });

  it('measured hours with a run window: only in-window time counts, same rounding', () => {
    const measuring = { window: { days: ['mon', 'tue', 'wed', 'thu', 'fri'] as Day[], start: '08:00', end: '19:00', holidays: [] }, timeZone: 'America/Argentina/Buenos_Aires' };
    // Gate 1 approved Tue 13:32:25 local, Gate 2 Wed 08:37:44 local: 21 919 s in the window (6.09 h) -> 6 h, not the 19 h 05 min of wall clock.
    expect(measuredHours('2026-12-08T16:32:25.000Z', '2026-12-09T11:37:44.000Z', measuring)).toEqual({ hours: 6, ms: 21_919_000 });
    // Entirely outside the window (a night): the floor of a quarter hour.
    expect(measuredHours('2026-12-08T23:00:00.000Z', '2026-12-09T10:00:00.000Z', measuring)).toEqual({ hours: 0.25, ms: 0 });
    expect(() => measuredHours('not a date', '2026-12-09T10:00:00.000Z', measuring)).toThrow(/Cannot measure/);
  });

  it('push refusal: the base and protected branches, and a protected remote however its URL is written', () => {
    const cfg = { baseBranch: 'develop', protectedBranches: ['main', 'qa'], protectedRemotes: ['origin', 'https://github.com/example-org/example-repo.git'] };
    expect(pushRefusal('https://github.com/fork/r.git', 'develop', cfg)).toMatch(/protected branch/);
    expect(pushRefusal('https://github.com/fork/r.git', 'qa', cfg)).toMatch(/protected branch/);
    expect(pushRefusal('git@github.com:Example-Org/example-repo', 'feat/1', cfg)).not.toBeNull();
    expect(pushRefusal('https://user@GitHub.com/example-org/example-repo/', 'feat/1', cfg)).not.toBeNull();
    expect(pushRefusal('https://github.com/fork/r.git', 'feat/1', cfg, ['https://github.com/fork/r'])).not.toBeNull();
    expect(pushRefusal('https://github.com/fork/r.git', 'feat/1', cfg)).toBeNull();
    expect(githubRepoOf('git@github.com:Example-Org/Repo.git')).toBe('example-org/repo');
    expect(githubRepoOf('https://ghe.example.com/a/b.git')).toBeNull();
    expect(githubRepoOf('/srv/git/r.git')).toBeNull();
    expect(normalizeGitUrl('ssh://git@github.com/a/b.git')).toBe(normalizeGitUrl('https://github.com/a/b'));
    // GitHub's other names for github.com.
    expect(githubRepoOf('https://www.github.com/Example-Org/Repo.git')).toBe('example-org/repo');
    expect(githubRepoOf('ssh://git@ssh.github.com:443/example-org/repo.git')).toBe('example-org/repo');
    expect(githubRepoOf('https://github.com./example-org/repo')).toBe('example-org/repo');
    expect(pushRefusal('https://www.github.com/example-org/example-repo', 'feat/1', cfg)).not.toBeNull();
    expect(pushRefusal('ssh://git@ssh.github.com:443/example-org/example-repo.git', 'feat/1', cfg)).not.toBeNull();
    // A github.com URL with another path is not taken for no repository: the startup check compares it and refuses it.
    expect(githubRepoOf('https://github.com/example-org/repo/tree/main')).toBe('example-org/repo/tree/main');
    expect(githubRepoOf('https://github.com/')).toBe('');
    expect(githubRepoOf('https://ghe.example.com./a/b')).toBeNull();
  });
});

describe('config: M4 code-host sections', () => {
  const parse = (edit: (raw: Record<string, any>) => void) => {
    const raw = validRawConfig();
    edit(raw);
    return parseConfig(raw);
  };

  it('defaults: PR and merge templates, re-assert bounds, no tracking issue', () => {
    const c = parse(() => {});
    expect(c.codeHost.pullRequest).toMatchObject({ titleTemplate: 'AB#{storyId} - {storyTitle}', reassertMinutes: 5, settleSeconds: 90 });
    expect(c.codeHost.merge).toMatchObject({ method: 'squash', subjectTemplate: '{prTitle} (#{prNumber})' });
    expect(c.codeHost.trackingIssue).toBeUndefined();
    expect(c.codeHost.git.slugSeparator).toBe('-');
  });

  it('refuses unknown placeholders, a merge subject without the PR number, and a push URL that is a protected remote', () => {
    expect(() => parse((r) => (r.codeHost.pullRequest = { titleTemplate: '{nope}' }))).toThrow(/nope/);
    expect(() => parse((r) => (r.codeHost.merge = { subjectTemplate: '{prTitle}' }))).toThrow();
    expect(() => parse((r) => (r.codeHost.trackingIssue = { number: 3, template: '{prTitle}' }))).toThrow(/prTitle/);
    expect(() =>
      parse((r) => {
        r.codeHost.git.protectedRemotes = ['https://github.com/example-org/example-repo.git'];
        r.codeHost.git.pushUrl = 'git@github.com:example-org/example-repo.git';
      }),
    ).toThrow();
    expect(() => parse((r) => (r.codeHost.git.pushUrl = 'https://user:token@github.com/a/b.git'))).toThrow();
  });

  it('accepts a tracking issue in another repository', () => {
    const c = parse((r) => (r.codeHost.trackingIssue = { repo: 'example-org/notes', number: 9 }));
    expect(c.codeHost.trackingIssue).toMatchObject({ repo: 'example-org/notes', number: 9 });
  });
});

describe('SandboxCodeHost', () => {
  const host = () => new SandboxCodeHost(openDatabase(':memory:'), 'example-org/example-repo', silentLogger(), () => new Date('2026-01-05T10:00:00Z'));
  const SHA1 = '1'.repeat(40);

  it('records every write; a PR needs a pushed branch; one open PR per branch; the merge pins the head', async () => {
    const h = host();
    await expect(h.openPullRequest({ headBranch: 'b', baseBranch: 'develop', title: 't', body: '' })).rejects.toThrow(/never pushed/);
    await h.pushBranch({ dir: '/w', url: 'u', branch: 'b', sha: SHA1 });
    const pr = await h.openPullRequest({ headBranch: 'b', baseBranch: 'develop', title: 't', body: 'x' });
    expect(pr).toMatchObject({ number: 1, state: 'open', headSha: SHA1, url: 'sandbox://example-org/example-repo/pull/1' });
    await expect(h.openPullRequest({ headBranch: 'b', baseBranch: 'develop', title: 't', body: '' })).rejects.toThrow(/already open/);
    expect(await h.findOpenPullRequest('b', 'develop')).toMatchObject({ number: 1 });
    await expect(h.mergePullRequest(1, { subject: 's', body: '', expectedHeadSha: '2'.repeat(40) })).rejects.toThrow(/modified/);
    const { mergeSha } = await h.mergePullRequest(1, { subject: 's', body: '', expectedHeadSha: SHA1 });
    expect(await h.getPullRequest(1)).toMatchObject({ state: 'merged', mergeSha });
    await expect(h.mergePullRequest(1, { subject: 's', body: '', expectedHeadSha: SHA1 })).rejects.toThrow(/not open/);
    expect(h.list().map((w) => w.operation)).toEqual(['pushBranch', 'openPullRequest', 'mergePullRequest']);
  });

  it('issues: an unknown one reads empty; every edit moves updatedAt forward', async () => {
    const h = host();
    const a = await h.getIssue('example-org/example-repo', 4);
    expect(a.body).toBe('');
    await h.editIssueBody('example-org/example-repo', 4, 'x');
    const b = await h.getIssue('example-org/example-repo', 4);
    expect(b.body).toBe('x');
    expect(b.updatedAt > a.updatedAt).toBe(true);
  });
});

describe('GhCodeHost (scripted gh)', () => {
  const result = (stdout: string, code = 0, stderr = ''): ProcessResult => ({ code, stdout, stderr, timedOut: false, aborted: false }) as ProcessResult;
  const scripted = (answers: ProcessResult[]) => {
    const calls: Array<{ command: string; args: string[]; input?: string }> = [];
    const run = async (command: string, args: string[], options: { input?: string } = {}) => {
      calls.push({ command, args, ...(options.input !== undefined ? { input: options.input } : {}) });
      return answers.shift() ?? result('{}');
    };
    return { calls, run };
  };
  const rawPr = { number: 4, html_url: 'https://github.com/example-org/example-repo/pull/4', head: { ref: 'feat/1', sha: 'a'.repeat(40) }, base: { ref: 'develop' }, title: 'T', body: null, state: 'open' };

  it('JSON bodies go on stdin, never on the command line; the merge is a squash pinned to the head', async () => {
    const gh = scripted([result(JSON.stringify(rawPr)), result(JSON.stringify({ merged: true, sha: 'b'.repeat(40) }))]);
    const host = new GhCodeHost({ repo: 'example-org/example-repo', gh: gh.run as never, git: gh.run as never, workspaceRoot: '/ws' });
    const pr = await host.openPullRequest({ headBranch: 'feat/1', baseBranch: 'develop', title: 'secret-free title', body: 'body' });
    expect(pr).toMatchObject({ number: 4, state: 'open', body: '', headSha: 'a'.repeat(40) });
    expect(gh.calls[0]!.args).toEqual(['api', '--include', '--method', 'POST', '-H', 'Accept: application/vnd.github+json', 'repos/example-org/example-repo/pulls', '--input', '-']);
    expect(gh.calls[0]!.args.join(' ')).not.toContain('secret-free title');
    expect(JSON.parse(gh.calls[0]!.input!)).toEqual({ title: 'secret-free title', head: 'feat/1', base: 'develop', body: 'body' });
    expect(await host.mergePullRequest(4, { subject: 'T (#4)', body: 'c', expectedHeadSha: 'a'.repeat(40) })).toEqual({ mergeSha: 'b'.repeat(40) });
    expect(gh.calls[1]!.args).toContain('repos/example-org/example-repo/pulls/4/merge');
    expect(JSON.parse(gh.calls[1]!.input!)).toEqual({ merge_method: 'squash', commit_title: 'T (#4)', commit_message: 'c', sha: 'a'.repeat(40) });
  });

  it('a merged PR reports its merge commit; a failed call carries the HTTP status', async () => {
    const gh = scripted([result(JSON.stringify({ ...rawPr, state: 'closed', merged: true, merge_commit_sha: 'c'.repeat(40) })), result('', 1, 'gh: Head branch was modified (HTTP 409)')]);
    const host = new GhCodeHost({ repo: 'example-org/example-repo', gh: gh.run as never, git: gh.run as never, workspaceRoot: '/ws' });
    expect(await host.getPullRequest(4)).toMatchObject({ state: 'merged', mergeSha: 'c'.repeat(40) });
    const err = await host.mergePullRequest(4, { subject: 's', body: '', expectedHeadSha: 'a'.repeat(40) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GhApiError);
    expect((err as GhApiError).status).toBe(409);
  });

  it('--include output: status and Retry-After parsed; 429 and a 403 rate limit are rate-limited, 401 is an auth failure', async () => {
    const included = (status: string, headers: string, body: string) => `HTTP/2.0 ${status}\r\n${headers}\r\n\r\n${body}`;
    const gh = scripted([
      result(included('200 OK', 'Content-Type: application/json', JSON.stringify(rawPr))),
      result(included('429 Too Many Requests', 'Retry-After: 30', '{"message":"slow down"}'), 1, 'gh: slow down (HTTP 429)'),
      result(included('403 Forbidden', 'X-RateLimit-Remaining: 0', '{"message":"API rate limit exceeded"}'), 1, ''),
      result(included('403 Forbidden', '', '{"message":"Resource not accessible by integration"}'), 1, ''),
      result('', 1, 'gh: Bad credentials (HTTP 401)'),
      result('', 1, 'To get started with GitHub CLI, please run:  gh auth login'),
    ]);
    const host = new GhCodeHost({ repo: 'example-org/example-repo', gh: gh.run as never, git: gh.run as never, workspaceRoot: '/ws' });
    expect(await host.getPullRequest(4)).toMatchObject({ number: 4 });
    const fail = () => host.getPullRequest(4).catch((e: unknown) => e as GhApiError);
    const limited = await fail();
    expect(limited).toBeInstanceOf(CodeHostApiError);
    expect(limited).toMatchObject({ status: 429, options: { retryAfterSeconds: 30, rateLimited: true, authFailed: false } });
    expect(await fail()).toMatchObject({ status: 403, options: { rateLimited: true } });
    expect(await fail()).toMatchObject({ status: 403, options: { rateLimited: false, authFailed: false } });
    expect(await fail()).toMatchObject({ status: 401, options: { authFailed: true } });
    expect(await fail()).toMatchObject({ status: null, options: { authFailed: true } });
  });

  it("a failure carries GitHub's own answer, without the request path", async () => {
    const gh = scripted([
      result('HTTP/2.0 405 Method Not Allowed\r\n\r\n{"message":"Base branch was modified. Review and try the merge again.","documentation_url":"x"}', 1, ''),
      result('', 1, 'gh: Required status check "ci" is expected. (HTTP 405)'),
    ]);
    const host = new GhCodeHost({ repo: 'o/code-review', gh: gh.run as never, git: gh.run as never, workspaceRoot: '/ws' });
    const merge = async (): Promise<GhApiError> => {
      try {
        await host.mergePullRequest(4, { subject: 's', body: '', expectedHeadSha: 'a'.repeat(40) });
      } catch (e) {
        return e as GhApiError;
      }
      throw new Error('merged');
    };
    const first = await merge();
    expect(first.message).toContain('repos/o/code-review/pulls/4/merge');
    expect(first.options.answer).toBe('Base branch was modified. Review and try the merge again.');
    expect((await merge()).options.answer).toBe('Required status check "ci" is expected.');
  });

  it('a 403 primary rate limit without Retry-After waits until x-ratelimit-reset', async () => {
    const reset = Date.parse('2026-01-05T10:00:00Z') / 1000 + 120;
    const gh = scripted([result(`HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${reset}\r\n\r\n{"message":"API rate limit exceeded"}`, 1, '')]);
    const host = new GhCodeHost({ repo: 'example-org/example-repo', gh: gh.run as never, git: gh.run as never, workspaceRoot: '/ws', now: () => new Date('2026-01-05T10:00:00Z') });
    const err = await host.getPullRequest(4).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 403, options: { rateLimited: true, retryAfterSeconds: 120 } });
  });

  it('git push failures: refused credentials are an auth failure, a refused update a refusal, the rest plain', () => {
    const res = (stderr: string, extra: Partial<ProcessResult> = {}) => ({ code: 1, stdout: '', stderr, timedOut: false, aborted: false, ...extra }) as ProcessResult;
    expect(pushFailure(res('remote: Permission to o/r.git denied to someone.\nfatal: unable to access: The requested URL returned error: 403'))).toMatchObject({ options: { authFailed: true } });
    expect(pushFailure(res('fatal: Authentication failed for https://github.com/o/r.git'))).toMatchObject({ options: { authFailed: true } });
    expect(pushFailure(res(' ! [rejected]        abc -> feat/1 (non-fast-forward)'))).toMatchObject({ options: { refusal: expect.stringContaining('fast-forward') } });
    expect(pushFailure(res(' ! [remote rejected] abc -> feat/1 (protected branch hook declined)'))).toMatchObject({
      options: { refusal: expect.stringContaining('the code host refused the update of the ticket branch: protected branch hook declined') },
    });
    expect(pushFailure(res(' ! [remote rejected] abc -> feat/1 (refusing to allow an OAuth App to create or update workflow without `workflow` scope)'))).toMatchObject({ options: { refusal: expect.any(String) } });
    expect(pushFailure(res(' ! [remote rejected] abc -> feat/1 (push declined due to repository rule violations)'))).toMatchObject({ options: { refusal: expect.any(String) } });
    expect(pushFailure(res(' ! [remote rejected] abc -> feat/1 (pre-receive hook declined)'))).toMatchObject({ options: { refusal: expect.any(String) } });
    // Transient remote rejections are retried, not refusals.
    for (const reason of ['failed to update ref', 'internal error']) {
      const err = pushFailure(res(` ! [remote rejected] abc -> feat/1 (${reason})`));
      expect(err).not.toBeInstanceOf(CodeHostApiError);
    }
    // A 403 is read only from git's own error forms, never from a branch or path that contains 403.
    expect(pushFailure(res('fatal: unable to access: The requested URL returned error: 403'))).toMatchObject({ status: 403, options: { authFailed: true } });
    expect(pushFailure(res('remote: HTTP 403 Forbidden'))).toMatchObject({ status: 403 });
    expect(pushFailure(res('fatal: the remote end hung up unexpectedly while pushing ticket-403 to o/r-403'))).not.toBeInstanceOf(CodeHostApiError);
    expect(pushFailure(res('fatal: unable to access: Could not resolve host'))).not.toBeInstanceOf(CodeHostApiError);
    expect(pushFailure(res('', { timedOut: true }))).not.toBeInstanceOf(CodeHostApiError);
  });

  it('closing a superseded PR comments first, then closes it', async () => {
    const gh = scripted([]);
    const host = new GhCodeHost({ repo: 'example-org/example-repo', gh: gh.run as never, git: gh.run as never, workspaceRoot: '/ws' });
    await host.closePullRequest(4, 'Superseded by #5');
    expect(gh.calls.map((c) => c.args.at(-3))).toEqual(['repos/example-org/example-repo/issues/4/comments', 'repos/example-org/example-repo/pulls/4']);
    expect(JSON.parse(gh.calls[1]!.input!)).toEqual({ state: 'closed' });
  });

  it('refuses a push of anything but a sha, to an unsafe branch, or to a URL carrying credentials', async () => {
    const gh = scripted([]);
    const host = new GhCodeHost({ repo: 'example-org/example-repo', gh: gh.run as never, git: gh.run as never, workspaceRoot: '/ws' });
    await expect(host.pushBranch({ dir: '/w', url: 'https://github.com/a/b.git', branch: 'feat/1', sha: 'HEAD' })).rejects.toThrow(/not a commit sha/);
    await expect(host.pushBranch({ dir: '/w', url: 'https://github.com/a/b.git', branch: '-f', sha: 'a'.repeat(40) })).rejects.toThrow(/safe branch/);
    await expect(host.pushBranch({ dir: '/w', url: 'https://x:y@github.com/a/b.git', branch: 'feat/1', sha: 'a'.repeat(40) })).rejects.toThrow(/credentials/);
    expect(gh.calls).toEqual([]);
  });

  it('pushes the exact commit to an explicit URL with real git (no remote involved)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ta-push-'));
    dirs.push(root);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    const bare = path.join(root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    const work = path.join(root, 'work');
    mkdirSync(work);
    git(work, 'init', '-q');
    git(work, 'config', 'user.email', 'a@example.com');
    git(work, 'config', 'user.name', 'A');
    writeFileSync(path.join(work, 'f.txt'), '1\n');
    git(work, 'add', '.');
    git(work, 'commit', '-qm', 'one');
    const sha = git(work, 'rev-parse', 'HEAD');
    const host = new GhCodeHost({ repo: 'example-org/example-repo', gh: runProcess, git: runProcess, workspaceRoot: root });
    await host.pushBranch({ dir: work, url: bare, branch: 'feat/1_x', sha });
    expect(git(bare, 'rev-parse', 'refs/heads/feat/1_x')).toBe(sha);
    expect(git(work, 'remote')).toBe('');
  });
});

describe('protected remote URLs from the reference clone', () => {
  it('reads url and pushurl of each named remote; URLs in the list are skipped; a failure is logged', () => {
    const logger = silentLogger();
    const seen: string[] = [];
    const urls = protectedRemoteUrls('/ref', ['origin', 'https://github.com/x/y.git', 'broken'], logger, (repo, key) => {
      seen.push(`${repo} ${key}`);
      if (key.startsWith('remote.broken.')) throw new Error('unreadable');
      return key.endsWith('.url') ? ['https://github.com/example-org/example-repo.git'] : [];
    });
    expect(urls).toEqual(['https://github.com/example-org/example-repo.git']);
    expect(seen).toEqual(['/ref remote.origin.url', '/ref remote.origin.pushurl', '/ref remote.broken.url', '/ref remote.broken.pushurl']);
    expect(logger.lines.filter((l) => l.event === 'codehost.protected-remote-unreadable')).toHaveLength(2);
  });
});
