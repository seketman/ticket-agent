import { describe, expect, it } from 'vitest';
import { addDays, allocate, localToUtc, nextFreeStart, workMinutes, type PlanningSchedule } from '../src/core/planner.js';

const schedule: PlanningSchedule = {
  workDays: ['mon', 'tue', 'wed', 'thu', 'fri'],
  workBlocks: [
    { start: '09:00', end: '13:00' },
    { start: '14:00', end: '18:00' },
  ],
  holidays: [],
  slotGranularityMinutes: 30,
};

// 2026-01-05 is a Monday.
const at = (iso: string) => new Date(iso);

describe('time-slot planner', () => {
  it('design example: A 2 h → 09:00–11:00, then B 3 h → 11:00–15:00 across the lunch gap', () => {
    const a = allocate(2, at('2026-01-05T07:00:00Z'), schedule, 'UTC');
    expect(a).toEqual({ start: '2026-01-05T09:00:00.000Z', finish: '2026-01-05T11:00:00.000Z' });
    const b = allocate(3, nextFreeStart(at('2026-01-05T07:00:00Z'), [a]), schedule, 'UTC');
    expect(b).toEqual({ start: '2026-01-05T11:00:00.000Z', finish: '2026-01-05T15:00:00.000Z' });
  });

  it('3 h from 17:00 finishes at 11:00 the next work day', () => {
    expect(allocate(3, at('2026-01-05T17:00:00Z'), schedule, 'UTC')).toEqual({
      start: '2026-01-05T17:00:00.000Z',
      finish: '2026-01-06T11:00:00.000Z',
    });
  });

  it('rounds the start up to the grid and the hours up to the granularity', () => {
    expect(workMinutes(1.1, 30)).toBe(90);
    expect(allocate(1.1, at('2026-01-05T09:10:00Z'), schedule, 'UTC')).toEqual({
      start: '2026-01-05T09:30:00.000Z',
      finish: '2026-01-05T11:00:00.000Z',
    });
  });

  it('skips weekends and holidays', () => {
    // Friday 17:30 + 2 h: 30 min Friday, then Monday is a holiday, so Tuesday 09:00–10:30.
    const r = allocate(2, at('2026-01-09T17:30:00Z'), { ...schedule, holidays: ['2026-01-12'] }, 'UTC');
    expect(r).toEqual({ start: '2026-01-09T17:30:00.000Z', finish: '2026-01-13T10:30:00.000Z' });
  });

  it('starting after the last block moves to the next work day', () => {
    expect(allocate(1, at('2026-01-05T18:00:00Z'), schedule, 'UTC').start).toBe('2026-01-06T09:00:00.000Z');
  });

  it('works in the configured time zone and returns UTC', () => {
    // UTC-3 all year: 09:00 local is 12:00 UTC.
    const r = allocate(2, at('2026-01-05T10:00:00Z'), schedule, 'America/Argentina/Buenos_Aires');
    expect(r).toEqual({ start: '2026-01-05T12:00:00.000Z', finish: '2026-01-05T14:00:00.000Z' });
  });

  it('localToUtc: a wall time in a DST gap moves forward, one in an overlap is the first occurrence', () => {
    expect(localToUtc('2026-03-29', '02:30', 'Europe/Madrid').toISOString()).toBe('2026-03-29T01:30:00.000Z'); // 03:30 CEST
    expect(localToUtc('2026-03-08', '02:30', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z'); // 03:30 EDT
    expect(localToUtc('2026-10-25', '02:30', 'Europe/Madrid').toISOString()).toBe('2026-10-25T00:30:00.000Z'); // first, CEST
    expect(localToUtc('2026-11-01', '01:30', 'America/New_York').toISOString()).toBe('2026-11-01T05:30:00.000Z'); // first, EDT
    expect(localToUtc('2026-07-01', '09:00', 'Asia/Kolkata').toISOString()).toBe('2026-07-01T03:30:00.000Z');
  });

  it('handles a DST change between blocks', () => {
    // Europe/Madrid moves to summer time on 2026-03-29 (Sunday). Friday 17:00 local (+01:00) + 2 h → Monday 10:00 local (+02:00).
    const r = allocate(2, localToUtc('2026-03-27', '17:00', 'Europe/Madrid'), schedule, 'Europe/Madrid');
    expect(r).toEqual({ start: '2026-03-27T16:00:00.000Z', finish: '2026-03-30T08:00:00.000Z' });
  });

  it('localToUtc and addDays', () => {
    expect(localToUtc('2026-07-01', '09:00', 'Europe/Madrid').toISOString()).toBe('2026-07-01T07:00:00.000Z');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('nextFreeStart is never before now nor before an occupied range', () => {
    const now = at('2026-01-05T10:00:00Z');
    expect(nextFreeStart(now, [])).toEqual(now);
    expect(nextFreeStart(now, [{ start: '2026-01-05T09:00:00Z', finish: '2026-01-05T09:30:00Z' }])).toEqual(now);
    expect(nextFreeStart(now, [{ start: '2026-01-05T11:00:00Z', finish: '2026-01-05T12:00:00Z' }]).toISOString()).toBe(
      '2026-01-05T12:00:00.000Z',
    );
  });

  it('rejects non-positive hours and a schedule with no work days', () => {
    expect(() => allocate(0, at('2026-01-05T09:00:00Z'), schedule, 'UTC')).toThrow(/positive/);
    expect(() => allocate(1, at('2026-01-05T09:00:00Z'), { ...schedule, workDays: [] }, 'UTC')).toThrow(/No free work time/);
  });
});
