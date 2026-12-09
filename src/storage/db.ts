import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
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
  // M1: inbox dead-letter state, sandbox write log, latest analysis per ticket.
  `
  ALTER TABLE inbox ADD COLUMN dead_at TEXT;        -- set when attempts reached the cap; never handed out again
  ALTER TABLE inbox ADD COLUMN last_error TEXT;     -- message of the last failed attempt

  ALTER TABLE tickets ADD COLUMN analysis TEXT;     -- JSON: the latest analyze result
  ALTER TABLE tickets ADD COLUMN detail TEXT;       -- JSON: the work item as last read (title, description, ...)

  ALTER TABLE approvals ADD COLUMN subject TEXT;    -- subject of the gate email; a reply must still carry its token

  CREATE TABLE sandbox_writes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id    TEXT NOT NULL,
    operation    TEXT NOT NULL,                     -- setState | writeEstimate | writeFinishDate | logCompletedWork | addComment
    payload      TEXT NOT NULL,                     -- JSON: the values that would have been written
    recorded_at  TEXT NOT NULL
  );
  `,
  // M1: dead letters are always reported; RETRY re-enqueues the event that blocked a ticket.
  `
  ALTER TABLE inbox ADD COLUMN dead_handled_at TEXT;   -- set once a dead letter blocked its ticket and the owner was told
  ALTER TABLE tickets ADD COLUMN failed_event TEXT;    -- JSON {kind, payload}: the event that blocked the ticket, re-enqueued on RETRY
  `,
  // M2: the ticket's branch and worktree base, and the implement/review/fix bookkeeping.
  `
  ALTER TABLE tickets ADD COLUMN branch TEXT;          -- the ticket branch in the agent's clone
  ALTER TABLE tickets ADD COLUMN base_commit TEXT;     -- the base commit the branch was created from; reviews diff against it
  ALTER TABLE tickets ADD COLUMN work TEXT;            -- JSON: phase results kept for idempotent replays (see WorkState)
  `,
  // M2: the trusted state of the agent's clone (refs, checkout, local config), compared before every shell run.
  `
  CREATE TABLE clone_trust (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    snapshot   TEXT NOT NULL,                          -- JSON CloneTrust
    updated_at TEXT NOT NULL
  );
  `,
  // Per-ticket metrics, recorded at completion (the merge since M4; SMOKE_PASSED under M3); feed estimate calibration and `status`.
  `
  CREATE TABLE ticket_metrics (
    ticket_id       TEXT PRIMARY KEY REFERENCES tickets (id),
    title           TEXT NOT NULL,                     -- the title at completion: control characters removed, at most 120 chars
    estimate_hours  REAL,                              -- the approved estimate
    started_at      TEXT,                              -- start of the first analyze run
    completed_at    TEXT NOT NULL,                     -- when the ticket was completed (the merge; SMOKE_PASSED under M3)
    elapsed_ms      INTEGER,                           -- started_at -> completed_at, owner gate waits included
    analyze_ms      INTEGER,                           -- sum of analyze runs
    gate_wait_ms    INTEGER,                           -- owner gate waits (gate opened -> owner reply), overlaps counted once
    implement_loop_ms INTEGER,                         -- sum of implement, review and fix runs (model run time)
    implement_window_ms INTEGER,                       -- first implement run -> last smoke run, minus earlier smoke runs and owner waits
    smoke_ms        INTEGER,                           -- sum of smoke runs
    prod_added      INTEGER,                           -- git diff --numstat <base>...<branch>, split by stack.testPathPatterns; stack.locExcludePatterns left out
    prod_deleted    INTEGER,
    test_added      INTEGER,
    test_deleted    INTEGER,
    files_changed   INTEGER,                           -- binary files count here, not in the line counts
    recorded_at     TEXT NOT NULL
  );
  CREATE INDEX ticket_metrics_completed ON ticket_metrics (completed_at);
  `,
  // M4: the sandbox code host. Pushes, PRs, merges and issue edits are recorded here instead of being sent,
  // and the PR and issue state they would have produced is kept so the workflow's reads see it.
  `
  CREATE TABLE sandbox_code_host_writes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    operation    TEXT NOT NULL,                     -- pushBranch | openPullRequest | editPullRequest | mergePullRequest | closePullRequest | editIssueBody
    target       TEXT NOT NULL,                     -- e.g. "branch reqs/7_x", "pr #1", "issue org/repo#5"
    payload      TEXT NOT NULL,                     -- JSON: what would have been sent (bodies included)
    recorded_at  TEXT NOT NULL
  );
  CREATE TABLE sandbox_pull_requests (
    number       INTEGER PRIMARY KEY AUTOINCREMENT,
    head_branch  TEXT NOT NULL,
    base_branch  TEXT NOT NULL,
    head_sha     TEXT NOT NULL,
    title        TEXT NOT NULL,
    body         TEXT NOT NULL,
    state        TEXT NOT NULL CHECK (state IN ('open', 'merged', 'closed')),
    merge_sha    TEXT
  );
  CREATE TABLE sandbox_branches (
    branch       TEXT PRIMARY KEY,                  -- the last sha pushed to it
    sha          TEXT NOT NULL
  );
  CREATE TABLE sandbox_issues (
    repo         TEXT NOT NULL,
    number       INTEGER NOT NULL,
    body         TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (repo, number)
  );
  `,
  // `reset` (sandbox only): a ticket taken back to the start keeps its earlier runs for audit and cost, marked here;
  // the metrics skip them, so the next completion measures only the work after the reset.
  `
  ALTER TABLE runs ADD COLUMN reset_at TEXT;
  `,
  // Gate 1 numbers its open questions; the gate keeps them so a free-text answer ("1. ...") is re-analyzed against
  // the questions it answers, even on a replay after the analysis was cleared.
  `
  ALTER TABLE approvals ADD COLUMN questions TEXT;   -- JSON string[]: the open questions an estimate gate asked, in order
  `,
  // Issue #2: the tests one test command fails and passes on one base commit, so a ticket's run is judged by new failures.
  `
  CREATE TABLE test_baselines (
    base_commit  TEXT NOT NULL,
    command      TEXT NOT NULL,
    failed       TEXT NOT NULL,   -- JSON string[]
    passed       TEXT NOT NULL,   -- JSON string[]
    recorded_at  TEXT NOT NULL,
    PRIMARY KEY (base_commit, command)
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

/**
 * Opens the state database read-only, for views such as `status`: nothing is
 * migrated or written. Refuses a missing database and one whose schema is not
 * exactly this build's (older: start the agent once to migrate it; newer:
 * upgrade this build); with `allowOlder`, an older one is opened as it is.
 */
export function openDatabaseReadOnly(file: string, options: { allowOlder?: boolean } = {}): DatabaseSync {
  if (!existsSync(file)) throw new Error(`No state database at "${file}" yet: the agent has not run.`);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const v = schemaVersion(db);
    // `allowOlder`: a reader that copes with an older schema itself (the `reset` dry run).
    if (v > SCHEMA_VERSION || (v < SCHEMA_VERSION && !options.allowOlder)) {
      throw new Error(
        v < SCHEMA_VERSION
          ? `The state database is at schema version ${v}, older than this build (${SCHEMA_VERSION}). Start the agent once to migrate it, then retry.`
          : `The state database is at schema version ${v}, newer than this build supports (${SCHEMA_VERSION}). Upgrade ticket-agent.`,
      );
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** The schema version a database is at (`PRAGMA user_version`). */
export function schemaVersion(db: DatabaseSync): number {
  return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
}

/** True when `table` has `column` (a reader of an older schema checks before using a newer column). */
export function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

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
