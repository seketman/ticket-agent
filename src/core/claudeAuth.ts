import type { Logger } from '../logging/logger.js';
import { errorFields } from '../logging/logger.js';
import type { Notifier } from './ports.js';
import type { ProcessRunner } from './process.js';
import { DAY_MS, MINUTE_MS } from './time.js';

/** Upper bound for one `auth status` call. */
const AUTH_STATUS_TIMEOUT_MS = MINUTE_MS;

/**
 * Why model runs cannot use the Claude login. A fixed list: published in the
 * heartbeat, never free text. Every one of them pauses the worker.
 * `not-runnable`: the command could not be started at all (wrong
 * agent.command); startup fails on it.
 */
export const CLAUDE_AUTH_PROBLEMS = ['not-logged-in', 'not-claude-ai', 'expired', 'unreadable', 'not-runnable'] as const;
export type ClaudeAuthProblem = (typeof CLAUDE_AUTH_PROBLEMS)[number];

/** Not a problem yet: the login works but expires within `loginWarnDays`. */
export const CLAUDE_AUTH_WARNINGS = ['expiring'] as const;
export type ClaudeAuthWarning = (typeof CLAUDE_AUTH_WARNINGS)[number];

/**
 * The parts of `claude auth status` the agent reads. The command also prints
 * the account's email and organization: those are never parsed, logged or
 * published.
 */
export interface ClaudeAuthStatus {
  /** True when model runs can use the login (possibly with a warning). */
  ok: boolean;
  problem: ClaudeAuthProblem | null;
  warning: ClaudeAuthWarning | null;
  /** ISO 8601, or null when unknown. */
  expiresAt: string | null;
  /** Whole days until expiry (negative once expired), or null when unknown. */
  daysLeft: number | null;
  checkedAt: string;
}


/** The environment variable that would override the claude.ai login (and disable Chrome) for every run. */
export const API_KEY_VAR = 'ANTHROPIC_API_KEY';

/** Throws when the API-key variable is set: the agent must run on the claude.ai login. */
export function assertNoApiKey(env: NodeJS.ProcessEnv): void {
  const set = Object.keys(env).some((k) => (process.platform === 'win32' ? k.toUpperCase() : k) === API_KEY_VAR && env[k] !== undefined);
  if (set) {
    throw new Error(
      `${API_KEY_VAR} is set in the environment. It would override the claude.ai login of every model run (and disable Chrome). Remove it (user and system environment) and restart.`,
    );
  }
}

/** Evaluates the JSON printed by `claude auth status --json`. Pure. */
export function evaluateClaudeAuth(stdout: string, now: Date, warnDays: number): ClaudeAuthStatus {
  const checkedAt = now.toISOString();
  let raw: { loggedIn?: unknown; authMethod?: unknown; loginExpiresAt?: unknown };
  try {
    raw = JSON.parse(stdout) as typeof raw;
  } catch {
    return { ok: false, problem: 'unreadable', warning: null, expiresAt: null, daysLeft: null, checkedAt };
  }
  const expiresAt = typeof raw.loginExpiresAt === 'string' && !Number.isNaN(Date.parse(raw.loginExpiresAt)) ? new Date(raw.loginExpiresAt).toISOString() : null;
  const daysLeft = expiresAt ? Math.floor((Date.parse(expiresAt) - now.getTime()) / DAY_MS) : null;
  const result = (problem: ClaudeAuthProblem | null, warning: ClaudeAuthWarning | null = null): ClaudeAuthStatus => ({
    ok: problem === null,
    problem,
    warning,
    expiresAt,
    daysLeft,
    checkedAt,
  });
  if (raw.loggedIn !== true) return result('not-logged-in');
  if (raw.authMethod !== 'claude.ai') return result('not-claude-ai');
  if (expiresAt && Date.parse(expiresAt) <= now.getTime()) return result('expired');
  if (expiresAt && Date.parse(expiresAt) - now.getTime() <= warnDays * DAY_MS) return result(null, 'expiring');
  return result(null);
}

/**
 * Runs `<command> auth status --json` and evaluates it. A command that cannot
 * be started is `not-runnable`; one that prints nothing readable is
 * `unreadable`. A run that timed out or printed nothing is tried once more
 * first: a slow start (antivirus scan, cold disk) must not pause the worker.
 * A run aborted by shutdown is no answer at all: null, never retried.
 */
export async function readClaudeAuth(run: ProcessRunner, command: string, now: Date, warnDays: number): Promise<ClaudeAuthStatus | null> {
  try {
    const once = () => run(command, ['auth', 'status', '--json'], { timeoutMs: AUTH_STATUS_TIMEOUT_MS });
    let res = await once();
    if (res.aborted) return null;
    if (res.timedOut || !res.stdout.trim()) res = await once();
    if (res.aborted) return null;
    // A logged-out CLI may exit non-zero and still print the JSON.
    return evaluateClaudeAuth(res.stdout, now, warnDays);
  } catch {
    return { ok: false, problem: 'not-runnable', warning: null, expiresAt: null, daysLeft: null, checkedAt: now.toISOString() };
  }
}

