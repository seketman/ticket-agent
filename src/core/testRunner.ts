import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Logger } from '../logging/logger.js';
import { excerpt } from '../logging/redact.js';
import type { TestComparison, TestFallback, TestRun } from '../storage/ticketStore.js';
import type { ProcessResult, ProcessRunner } from './process.js';
import type { BaselineCache } from './testBaseline.js';
import { DAY_MS } from './time.js';
import { readResults, type ResultsFormat, type TestIds } from './testResults.js';

/** How much of a test command's output is kept (tail, redacted) for the review prompt, the record and the notice. */
export const TEST_OUTPUT_CHARS = 3000;

/** An absolute Windows path on a drive letter: `X:\...`. */
const DRIVE_PATH = /^[A-Za-z]:\\/;

/**
 * How a configured test command line is run: through the platform's command
 * interpreter, never PowerShell (endpoint protection on the runner blocks it
 * when launched from Node). Windows: `cmd.exe /d /s /c "<line>"`, passed
 * verbatim, as Node's own `shell: true` does; elsewhere `/bin/sh -c <line>`.
 */
export function shellInvocation(line: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[]; verbatim: boolean } {
  if (platform === 'win32') {
    // Drive-letter paths only (`X:\...`): a bare "cmd.exe" would be looked up in the cwd first, a worktree
    // the model writes, and a rooted or UNC path could point anywhere.
    const given = env.ComSpec ?? env.COMSPEC;
    const root = env.SystemRoot ?? env.SYSTEMROOT;
    const systemRoot = root && DRIVE_PATH.test(root) ? root : 'C:\\Windows';
    const comspec = given && DRIVE_PATH.test(given) ? given : path.win32.join(systemRoot, 'System32', 'cmd.exe');
    if (/powershell|pwsh/i.test(comspec)) throw new Error('ComSpec points to PowerShell; test commands run through cmd.exe only.');
    return { command: comspec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
  }
  return { command: '/bin/sh', args: ['-c', line], verbatim: false };
}

/** Issue #2: in a command with `results`, replaced by an empty directory the agent creates for each run. */
export const RESULTS_PLACEHOLDER = '{results}';

/** A `stack.testCommands` entry with machine-readable results: judged by new failures against the base commit. */
export interface ResultsCommand {
  run: string;
  results: { format: ResultsFormat };
}

/** A `stack.testCommands` entry: a plain command line (judged by its exit code) or a command with results. */
export type TestCommand = string | ResultsCommand;

export const hasResults = (c: TestCommand): c is ResultsCommand => typeof c !== 'string';

/** Most ids kept in each list of a TestComparison. */
export const MAX_STORED_IDS = 200;

/** The only characters a substituted results directory may hold: no quoting or expansion by cmd.exe or sh can be triggered. */
const SAFE_DIR = /^[\w .:\\/-]+$/;

/** `line` with `{results}` replaced by `dir`, in double quotes when it holds a space. Throws when `dir` has other characters. */
export function withResultsDir(line: string, dir: string): string {
  if (!SAFE_DIR.test(dir)) throw new Error(`The test results directory "${dir}" holds characters other than letters, digits, space, "_ . : \\ / -".`);
  const value = /\s/.test(dir) ? `"${dir}"` : dir;
  return line.split(RESULTS_PLACEHOLDER).join(value);
}

/** How many tests that pass on the base may be missing from HEAD's results before they count as incomplete. */
export const missingTolerance = (basePassing: number) => Math.max(5, Math.ceil(basePassing * 0.02));

/** Where the base runs happen and their results are kept (issue #2). */
export interface BaselineSource {
  /** The ticket's base commit. */
  baseCommit: string;
  /** Scratch worktrees at a commit; each is removed after its base run (remove never throws). */
  worktree: { add(commit: string): Promise<string>; remove(dir: string): Promise<void> };
  cache: BaselineCache;
}

export interface TestRunOptions {
  cwd: string;
  /** The model environment (no credentials, no push); `CI=true` is added so runners do not wait in watch mode. */
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Clock for durations; tests inject one. */
  now?: () => number;
  platform?: NodeJS.Platform;
  /** Issue #2: where each run's `{results}` directory is made (default: the system temp folder). */
  resultsRoot?: string;
  /** Issue #2: the base run for commands with results; without it they are judged by the exit code. */
  baseline?: BaselineSource;
  logger?: Pick<Logger, 'info' | 'warn'>;
}

interface Executed {
  res: ProcessResult;
  durationMs: number;
}

interface Baseline {
  failed: Set<string>;
  passed: Set<string>;
}

type BaselineResult = Baseline | { error: string };

/**
 * Runs `stack.testCommands` in a ticket's worktree, in order, each bounded by
 * `timeoutMs` (the whole process tree is killed on timeout). Deterministic:
 * the orchestrator runs them, not the model. The code under test was written
 * by the model, so the commands get the same environment as a model run.
 *
 * A plain command passes when it exits 0. A command with `results` (issue #2)
 * passes when every test failing at HEAD also fails on the base commit. The
 * base results of every such command are obtained **first**, from the cache
 * or a run in a scratch worktree, before any command runs at HEAD: a test of
 * the ticket cannot plant this review's baseline, and no git call of the
 * agent follows the ticket's tests within this call. New failures make the
 * whole command run once more; only tests not passing again count. A run that
 * exited non-zero passes only when its results agree with their own summary
 * and list the tests passing on the base. Otherwise, or when the results
 * cannot be read or the base gives none, the exit code decides and the
 * reason is logged and recorded.
 */
export async function runTestCommands(run: ProcessRunner, commands: readonly TestCommand[], opts: TestRunOptions): Promise<TestRun[]> {
  const withResults = commands.filter(hasResults);
  if (withResults.length) sweepStaleResults(resultsRoot(opts), opts);
  const bases = new Map<string, BaselineResult>();
  for (const cmd of withResults) {
    if (bases.has(cmd.run)) continue;
    bases.set(cmd.run, opts.baseline ? await baselineIds(run, cmd, opts.baseline, opts) : { error: 'no base commit to compare with' });
  }
  const results: TestRun[] = [];
  for (const command of commands) {
    results.push(hasResults(command) ? await runWithResults(run, command, opts, bases.get(command.run)!) : await runPlain(run, command, opts));
  }
  return results;
}

const resultsRoot = (opts: TestRunOptions) => opts.resultsRoot ?? path.join(tmpdir(), 'ticket-agent-test-results');
const message = (err: unknown) => excerpt(err instanceof Error ? err.message : String(err), 300);

/** `run-*` folders older than a day (a crash, a file Windows kept locked): removed best effort. */
function sweepStaleResults(root: string, opts: TestRunOptions): void {
  const now = (opts.now ?? Date.now)();
  let names: string[];
  try {
    names = readdirSync(root).filter((n) => n.startsWith('run-'));
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (now - statSync(dir).mtimeMs > DAY_MS) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      opts.logger?.warn('tests.results-sweep-failed', { dir, error: message(err) });
    }
  }
}

