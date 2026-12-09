import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseConfig } from '../src/config/load.js';
import { validRawConfig } from './helpers/fixtures.js';

function problemsOf(raw: unknown): string[] {
  try {
    parseConfig(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).problems;
  }
  throw new Error('expected parseConfig to throw');
}

describe('config validation', () => {
  it('schedule.workDays, workBlocks and slotGranularityMinutes are optional (retired planner), and still validated when present', () => {
    const without = validRawConfig();
    delete without.schedule.workDays;
    delete without.schedule.workBlocks;
    delete without.schedule.slotGranularityMinutes;
    expect(parseConfig(without).schedule.workBlocks).toBeUndefined();
    const bad = validRawConfig();
    bad.schedule.workBlocks = [{ start: '13:00', end: '09:00' }];
    expect(problemsOf(bad).join('\n')).toMatch(/workBlocks/);
  });

  it('accepts a complete config', () => {
    const cfg = parseConfig(validRawConfig());
    expect(cfg.owner.email).toBe('owner@example.com');
    expect(cfg.schedule.runWindow.start).toBe('08:00');
  });

  it('fills agent defaults from the field defaults, whether the section is missing or partial, and keeps it strict', () => {
    const missing = validRawConfig();
    delete missing.agent;
    expect(parseConfig(missing).agent).toEqual({ command: 'claude', runTimeoutMinutes: 30, implementTimeoutMinutes: 90, smokeTimeoutMinutes: 45, loginWarnDays: 3 });
    const partial = validRawConfig();
    partial.agent = { model: 'sonnet' };
    expect(parseConfig(partial).agent).toEqual({ command: 'claude', runTimeoutMinutes: 30, implementTimeoutMinutes: 90, smokeTimeoutMinutes: 45, loginWarnDays: 3, model: 'sonnet' });
    const typo = validRawConfig();
    typo.agent = { comand: 'claude' };
    expect(() => parseConfig(typo)).toThrow(/comand/);
  });

  it('rejects config.example.json as-is, naming every placeholder M0 needs', () => {
    const raw = validRawConfig();
    const example = JSON.parse(JSON.stringify(raw));
    example.owner.email = '<owner@domain>';
    example.workItems.project = '<project>';
    example.forbiddenTerms = ['<client-name>'];
    const problems = problemsOf(example);
    expect(problems.some((p) => p.startsWith('owner.email: still a placeholder'))).toBe(true);
    expect(problems.some((p) => p.startsWith('workItems.project: still a placeholder'))).toBe(true);
    expect(problems.some((p) => p.startsWith('forbiddenTerms: still contains placeholders'))).toBe(true);
  });

  it('reports precise paths for bad values', () => {
    const raw = validRawConfig();
    raw.timezone = 'Mars/Olympus';
    raw.schedule.runWindow.start = '25:00';
    raw.polling.intervalSeconds = 5;
    raw.workItems.auth.secretRef = 'plain-text-token';
    const problems = problemsOf(raw);
    expect(problems.some((p) => p.startsWith('timezone:'))).toBe(true);
    expect(problems.some((p) => p.startsWith('schedule.runWindow.start:'))).toBe(true);
    expect(problems.some((p) => p.startsWith('polling.intervalSeconds:'))).toBe(true);
    expect(problems.some((p) => p.startsWith('workItems.auth.secretRef:'))).toBe(true);
  });

  it('requires the PAT expiry date', () => {
    const raw = validRawConfig();
    delete raw.workItems.auth.expiresAt;
    expect(problemsOf(raw).some((p) => p.startsWith('workItems.auth.expiresAt:'))).toBe(true);
  });

  it('rejects raw WIQL in workItems.query', () => {
    const raw = validRawConfig();
    raw.workItems.query = "SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = 'someone@example.com'";
    expect(problemsOf(raw).some((p) => p.startsWith('workItems.query:'))).toBe(true);
  });

  it('rejects unknown top-level keys', () => {
    const raw = validRawConfig();
    raw.extra = true;
    expect(problemsOf(raw).length).toBeGreaterThan(0);
  });

  it('rejects a run window whose end is not after its start', () => {
    const raw = validRawConfig();
    raw.schedule.runWindow.start = '19:00';
    raw.schedule.runWindow.end = '08:00';
    expect(problemsOf(raw).some((p) => p.includes('start must be before end'))).toBe(true);
  });

  it('loadConfig fails clearly when the file is missing or not JSON', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-config-'));
    expect(() => loadConfig(path.join(dir, 'config.local.json'))).toThrow(/Config file not found/);
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, '{ not json');
    expect(() => loadConfig(bad)).toThrow(/not valid JSON/);
  });

  it('loadConfig resolves baseDir to the config file directory', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-config-'));
    const file = path.join(dir, 'config.local.json');
    writeFileSync(file, JSON.stringify(validRawConfig()));
    expect(loadConfig(file).baseDir).toBe(dir);
  });

  it.each(['2026-02-31', '2026-13-01', '2026-00-10', '2025-02-29', '2026-04-31'])('rejects the impossible date %s', (date) => {
    const raw = validRawConfig();
    raw.workItems.auth.expiresAt = date;
    raw.schedule.holidays = [date];
    const problems = problemsOf(raw);
    expect(problems).toContain('workItems.auth.expiresAt: not a real calendar date');
    expect(problems).toContain('schedule.holidays.0: not a real calendar date');
  });

  it('accepts a leap day in a leap year', () => {
    const raw = validRawConfig();
    raw.workItems.auth.expiresAt = '2028-02-29';
    expect(parseConfig(raw).workItems.auth.expiresAt).toBe('2028-02-29');
  });

  it.each([
    ['https://dev.azure.com/example-org', true],
    ['https://dev.azure.com/example-org/', true],
    ['https://example-org.visualstudio.com', true],
    ['http://dev.azure.com/example-org', false],
    ['https://dev.azure.com.attacker.example/org', false],
    ['https://attacker.example/dev.azure.com/org', false],
    ['https://dev.azure.com/example-org/project', false],
    ['https://user@dev.azure.com/example-org', false],
  ])('organizationUrl %s accepted = %s', (url, ok) => {
    const raw = validRawConfig();
    raw.workItems.organizationUrl = url;
    if (ok) expect(parseConfig(raw).workItems.organizationUrl).toBe(url);
    else expect(problemsOf(raw).some((p) => p.startsWith('workItems.organizationUrl:'))).toBe(true);
  });

  it.each([
    ['example-dev', true],
    ['a', true],
    ['example_shortcode', true], // Enterprise Managed User: <handle>_<shortcode>
    ['example-dev_ACME1', true],
    ['-example', false],
    ['example_', false],
    ['_example', false],
    ['example_a_b', false],
    ['example dev', false],
    ['example@dev', false],
  ])('githubAccount %s accepted = %s', (login, ok) => {
    const raw = validRawConfig();
    raw.owner.githubAccount = login;
    if (ok) expect(parseConfig(raw).owner.githubAccount).toBe(login);
    else expect(problemsOf(raw).some((p) => p.startsWith('owner.githubAccount:'))).toBe(true);
  });
});

