import type { Day } from '../config/schema.js';

export interface RunWindow {
  days: Day[];
  /** "HH:mm", inclusive. */
  start: string;
  /** "HH:mm", exclusive. */
  end: string;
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

/** Day of week and wall-clock "HH:mm" of `instant` in `timeZone`. */
export function localDayAndTime(instant: Date, timeZone: string): { day: Day; time: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const day = WEEKDAY[get('weekday')];
  if (!day) throw new Error(`Unexpected weekday from Intl: ${get('weekday')}`);
  return { day, time: `${get('hour')}:${get('minute')}` };
}

/** True when `instant` falls on a run day, at or after `start` and before `end`, in `timeZone`. */
export function isInsideRunWindow(window: RunWindow, instant: Date, timeZone: string): boolean {
  const { day, time } = localDayAndTime(instant, timeZone);
  return window.days.includes(day) && time >= window.start && time < window.end;
}