async function execute(run: ProcessRunner, label: string, line: string, cwd: string, opts: TestRunOptions): Promise<Executed> {
  const now = opts.now ?? Date.now;
  const shell = shellInvocation(line, opts.platform, opts.env);
  const started = now();
  const res = await run(shell.command, shell.args, {
    cwd,
    env: { ...opts.env, CI: 'true' },
    timeoutMs: opts.timeoutMs,
    ...(shell.verbatim ? { windowsVerbatimArguments: true } : {}),
  });
  // Shutdown: no partial result may count as a test outcome.
  if (res.aborted) throw new Error(`The test command "${label}" was aborted (shutdown).`);
  return { res, durationMs: Math.max(0, now() - started) };
}

function record(command: string, done: Executed, passed: boolean): TestRun {
  const timedOut = done.res.timedOut === true;
  return {
    command,
    exitCode: timedOut ? null : done.res.code,
    passed: !timedOut && passed,
    timedOut,
    durationMs: done.durationMs,
    output: excerpt(`${done.res.stdout}\n${done.res.stderr}`, TEST_OUTPUT_CHARS),
  };
}

async function runPlain(run: ProcessRunner, line: string, opts: TestRunOptions): Promise<TestRun> {
  const done = await execute(run, line, line, opts.cwd, opts);
  return record(line, done, done.res.code === 0);
}