describe('heartbeat config', () => {
  const enabled = () => {
    const raw = validRawConfig();
    raw.heartbeat = { enabled: true, repo: 'example-org/status-repo', auth: { secretRef: 'env:HB_TOKEN', expiresAt: '2099-01-01' } };
    return raw;
  };

  it('is optional, and a disabled section may keep its placeholders', () => {
    const raw = validRawConfig();
    expect(raw.heartbeat.enabled).toBe(false);
    expect(raw.heartbeat.repo).toMatch(/^</); // config.example.json ships placeholders
    expect(parseConfig(raw).heartbeat?.enabled).toBe(false);
    delete raw.heartbeat;
    expect(parseConfig(raw).heartbeat).toBeUndefined();
  });

  it('defaults intervalSeconds to 900 and keeps an explicit path', () => {
    const cfg = parseConfig(enabled());
    expect(cfg.heartbeat).toMatchObject({ enabled: true, intervalSeconds: 900 });
    const raw = enabled();
    raw.heartbeat.path = 'status/runner-1.json';
    expect(parseConfig(raw).heartbeat).toMatchObject({ path: 'status/runner-1.json' });
  });

  it('reports placeholders once enabled, like the other fields in use', () => {
    const raw = validRawConfig();
    raw.heartbeat.enabled = true;
    const problems = problemsOf(raw);
    expect(problems.some((p) => p.startsWith('heartbeat.repo: still a placeholder'))).toBe(true);
    expect(problems.some((p) => p.startsWith('heartbeat.auth.expiresAt: still a placeholder'))).toBe(true);
    expect(problems.some((p) => p.startsWith('heartbeat.repo: expected'))).toBe(false); // not reported twice
  });

  it.each([
    ['repo', 'not-a-repo'],
    ['repo', 'owner/..'],
    ['repo', 'https://github.com/owner/repo'],
    ['path', '/status/a.json'],
    ['path', '../a.json'],
    ['path', 'status/../a.json'],
    ['path', 'status//a.json'],
    ['path', 'status\\a.json'],
    ['intervalSeconds', 59],
    ['intervalSeconds', 3601],
    ['intervalSeconds', 90.5],
  ])('rejects heartbeat.%s = %j', (key, value) => {
    const raw = enabled();
    raw.heartbeat[key] = value;
    expect(problemsOf(raw).some((p) => p.startsWith(`heartbeat.${key}:`))).toBe(true);
  });

  it('rejects a plain-text token, a missing expiry and unknown keys', () => {
    const raw = enabled();
    raw.heartbeat.auth.secretRef = 'github_pat_plain';
    delete raw.heartbeat.auth.expiresAt;
    raw.heartbeat.baseUrl = 'https://example.com';
    const problems = problemsOf(raw);
    expect(problems.some((p) => p.startsWith('heartbeat.auth.secretRef:'))).toBe(true);
    expect(problems.some((p) => p.startsWith('heartbeat.auth.expiresAt:'))).toBe(true);
    expect(problems.some((p) => p.startsWith('heartbeat') && /baseUrl|unrecognized/i.test(p))).toBe(true);
  });
});

