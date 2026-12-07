import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createJsonlLogger } from '../src/logging/logger.js';
import { redactText, registerSecret, secretVariants } from '../src/logging/redact.js';

const PAT = 'pat-value-for-redaction-0123456789';
const BASIC = Buffer.from(`:${PAT}`, 'utf8').toString('base64');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('secret redaction', () => {
  it('covers the value and its HTTP Basic form, and ignores values too short to be secrets', () => {
    expect(secretVariants(PAT)).toEqual([PAT, BASIC]);
    expect(secretVariants('short')).toEqual([]);
  });

  it('the logger redacts the base64 Basic credential, not only the raw PAT', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-log-'));
    dirs.push(dir);
    const logger = createJsonlLogger({ dir, console: false });
    logger.redact(PAT);
    logger.error('request.failed', { error: `Authorization: Basic ${BASIC}`, raw: PAT });
    const text = readFileSync(path.join(dir, 'orchestrator.jsonl'), 'utf8');
    expect(text).not.toContain(PAT);
    expect(text).not.toContain(BASIC);
    expect(text).toContain('Basic [redacted]');
  });

  it('the logger scrubs credentials embedded in a URL', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-log-'));
    dirs.push(dir);
    const logger = createJsonlLogger({ dir, console: false });
    logger.error('git.failed', { error: "fatal: unable to access 'https://bot:url-token-xyz@host.example/r.git/'" });
    const text = readFileSync(path.join(dir, 'orchestrator.jsonl'), 'utf8');
    expect(text).not.toContain('url-token-xyz');
    expect(text).toContain('https://[redacted]@host.example/r.git/');
  });

  it('the process-wide redactor (used for top-level CLI errors) covers both forms', () => {
    const message = `failed with ${PAT}; header Basic ${BASIC}`;
    expect(redactText(message)).toBe(message); // nothing registered yet
    registerSecret(PAT);
    expect(redactText(message)).toBe('failed with [redacted]; header Basic [redacted]');
  });
});
