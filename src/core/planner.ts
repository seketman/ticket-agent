// Retired for this profile: not on the Gate 1 or APPROVE path; see docs/design.md#time-slot-planner.
import type { Day } from '../config/schema.js';
import type { TimeRange } from './ports.js';
import { HOUR_MS, MINUTE_MS } from './time.js';
import { localDayAndTime } from './runWindow.js';

/** The `schedule` settings the planner reads. */
export interface PlanningSchedule {
  workDays: Day[];
  /** "HH:mm" local ranges, start < end. */
  workBlocks: Array<{ start: string; end: string }>;
  /** Local dates "yyyy-MM-dd" with no work. */
  holidays: readonly string[];
  slotGranularityMinutes: number;
}


/** How far ahead allocation looks for free work time before giving up. */
export const MAX_PLANNING_DAYS = 366;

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

/** Minutes of work a range must cover: the raw hours rounded up to the slot grid. */
export function workMinutes(hours: number, granularityMinutes: number): number {
  if (!(hours > 0) || !Number.isFinite(hours)) throw new Error(`Hours must be a positive number, got ${hours}`);
  return Math.ceil((hours * 60) / granularityMinutes) * granularityMinutes;
}

/**
 * Allocates one continuous range for `hours` of work, starting at the first
 * grid-aligned moment at or after `notBefore` that falls inside a work block on
 * a work day that is not a holiday. The finish counts only time inside work
 * blocks, so a range that crosses a gap ends after it. Pure and deterministic.
 */
export function allocate(hours: number, notBefore: Date, schedule: PlanningSchedule, timeZone: string): TimeRange {
  let remaining = workMinutes(hours, schedule.slotGranularityMinutes) * MINUTE_MS;
  const grid = schedule.slotGranularityMinutes * MINUTE_MS;
  const blocks = [...schedule.workBlocks].sort((a, b) => a.start.localeCompare(b.start));
  let cursor = notBefore.getTime();
  let start: number | undefined;
  let date = localDayAndTime(notBefore, timeZone).date;

  for (let i = 0; i < MAX_PLANNING_DAYS; i++, date = addDays(date, 1)) {
    const day = localDayAndTime(localToUtc(date, '12:00', timeZone), timeZone).day;
    if (!schedule.workDays.includes(day) || schedule.holidays.includes(date)) continue;
    for (const block of blocks) {
      const blockStart = localToUtc(date, block.start, timeZone).getTime();
      const blockEnd = localToUtc(date, block.end, timeZone).getTime();
      if (cursor >= blockEnd) continue;
      let from = Math.max(cursor, blockStart);
      if (start === undefined) {
        // The grid is anchored to each block's start.
        from = blockStart + Math.ceil((from - blockStart) / grid) * grid;
        if (from >= blockEnd) continue;
        start = from;
      }
      const take = Math.min(blockEnd - from, remaining);
      remaining -= take;
      cursor = from + take;
      if (remaining === 0) return { start: new Date(start).toISOString(), finish: new Date(cursor).toISOString() };
    }
  }
  throw new Error(`No free work time found within ${MAX_PLANNING_DAYS} days; check schedule.workDays, workBlocks and holidays.`);
}

/** Where the next allocation may start: after now and after every occupied range. */
export function nextFreeStart(now: Date, occupied: ReadonlyArray<TimeRange>): Date {
  let latest = now.getTime();
  for (const r of occupied) latest = Math.max(latest, new Date(r.finish).getTime());
  return new Date(latest);
}

// TODO(design open item 20, only for a profile with planned ranges): re-pack, owner pins read
// back from the tracker, and `slot=` overrides at the gates. In this profile no range is
// planned, and the workflow refuses a reply carrying `slot=` with a notice.
