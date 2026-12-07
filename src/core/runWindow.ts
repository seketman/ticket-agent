import type { Day } from '../config/schema.js';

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
