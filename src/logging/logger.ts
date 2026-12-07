import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { scrubSecrets, scrubUrlCredentials, secretVariants } from './redact.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(event: string, data?: Record<string, unknown>): void;
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  error(event: string, data?: Record<string, unknown>): void;
  /** Registers a secret value; it and its HTTP Basic form are replaced by "[redacted]" in every later line. */
  redact(secret: string): void;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface JsonlLoggerOptions {
  /** Directory for `orchestrator.jsonl`. Omit to log to the console only. */
  dir?: string;
  level?: LogLevel;
  console?: boolean;
  now?: () => Date;
}

/** Appends one JSON object per line to `<dir>/orchestrator.jsonl`, and mirrors to stderr. */
export function createJsonlLogger(options: JsonlLoggerOptions = {}): Logger {
  const { dir, level = 'info', console: toConsole = true, now = () => new Date() } = options;
  const file = dir ? path.join(dir, 'orchestrator.jsonl') : undefined;
  if (dir) mkdirSync(dir, { recursive: true });
  const secrets = new Set<string>();

  // URL credentials are scrubbed too: a git or HTTP error may echo "https://user:token@host".
  const scrub = (line: string) => scrubUrlCredentials(scrubSecrets(line, secrets));

  const write = (lvl: LogLevel, event: string, data?: Record<string, unknown>) => {
    if (ORDER[lvl] < ORDER[level]) return;
    const line = scrub(JSON.stringify({ ts: now().toISOString(), level: lvl, event, ...data }));
    if (file) appendFileSync(file, line + '\n', 'utf8');
    if (toConsole) process.stderr.write(line + '\n');
  };

  return {
    debug: (e, d) => write('debug', e, d),
    info: (e, d) => write('info', e, d),
    warn: (e, d) => write('warn', e, d),
    error: (e, d) => write('error', e, d),
    redact: (secret) => {
      for (const v of secretVariants(secret)) secrets.add(v);
    },
  };
}

export function errorFields(err: unknown): Record<string, unknown> {
  return err instanceof Error ? { error: err.message, errorName: err.name } : { error: String(err) };
}