type Once = Executed & { ids: TestIds | null; error: string | null };

/** One run of a results command in `cwd`, with a fresh `{results}` directory, removed (best effort) after its files are read. */
async function runOnce(run: ProcessRunner, cmd: ResultsCommand, cwd: string, opts: TestRunOptions): Promise<Once> {
  let dir: string;
  let line: string;
  try {
    const root = resultsRoot(opts);
    mkdirSync(root, { recursive: true });
    dir = mkdtempSync(path.join(root, 'run-'));
    line = withResultsDir(cmd.run, dir);
  } catch (err) {
    // Not run: no results directory could be given to the command. Recorded as a failed run.
    const error = `the command was not run: ${message(err)}`;
    return { res: { code: -1, stdout: '', stderr: error }, durationMs: 0, ids: null, error };
  }
  try {
    const done = await execute(run, cmd.run, line, cwd, opts);
    if (done.res.timedOut) return { ...done, ids: null, error: 'the command timed out' };
    try {
      return { ...done, ids: readResults(dir, cmd.results.format), error: null };
    } catch (err) {
      return { ...done, ids: null, error: err instanceof Error ? err.message : String(err) };
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      // Not fatal: a later run sweeps it once it is a day old.
      opts.logger?.warn('tests.results-remove-failed', { dir, error: message(err) });
    }
  }
}

async function runWithResults(run: ProcessRunner, cmd: ResultsCommand, opts: TestRunOptions, base: BaselineResult): Promise<TestRun> {
  const log = opts.logger;
  const head = await runOnce(run, cmd, opts.cwd, opts);
  const byExitCode = (fallback: TestFallback | null): TestRun => {
    if (fallback) log?.warn(`tests.${fallback.reason}`, { command: cmd.run, detail: fallback.detail });
    return { ...record(cmd.run, head, head.res.code === 0), ...(fallback ? { fallback } : {}) };
  };
  if (head.res.timedOut) return byExitCode(null);
  if (!head.ids) return byExitCode({ reason: 'results-unparsed', detail: head.error ?? 'unknown' });
  if (head.res.code !== 0 && head.ids.failed.size === 0) {
    return byExitCode({ reason: 'exit-without-failures', detail: `exit ${head.res.code} with no failing test in the results` });
  }
  if ('error' in base) return byExitCode({ reason: 'baseline-unavailable', detail: base.error });
  const headIds = head.ids;
  const firstNew = [...headIds.failed].filter((id) => !base.failed.has(id)).sort();
  let stillNew = firstNew;
  let last: Executed = head;
  if (firstNew.length) {
    // A flaky test shows up as new now and then: the whole command runs once more and only tests not passing again count.
    log?.info('tests.retry-new-failures', { command: cmd.run, count: firstNew.length });
    const retry = await runOnce(run, cmd, opts.cwd, opts);
    last = retry;
    if (retry.ids && !retry.ids.inconsistency) {
      const again = retry.ids;
      stillNew = firstNew.filter((id) => !again.passed.has(id));
    } else {
      log?.warn('tests.retry-unusable', { command: cmd.run, error: retry.error ?? retry.ids?.inconsistency ?? 'unknown' });
    }
  }
  const passed = stillNew.length === 0;
  // A non-zero exit passes only on results that agree with their own summary and list what passes on the base.
  if (passed && head.res.code !== 0) {
    if (headIds.inconsistency) return byExitCode({ reason: 'results-inconsistent', detail: headIds.inconsistency });
    const missing = [...base.passed].filter((id) => !headIds.passed.has(id) && !headIds.failed.has(id));
    if (missing.length > missingTolerance(base.passed.size)) {
      // No ids in the detail: it reaches the prompts unfenced. They are logged instead.
      log?.warn('tests.results-incomplete-ids', { command: cmd.run, missing: missing.slice(0, 20) });
      return byExitCode({ reason: 'results-incomplete', detail: `${missing.length} test(s) passing on the base are missing from the results` });
    }
  }
  const flaky = firstNew.filter((id) => !stillNew.includes(id));
  const fixed = [...base.failed].filter((id) => headIds.passed.has(id)).sort();
  const comparison: TestComparison = {
    baseCommit: opts.baseline!.baseCommit,
    newFailures: stillNew.slice(0, MAX_STORED_IDS),
    newFailureCount: stillNew.length,
    flaky: flaky.slice(0, MAX_STORED_IDS),
    fixed: fixed.slice(0, MAX_STORED_IDS),
    fixedCount: fixed.length,
    preExisting: [...headIds.failed].filter((id) => base.failed.has(id)).length,
  };
  log?.info('tests.compared', { command: cmd.run, newFailures: stillNew.length, flaky: flaky.length, fixed: fixed.length, preExisting: comparison.preExisting });
  // Exit code from HEAD's first run (it produced the compared results); output from the latest run.
  return {
    ...record(cmd.run, { res: head.res, durationMs: head.durationMs + (last === head ? 0 : last.durationMs) }, passed),
    output: excerpt(`${last.res.stdout}\n${last.res.stderr}`, TEST_OUTPUT_CHARS),
    comparison,
  };
}

