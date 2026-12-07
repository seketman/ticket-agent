import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, SCHEMA_VERSION } from '../src/storage/db.js';
import { Inbox } from '../src/storage/inbox.js';
import { workItem } from './helpers/fixtures.js';

// Every handle is closed and every temp dir removed after each test: an open
// SQLite file can't be deleted on Windows (EBUSY).
const handles: DatabaseSync[] = [];
const dirs: string[] = [];

function open(file = ':memory:'): DatabaseSync {
  const db = openDatabase(file);
  handles.push(db);
  return db;
}

function tempDbFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ta-db-'));
  dirs.push(dir);
  return path.join(dir, 'state.db');
}

afterEach(() => {
  for (const db of handles.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('inbox', () => {
  it('creates every table from the design', () => {
    const db = open();
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
      .map((r) => r.name)
      .filter((n) => !n.startsWith('sqlite_'));
    expect(tables).toEqual(['approvals', 'inbox', 'runs', 'tickets', 'time_slots']);
  });

  it('dedupes assignments by source id and creates one NEW ticket', () => {
    const db = open();
    const inbox = new Inbox(db);
    expect(inbox.recordNewAssignment(workItem(42))).toBe(true);
    expect(inbox.recordNewAssignment(workItem(42, { title: 'Renamed' }))).toBe(false);
    expect(inbox.recordNewAssignment(workItem(43))).toBe(true);

    expect(inbox.list().map((e) => e.sourceId)).toEqual(['42', '43']);
    const tickets = db.prepare('SELECT id, title, state FROM tickets ORDER BY id').all();
    expect(tickets).toEqual([
      { id: '42', title: 'Item 42', state: 'NEW' },
      { id: '43', title: 'Item 43', state: 'NEW' },
    ]);
  });

  it('hands events out oldest first, once per lease, until completed', () => {
    let now = new Date('2026-01-05T10:00:00Z');
    const inbox = new Inbox(open(), () => now);
    inbox.recordNewAssignment(workItem(1));
    inbox.recordNewAssignment(workItem(2));
    const first = inbox.claimNext(60_000)!;
    expect(first.sourceId).toBe('1');
    expect(first.attempts).toBe(1);
    expect(inbox.claimNext(60_000)?.sourceId).toBe('2');
    expect(inbox.claimNext(60_000)).toBeNull(); // both under a live lease

    expect(inbox.complete(first.id)).toBe(true);
    expect(inbox.complete(first.id)).toBe(false); // idempotent
    expect(inbox.pendingCount()).toBe(1);

    // Event 2 was never completed: once its lease expires it is handed out again.
    now = new Date(now.getTime() + 60_000);
    const again = inbox.claimNext(60_000)!;
    expect(again.sourceId).toBe('2');
    expect(again.attempts).toBe(2);
    expect(inbox.claimNext(60_000)).toBeNull(); // event 1 is done for good

    // A completed event is still deduped: seeing the id again does not re-queue it.
    expect(inbox.recordNewAssignment(workItem(1))).toBe(false);
  });

  it('replays an event claimed by a process that crashed before completing it', () => {
    const file = tempDbFile();
    const now = () => new Date('2026-01-05T10:00:00Z');
    const a = open(file);
    const inboxA = new Inbox(a, now);
    inboxA.recordNewAssignment(workItem(7));
    inboxA.recordNewAssignment(workItem(8));
    inboxA.complete(inboxA.claimNext()!.id); // 7 done
    expect(inboxA.claimNext()?.sourceId).toBe('8'); // 8 claimed, then the process dies
    a.close();

    const b = open(file);
    const inboxB = new Inbox(b, now);
    expect(inboxB.list()).toHaveLength(2);
    expect(inboxB.claimNext()).toBeNull(); // lease still live
    expect(inboxB.releaseClaims()).toBe(1); // startup, under the owner lock
    const replay = inboxB.claimNext()!;
    expect(replay.sourceId).toBe('8');
    expect(replay.attempts).toBe(2);
    expect(inboxB.recordNewAssignment(workItem(7))).toBe(false);
    b.close();
  });

  it('refuses a database written by a newer build', () => {
    const file = tempDbFile();
    const db = open(file);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => openDatabase(file)).toThrow(/newer than this build supports/);
    // openDatabase closed its handle before throwing: the file can be removed at once, even on Windows.
    rmSync(path.dirname(file), { recursive: true });
  });
});
