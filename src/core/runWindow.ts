import type { Day } from '../config/schema.js';
import { HOUR_MS } from './time.js';

export interface RunWindow {
  days: Day[];
  /** "HH:mm", inclusive. */
  start: string;
  /** "HH:mm", exclusive. */
  end: string;
  /** Local dates "yyyy-MM-dd" that count as outside the window all day. */
  holidays?: readonly string[];
}

const WEEKDAY: Record<string, Day> = {
  Sun: 'sun',
  Mon: 'mon',
  Tue: 'tue',
  Wed: 'wed',
  Thu: 'thu',
  Fri: 'fri',
  Sat: 'sat',
};

/** Day of week, local date "yyyy-MM-dd" and wall-clock "HH:mm" of `instant` in `timeZone`. */
export function localDayAndTime(instant: Date, timeZone: string): { day: Day; date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const day = WEEKDAY[get('weekday')];
  if (!day) throw new Error(`Unexpected weekday from Intl: ${get('weekday')}`);
  return { day, date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

/**
 * True when `instant` falls on a run day that is not a holiday, at or after
 * `start` and before `end`, all in `timeZone`.
 */
export function isInsideRunWindow(window: RunWindow, instant: Date, timeZone: string): boolean {
  const { day, date, time } = localDayAndTime(instant, timeZone);
  if (window.holidays?.includes(date)) return false;
  return window.days.includes(day) && time >= window.start && time < window.end;
}

/** Offset of `timeZone` from UTC at `instant`, in ms (local wall clock minus UTC). */
function tzOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * The UTC instant of local wall-clock `time` on local `date` in `timeZone`.
 * In a DST gap (a wall time that does not exist) the result moves forward by
 * the gap: 02:30 on a spring-forward night becomes 03:30. In an overlap (a
 * wall time that happens twice) it is the first occurrence.
 */
export function localToUtc(date: string, time: string, timeZone: string): Date {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  // The offsets in force half a day either side cover any single DST change near `wall`.
  const before = tzOffsetMs(wall - 12 * HOUR_MS, timeZone);
  const after = tzOffsetMs(wall + 12 * HOUR_MS, timeZone);
  const valid = [...new Set([before, after])].map((o) => wall - o).filter((t) => wall - tzOffsetMs(t, timeZone) === t);
  // Overlap: both are valid, take the earlier. Gap: neither is; the offset before the change moves it forward.
  return new Date(valid.length ? Math.min(...valid) : wall - before);
}

/** `date` ("yyyy-MM-dd") plus `days` calendar days. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Day of week of a calendar date "yyyy-MM-dd" (the same in every time zone). */
function dayOfDate(date: string): Day {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return (['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const)[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
}

/**
 * Milliseconds of [`start`, `end`) that fall inside the run window: on each
 * local date (in `timeZone`) from the start's to the end's that is a run day
 * and not a holiday, the overlap with that day's `window.start`–`window.end`.
 * Each day's bounds are real instants (localToUtc), so a DST change inside a
 * window day counts the hours that actually elapsed. 0 when `end` <= `start`.
 */
export function inWindowMs(window: RunWindow, start: Date, end: Date, timeZone: string): number {
  const from = start.getTime();
  const to = end.getTime();
  if (!(to > from)) return 0;
  const last = localDayAndTime(end, timeZone).date;
  let total = 0;
  for (let date = localDayAndTime(start, timeZone).date; date <= last; date = addDays(date, 1)) {
    if (window.holidays?.includes(date) || !window.days.includes(dayOfDate(date))) continue;
    const open = Math.max(from, localToUtc(date, window.start, timeZone).getTime());
    const close = Math.min(to, localToUtc(date, window.end, timeZone).getTime());
    if (close > open) total += close - open;
  }
  return total;
}
