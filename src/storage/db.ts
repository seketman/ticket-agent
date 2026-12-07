import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Ordered schema migrations, tracked with `PRAGMA user_version`.
 * Append new entries; never edit an applied one.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE inbox (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    source        TEXT    NOT NULL,              -- e.g. 'work-items', 'mailbox', 'timer'
    source_id     TEXT    NOT NULL,              -- dedupe key within the source
    kind          TEXT    NOT NULL,              -- e.g. 'new-assignment'
    payload       TEXT    NOT NULL,              -- JSON
    received_at   TEXT    NOT NULL,              -- ISO 8601 UTC
    claimed_at    TEXT,                          -- last time a worker took the event
    lease_until   TEXT,                          -- claim expires then; the event is handed out again
    attempts      INTEGER NOT NULL DEFAULT 0,    -- times the event was claimed
    processed_at  TEXT,                          -- set by complete(); the event is never handed out again
    UNIQUE (source, source_id)
  );
  CREATE INDEX inbox_pending ON inbox (processed_at, id);

  CREATE TABLE tickets (
    id              TEXT PRIMARY KEY,            -- work item id
    title           TEXT NOT NULL,
    state           TEXT NOT NULL,               -- ticket state machine state
    previous_state  TEXT,                        -- for BLOCKED -> RETRY
    failed_step     TEXT,
    session_id      TEXT,                        -- claude -p session to resume
    review_rounds   INTEGER NOT NULL DEFAULT 0,
    fix_cycles      INTEGER NOT NULL DEFAULT 0,
    owner_changes   INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );

  CREATE TABLE runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id    TEXT NOT NULL REFERENCES tickets (id),
    phase        TEXT NOT NULL,
    session_id   TEXT,
    started_at   TEXT NOT NULL,
    finished_at  TEXT,
    exit_code    INTEGER,
    turns        INTEGER,
    cost_usd     REAL,
    result       TEXT                            -- JSON
  );

  CREATE TABLE approvals (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id         TEXT NOT NULL REFERENCES tickets (id),
    gate              TEXT NOT NULL,             -- 'estimate' | 'merge' | 'block'
    nonce             TEXT NOT NULL UNIQUE,
    gate_message_id   TEXT,                      -- internetMessageId of the gate email
    conversation_id   TEXT,
    sent_at           TEXT NOT NULL,
    consumed_at       TEXT,                      -- each nonce is consumed once
    reply             TEXT                       -- JSON
  );

  CREATE TABLE time_slots (
    ticket_id       TEXT PRIMARY KEY REFERENCES tickets (id),
    start           TEXT NOT NULL,               -- ISO 8601 UTC
    finish          TEXT NOT NULL,
    hours           REAL NOT NULL,               -- raw hours
    status          TEXT NOT NULL CHECK (status IN ('proposed', 'reserved', 'logged')),
    pinned          INTEGER NOT NULL DEFAULT 0,
    written_start   TEXT,
    written_finish  TEXT
  );
  `,
];

export function openDatabase(file: string): DatabaseSync {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    // busy_timeout first: switching to WAL needs a lock another process may briefly hold.
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/**
 * Applies pending migrations one transaction at a time. The version is read
 * inside each transaction, so two processes opening the same file can't both
 * apply the same step. A database newer than this build is refused.
 */
function migrate(db: DatabaseSync): void {
  for (;;) {
    const applied = transaction(db, () => {
      const { user_version: v } = db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (v > MIGRATIONS.length) {
        throw new Error(
          `The state database is at schema version ${v}, newer than this build supports (${MIGRATIONS.length}). Upgrade ticket-agent; do not downgrade over existing data.`,
        );
      }
      if (v === MIGRATIONS.length) return false;
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      return true;
    });
    if (!applied) return;
  }
}

/** Highest schema version this build knows. */
export const SCHEMA_VERSION = MIGRATIONS.length;

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
