import type { Config } from '../config/schema.js';
import { addDays, localDayAndTime, localToUtc } from './runWindow.js';

/**
 * The owner's time-boxed exception to open item 28 (`agent.unisolatedShell`):
 * with `"sandbox": false`, model-written code (implement and fix runs, and the
 * smoke phase's app, which runs what they wrote) may run as the owner's own OS
 * user until the end of `until` (local day in `config.timezone`). It is an
 * accepted risk, not a fix: item 28 stays required. Absent or expired, live
 * mode refuses those runs as before.
 */
export type UnisolatedShellConfig = NonNullable<Config['agent']['unisolatedShell']>;

/** The longest window the exception may be given, counted from the day the config is loaded. */
export const MAX_UNISOLATED_SHELL_DAYS = 14;

export type UnisolatedShellState = { status: 'absent' } | { status: 'active'; until: string } | { status: 'expired'; until: string };

/** The instant the exception ends: the start of the local day after `until` in `timeZone`. */
export function unisolatedShellEnd(until: string, timeZone: string): Date {
  return localToUtc(addDays(until, 1), '00:00', timeZone);
}

/**
 * Why the configured window is refused at load, or null: `until` more than
 * MAX_UNISOLATED_SHELL_DAYS after today's local date in `timeZone`.
 */
export function unisolatedShellWindowProblem(until: string, timeZone: string, now: Date): string | null {
  const today = localDayAndTime(now, timeZone).date;
  const latest = addDays(today, MAX_UNISOLATED_SHELL_DAYS);
  if (until <= latest) return null;
  return `"until" is ${until}, more than ${MAX_UNISOLATED_SHELL_DAYS} days after today (${today}); the exception to open item 28 is time-boxed, so use ${latest} or earlier`;
}

/** Whether the exception applies at `now`; only meaningful with `"sandbox": false`. */
export function unisolatedShellState(config: Pick<Config, 'agent' | 'timezone'>, now: Date): UnisolatedShellState {
  const exception = config.agent.unisolatedShell;
  if (!exception) return { status: 'absent' };
  const active = now.getTime() < unisolatedShellEnd(exception.until, config.timezone).getTime();
  return { status: active ? 'active' : 'expired', until: exception.until };
}

/** `until` when the exception is in force at `now` in live mode; undefined in sandbox mode, absent or expired. */
export function activeUnisolatedShell(config: Pick<Config, 'agent' | 'timezone' | 'sandbox'>, now: Date): string | undefined {
  if (config.sandbox) return undefined;
  const state = unisolatedShellState(config, now);
  return state.status === 'active' ? state.until : undefined;
}

/** One sentence for the owner (startup notice, `check`): what the active exception means. */
export function unisolatedShellNotice(until: string): string {
  return `Shell runs (implement, fix and the app under acceptance test) execute as the owner's user until ${until} (end of day), without a separate OS user: an owner-accepted exception to design open item 28, which stays required.`;
}

/**
 * The `check` / `status` line about the exception in live mode, or null (sandbox mode, or no
 * exception configured): what it allows while active, that it ended once expired.
 */
export function unisolatedShellModeLine(config: Pick<Config, 'agent' | 'timezone' | 'sandbox'>, now: Date): string | null {
  if (config.sandbox) return null;
  const state = unisolatedShellState(config, now);
  if (state.status === 'absent') return null;
  if (state.status === 'active') return `Security: ${unisolatedShellNotice(state.until)}`;
  return `Security: the owner's time-boxed exception (agent.unisolatedShell) ended on ${state.until}; implement and fix runs are refused in live mode again (design open item 28).`;
}
