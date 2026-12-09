import { describe, expect, it } from 'vitest';
import { inWindowMs, isInsideRunWindow, localDayAndTime } from '../src/core/runWindow.js';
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
    expect(localDayAndTime(instant, 'Asia/Tokyo')).toEqual({ day: 'sat', date: '2026-01-10', time: '08:30' });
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
      expect(localDayAndTime(new Date(iso), tz)).toMatchObject({ day, time });
      expect(isInsideRunWindow(daily, new Date(iso), tz)).toBe(inside);
    });
  });

  describe('around midnight', () => {
    const allDay = { days: ['mon'] as Day[], start: '00:00', end: '23:59' };

    it('reports midnight as 00:00 of the new day, never 24:00', () => {
      expect(localDayAndTime(new Date('2026-01-05T00:00:00Z'), 'UTC')).toEqual({ day: 'mon', date: '2026-01-05', time: '00:00' });
      expect(localDayAndTime(new Date('2026-01-04T23:59:00Z'), 'UTC')).toEqual({ day: 'sun', date: '2026-01-04', time: '23:59' });
      // Midnight in Madrid (UTC+1 in January) is still the previous day in UTC.
      expect(localDayAndTime(new Date('2026-01-04T23:00:00Z'), 'Europe/Madrid')).toEqual({ day: 'mon', date: '2026-01-05', time: '00:00' });
    });

    it('treats 00:00 as inside a window starting at midnight and the end minute as outside', () => {
      expect(isInsideRunWindow(allDay, new Date('2026-01-05T00:00:00Z'), 'UTC')).toBe(true);
      expect(isInsideRunWindow(allDay, new Date('2026-01-05T23:58:00Z'), 'UTC')).toBe(true);
      expect(isInsideRunWindow(allDay, new Date('2026-01-05T23:59:00Z'), 'UTC')).toBe(false);
      expect(isInsideRunWindow(allDay, new Date('2026-01-04T23:59:00Z'), 'UTC')).toBe(false); // Sunday
    });
  });
});

describe('holidays', () => {
  // 2026-12-07 and 2026-12-08 are a Monday and a Tuesday.
  const withHolidays = { ...window, holidays: ['2026-12-07', '2026-12-08'] };
  const tz = 'America/Argentina/Buenos_Aires'; // UTC-3, no DST

  it('treats a holiday as outside the window all day, even inside the hours', () => {
    expect(isInsideRunWindow(withHolidays, new Date('2026-12-07T13:00:00Z'), tz)).toBe(false); // Mon 10:00 local
    expect(isInsideRunWindow(withHolidays, new Date('2026-12-08T20:00:00Z'), tz)).toBe(false); // Tue 17:00 local
    expect(isInsideRunWindow(window, new Date('2026-12-07T13:00:00Z'), tz)).toBe(true); // same instant, no holidays
  });

  it('resumes on the first working day after the holidays', () => {
    expect(isInsideRunWindow(withHolidays, new Date('2026-12-09T11:00:00Z'), tz)).toBe(true); // Wed 08:00 local
  });

  it('matches the holiday on the local date, not the UTC date', () => {
    // Tue 2026-12-08 22:30 local is already Wed 2026-12-09 01:30 UTC: still the holiday locally.
    const instant = new Date('2026-12-09T01:30:00Z');
    expect(localDayAndTime(instant, tz)).toEqual({ day: 'tue', date: '2026-12-08', time: '22:30' });
    const lateWindow = { ...withHolidays, start: '08:00', end: '23:00' };
    expect(isInsideRunWindow(lateWindow, instant, tz)).toBe(false);
    expect(isInsideRunWindow({ ...lateWindow, holidays: [] }, instant, tz)).toBe(true);
  });
});

