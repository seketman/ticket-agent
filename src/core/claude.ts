import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInside } from './pathUtil.js';
import type { ProcessRunner } from './process.js';

/**
 * Paths a model run must never read or write: the agent's `data/` root
 * (state database, DPAPI secret blobs, logs) and its config file. DPAPI blobs
 * decrypt for any process of the same Windows user, so keeping the model away
 * from the files is the control (design open item 12).
 */
export interface ProtectedPaths {
  dataRoot: string;
  configFile?: string;
  /**
   * Credential locations of the user the agent runs as (SSH keys, the Claude
   * login, the GitHub CLI token, git, cloud CLI, netrc and npm credentials). Defaults to
   * `credentialPaths()`; tests pass their own.
   */
  credentials?: string[];
}

/**
 * Where the runner user's credentials live, derived from the home directory
 * and the environment (never a hard-coded user). Denied to every model run on
 * top of the cwd confinement, so a later phase that widens its allow rules
 * still cannot read them.
 */
export function credentialPaths(
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Array<{ path: string; dir: boolean }> {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const list = [
    { path: p.join(home, '.ssh'), dir: true },
    { path: p.join(home, '.claude'), dir: true },
    { path: p.join(home, '.config', 'gh'), dir: true },
    { path: p.join(home, '.config', 'git'), dir: true },
    { path: p.join(home, '.git-credentials'), dir: false },
    { path: p.join(home, '.gitconfig'), dir: false },
    { path: p.join(home, '.aws'), dir: true },
    { path: p.join(home, '.azure'), dir: true },
    { path: p.join(home, '.netrc'), dir: false },
    { path: p.join(home, '.npmrc'), dir: false },
  ];
  if (platform === 'win32') {
    const appData = env.APPDATA ?? p.join(home, 'AppData', 'Roaming');
    const profile = env.USERPROFILE ?? home;
    list.push({ path: p.join(appData, 'GitHub CLI'), dir: true });
    // git and curl on Windows read `_netrc` too.
    list.push({ path: p.join(home, '_netrc'), dir: false });
    if (p.resolve(profile).toLowerCase() !== p.resolve(home).toLowerCase()) list.push({ path: p.join(profile, '.claude'), dir: true });
  }
  return list;
}

export interface ClaudeRunRequest {
  prompt: string;
  /** Working directory of the run; must not contain, or sit inside, a protected path. */
  cwd: string;
  allowedTools: string[];
  disallowedTools: string[];
  maxTurns: number;
  /** JSON Schema for the structured result (`--json-schema`). */
  jsonSchema?: object;
  resumeSessionId?: string;
  model?: string;
  timeoutMs: number;
  /**
   * Allows the `Bash` tool (implement and fix only). Such a run needs the
   * guard (see `runClaude`), and its isolation does not rest on the guard
   * alone: see the design's Security and permissions.
   */
  allowShell?: boolean;
  /** The ticket branch the run works on: the guard denies switching away from it. */
  branch?: string;
  /** Smoke runs (M3): `--chrome`, so the Claude in Chrome tools are available. */
  chrome?: boolean;
  /** The only origin a browser run may navigate to; the guard denies any other (and every Chrome tool without one). */
  browserOrigin?: string;
}

export interface ClaudeRunResult {
  exitCode: number;
  isError: boolean;
  sessionId: string | null;
  turns: number | null;
  costUsd: number | null;
  /** The final message text. */
  resultText: string;
  /** `structured_output` when the CLI returned one, else the result text parsed as JSON when possible. */
  structured: unknown;
  /** stderr tail, for diagnostics; never contains the prompt. Raw: pass it through `excerpt` before it leaves the process. */
  stderrTail: string;
  /** The CLI's result subtype (e.g. "success", "error_max_turns"), when it printed one. */
  subtype: string | null;
  /** True when the run hit `timeoutMs` and was killed. */
  timedOut: boolean;
  /** True when the runner's signal aborted the run (shutdown) and it was killed. */
  aborted?: boolean;
  /** True when a kill (timeout or abort) did not make the process exit: it may still be running. */
  killFailed?: boolean;
}

/** How much of the model's stderr and unparsed stdout is kept for diagnostics. */
export const OUTPUT_TAIL_CHARS = 2000;

/** Tools a run may never use, whatever the phase allows: they could read protected files or leave the machine. */
export const ALWAYS_DISALLOWED = ['PowerShell', 'WebFetch', 'WebSearch'];

/** The shell tool: disallowed in every run except those with `allowShell` (implement and fix). */
export const SHELL_TOOL = 'Bash';

/**
 * File tools whose allow rules are always scoped to the run's working
 * directory. A bare `Read` would pre-allow reading any path (SSH keys, the
 * Claude credentials, other repos), and ticket text is untrusted input.
 */
export const PATH_SCOPED_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/**
 * Allow rules for a phase: each file tool becomes `Tool(//<cwd>/**)`, so it is
 * pre-allowed only inside the working directory; anything else is denied by
 * `dontAsk`. Other tools (and rules that already carry a specifier) pass through.
 */
export function scopedAllowRules(tools: string[], cwd: string, platform: NodeJS.Platform = process.platform): string[] {
  const dir = absoluteRulePath(realCwd(cwd, platform), platform);
  return tools.map((t) => (PATH_SCOPED_TOOLS.includes(t) ? `${t}(${dir}/**)` : t));
}

/** The cwd with symlinks resolved (e.g. /tmp → /private/tmp on macOS), as Claude Code matches real paths. */
function realCwd(cwd: string, platform: NodeJS.Platform): string {
  if (platform !== process.platform) return cwd; // a path for another platform cannot be resolved here
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

/**
 * A permission-rule path for an absolute filesystem path. Claude Code reads
 * `//<path>` as absolute; on Windows it matches paths in POSIX form with a
 * lowercase drive (C:\x\y → //c/x/y).
 */
export function absoluteRulePath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const norm = path.win32.resolve(p).replace(/\\/g, '/');
    const m = /^([A-Za-z]):\/(.*)$/.exec(norm);
    return m ? `//${m[1]!.toLowerCase()}/${m[2]}` : `/${norm}`;
  }
  return `/${path.posix.resolve(p)}`;
}

