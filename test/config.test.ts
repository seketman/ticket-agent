import { mkdtempSync, writeFileSync } from 'node:fs';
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
  it('accepts a complete config', () => {
    const cfg = parseConfig(validRawConfig());
    expect(cfg.owner.email).toBe('owner@example.com');
    expect(cfg.schedule.runWindow.start).toBe('08:00');
  });

  it('fills agent defaults from the field defaults, whether the section is missing or partial, and keeps it strict', () => {
    const missing = validRawConfig();
    delete missing.agent;
    expect(parseConfig(missing).agent).toEqual({ command: 'claude', runTimeoutMinutes: 30, implementTimeoutMinutes: 90, loginWarnDays: 3 });
    const partial = validRawConfig();
    partial.agent = { model: 'sonnet' };
    expect(parseConfig(partial).agent).toEqual({ command: 'claude', runTimeoutMinutes: 30, implementTimeoutMinutes: 90, loginWarnDays: 3, model: 'sonnet' });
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
