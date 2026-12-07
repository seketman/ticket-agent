import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { excerpt, printable, redactText, registerSecret } from '../src/logging/redact.js';
import { openDatabase, openDatabaseReadOnly, SCHEMA_VERSION } from '../src/storage/db.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(path.join(tmpdir(), 'ta-status-'));
  dirs.push(d);
  return d;
};

describe('status: read-only database', () => {
  it('opens a current database read-only: nothing can be written', () => {
    const file = path.join(temp(), 'state.db');
    openDatabase(file).close();
    const db = openDatabaseReadOnly(file);
    try {
      expect(() => db.exec("INSERT INTO tickets (id, title, state, created_at, updated_at) VALUES ('1', 't', 'NEW', 'x', 'x')")).toThrow(/readonly/i);
    } finally {
      db.close();
    }
  });

  it('refuses a missing, older or newer database instead of migrating it', () => {
    const dir = temp();
    expect(() => openDatabaseReadOnly(path.join(dir, 'none.db'))).toThrow(/has not run/);
    const old = path.join(dir, 'old.db');
    const raw = new DatabaseSync(old);
    raw.exec('PRAGMA user_version = 1');
    raw.close();
    expect(() => openDatabaseReadOnly(old)).toThrow(/older than this build/);
    const after = new DatabaseSync(old);
    expect((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1); // untouched
    after.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    after.close();
    expect(() => openDatabaseReadOnly(old)).toThrow(/newer than this build/);
  });
});

describe('output hygiene', () => {
  it('strips control characters and escape sequences from tracker text', () => {
    expect(printable('Fix\u001b[31m red\u0007 title\r\n')).toBe('Fix?[31m red? title??');
    expect(printable('Plain — título')).toBe('Plain — título');
  });

  it('redacts URL credentials and registered secrets, and keeps excerpts short', () => {
    registerSecret('very-secret-value-123');
    expect(redactText('https://bot:tok3n@host.example/r.git')).toBe('https://[redacted]@host.example/r.git');
    const long = `${'x'.repeat(1000)} very-secret-value-123`;
    const e = excerpt(long, 100);
    expect(e.length).toBeLessThanOrEqual(101);
    expect(e).not.toContain('very-secret-value-123');
  });
});