/** The base results of `cmd`: from the cache, or one run in a scratch worktree (then cached). Shutdown throws. */
async function baselineIds(run: ProcessRunner, cmd: ResultsCommand, src: BaselineSource, opts: TestRunOptions): Promise<BaselineResult> {
  const log = opts.logger;
  let cached: ReturnType<BaselineCache['get']> = null;
  try {
    cached = src.cache.get(src.baseCommit, cmd.run);
  } catch (err) {
    log?.warn('tests.baseline-cache-failed', { error: message(err) });
  }
  if (cached) {
    log?.info('tests.baseline-reused', { command: cmd.run, baseCommit: src.baseCommit, failing: cached.failed.length, passing: cached.passed.length });
    return { failed: new Set(cached.failed), passed: new Set(cached.passed) };
  }
  let dir: string;
  try {
    dir = await src.worktree.add(src.baseCommit);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    return { error: `no base worktree: ${message(err)}` };
  }
  try {
    const base = await runOnce(run, cmd, dir, opts);
    if (!base.ids) return { error: `the base run gave no results: ${base.error ?? 'unknown'}` };
    // A base that does not build reports no failing test: nothing to compare with, and nothing cached.
    if (base.res.code !== 0 && base.ids.failed.size === 0) return { error: `the base run exited ${base.res.code} with no failing test in the results` };
    if (base.res.code !== 0 && base.ids.inconsistency) return { error: `the base results disagree with their summary: ${base.ids.inconsistency}` };
    const ids = { failed: [...base.ids.failed].sort(), passed: [...base.ids.passed].sort() };
    try {
      src.cache.set(src.baseCommit, cmd.run, ids);
    } catch (err) {
      // Not fatal: this review still uses it; the next one runs the base again.
      log?.warn('tests.baseline-cache-failed', { error: message(err) });
    }
    log?.info('tests.baseline-recorded', { command: cmd.run, baseCommit: src.baseCommit, failing: ids.failed.length, passing: ids.passed.length });
    return { failed: new Set(ids.failed), passed: new Set(ids.passed) };
  } finally {
    await src.worktree.remove(dir);
  }
}
