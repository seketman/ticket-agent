// Reads the heartbeat status file the orchestrator publishes and decides
// whether the runner is alive. Plain JavaScript, no dependencies: it runs on
// the owner's machine straight from a clone, through the owner's own `gh`
// (read only).

import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

export const EXIT_OK = 0;
export const EXIT_STALE = 1;
export const EXIT_NOT_RUNNING = 2;
export const EXIT_READ_ERROR = 3;

/** Twice the default publish interval (900 s). */
export const DEFAULT_MAX_AGE_SECONDS = 1800;

// Must stay equal to GITHUB_REPO and REPO_FILE_PATH in src/config/schema.ts (a test compares them).
export const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
export const FILE_PATH = /^(?!\.\.?(?:\/|$))(?!.*\/\.\.?(?:\/|$))[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;

const USAGE = 'Usage: node scripts/heartbeat-status.mjs --repo <owner>/<name> --path <file> [--max-age <seconds>]';

// C0 controls, DEL and C1 controls (ESC included): a remote string must never drive the terminal.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Strips control characters from a string read from the network, so printing it is safe. */
export function sanitize(value) {
  return String(value).replace(CONTROL_CHARS, '');
}

/** Parses CLI arguments. Throws with a usage message on bad input. */
export function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { repo: { type: 'string' }, path: { type: 'string' }, 'max-age': { type: 'string' } },
  });
  if (!values.repo || !REPO.test(values.repo)) throw new Error(`--repo must be "<owner>/<name>".\n${USAGE}`);
  if (!values.path || !FILE_PATH.test(values.path)) throw new Error(`--path must be a relative file path.\n${USAGE}`);
  const maxAge = values['max-age'] === undefined ? DEFAULT_MAX_AGE_SECONDS : Number(values['max-age']);
  if (!Number.isInteger(maxAge) || maxAge <= 0) throw new Error(`--max-age must be a positive whole number of seconds.\n${USAGE}`);
  return { repo: values.repo, path: values.path, maxAgeSeconds: maxAge };
}

/** Decodes a GitHub Contents API response (JSON with base64 `content`) into the status object. */
export function decodeContents(apiJson) {
  const body = JSON.parse(apiJson);
  if (typeof body?.content !== 'string') throw new Error('the response has no file content');
  const status = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
  if (typeof status !== 'object' || status === null) throw new Error('the status file is not a JSON object');
  return status;
}

function formatAge(seconds) {
  if (seconds < 90) return `${Math.max(0, Math.round(seconds))}s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

/** "last event 5m ago", or undefined when the worker never handled one (or the value is not a date). */
function lastHandled(iso, now) {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? undefined : `last event ${formatAge((now.getTime() - at) / 1000)} ago`;
}

/**
 * The decision, as a pure function: exit code and a one-line summary.
 * 0 running and fresh; 1 stale; 2 halted or stopped; 3 unreadable status.
 */
export function evaluateStatus(status, { now, maxAgeSeconds }) {
  const updated = Date.parse(status?.updatedAt);
  if (Number.isNaN(updated) || typeof status?.state !== 'string') {
    return { code: EXIT_READ_ERROR, line: 'UNREADABLE: the status file has no valid state or updatedAt' };
  }
  const ageSeconds = (now.getTime() - updated) / 1000;
  const age = `updated ${formatAge(ageSeconds)} ago (${sanitize(status.updatedAt)})`;
  const details = [
    status.app?.version ? `v${sanitize(status.app.version)}` : undefined,
    status.inbox?.pendingCount != null ? `pending ${sanitize(status.inbox.pendingCount)}` : undefined,
    status.poller?.lastPollOk === true ? 'last poll ok' : status.poller?.lastPollOk === false ? 'last poll FAILED' : undefined,
    status.poller?.consecutiveAuthFailures > 0 ? `auth failures ${sanitize(status.poller.consecutiveAuthFailures)}` : undefined,
    status.poller?.patExpiresInDays != null ? `DevOps PAT ${sanitize(status.poller.patExpiresInDays)}d` : undefined,
    status.heartbeat?.patExpiresInDays != null ? `heartbeat PAT ${sanitize(status.heartbeat.patExpiresInDays)}d` : undefined,
    status.claudeAuth?.ok === false ? `Claude login ${sanitize(status.claudeAuth.problem ?? 'problem')}` : undefined,
    status.claudeAuth?.ok === true && status.claudeAuth.warning ? `Claude login ${sanitize(status.claudeAuth.warning)}` : undefined,
    status.claudeAuth?.ok === true && status.claudeAuth.daysLeft != null ? `Claude login ${sanitize(status.claudeAuth.daysLeft)}d` : undefined,
    status.worker?.pausedFor ? `worker PAUSED (${sanitize(status.worker.pausedFor)})` : undefined,
    status.worker?.blockedCount > 0 ? `blocked ${sanitize(status.worker.blockedCount)}` : undefined,
    status.worker?.deadLetterCount > 0 ? `dead letters ${sanitize(status.worker.deadLetterCount)}` : undefined,
    lastHandled(status.worker?.lastHandledAt, now),
  ].filter(Boolean);
  const suffix = details.length ? `; ${details.join(', ')}` : '';

  if (status.state === 'halted' || status.state === 'stopped') {
    const reason = status.state === 'halted' && status.reason ? ` (${sanitize(status.reason)})` : '';
    return { code: EXIT_NOT_RUNNING, line: `${status.state.toUpperCase()}${reason}: ${age}${suffix}` };
  }
  if (status.state !== 'running') {
    return { code: EXIT_READ_ERROR, line: `UNREADABLE: unknown state "${sanitize(status.state)}"` };
  }
  if (ageSeconds > maxAgeSeconds) {
    return { code: EXIT_STALE, line: `STALE: last said running, ${age}, older than ${maxAgeSeconds}s${suffix}` };
  }
  return { code: EXIT_OK, line: `RUNNING: ${age}${suffix}` };
}

/** Reads the file with the owner's `gh`. Returns the raw API JSON; throws on failure. */
export function readWithGh(repo, filePath, gh = 'gh') {
  const result = spawnSync(gh, ['api', `repos/${repo}/contents/${filePath}`], { encoding: 'utf8', shell: false, timeout: 30_000 });
  if (result.error) throw new Error(`could not run "${gh}": ${result.error.message}`);
  if (result.status !== 0) throw new Error(`"gh api" failed (exit ${result.status}): ${sanitize((result.stderr || '').trim().slice(0, 300))}`);
  return result.stdout;
}

/** Entry point. `deps` are seams for tests. Returns the exit code. */
export function main(argv, deps = {}) {
  const { read = readWithGh, now = () => new Date(), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = deps;
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    err(`${e.message}\n`);
    return EXIT_READ_ERROR;
  }
  let status;
  try {
    status = decodeContents(read(args.repo, args.path));
  } catch (e) {
    out(`UNREADABLE: ${sanitize(e.message)}\n`);
    return EXIT_READ_ERROR;
  }
  const { code, line } = evaluateStatus(status, { now: now(), maxAgeSeconds: args.maxAgeSeconds });
  out(`${line}\n`);
  return code;
}