describe('M2 config', () => {
  const problems = (raw: unknown) => {
    try {
      parseConfig(raw);
      return [];
    } catch (err) {
      return (err as ConfigError).problems;
    }
  };

  it('defaults the review threshold and the test timeout', () => {
    const c = parseConfig(validRawConfig());
    expect(c.workflow.reviewBlockingSeverity).toBe('major');
    expect(c.workflow.testTimeoutMinutes).toBe(20);
    expect(c.agent.implementTimeoutMinutes).toBe(90);
  });

  it('checks the branch pattern: {id} required, safe characters, never a protected or base branch', () => {
    const withPattern = (p: string) => {
      const raw = validRawConfig();
      raw.codeHost.git.branchPattern = p;
      return problems(raw);
    };
    expect(withPattern('reqs/{id}_{slug}')).toEqual([]);
    expect(withPattern('reqs/{slug}')).toEqual([expect.stringMatching(/branchPattern: must contain \{id\}/)]);
    expect(withPattern('reqs/{id} {slug}')).toEqual([expect.stringMatching(/branchPattern: only letters/)]);
    expect(withPattern('../{id}')).toEqual([expect.stringMatching(/branchPattern: only letters/)]);
  });

  it('rejects placeholders in stack.summary and stack.testCommands, and an unknown severity', () => {
    const raw = validRawConfig();
    raw.stack = { summary: '<backend> + <frontend>', testCommands: ['<test command>'] };
    raw.workflow.reviewBlockingSeverity = 'critical';
    expect(problems(raw)).toEqual([
      expect.stringMatching(/^stack\.summary: still a placeholder/),
      expect.stringMatching(/^stack\.testCommands: still contains placeholders/),
      expect.stringMatching(/^workflow\.reviewBlockingSeverity:/),
    ]);
  });
});

describe('stack.testCommands with results (issue #2)', () => {
  it('accepts plain strings and { run, results } next to each other', () => {
    const raw = validRawConfig();
    raw.stack.testCommands = ['npm run lint', { run: 'dotnet test --logger trx --results-directory {results}', results: { format: 'trx' } }];
    expect(parseConfig(raw).stack.testCommands).toEqual(raw.stack.testCommands);
  });

  it('explains each mistake at its own path', () => {
    const raw = validRawConfig();
    raw.stack.testCommands = [
      { run: 'dotnet test', results: { format: 'trx' } },
      { run: 'x {results}', results: { format: 'xml' } },
      { run: 'x {results}' },
      { run: 'x {results}', results: { format: 'junit', path: 'out' } },
      5,
      '',
    ];
    expect(problemsOf(raw)).toEqual([
      expect.stringMatching(/^stack\.testCommands\.0\.run: must contain \{results\}/),
      expect.stringMatching(/^stack\.testCommands\.1\.results\.format: /),
      expect.stringMatching(/^stack\.testCommands\.2\.results: /),
      expect.stringMatching(/^stack\.testCommands\.3\.results: Unrecognized key/),
      expect.stringMatching(/^stack\.testCommands\.4: /),
      expect.stringMatching(/^stack\.testCommands\.5: expected a command line/),
    ]);
  });

  it('finds placeholders in the run of a command with results', () => {
    const raw = validRawConfig();
    raw.stack.testCommands = [{ run: '<test command> {results}', results: { format: 'trx' } }];
    expect(problemsOf(raw)).toEqual([expect.stringMatching(/^stack\.testCommands: still contains placeholders/)]);
  });
});

