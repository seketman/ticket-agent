import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from '../src/config/load.js';
import {
  activeUnisolatedShell,
  unisolatedShellEnd,
  unisolatedShellModeLine,
  unisolatedShellState,
} from '../src/core/unisolatedShell.js';
import { validRawConfig } from './helpers/fixtures.js';

const LOADED = new Date('2026-12-09T12:00:00Z');

function withException(exception: unknown, mutate: (raw: any) => void = () => {}) {
  const raw = validRawConfig();
  raw.sandbox = false;
  raw.agent = { ...(raw.agent ?? {}), unisolatedShell: exception };
  mutate(raw);
  return raw;
}

function problemsOf(raw: unknown, now = LOADED): string[] {
  try {
    parseConfig(raw, now);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).problems;
  }
  throw new Error('expected parseConfig to throw');
}

describe('agent.unisolatedShell config', () => {
  it('is optional: absent leaves agent without it', () => {
    expect(parseConfig(validRawConfig(), LOADED).agent.unisolatedShell).toBeUndefined();
  });

  it('accepts acceptedRisk true and an until up to 14 days after the load date', () => {
    expect(parseConfig(withException({ acceptedRisk: true, until: '2026-12-16' }), LOADED).agent.unisolatedShell).toEqual({ acceptedRisk: true, until: '2026-12-16' });
    expect(parseConfig(withException({ acceptedRisk: true, until: '2026-12-23' }), LOADED).agent.unisolatedShell?.until).toBe('2026-12-23');
  });

  it('refuses acceptedRisk false or missing', () => {
    expect(problemsOf(withException({ acceptedRisk: false, until: '2026-12-16' })).join('\n')).toMatch(/agent\.unisolatedShell\.acceptedRisk: must be literally true/);
    expect(problemsOf(withException({ until: '2026-12-16' })).join('\n')).toMatch(/agent\.unisolatedShell\.acceptedRisk/);
    expect(problemsOf(withException({ acceptedRisk: 'yes', until: '2026-12-16' })).join('\n')).toMatch(/acceptedRisk/);
  });

  it('refuses an invalid or missing date, and unknown keys', () => {
    expect(problemsOf(withException({ acceptedRisk: true, until: '2026-02-31' })).join('\n')).toMatch(/until: not a real calendar date/);
    expect(problemsOf(withException({ acceptedRisk: true, until: '16/12/2026' })).join('\n')).toMatch(/until: expected "yyyy-MM-dd"/);
    expect(problemsOf(withException({ acceptedRisk: true })).join('\n')).toMatch(/until/);
    expect(problemsOf(withException({ acceptedRisk: true, until: '2026-12-16', forever: true })).join('\n')).toMatch(/forever/);
  });

  it('refuses a window longer than 14 days from the load date, with a clear message', () => {
    const problems = problemsOf(withException({ acceptedRisk: true, until: '2026-12-24' }));
    expect(problems).toEqual([
      'agent.unisolatedShell.until: "until" is 2026-12-24, more than 14 days after today (2026-12-09); the exception to open item 28 is time-boxed, so use 2026-12-23 or earlier',
    ]);
  });

  it('counts the 14 days from the local date in config.timezone', () => {
    // 2026-12-09 23:30 UTC is already 2026-12-10 in Tokyo: the 24th is within 14 days there, not in UTC.
    const lateUtc = new Date('2026-12-09T23:30:00Z');
    const raw = withException({ acceptedRisk: true, until: '2026-12-24' }, (r) => (r.timezone = 'Asia/Tokyo'));
    expect(parseConfig(raw, lateUtc).agent.unisolatedShell?.until).toBe('2026-12-24');
    expect(problemsOf(withException({ acceptedRisk: true, until: '2026-12-24' }), lateUtc).join('\n')).toMatch(/more than 14 days/);
  });
});

describe('unisolatedShellState', () => {
  const config = (until: string, timezone = 'UTC', sandbox = false) =>
    parseConfig(withException({ acceptedRisk: true, until }, (r) => ((r.timezone = timezone), (r.sandbox = sandbox))), new Date(`${until}T00:00:00Z`));

  it('is active through the end of the until day in config.timezone, expired from the next local midnight', () => {
    const c = config('2026-12-16', 'America/Argentina/Buenos_Aires');
    expect(unisolatedShellEnd('2026-12-16', 'America/Argentina/Buenos_Aires').toISOString()).toBe('2026-12-17T03:00:00.000Z');
    expect(unisolatedShellState(c, new Date('2026-12-17T02:59:59Z'))).toEqual({ status: 'active', until: '2026-12-16' });
    expect(unisolatedShellState(c, new Date('2026-12-17T03:00:00Z'))).toEqual({ status: 'expired', until: '2026-12-16' });
  });

  it('is absent without the key; activeUnisolatedShell is undefined in sandbox mode', () => {
    expect(unisolatedShellState(parseConfig(validRawConfig()), LOADED)).toEqual({ status: 'absent' });
    expect(activeUnisolatedShell(config('2026-12-16', 'UTC', true), new Date('2026-12-16T10:00:00Z'))).toBeUndefined();
    expect(activeUnisolatedShell(config('2026-12-16'), new Date('2026-12-16T10:00:00Z'))).toBe('2026-12-16');
  });

  it('check/status line: the notice while active, the end date once expired, nothing in sandbox mode or without the key', () => {
    const c = config('2026-12-16');
    expect(unisolatedShellModeLine(c, new Date('2026-12-16T10:00:00Z'))).toMatch(/execute as the owner's user until 2026-12-16 .*open item 28, which stays required/);
    expect(unisolatedShellModeLine(c, new Date('2026-12-17T00:00:00Z'))).toMatch(/ended on 2026-12-16; implement and fix runs are refused/);
    expect(unisolatedShellModeLine(config('2026-12-16', 'UTC', true), new Date('2026-12-16T10:00:00Z'))).toBeNull();
    expect(unisolatedShellModeLine(parseConfig(validRawConfig()), LOADED)).toBeNull();
  });
});
