import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Strong references to held lock handles. A DatabaseSync that becomes
 * unreachable is closed by the garbage collector, which would drop the lock
 * while the process still runs; this set prevents that even if the caller
 * loses the release function.
 */
const held = new Set<DatabaseSync>();

export class LockHeldError extends Error {
  constructor(file: string, holder: string | undefined) {
    super(`Another orchestrator is already running for this owner${holder ? ` (${holder})` : ''}; lock ${file}.`);
    this.name = 'LockHeldError';
  }
}

/**
 * One orchestrator per owner.
 *
 * The lock is an OS file lock that SQLite takes on `file` (an otherwise empty
 * database) with `BEGIN EXCLUSIVE`, held for the life of the process. The
 * operating system drops it when the process exits for any reason, crash and
 * kill included, on Windows (LockFileEx) and POSIX (fcntl) alike. There is no
 * PID to go stale or be reused and no file to delete, so a restart after a
 * crash never finds a lock it has to judge. The lock file itself stays on disk.
 *
 * A `<file>.info` sidecar records who holds the lock, for the error message
 * only; it never decides anything.
 *
 * Returns the release function. Throws LockHeldError when another process
 * (or another call in this process) holds the lock.
 */
export function acquireLock(file: string): () => void {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    // Rollback journal, so EXCLUSIVE blocks readers too; fail at once instead of waiting.
    db.exec('PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE;');
    // Make the file a real one-page database before locking it.
    db.exec('CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY)');
    db.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    db.close();
    if (/locked|busy/i.test((err as Error).message)) throw new LockHeldError(file, readHolder(file));
    throw err;
  }
  held.add(db);
  const info = `${file}.info`;
  try {
    writeFileSync(info, `pid ${process.pid}, since ${new Date().toISOString()}\n`);
  } catch {
    // Diagnostics only. A sidecar left by an earlier holder would name a dead PID: drop it.
    try {
      rmSync(info, { force: true });
    } catch {
      // Nothing more to do; the message just won't name the holder.
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // Removed while the lock is still held, so it can never delete the
    // sidecar of the next holder. Diagnostics only: a sidecar busy on Windows
    // (antivirus, indexer) must never keep the lock held.
    try {
      rmSync(info, { force: true });
    } catch {
      // A leftover sidecar only affects the next "already running" message.
    }
    try {
      db.exec('ROLLBACK');
    } finally {
      db.close();
      held.delete(db);
    }
  };
}

function readHolder(file: string): string | undefined {
  try {
    return readFileSync(`${file}.info`, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}
