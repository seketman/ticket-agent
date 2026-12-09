/**
 * Every child process tree the agent starts (model runs, git, test commands,
 * the app's processes) is tracked here while it runs, so shutdown can stop
 * whatever is still alive (issue #1). Entries are added at spawn and removed
 * when the root process exits: on Windows a pid may be reused once its
 * process exited, so a released pid is never killed from here.
 */

/** How a tree is stopped. Windows: `taskkill /PID <pid> /T /F` (argv, no shell); POSIX: the process group. */
export interface TreeKiller {
  /** Kills the tree; settles when the kill command finished (never rejects). */
  kill(pid: number): Promise<void>;
  /** The same, synchronously: for the process 'exit' handler, where nothing async runs. */
  killSync(pid: number): void;
}

export interface TrackedChild {
  pid: number;
  /** What started it, for the log (e.g. "cmd.exe", "app:api"). Never a command line: it may hold secrets. */
  label: string;
}

export interface ChildrenStopReport {
  /** Trees that were running when the stop began. */
  count: number;
  /** Those whose root exited within the bound. */
  stopped: number;
  /** Those still running when the bound passed (pid and label). */
  stillRunning: TrackedChild[];
}

/** Default bound for stopAll: the kills, then the wait for the roots to exit. */
export const CHILDREN_STOP_BOUND_MS = 5_000;

interface Entry extends TrackedChild {
  exited: Promise<void>;
  markExited: () => void;
}

export class ChildRegistry {
  private readonly entries = new Map<number, Entry>();

  constructor(private readonly killer: TreeKiller) {}

  /**
   * Tracks a just-spawned root. Call the returned function when the root
   * exited (or failed to spawn); calling it again does nothing.
   */
  track(pid: number, label: string): () => void {
    let markExited!: () => void;
    const exited = new Promise<void>((resolve) => (markExited = resolve));
    const entry: Entry = { pid, label, exited, markExited };
    this.entries.set(pid, entry);
    return () => {
      entry.markExited();
      // A later spawn may have been given the same pid: only remove this entry.
      if (this.entries.get(pid) === entry) this.entries.delete(pid);
    };
  }

  get size(): number {
    return this.entries.size;
  }

  list(): TrackedChild[] {
    return [...this.entries.values()].map(({ pid, label }) => ({ pid, label }));
  }

  /**
   * Kills every tracked tree at once and waits, at most `boundMs` in all, for
   * their roots to exit. Never rejects.
   */
  async stopAll(boundMs: number = CHILDREN_STOP_BOUND_MS): Promise<ChildrenStopReport> {
    const running = [...this.entries.values()];
    if (!running.length) return { count: 0, stopped: 0, stillRunning: [] };
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'bound'>((resolve) => {
      timer = setTimeout(() => resolve('bound'), boundMs);
    });
    const done = new Set<Entry>();
    try {
      await Promise.race([
        bound,
        Promise.all(
          running.map(async (e) => {
            await this.killer.kill(e.pid).catch(() => {});
            await e.exited;
            done.add(e);
          }),
        ),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const stillRunning = running.filter((e) => !done.has(e)).map(({ pid, label }) => ({ pid, label }));
    return { count: running.length, stopped: running.length - stillRunning.length, stillRunning };
  }

  /** Kills every tracked tree synchronously (process 'exit'). Returns how many kills were attempted. Never throws. */
  killAllSync(): number {
    const running = [...this.entries.values()];
    for (const e of running) {
      try {
        this.killer.killSync(e.pid);
      } catch {
        // Exiting anyway: nothing more can be done.
      }
    }
    return running.length;
  }
}