describe('M3 app config', () => {
  const withApp = (mutate: (app: any) => void) => {
    const raw = validRawConfig();
    mutate(raw.app);
    return raw;
  };

  it('accepts the fixture app and fills defaults', () => {
    const raw = validRawConfig();
    delete raw.app.setup[0].cwd;
    delete raw.app.start[0].startupTimeoutMinutes;
    const app = parseConfig(raw).app;
    expect(app.setup[0]).toMatchObject({ cwd: '.', timeoutMinutes: 15 });
    expect(app.start[0]).toMatchObject({ startupTimeoutMinutes: 10, ports: [] });
  });

  it('is strict: the removed workdir and chromeProfile keys, or a typo, fail', () => {
    expect(problemsOf(withApp((a) => (a.workdir = '/x')))).toEqual([expect.stringMatching(/^app: .*workdir/)]);
    expect(problemsOf(withApp((a) => (a.smoke.chromeProfile = 'Profile 2')))).toEqual([expect.stringMatching(/^app\.smoke: .*chromeProfile/)]);
    expect(problemsOf(withApp((a) => (a.start[0].helthUrl = 'x')))).toEqual([expect.stringMatching(/^app\.start\.0: .*helthUrl/)]);
  });

  it('keeps every cwd relative to the worktree, without ".."', () => {
    for (const cwd of ['/abs', 'C:\\abs', '\\abs', '../up', 'web/../../up', 'web\\..\\..']) {
      expect(problemsOf(withApp((a) => (a.start[1].cwd = cwd)))).toEqual([expect.stringMatching(/^app\.start\.1\.cwd: /)]);
    }
    expect(() => parseConfig(withApp((a) => (a.start[1].cwd = 'src/web..app')))).not.toThrow();
  });

  it('refuses credential and git-block variables in env maps (secrets stay in the app\'s own store)', () => {
    for (const key of ['DB_PASSWORD', 'API_TOKEN', 'X_SECRET', 'SERVICE_API_KEY', 'GIT_CONFIG_COUNT', 'GCM_INTERACTIVE', 'SSH_AUTH_SOCK', 'git_dir', 'PASSWORD_FILE', 'MyTokenUrl', 'secretKey', 'STRIPE_APIKEY', 'APIKEY', 'NODE_OPTIONS', 'node_options', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'GH_PAT', 'AWS_ACCESS_KEY', 'SSL_PRIVATE_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'DOTNET_STARTUP_HOOKS', 'JAVA_TOOL_OPTIONS', 'BASH_ENV', 'ENV', 'env']) {
      expect(problemsOf(withApp((a) => (a.start[0].env = { [key]: 'v' })))).toEqual([expect.stringMatching(new RegExp(`^app\\.start\\.0\\.env\\.${key}: .*secrets stay`))]);
    }
    expect(problemsOf(withApp((a) => (a.setup[0].env = { 'BAD-NAME': 'v' })))).toHaveLength(1);
    // Credentials inside a URL value are refused too; a plain URL is fine.
    for (const value of [
      'postgres://app:hunter2@localhost:5432/db',
      'https://user:@host/x',
      'Server=x;Url=redis://:pw@127.0.0.1:6379',
      'https://ghp_abc123@host.example/r.git',
      'Server=localhost;Database=app;User Id=sa;Password=hunter2',
      'Host=db;PWD = x',
    ]) {
      expect(problemsOf(withApp((a) => (a.start[0].env = { DB_URL: value })))).toEqual([expect.stringMatching(/^app\.start\.0\.env\.DB_URL: a credential/)]);
    }
    expect(() =>
      parseConfig(
        withApp((a) => (a.start[0].env = { API_URL: 'https://localhost:5001/api?next=/a@b', MAIL: 'dev@example.com', NODE_ENV: 'development', ENVIRONMENT: 'dev', APP_ENV: 'x', CONN: 'Server=localhost;Database=app;Trusted_Connection=True' })),
      ),
    ).not.toThrow();
    expect(() => parseConfig(withApp((a) => (a.start[0].env = { ASPNETCORE_ENVIRONMENT: 'Development', SSL_CRT_FILE: '{worktree}/cert.pem' })))).not.toThrow();
  });

  it('needs loopback health URLs with an explicit port', () => {
    for (const url of ['https://localhost/health', 'https://example.com:3000', 'ftp://localhost:21', 'https://localhost:70000', 'https://localhost:3000 x']) {
      expect(problemsOf(withApp((a) => (a.start[0].healthUrl = url))).some((p) => p.startsWith('app.start.0.healthUrl'))).toBe(true);
    }
    for (const url of ['http://127.0.0.1:5000/health', 'https://[::1]:5001', 'https://LOCALHOST:5001/x']) {
      expect(() => parseConfig(withApp((a) => (a.start[0].healthUrl = url)))).not.toThrow();
    }
  });

  it('needs the smoke baseUrl origin to be one start entry\'s origin', () => {
    expect(problemsOf(withApp((a) => (a.smoke.baseUrl = 'https://localhost:4000')))).toEqual([expect.stringMatching(/^app\.smoke\.baseUrl: .*origin/)]);
    expect(problemsOf(withApp((a) => (a.smoke.baseUrl = 'http://localhost:3000')))).toEqual([expect.stringMatching(/^app\.smoke\.baseUrl: .*origin/)]);
    expect(() => parseConfig(withApp((a) => (a.smoke.baseUrl = 'https://localhost:3000/app/')))).not.toThrow();
  });

  it('needs unique names (they become log file names) and at least one start entry', () => {
    expect(problemsOf(withApp((a) => (a.setup[0].name = 'API')))).toEqual([expect.stringMatching(/used twice/)]);
    expect(problemsOf(withApp((a) => (a.start[0].name = 'a b')))).toEqual([expect.stringMatching(/^app\.start\.0\.name: /)]);
    expect(problemsOf(withApp((a) => (a.start = [])))).toEqual([expect.stringMatching(/^app\.start: /)]);
  });

  it('needs absolute screenshot dirs', () => {
    expect(problemsOf(withApp((a) => (a.smoke.screenshotDirs = ['shots'])))).toEqual([expect.stringMatching(/^app\.smoke\.screenshotDirs\.0: /)]);
    // A "*" in the last segment only: the extension's per-session directory.
    for (const d of ['/tmp/claude-chrome-screenshots-*', 'C:\\Users\\u\\AppData\\Local\\Temp\\claude-chrome-screenshots-*', 'C:/Temp/shots-*-x/'])
      expect(() => parseConfig(withApp((a) => (a.smoke.screenshotDirs = [d])))).not.toThrow();
    const wildcardProblem = (d: string) => problemsOf(withApp((a) => (a.smoke.screenshotDirs = [d]))).join('\n');
    expect(wildcardProblem('/tmp/**')).toMatch(/"\*\*" is not supported/);
    expect(wildcardProblem('/tmp/shots-?-*')).toMatch(/only "\*" is supported/);
    expect(wildcardProblem('/tmp/*/shots')).toMatch(/only in the last path segment/);
    expect(wildcardProblem('C:\\Users\\*\\Temp\\shots-*')).toMatch(/only in the last path segment/);
    expect(wildcardProblem('tmp/shots-*')).toMatch(/must be an absolute path/);
    expect(wildcardProblem('/tmp/*')).toMatch(/literal prefix/);
    expect(wildcardProblem('\\\\?\\C:\\Users\\u\\Temp\\shots')).toMatch(/device paths/);
    for (const d of ['/tmp/shots', 'C:\\Users\\dev\\shots', '\\\\server\\share']) expect(() => parseConfig(withApp((a) => (a.smoke.screenshotDirs = [d])))).not.toThrow();
  });

  it('reports every string under app that is still a placeholder, env values included, without duplicate schema errors', () => {
    const raw = validRawConfig();
    raw.app.start[0].healthUrl = 'https://localhost:<port>/<health>';
    raw.app.start[1].env = { SSL_CRT_FILE: '<path to the dev cert>' };
    const problems = problemsOf(raw);
    expect(problems).toContain('app.start.0.healthUrl: still a placeholder ("https://localhost:<port>/<health>"); set the real value in config.local.json');
    expect(problems.some((p) => p.startsWith('app.start.1.env.SSL_CRT_FILE: still a placeholder'))).toBe(true);
    expect(problems.filter((p) => p.startsWith('app.start.0.healthUrl'))).toHaveLength(1);
  });

  it('config.example.json shows the M3 shape: every app value is a placeholder', () => {
    const raw = validRawConfig();
    const example = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'config.example.json'), 'utf8'));
    raw.app = example.app;
    const problems = problemsOf(raw);
    expect(problems.every((p) => p.startsWith('app.'))).toBe(true);
    expect(problems.some((p) => p.startsWith('app.smoke.baseUrl: still a placeholder'))).toBe(true);
    expect(example.agent.smokeTimeoutMinutes).toBe(45);
  });
});