/** File tools a deny rule names. Grep and Glob are covered too: their rules match paths the same way. */
const DENIED_FILE_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob'];

/** Deny rules that keep every file tool away from the protected paths and the runner user's credentials. */
export function denyRules(paths: ProtectedPaths, platform: NodeJS.Platform = process.platform): string[] {
  const targets: Array<{ path: string; dir: boolean }> = [{ path: paths.dataRoot, dir: true }];
  if (paths.configFile) targets.push({ path: paths.configFile, dir: false });
  targets.push(...(paths.credentials ? paths.credentials.map((c) => ({ path: c, dir: true })) : credentialPaths(platform)));
  const rules: string[] = [];
  for (const t of targets) {
    const rulePath = absoluteRulePath(t.path, platform);
    // A directory is denied with everything under it; `/**` alone would leave the entry itself.
    const specs = t.dir ? [rulePath, `${rulePath}/**`] : [rulePath];
    for (const tool of DENIED_FILE_TOOLS) for (const spec of specs) rules.push(`${tool}(${spec})`);
  }
  return [...new Set(rules)];
}

/** Throws when `cwd` is a protected path, lies inside one, or contains one. */
export function assertCwdIsolated(cwd: string, paths: ProtectedPaths, platform: NodeJS.Platform = process.platform): void {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const norm = (s: string) => (platform === 'win32' ? p.resolve(s).toLowerCase() : p.resolve(s));
  const c = norm(cwd);
  for (const prot of [paths.dataRoot, paths.configFile].filter((x): x is string => !!x)) {
    const q = norm(prot);
    if (isInside(c, q, p) || isInside(q, c, p)) {
      throw new Error(`Refusing to run the model in "${cwd}": it overlaps the protected path "${prot}".`);
    }
  }
}

/** The full argument list for one `claude -p` run. The prompt goes through stdin, never argv. */
export function buildClaudeArgs(
  req: ClaudeRunRequest,
  paths: ProtectedPaths,
  platform: NodeJS.Platform = process.platform,
  guardCommand?: string,
): string[] {
  const disallowed = [...new Set([...ALWAYS_DISALLOWED, ...(req.allowShell ? [] : [SHELL_TOOL]), ...req.disallowedTools])];
  // A specifier never sneaks past the disallow list: "Bash(ls)" is dropped with "Bash".
  const allowed = scopedAllowRules(
    req.allowedTools.filter((t) => !disallowed.includes(t.replace(/\(.*$/s, ''))),
    req.cwd,
    platform,
  );
  const settings: Record<string, unknown> = {
    permissions: { deny: denyRules(paths, platform) },
    // Commits in the project repo carry no AI attribution trailer (Claude Code adds one by default).
    attribution: { commit: '', pr: '' },
    includeCoAuthoredBy: false,
  };
  // The guard hook runs before every tool call (matcher "*"); --setting-sources "" loads no other hooks.
  if (guardCommand) settings.hooks = { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: guardCommand, timeout: GUARD_TIMEOUT_SECONDS }] }] };
  const args = [
    '-p',
    '--output-format',
    'json',
    // Anything not pre-allowed is denied without prompting.
    '--permission-mode',
    'dontAsk',
    // One argv element per rule: a path rule is never split on a comma.
    '--allowedTools',
    ...allowed,
    '--disallowedTools',
    ...disallowed,
    // No user, project or local settings: user settings may pre-allow reads anywhere, and the
    // project's own settings come from an untrusted repo. Only --settings (and managed policy) apply.
    '--setting-sources',
    '',
    '--settings',
    JSON.stringify(settings),
    // No MCP servers unless a phase passes its own --mcp-config.
    '--strict-mcp-config',
    '--max-turns',
    String(req.maxTurns),
  ];
  if (req.jsonSchema) args.push('--json-schema', JSON.stringify(req.jsonSchema));
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
  if (req.model) args.push('--model', req.model);
  if (req.chrome) args.push('--chrome');
  return args;
}

