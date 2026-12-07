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
});
