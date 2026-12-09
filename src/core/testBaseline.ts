import type { DatabaseSync } from 'node:sqlite';

/** The tests one command fails and passes on a base commit. */
export interface BaselineIds {
  failed: readonly string[];
  passed: readonly string[];
}

/**
 * Issue #2: the base results of a test command, kept per (base commit,
 * command text), so the base run is paid once per base update, not once per
 * review round or ticket.
 */
export interface BaselineCache {
  get(baseCommit: string, command: string): BaselineIds | null;
  set(baseCommit: string, command: string, ids: BaselineIds): void;
}

const stringArray = (text: string): string[] | null => {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every((x) => typeof x === 'string') ? value : null;
  } catch {
    return null;
  }
};

/**
 * The cache in the state database (`test_baselines`). It is read before any
 * test command of a review runs (see runTestCommands), so a test of the
 * ticket under review cannot plant the baseline it is judged against in the
 * same run. Residual risk, until model runs execute as a separate OS user
 * (open item 28): test code runs as the agent's user and can write this
 * database (or any key that would sign it) for a later review round. An HMAC
 * was not added for that reason: its key would be readable by the same user.
 */
export class DbBaselineCache implements BaselineCache {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get(baseCommit: string, command: string): BaselineIds | null {
    const row = this.db.prepare('SELECT failed, passed FROM test_baselines WHERE base_commit = ? AND command = ?').get(baseCommit, command) as
      | { failed: string; passed: string }
      | undefined;
    if (!row) return null;
    const failed = stringArray(row.failed);
    const passed = stringArray(row.passed);
    return failed && passed ? { failed, passed } : null;
  }

  set(baseCommit: string, command: string, ids: BaselineIds): void {
    this.db
      .prepare(
        `INSERT INTO test_baselines (base_commit, command, failed, passed, recorded_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (base_commit, command) DO UPDATE SET failed = excluded.failed, passed = excluded.passed, recorded_at = excluded.recorded_at`,
      )
      .run(baseCommit, command, JSON.stringify([...ids.failed].sort()), JSON.stringify([...ids.passed].sort()), this.now().toISOString());
  }
}