/** Throws when a path cannot be expressed safely in a permission rule. */
export function assertRulePath(p: string): void {
  if (/[,()\n\r]/.test(p)) throw new Error(`Refusing to run the model in "${p}": commas, parentheses and newlines break permission rules.`);
  // The cwd becomes `Tool(<cwd>/**)`: a glob character in it would widen or change what the rule matches.
  if (/[*?[\]{}]/.test(p)) throw new Error(`Refusing to run the model in "${p}": glob characters (* ? [ ] { }) change what a permission rule matches.`);
}

/** Seconds Claude Code waits for the guard hook. The hook is fast; a hook that times out does not block, so keep it short. */
export const GUARD_TIMEOUT_SECONDS = 30;

/** Environment variable that carries the guard's configuration (JSON) to the hook; see hooks/lib/guard.mjs. */
export const GUARD_ENV = 'TICKET_AGENT_GUARD';

/** The PreToolUse guard of a model run (hooks/pretooluse-guard.mjs). */
export interface RunGuard {
  /** Hook command line, from `guardCommand`. */
  command: string;
  /** Base environment of the model's process, from `modelEnvironment`. */
  env: NodeJS.ProcessEnv;
  /** Branches a shell run may never switch to (base and protected branches). */
  branches: string[];
  /** The code-host remote: `<remote>/...` refs are never checked out either. */
  remote?: string;
  /** Home directory, for `~/` spellings of protected paths. */
  home?: string;
}

/**
 * The hook command line: node and the script, both quoted, with forward
 * slashes so it means the same in Git Bash and cmd.exe on Windows (Claude Code
 * runs hook commands through a shell).
 */
export function guardCommand(nodePath: string, hookScript: string): string {
  // Quoted as is, so a character a shell would expand or end the quote on is refused (startup fails).
  for (const p of [nodePath, hookScript]) {
    if (/["$`%]/.test(p)) throw new Error(`The path "${p}" contains a character (" $ \` %) the guard hook command cannot quote safely; install node and ticket-agent under a path without them.`);
  }
  const q = (p: string) => `"${p.replace(/\\/g, '/')}"`;
  return `${q(nodePath)} ${q(hookScript)}`;
}

/** The guard's configuration for one run, as the hook reads it from `GUARD_ENV`. */
export function guardConfig(req: ClaudeRunRequest, paths: ProtectedPaths, guard: RunGuard, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const credentials = paths.credentials ?? credentialPaths(platform).map((c) => c.path);
  return {
    root: realCwd(req.cwd, platform),
    bash: req.allowShell === true,
    branch: req.branch ?? null,
    branches: guard.branches,
    remote: guard.remote ?? null,
    protected: [paths.dataRoot, ...(paths.configFile ? [paths.configFile] : []), ...credentials],
    home: guard.home ?? os.homedir(),
    origin: req.browserOrigin ?? null,
  };
}

/** Variables never passed to a model run or to the tests it wrote: code-host, cloud and package-registry credentials. */
export const SCRUBBED_ENV = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GITLAB_TOKEN',
  'AZURE_DEVOPS_EXT_PAT',
  'AZURE_DEVOPS_EXT_GITHUB_PAT',
  'SYSTEM_ACCESSTOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_CLIENT_SECRET',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_PARAMETERS',
];

/** Names that look like a credential (`*_TOKEN`, `*_PAT`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY`). Claude Code's own variables are kept. */
const CREDENTIAL_NAME = /(_TOKEN|_PAT|_SECRET|_PASSWORD|_API_KEY|_ACCESS_KEY)$/i;
const CLAUDE_OWN = /^(CLAUDE|ANTHROPIC)_/i;

/**
 * Environment of a model run and of the test commands the orchestrator runs
 * in a worktree (layer 2 of the push block, design: Shell runs):
 * no credential variables, git never prompts, and no credential helper at all
 * (`credential.helper` set to the empty string through GIT_CONFIG_COUNT,
 * which resets the helper list git collected from system, global and local
 * config, URL-specific helpers included), and ssh replaced by a program that
 * does not exist. With the clone's invalid push URL this stops accidental and
 * plain pushes. It does not stop a hostile model: the environment is the
 * model's own, so `GIT_CONFIG_COUNT=0` restores the user's credential helper,
 * and a push to an explicit URL skips the push URL. Only a separate OS user
 * closes that (design open item 28); until then shell phases are sandbox-only.
 */