const PROBLEM_TEXT: Record<ClaudeAuthProblem, string> = {
  'not-logged-in': 'Claude Code is not logged in on the runner',
  'not-claude-ai': 'Claude Code is not using a claude.ai login on the runner',
  expired: 'The Claude Code login on the runner has expired',
  unreadable: 'The Claude Code login status on the runner could not be read',
  'not-runnable': 'Claude Code could not be started on the runner (check agent.command)',
};

export function describeClaudeAuth(s: ClaudeAuthStatus): string {
  if (s.ok && s.warning === 'expiring') return `The Claude Code login on the runner expires in ${s.daysLeft} day(s) (${s.expiresAt})`;
  if (s.ok) return `ok${s.daysLeft !== null ? `, expires in ${s.daysLeft} day(s)` : ''}`;
  const when = s.expiresAt ? ` (expires ${s.expiresAt})` : '';
  return `${PROBLEM_TEXT[s.problem!]}${when}`;
}

export interface ClaudeAuthMonitorDeps {
  run: ProcessRunner;
  command: string;
  warnDays: number;
  /** Where notices go; absent when no mailbox is configured (then only the log). */
  notifier?: Notifier;
  subjectPrefix: string;
  logger: Logger;
  /** Re-check interval while the login works. Default: a day. */
  intervalMs?: number;
  /** Re-check interval while it does not (the worker is paused meanwhile). Default: 5 minutes. */
  problemIntervalMs?: number;
  now?: () => Date;
}

/** While the login is broken the worker is paused, so it is re-checked often: a fix on the runner resumes work within minutes. */
export const AUTH_PROBLEM_RECHECK_MS = 5 * MINUTE_MS;

/**
 * Checks the Claude login at startup, then once a day while it works and every
 * `problemIntervalMs` while it does not. A problem is logged and, at most once
 * a day, sent to the owner as an `auth-expiry` notice. The last status feeds
 * the heartbeat and pauses the worker.
 */
export class ClaudeAuthMonitor {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private last: ClaudeAuthStatus | null = null;
  private lastNoticeAt = Number.NEGATIVE_INFINITY;
  /** Bumped by start() and stop(): a check from an earlier run never schedules the next one. */
  private generation = 0;
  private readonly now: () => Date;

  constructor(private readonly deps: ClaudeAuthMonitorDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  get status(): ClaudeAuthStatus | null {
    return this.last;
  }

  /** Checks now. An aborted check (shutdown) changes nothing and returns the last status. */
  async check(): Promise<ClaudeAuthStatus | null> {
    const { run, command, warnDays, logger, notifier, subjectPrefix } = this.deps;
    const now = this.now();
    const status = await readClaudeAuth(run, command, now, warnDays);
    if (!status) {
      logger.info('claude-auth.check-aborted', {});
      return this.last;
    }
    this.last = status;
    if (status.ok && !status.warning) {
      logger.info('claude-auth.ok', { daysLeft: status.daysLeft });
      return status;
    }
    logger.warn(status.ok ? 'claude-auth.warning' : 'claude-auth.problem', {
      problem: status.problem,
      warning: status.warning,
      daysLeft: status.daysLeft,
      expiresAt: status.expiresAt,
    });
    // A day minus a minute: the daily timer drifts, and a notice must not skip a day for it.
    if (notifier && now.getTime() - this.lastNoticeAt >= DAY_MS - MINUTE_MS) {
      this.lastNoticeAt = now.getTime();
      await notifier
        .notify(
          'auth-expiry',
          `${subjectPrefix} Claude login: ${status.problem ?? status.warning}`,
          `<p>${describeClaudeAuth(status)}.</p><p>Renew it on the runner with <code>claude</code> then <code>/login</code> (over RDP), then check with <code>claude auth status</code>.</p>`,
        )
        .catch((err: unknown) => logger.error('notify.failed', errorFields(err)));
    }
    return status;
  }

  /** Re-checks on a timer that never keeps the process alive. The first check is the caller's. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.generation++;
    this.scheduleNext();
  }

  stop(): void {
    this.running = false;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The next check: soon while the last one found a problem, else a day later. */
  private scheduleNext(): void {
    if (!this.running) return;
    const generation = this.generation;
    const broken = this.last !== null && !this.last.ok;
    const delay = broken ? (this.deps.problemIntervalMs ?? AUTH_PROBLEM_RECHECK_MS) : (this.deps.intervalMs ?? DAY_MS);
    this.timer = setTimeout(() => {
      void this.check()
        .catch((err: unknown) => this.deps.logger.error('claude-auth.check-failed', errorFields(err)))
        .finally(() => {
          if (generation === this.generation) this.scheduleNext();
        });
    }, delay);
    this.timer.unref();
  }
}
