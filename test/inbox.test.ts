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
    expect(tables).toEqual(['approvals', 'clone_trust', 'inbox', 'runs', 'sandbox_branches', 'sandbox_code_host_writes', 'sandbox_issues', 'sandbox_pull_requests', 'sandbox_writes', 'test_baselines', 'ticket_metrics', 'tickets', 'time_slots']);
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

  it('a handler that outlives its lease still completes its event: only an idle worker claims (issue #2, long test runs)', () => {
    // The single worker claims only between events, so a review whose tests (HEAD, base, retry) run past the
    // 30-minute lease is never handed out a second time while it runs; its claim is still the latest one.
    let now = new Date('2026-01-05T10:00:00Z');
    const inbox = new Inbox(open(), () => now);
    inbox.recordNewAssignment(workItem(1));
    const claim = inbox.claimNext()!;
    now = new Date(now.getTime() + 3 * 3600_000);
    expect(inbox.complete(claim)).toBe(true);
    expect(inbox.claimNext()).toBeNull();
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

    expect(inbox.complete(first)).toBe(true);
    expect(inbox.complete(first)).toBe(false); // idempotent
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
    inboxA.complete(inboxA.claimNext()!); // 7 done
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

  it('dead-letters an event after maxAttempts claims instead of replaying it forever', () => {
    let now = new Date('2026-01-05T10:00:00Z');
    const inbox = new Inbox(open(), () => now, 2);
    inbox.recordNewAssignment(workItem(1));
    expect(inbox.claimNext(1000)?.attempts).toBe(1);
    now = new Date(now.getTime() + 1000);
    expect(inbox.claimNext(1000)?.attempts).toBe(2);
    now = new Date(now.getTime() + 1000);
    expect(inbox.claimNext(1000)).toBeNull(); // third claim would exceed the cap
    expect(inbox.deadLetters().map((e) => e.sourceId)).toEqual(['1']);
    expect(inbox.pendingCount()).toBe(0);
    expect(inbox.releaseClaims()).toBe(0);
  });

  it('does not dead-letter an event whose last claim is still leased', () => {
    const now = new Date('2026-01-05T10:00:00Z');
    const inbox = new Inbox(open(), () => now, 1);
    inbox.recordNewAssignment(workItem(1));
    const claim = inbox.claimNext(60_000)!;
    expect(inbox.claimNext(60_000)).toBeNull();
    expect(inbox.deadLetters()).toEqual([]);
    expect(inbox.complete(claim)).toBe(true); // the worker still holding it can finish
  });

  it('refuses complete and fail from a claim that expired and was re-claimed', () => {
    let now = new Date('2026-01-05T10:00:00Z');
    const inbox = new Inbox(open(), () => now);
    inbox.recordNewAssignment(workItem(1));
    const stale = inbox.claimNext(1000)!;
    now = new Date(now.getTime() + 5000);
    const fresh = inbox.claimNext(1000)!;
    expect(fresh.id).toBe(stale.id);
    expect(inbox.complete(stale)).toBe(false);
    expect(inbox.fail(stale, 'late')).toBe(false);
    expect(inbox.complete(fresh)).toBe(true);
  });

  it('fail keeps the event leased for the retry delay and records the error', () => {
    let now = new Date('2026-01-05T10:00:00Z');
    const inbox = new Inbox(open(), () => now);
    inbox.recordNewAssignment(workItem(1));
    const claim = inbox.claimNext(60_000)!;
    expect(inbox.fail(claim, 'boom', 10_000)).toBe(true);
    now = new Date(now.getTime() + 5_000);
    expect(inbox.claimNext()).toBeNull();
    now = new Date(now.getTime() + 5_000);
    const again = inbox.claimNext()!;
    expect(again.lastError).toBe('boom');
    expect(again.attempts).toBe(2);
  });

  it('postpone gives the attempt back, holds the event for the delay, and is claim-checked', () => {
    let now = new Date('2026-01-05T10:00:00Z');
    const inbox = new Inbox(open(), () => now, 1);
    inbox.recordNewAssignment(workItem(1));
    const claim = inbox.claimNext(60_000)!;
    expect(inbox.postpone(claim, 'fetch failed', 10_000)).toBe(true);
    expect(inbox.claimNext()).toBeNull();
    now = new Date(now.getTime() + 10_000);
    // With maxAttempts 1 a fail() would have dead-lettered it here; postpone did not spend the attempt.
    const again = inbox.claimNext(1000)!;
    expect(again).toMatchObject({ attempts: 1, lastError: 'fetch failed' });
    expect(inbox.deadLetterCount()).toBe(0);
    now = new Date(now.getTime() + 5000);
    inbox.claimNext(1000); // expired: dead-lettered now
    expect(inbox.postpone(again, 'late', 1000)).toBe(false);
    expect(inbox.deadLetterCount()).toBe(1);
  });

  it('releaseClaims after a postpone frees the event at startup, with the attempt still given back', () => {
    const now = new Date('2026-01-05T10:00:00Z');
    const inbox = new Inbox(open(), () => now, 1);
    inbox.recordNewAssignment(workItem(1));
    expect(inbox.postpone(inbox.claimNext()!, 'fetch failed', 3_600_000)).toBe(true);
    expect(inbox.claimNext()).toBeNull();
    expect(inbox.releaseClaims()).toBe(1);
    // Claimable at once, and with maxAttempts 1 not dead-lettered: the postponed attempt was never spent.
    expect(inbox.claimNext()).toMatchObject({ attempts: 1, lastError: 'fetch failed' });
    expect(inbox.deadLetterCount()).toBe(0);
  });

  it('claimNext with onlyKinds skips older events of other kinds and leaves them untouched', () => {
    const inbox = new Inbox(open(), () => new Date('2026-01-05T10:00:00Z'));
    inbox.recordNewAssignment(workItem(1));
    inbox.recordGateReply('<m1@x>', { a: 1 });
    inbox.recordRetry('7:n1', 'gate-reply', { a: 2 });
    expect(inbox.claimNext(undefined, { onlyKinds: ['gate-reply'] })).toMatchObject({ kind: 'gate-reply', source: 'mailbox' });
    expect(inbox.claimNext(undefined, { onlyKinds: ['gate-reply'] })).toMatchObject({ kind: 'gate-reply', source: 'retry' });
    expect(inbox.claimNext(undefined, { onlyKinds: ['gate-reply'] })).toBeNull();
    expect(inbox.claimNext(undefined, { onlyKinds: [] })).toBeNull();
    expect(inbox.list()[0]).toMatchObject({ kind: 'new-assignment', attempts: 0, claimedAt: null });
    expect(inbox.claimNext()).toMatchObject({ kind: 'new-assignment' });
  });

  it('dedupes gate replies by message id', () => {
    const inbox = new Inbox(open());
    expect(inbox.recordGateReply('<m1@x>', { a: 1 })).toBe(true);
    expect(inbox.recordGateReply('<m1@x>', { a: 2 })).toBe(false);
    expect(inbox.list().map((e) => [e.source, e.kind, e.payload])).toEqual([['mailbox', 'gate-reply', { a: 1 }]]);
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
