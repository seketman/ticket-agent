import { describe, expect, it } from 'vitest';
import { isInsideRunWindow, localDayAndTime } from '../src/core/runWindow.js';
import type { Day } from '../src/config/schema.js';

const weekdays: Day[] = ['mon', 'tue', 'wed', 'thu', 'fri'];
const window = { days: weekdays, start: '08:00', end: '19:00' };

describe('run window', () => {
  // 2026-01-05 is a Monday.
  it.each([
    ['2026-01-05T07:59:00Z', false],
    ['2026-01-05T08:00:00Z', true],
    ['2026-01-05T12:30:00Z', true],
    ['2026-01-05T18:59:00Z', true],
    ['2026-01-05T19:00:00Z', false],
    ['2026-01-10T12:00:00Z', false], // Saturday
  ])('UTC %s inside = %s', (iso, expected) => {
    expect(isInsideRunWindow(window, new Date(iso), 'UTC')).toBe(expected);
  });

  it('evaluates days and times in the configured time zone', () => {
    // Friday 23:30 UTC is already Saturday 08:30 in Tokyo (UTC+9): outside a weekday window there.
    const instant = new Date('2026-01-09T23:30:00Z');
    expect(localDayAndTime(instant, 'Asia/Tokyo')).toEqual({ day: 'sat', time: '08:30' });
    expect(isInsideRunWindow(window, instant, 'Asia/Tokyo')).toBe(false);
    // Monday 11:00 UTC is 08:00 in a UTC-3 zone: the first minute of the window.
    expect(isInsideRunWindow(window, new Date('2026-01-05T11:00:00Z'), 'America/Sao_Paulo')).toBe(true);
    expect(isInsideRunWindow(window, new Date('2026-01-05T10:59:00Z'), 'America/Sao_Paulo')).toBe(false);
  });

  describe('across DST changes', () => {
    const everyDay: Day[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const daily = { days: everyDay, start: '08:00', end: '19:00' };

    it.each([
      // Europe/Madrid springs forward on 2026-03-29 at 02:00 CET -> 03:00 CEST (UTC+1 -> UTC+2).
      ['2026-03-28T07:00:00Z', 'Europe/Madrid', 'sat', '08:00', true],
      ['2026-03-29T00:59:00Z', 'Europe/Madrid', 'sun', '01:59', false],
      ['2026-03-29T01:00:00Z', 'Europe/Madrid', 'sun', '03:00', false], // 02:xx never exists
      ['2026-03-29T05:59:00Z', 'Europe/Madrid', 'sun', '07:59', false],
      ['2026-03-29T06:00:00Z', 'Europe/Madrid', 'sun', '08:00', true],
      ['2026-03-29T16:59:00Z', 'Europe/Madrid', 'sun', '18:59', true],
      ['2026-03-29T17:00:00Z', 'Europe/Madrid', 'sun', '19:00', false],
      // Europe/Madrid falls back on 2026-10-25 at 03:00 CEST -> 02:00 CET (UTC+2 -> UTC+1).
      ['2026-10-25T00:30:00Z', 'Europe/Madrid', 'sun', '02:30', false], // first 02:30
      ['2026-10-25T01:30:00Z', 'Europe/Madrid', 'sun', '02:30', false], // repeated 02:30
      ['2026-10-25T06:59:00Z', 'Europe/Madrid', 'sun', '07:59', false],
      ['2026-10-25T07:00:00Z', 'Europe/Madrid', 'sun', '08:00', true],
      ['2026-10-25T17:59:00Z', 'Europe/Madrid', 'sun', '18:59', true],
      ['2026-10-25T18:00:00Z', 'Europe/Madrid', 'sun', '19:00', false],
      // America/New_York: 2026-03-08 springs forward (UTC-5 -> UTC-4), 2026-11-01 falls back.
      ['2026-03-06T13:00:00Z', 'America/New_York', 'fri', '08:00', true],
      ['2026-03-09T11:59:00Z', 'America/New_York', 'mon', '07:59', false],
      ['2026-03-09T12:00:00Z', 'America/New_York', 'mon', '08:00', true],
      ['2026-10-30T12:00:00Z', 'America/New_York', 'fri', '08:00', true],
      ['2026-11-02T12:59:00Z', 'America/New_York', 'mon', '07:59', false],
      ['2026-11-02T13:00:00Z', 'America/New_York', 'mon', '08:00', true],
    ] as const)('%s in %s is %s %s, inside = %s', (iso, tz, day, time, inside) => {
      expect(localDayAndTime(new Date(iso), tz)).toEqual({ day, time });
      expect(isInsideRunWindow(daily, new Date(iso), tz)).toBe(inside);
    });
  });

  describe('around midnight', () => {
    const allDay = { days: ['mon'] as Day[], start: '00:00', end: '23:59' };

    it('reports midnight as 00:00 of the new day, never 24:00', () => {
      expect(localDayAndTime(new Date('2026-01-05T00:00:00Z'), 'UTC')).toEqual({ day: 'mon', time: '00:00' });
      expect(localDayAndTime(new Date('2026-01-04T23:59:00Z'), 'UTC')).toEqual({ day: 'sun', time: '23:59' });
      // Midnight in Madrid (UTC+1 in January) is still the previous day in UTC.
      expect(localDayAndTime(new Date('2026-01-04T23:00:00Z'), 'Europe/Madrid')).toEqual({ day: 'mon', time: '00:00' });
    });

    it('treats 00:00 as inside a window starting at midnight and the end minute as outside', () => {
      expect(isInsideRunWindow(allDay, new Date('2026-01-05T00:00:00Z'), 'UTC')).toBe(true);
      expect(isInsideRunWindow(allDay, new Date('2026-01-05T23:58:00Z'), 'UTC')).toBe(true);
      expect(isInsideRunWindow(allDay, new Date('2026-01-05T23:59:00Z'), 'UTC')).toBe(false);
      expect(isInsideRunWindow(allDay, new Date('2026-01-04T23:59:00Z'), 'UTC')).toBe(false); // Sunday
    });
  });
});
