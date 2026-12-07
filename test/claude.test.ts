import { describe, expect, it } from 'vitest';
import { ANALYZE_ALLOWED_TOOLS, analyzeRequest } from '../src/core/analyze.js';
import {
  absoluteRulePath,
  assertRulePath,
  scopedAllowRules,
  assertCwdIsolated,
  buildClaudeArgs,
  credentialPaths,
  denyRules,
  parseJsonText,
  runClaude,
} from '../src/core/claude.js';
import type { ProcessOptions } from '../src/core/process.js';

const posixPaths = { dataRoot: '/agent/data', configFile: '/agent/config.local.json', credentials: ['/home/dev/.ssh'] };
const winPaths = { dataRoot: 'C:\\Users\\dev\\agent\\data', configFile: 'C:\\Users\\dev\\agent\\config.local.json' };

const request = (over = {}) => ({ ...analyzeRequest('PROMPT', { cwd: '/work/repo', maxTurns: 40, timeoutMs: 1000 }), ...over });

function argValue(args: string[], flag: string): string {
  const i = args.indexOf(flag);
  expect(i).toBeGreaterThan(-1);
  return args[i + 1]!;
}

/** Every argv element after a variadic flag, up to the next flag. */
function argValues(args: string[], flag: string): string[] {
  const i = args.indexOf(flag);
  expect(i).toBeGreaterThan(-1);
  const rest = args.slice(i + 1);
  const end = rest.findIndex((a) => a.startsWith('--'));
  return end === -1 ? rest : rest.slice(0, end);
}