describe('time inside the run window (inWindowMs)', () => {
  const H = 3_600_000;
  const ms = (from: string, to: string, w: Parameters<typeof inWindowMs>[0] = window, tz = 'UTC') => inWindowMs(w, new Date(from), new Date(to), tz);

  // 2026-01-05 is a Monday; the window is weekdays 08:00-19:00.
  it('counts the whole span when it lies inside one window day', () => {
    expect(ms('2026-01-05T09:15:00Z', '2026-01-05T11:45:00Z')).toBe(2.5 * H);
  });

  it('leaves the night out', () => {
    // Mon 17:00-19:00 (2 h) + Tue 08:00-09:30 (1.5 h).
    expect(ms('2026-01-05T17:00:00Z', '2026-01-06T09:30:00Z')).toBe(3.5 * H);
  });

  it('leaves the weekend out', () => {
    // Fri 2026-01-09 18:00-19:00 (1 h) + Mon 2026-01-12 08:00-08:30 (0.5 h).
    expect(ms('2026-01-09T18:00:00Z', '2026-01-12T08:30:00Z')).toBe(1.5 * H);
  });

  it('leaves a holiday out, on the local date of the configured time zone', () => {
    const tz = 'America/Argentina/Buenos_Aires'; // UTC-3, no DST
    // Mon 2026-12-07 10:00 local -> Wed 2026-12-09 09:00 local.
    const from = '2026-12-07T13:00:00Z';
    const to = '2026-12-09T12:00:00Z';
    // Mon 10:00-19:00 (9 h) + Tue holiday (0) + Wed 08:00-09:00 (1 h).
    expect(ms(from, to, { ...window, holidays: ['2026-12-08'] }, tz)).toBe(10 * H);
    // Without the holiday, Tue counts its 11 h.
    expect(ms(from, to, window, tz)).toBe(21 * H);
  });

  it('clips a start and an end outside the window to its bounds', () => {
    expect(ms('2026-01-05T06:00:00Z', '2026-01-05T20:00:00Z')).toBe(11 * H);
    expect(ms('2026-01-10T12:00:00Z', '2026-01-11T12:00:00Z')).toBe(0); // all weekend
    expect(ms('2026-01-05T19:30:00Z', '2026-01-06T07:30:00Z')).toBe(0); // all night
  });

  it('takes holidays from the local date, not the UTC date', () => {
    const tz = 'America/Argentina/Buenos_Aires';
    const late = { ...window, end: '23:00' };
    // 2026-12-09T01:00Z-02:00Z is Tue 2026-12-08 22:00-23:00 local, although the UTC date is already the 9th.
    expect(ms('2026-12-09T01:00:00Z', '2026-12-09T02:00:00Z', { ...late, holidays: ['2026-12-08'] }, tz)).toBe(0);
    expect(ms('2026-12-09T01:00:00Z', '2026-12-09T02:00:00Z', late, tz)).toBe(1 * H);
    // A holiday on the UTC date only (the 9th) does not touch the local 8th.
    expect(ms('2026-12-09T01:00:00Z', '2026-12-09T02:00:00Z', { ...late, holidays: ['2026-12-09'] }, tz)).toBe(1 * H);
  });

  it('counts nothing for a span that only touches the window edges', () => {
    expect(ms('2026-01-05T19:00:00Z', '2026-01-05T23:00:00Z')).toBe(0); // starts at window.end
    expect(ms('2026-01-05T05:00:00Z', '2026-01-05T08:00:00Z')).toBe(0); // ends at window.start
    expect(ms('2026-01-05T08:00:00Z', '2026-01-05T19:00:00Z')).toBe(11 * H); // exactly the window
  });

  it('is 0 when the end is not after the start', () => {
    expect(ms('2026-01-05T10:00:00Z', '2026-01-05T10:00:00Z')).toBe(0);
    expect(ms('2026-01-05T11:00:00Z', '2026-01-05T10:00:00Z')).toBe(0);
  });

  it('adds up long spans day by day', () => {
    // Two full weeks: 10 weekdays of 11 h.
    expect(ms('2026-01-05T00:00:00Z', '2026-01-19T00:00:00Z')).toBe(110 * H);
  });

  it('counts the hours that really passed across a DST change inside a window day', () => {
    const night = { days: ['sun'] as Day[], start: '01:00', end: '04:00' };
    // Madrid springs forward 2026-03-29 02:00 -> 03:00: 01:00 CET-04:00 CEST is 2 h.
    expect(ms('2026-03-28T00:00:00Z', '2026-03-30T00:00:00Z', night, 'Europe/Madrid')).toBe(2 * H);
    // Madrid falls back 2026-10-25 03:00 -> 02:00: 01:00 CEST-04:00 CET is 4 h.
    expect(ms('2026-10-24T00:00:00Z', '2026-10-26T00:00:00Z', night, 'Europe/Madrid')).toBe(4 * H);
    // A window clear of the change keeps its 11 h on the change day.
    const daily = { days: ['sun'] as Day[], start: '08:00', end: '19:00' };
    expect(ms('2026-03-28T00:00:00Z', '2026-03-30T00:00:00Z', daily, 'Europe/Madrid')).toBe(11 * H);
  });

  it('the overnight Gate 2 case: only the afternoon and the next morning count', () => {
    const tz = 'America/Argentina/Buenos_Aires';
    // Tue 2026-12-08 13:32:25 local -> Wed 2026-12-09 08:37:44 local.
    // Tue 13:32:25-19:00:00 = 5 h 27 min 35 s (19 655 s) + Wed 08:00:00-08:37:44 = 37 min 44 s (2 264 s) = 21 919 s.
    expect(ms('2026-12-08T16:32:25Z', '2026-12-09T11:37:44Z', window, tz)).toBe(21_919_000);
  });
});
