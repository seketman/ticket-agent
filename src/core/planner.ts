// Retired for this profile: not on the Gate 1 or APPROVE path; see docs/design.md#time-slot-planner.
import type { Day } from '../config/schema.js';
import type { TimeRange } from './ports.js';
import { MINUTE_MS } from './time.js';
import { addDays, localDayAndTime, localToUtc } from './runWindow.js';

// They live in runWindow.ts (the Gate 2 hours need them too); re-exported for existing callers.
export { addDays, localToUtc } from './runWindow.js';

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