export function modelEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const scrubbed = new Set(SCRUBBED_ENV.map((n) => n.toUpperCase()));
  for (const [key, value] of Object.entries(base)) {
    const upper = key.toUpperCase();
    if (scrubbed.has(upper) || /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(upper)) continue;
    if (CREDENTIAL_NAME.test(upper) && !CLAUDE_OWN.test(upper)) continue;
    env[key] = value;
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_SSH_COMMAND: 'ticket-agent-no-ssh',
  };
}

/**
 * Proves the guard hook runs and denies before a shell phase starts: Claude
 * Code treats a hook that cannot start (wrong node path, missing script) as a
 * non-blocking error, which would let every tool call through. Spawns node
 * directly (never a shell). Throws when the hook does not deny `git push` with
 * exit 2 or does not allow a harmless command with exit 0.
 */
export async function checkGuard(run: ProcessRunner, nodePath: string, hookScript: string, env: NodeJS.ProcessEnv, root: string): Promise<void> {
  const guardEnv = { ...env, [GUARD_ENV]: JSON.stringify({ root, bash: true, branch: null, branches: [], protected: [], home: os.homedir() }) };
  const call = (command: string) =>
    run(nodePath, [hookScript], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), env: guardEnv, timeoutMs: GUARD_TIMEOUT_SECONDS * 1000 });
  const denied = await call('git push');
  if (denied.code !== 2) throw new Error(`The guard hook did not deny "git push" (exit ${denied.code}): ${denied.stderr.slice(-300)}`);
  const allowed = await call('git status');
  if (allowed.code !== 0) throw new Error(`The guard hook did not allow "git status" (exit ${allowed.code}): ${allowed.stderr.slice(-300)}`);
}

/**
 * Runs one `claude -p` phase and parses its JSON result. The runner must be a
 * scrubbed runner (see `scrubbedRunner`), so `env:` secrets never reach the
 * model's process. With `guard`, the PreToolUse guard hook is wired through
 * `--settings` and the run gets `guard.env` plus the guard's configuration;
 * a run with `allowShell` is refused without one.
 */
export async function runClaude(
  run: ProcessRunner,
  command: string,
  req: ClaudeRunRequest,
  paths: ProtectedPaths,
  platform: NodeJS.Platform = process.platform,
  guard?: RunGuard,
): Promise<ClaudeRunResult> {
  assertCwdIsolated(req.cwd, paths, platform);
  assertRulePath(req.cwd);
  if (req.allowShell && !guard) throw new Error('Refusing a model run with the Bash tool and no guard hook.');
  if (req.chrome && (!guard || !req.browserOrigin)) throw new Error('Refusing a browser run without the guard hook and an allowed origin.');
  const args = buildClaudeArgs(req, paths, platform, guard?.command);
  const env = guard ? { ...guard.env, [GUARD_ENV]: JSON.stringify(guardConfig(req, paths, guard, platform)) } : undefined;
  const res = await run(command, args, { input: req.prompt, cwd: req.cwd, timeoutMs: req.timeoutMs, ...(env ? { env } : {}) });
  const stderrTail = res.stderr.slice(-OUTPUT_TAIL_CHARS);
  const timedOut = res.timedOut === true;
  const aborted = res.aborted === true;
  const killFailed = res.killFailed === true;
  let out: Record<string, unknown> = {};
  try {
    out = JSON.parse(res.stdout) as Record<string, unknown>;
  } catch {
    return {
      exitCode: res.code,
      isError: true,
      sessionId: null,
      turns: null,
      costUsd: null,
      resultText: res.stdout.slice(-OUTPUT_TAIL_CHARS),
      structured: null,
      stderrTail,
      subtype: null,
      timedOut,
      aborted,
      killFailed,
    };
  }
  const resultText = typeof out.result === 'string' ? out.result : '';
  return {
    exitCode: res.code,
    isError: res.code !== 0 || timedOut || aborted || out.is_error === true,
    sessionId: typeof out.session_id === 'string' ? out.session_id : null,
    turns: typeof out.num_turns === 'number' ? out.num_turns : null,
    costUsd: typeof out.total_cost_usd === 'number' ? out.total_cost_usd : null,
    resultText,
    structured: out.structured_output ?? parseJsonText(resultText),
    stderrTail,
    subtype: typeof out.subtype === 'string' ? out.subtype : null,
    timedOut,
    aborted,
    killFailed,
  };
}

/** The JSON object in a model's final text: the whole text, or its last ```json fenced block. */
export function parseJsonText(text: string): unknown {
  const candidates = [text.trim()];
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());
  candidates.push(...fences.reverse());
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      // try the next candidate
    }
  }
  return null;
}