describe('model run isolation (open item 12)', () => {
  it('denies every file tool on the data root, the config file and the credentials, as absolute rule paths', () => {
    const rules = denyRules(posixPaths, 'linux');
    for (const tool of ['Read', 'Edit', 'Write', 'Grep', 'Glob']) {
      expect(rules).toEqual(
        expect.arrayContaining([
          `${tool}(//agent/data)`,
          `${tool}(//agent/data/**)`,
          `${tool}(//agent/config.local.json)`,
          `${tool}(//home/dev/.ssh)`,
          `${tool}(//home/dev/.ssh/**)`,
        ]),
      );
    }
    expect(rules).not.toContain('Read(//agent/config.local.json/**)');
    expect(new Set(rules).size).toBe(rules.length);
    expect(absoluteRulePath(winPaths.dataRoot, 'win32')).toBe('//c/Users/dev/agent/data');
  });

  it('derives the credential locations from the home directory and the environment', () => {
    expect(credentialPaths('linux', '/home/dev', {}).map((c) => c.path)).toEqual([
      '/home/dev/.ssh',
      '/home/dev/.claude',
      '/home/dev/.config/gh',
      '/home/dev/.config/git',
      '/home/dev/.git-credentials',
      '/home/dev/.gitconfig',
      '/home/dev/.aws',
      '/home/dev/.azure',
      '/home/dev/.netrc',
      '/home/dev/.npmrc',
    ]);
    const win = credentialPaths('win32', 'C:\\Users\\dev', { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming', USERPROFILE: 'D:\\Profiles\\dev' }).map((c) => c.path);
    expect(win).toEqual(
      expect.arrayContaining(['C:\\Users\\dev\\.ssh', 'C:\\Users\\dev\\AppData\\Roaming\\GitHub CLI', 'D:\\Profiles\\dev\\.claude', 'C:\\Users\\dev\\_netrc']),
    );
    const rules = denyRules({ dataRoot: 'C:\\a\\data', credentials: win }, 'win32');
    expect(rules).toContain('Read(//c/Users/dev/AppData/Roaming/GitHub CLI/**)');
    expect(rules).toContain('Grep(//d/Profiles/dev/.claude/**)');
    // By default the real home is used, never a hard-coded user.
    expect(denyRules({ dataRoot: '/agent/data' }, 'linux').some((r) => r.includes('/.ssh'))).toBe(true);
  });

  it('passes the deny rules through --settings and never allows a shell or the network', () => {
    const args = buildClaudeArgs(request({ allowedTools: ['Read', 'Bash', 'Bash(ls:*)', 'Grep'] }), posixPaths, 'linux');
    const settings = JSON.parse(argValue(args, '--settings'));
    expect(settings.permissions.deny).toContain('Read(//agent/data/**)');
    // File tools are pre-allowed only inside the working directory; a shell never, with or without a specifier.
    expect(argValues(args, '--allowedTools')).toEqual(['Read(//work/repo/**)', 'Grep(//work/repo/**)']);
    const disallowed = argValues(args, '--disallowedTools');
    expect(disallowed).toEqual(expect.arrayContaining(['Bash', 'PowerShell', 'WebFetch', 'WebSearch']));
    // Edit and Write are not pre-allowed, so dontAsk denies them; analyze needs no disallow entry for them.
    expect(argValues(args, '--allowedTools').some((a) => /^(Edit|Write)/.test(a))).toBe(false);
    expect(argValue(args, '--permission-mode')).toBe('dontAsk');
    expect(args).toContain('--strict-mcp-config');
    expect(args).not.toContain('PROMPT'); // the prompt goes through stdin
    // No inherited user/project/local settings: they could pre-allow reads anywhere.
    expect(argValue(args, '--setting-sources')).toBe('');
  });

  it('never passes a bare file tool, and scopes rules to the cwd on Windows too', () => {
    expect(scopedAllowRules(['Read', 'Glob', 'TodoWrite'], '/work/my repo', 'linux')).toEqual([
      'Read(//work/my repo/**)',
      'Glob(//work/my repo/**)',
      'TodoWrite',
    ]);
    expect(scopedAllowRules(['Read'], 'D:\\ws\\h\\clone', 'win32')).toEqual(['Read(//d/ws/h/clone/**)']);
    for (const a of buildClaudeArgs(request(), posixPaths, 'linux')) expect(['Read', 'Grep', 'Glob']).not.toContain(a);
  });

  it('refuses a cwd that cannot be written into a rule safely', () => {
    expect(() => assertRulePath('/work/a,b')).toThrow(/break permission rules/);
    expect(() => assertRulePath('/work/a(b)')).toThrow(/break permission rules/);
    expect(() => assertRulePath('/work/my repo')).not.toThrow();
    for (const glob of ['/work/a*', '/work/a?', '/work/[ab]', '/work/{a,b}', '/work/a]', '/work/a}']) {
      expect(() => assertRulePath(glob)).toThrow(/glob characters|break permission rules/);
    }
    expect(() => assertRulePath('/work/{a}')).toThrow(/glob characters/);
  });

  it('analyze runs are read-only', () => {
    expect(ANALYZE_ALLOWED_TOOLS).toEqual(['Read', 'Grep', 'Glob']);
  });

  it('refuses a working directory that overlaps a protected path', () => {
    expect(() => assertCwdIsolated('/agent/data/abc/worktrees/1', posixPaths, 'linux')).toThrow(/overlaps/);
    expect(() => assertCwdIsolated('/agent', posixPaths, 'linux')).toThrow(/overlaps/);
    expect(() => assertCwdIsolated('/work/repo', posixPaths, 'linux')).not.toThrow();
    expect(() => assertCwdIsolated('c:\\users\\DEV\\agent\\data\\x', winPaths, 'win32')).toThrow(/overlaps/);
    expect(() => assertCwdIsolated('D:\\repo', winPaths, 'win32')).not.toThrow();
  });

  it('runClaude refuses an overlapping cwd before spawning anything', async () => {
    let spawned = false;
    const run = async () => {
      spawned = true;
      return { code: 0, stdout: '{}', stderr: '' };
    };
    await expect(runClaude(run, 'claude', request({ cwd: '/agent/data' }), posixPaths, 'linux')).rejects.toThrow(/overlaps/);
    expect(spawned).toBe(false);
  });
});

describe('runClaude', () => {
  it('sends the prompt on stdin in the run cwd and parses the JSON result', async () => {
    let seen: { command: string; args: string[]; options?: ProcessOptions } | undefined;
    const run = async (command: string, args: string[], options?: ProcessOptions) => {
      seen = { command, args, options };
      return {
        code: 0,
        stdout: JSON.stringify({ result: 'done', session_id: 's-1', num_turns: 7, total_cost_usd: 0.42, structured_output: { a: 1 } }),
        stderr: '',
      };
    };
    const result = await runClaude(run, 'claude', request({ resumeSessionId: 's-0' }), posixPaths, 'linux');
    expect(seen!.options).toMatchObject({ input: 'PROMPT', cwd: '/work/repo', timeoutMs: 1000 });
    expect(argValue(seen!.args, '--resume')).toBe('s-0');
    expect(result).toMatchObject({ isError: false, sessionId: 's-1', turns: 7, costUsd: 0.42, structured: { a: 1 } });
  });

  it('falls back to JSON in the result text, and reports unreadable output as an error', async () => {
    const fenced = async () => ({ code: 0, stdout: JSON.stringify({ result: 'Here:\n```json\n{"b":2}\n```' }), stderr: '' });
    expect((await runClaude(fenced, 'claude', request(), posixPaths, 'linux')).structured).toEqual({ b: 2 });
    const broken = async () => ({ code: 1, stdout: 'not json', stderr: 'boom' });
    expect(await runClaude(broken, 'claude', request(), posixPaths, 'linux')).toMatchObject({ isError: true, stderrTail: 'boom' });
    const flagged = async () => ({ code: 0, stdout: JSON.stringify({ is_error: true, subtype: 'error_max_turns', result: 'max turns' }), stderr: '' });
    expect(await runClaude(flagged, 'claude', request(), posixPaths, 'linux')).toMatchObject({ isError: true, subtype: 'error_max_turns', timedOut: false });
  });

  it('reports a run that hit its timeout as a timed-out error', async () => {
    const killed = async () => ({ code: -1, stdout: '', stderr: '', timedOut: true });
    expect(await runClaude(killed, 'claude', request(), posixPaths, 'linux')).toMatchObject({ isError: true, timedOut: true });
  });

  it('parseJsonText prefers the whole text, then the last fenced block', () => {
    expect(parseJsonText('{"x":1}')).toEqual({ x: 1 });
    expect(parseJsonText('```json\n{"x":1}\n```\n```json\n{"x":2}\n```')).toEqual({ x: 2 });
    expect(parseJsonText('nothing')).toBeNull();
  });
});
