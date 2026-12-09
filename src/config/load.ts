import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { configSchema, type Config } from './schema.js';
import { unisolatedShellWindowProblem } from '../core/unisolatedShell.js';

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super(problems.length ? `${message}\n  - ${problems.join('\n  - ')}` : message);
    this.name = 'ConfigError';
  }
}

export interface LoadedConfig {
  config: Config;
  /** Absolute path of the config file that was loaded. */
  configPath: string;
  /** Directory holding the config file; `data/` is resolved against it. */
  baseDir: string;
}

/** Fields the agent uses: they must not still hold `<placeholder>` values. */
const REQUIRED_REAL_VALUES: ReadonlyArray<readonly string[]> = [
  ['timezone'],
  ['owner', 'email'],
  ['owner', 'githubAccount'],
  ['workItems', 'organizationUrl'],
  ['workItems', 'project'],
  ['workItems', 'auth', 'secretRef'],
  ['workItems', 'auth', 'expiresAt'],
  ['codeHost', 'repo'],
  // Optional; a value that is still a placeholder is an error.
  ['codeHost', 'clone', 'url'],
  ['codeHost', 'clone', 'reference'],
  ['codeHost', 'git', 'remote'],
  // Read by the analyze, implement and review prompts.
  ['stack', 'summary'],
];

/** Checked only while `heartbeat.enabled` is true: a disabled heartbeat may keep its placeholders. */
const HEARTBEAT_REAL_VALUES: ReadonlyArray<readonly string[]> = [
  ['heartbeat', 'repo'],
  ['heartbeat', 'path'],
  ['heartbeat', 'auth', 'secretRef'],
  ['heartbeat', 'auth', 'expiresAt'],
];

const PLACEHOLDER = /<[^<>]+>/;

function getPath(obj: unknown, keys: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const k of keys) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

export function findPlaceholders(raw: unknown): string[] {
  const problems: string[] = [];
  const required =
    getPath(raw, ['heartbeat', 'enabled']) === true ? [...REQUIRED_REAL_VALUES, ...HEARTBEAT_REAL_VALUES] : REQUIRED_REAL_VALUES;
  for (const keys of required) {
    const value = getPath(raw, keys);
    if (typeof value === 'string' && PLACEHOLDER.test(value)) {
      problems.push(`${keys.join('.')}: still a placeholder ("${value}"); set the real value in config.local.json`);
    }
  }
  const remotes = getPath(raw, ['codeHost', 'git', 'protectedRemotes']);
  if (Array.isArray(remotes) && remotes.some((r) => typeof r === 'string' && PLACEHOLDER.test(r))) {
    problems.push('codeHost.git.protectedRemotes: still contains placeholders; list the real remote names in config.local.json');
  }
  const tests = getPath(raw, ['stack', 'testCommands']);
  // A plain command line, or the `run` of a command with results (issue #2).
  const testLine = (t: unknown) => (typeof t === 'string' ? t : t !== null && typeof t === 'object' ? (t as { run?: unknown }).run : undefined);
  if (Array.isArray(tests) && tests.map(testLine).some((line) => typeof line === 'string' && PLACEHOLDER.test(line))) {
    problems.push('stack.testCommands: still contains placeholders; list the real commands (or none) in config.local.json');
  }
  // M3: every string under `app` is read by the app runner or the smoke run.
  const app = getPath(raw, ['app']);
  const walk = (value: unknown, keys: string[]) => {
    if (typeof value === 'string') {
      if (PLACEHOLDER.test(value)) problems.push(`${keys.join('.')}: still a placeholder ("${value}"); set the real value in config.local.json`);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, [...keys, String(i)]));
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, [...keys, k]);
    }
  };
  walk(app, ['app']);
  const terms = getPath(raw, ['forbiddenTerms']);
  if (Array.isArray(terms) && terms.some((t) => typeof t === 'string' && PLACEHOLDER.test(t))) {
    problems.push('forbiddenTerms: still contains placeholders; list the real terms in config.local.json');
  }
  return problems;
}

/**
 * Validates an already-parsed config object. Throws ConfigError listing every problem.
 * `now` dates the load: `agent.unisolatedShell.until` may lie at most 14 days after it.
 */
export function parseConfig(raw: unknown, now: Date = new Date()): Config {
  const placeholders = findPlaceholders(raw);
  const reported = new Set(placeholders.map((p) => p.slice(0, p.indexOf(':'))));
  const result = configSchema.safeParse(raw);
  const schemaProblems = result.success
    ? []
    : result.error.issues
        .map((i) => ({ path: i.path.length ? i.path.join('.') : '(root)', message: i.message }))
        // A placeholder already explains why the value is invalid.
        .filter((i) => !reported.has(i.path) && !(i.path.startsWith('forbiddenTerms') && reported.has('forbiddenTerms')))
        .map((i) => `${i.path}: ${i.message}`);
  const problems = [...placeholders, ...schemaProblems];
  const exception = result.success ? result.data.agent.unisolatedShell : undefined;
  if (result.success && exception) {
    const window = unisolatedShellWindowProblem(exception.until, result.data.timezone, now);
    if (window) problems.push(`agent.unisolatedShell.until: ${window}`);
  }
  if (problems.length || !result.success) {
    throw new ConfigError('Invalid configuration:', problems);
  }
  return result.data;
}

export function defaultConfigPath(cwd = process.cwd()): string {
  return path.resolve(process.env.TICKET_AGENT_CONFIG ?? path.join(cwd, 'config.local.json'));
}

export function loadConfig(configPath = defaultConfigPath(), now: Date = new Date()): LoadedConfig {
  const abs = path.resolve(configPath);
  if (!existsSync(abs)) {
    throw new ConfigError(
      `Config file not found: ${abs}. Copy config.example.json to config.local.json and fill in the real values.`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Config file is not valid JSON: ${abs} (${(err as Error).message})`);
  }
  return { config: parseConfig(raw, now), configPath: abs, baseDir: path.dirname(abs) };
}
