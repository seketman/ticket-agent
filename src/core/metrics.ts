import type { ParsedReply } from './replies.js';

/**
 * Per-ticket metrics (design: Ticket metrics and estimate calibration):
 * lines of code from `git diff --numstat`, split into prod and test by
 * globs, and phase durations derived from the runs and gates the state
 * database already records. Pure functions; the workflow gathers the inputs
 * and stores the result.
 */

/** Default `stack.testPathPatterns`: common test-file conventions across stacks. */
export const DEFAULT_TEST_PATH_PATTERNS = [
  '*.test.*',
  '*.spec.*',
  '*_test.*',
  'test_*.py',
  '*Tests.cs',
  '*Test.cs',
  '**/test/**',
  '**/tests/**',
  '**/Test/**',
  '**/Tests/**',
  '**/__tests__/**',
  '**/spec/**',
  '**/*.Tests/**',
] as const;

/** Default `stack.locExcludePatterns`: lock files, which change many lines nobody wrote. */
export const DEFAULT_LOC_EXCLUDE_PATTERNS = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'packages.lock.json'] as const;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Minimal glob, the same dialect as the forbidden-terms hooks: `**` any path
 * (`**` followed by "/" also matches no directory at all), `*` any run within
 * one segment, `?` one character. Case-sensitive (so `*Test.cs` does not
 * take `Contest.cs`); capitalized folders get their own patterns. No negation.
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += escapeRegExp(c);
  }
  return new RegExp(`^${re}$`);
}

/** True when `file` (a repo-relative path with "/") matches a pattern; a pattern without "/" matches the file name anywhere. */
export function matchesAny(file: string, patterns: readonly string[]): boolean {
  const name = file.slice(file.lastIndexOf('/') + 1);
  return patterns.some((p) => {
    const re = globToRegExp(p);
    return re.test(file) || (!p.includes('/') && re.test(name));
  });
}

/** Lines of code a ticket changed, split into prod and test. */
export interface LocStats {
  prodAdded: number;
  prodDeleted: number;
  testAdded: number;
  testDeleted: number;
  /** Every changed file, binary ones included. */
  filesChanged: number;
}

/** True when `file` is a test file by `patterns` (`stack.testPathPatterns`). */
export const isTestPath = (file: string, patterns: readonly string[]): boolean => matchesAny(file, patterns);

/**
 * Parses `git diff --numstat -z --no-renames`: one `added\tdeleted\tpath\0`
 * record per file. A binary file ("-" for both counts) counts as a changed
 * file but adds no lines. A file matching `excludePatterns` (lock files)
 * counts neither in the lines nor in the files.
 */
export function parseNumstat(out: string, testPatterns: readonly string[], excludePatterns: readonly string[] = []): LocStats {
  const loc: LocStats = { prodAdded: 0, prodDeleted: 0, testAdded: 0, testDeleted: 0, filesChanged: 0 };
  for (const record of out.split('\0')) {
    const line = record.replace(/^\r?\n/, '');
    if (!line) continue;
    const [added, deleted, ...rest] = line.split('\t');
    const file = rest.join('\t');
    if (added === undefined || deleted === undefined || !file) continue;
    if (matchesAny(file, excludePatterns)) continue;
    loc.filesChanged++;
    const a = Number(added);
    const d = Number(deleted);
    if (!Number.isInteger(a) || !Number.isInteger(d)) continue; // binary
    if (isTestPath(file, testPatterns)) {
      loc.testAdded += a;
      loc.testDeleted += d;
    } else {
      loc.prodAdded += a;
      loc.prodDeleted += d;
    }
  }
  return loc;
}

/** One recorded model run (the `runs` table). */
export interface RunSpan {
  phase: string;
  startedAt: string;
  finishedAt: string | null;
}

/** One gate (the `approvals` table): opened at `sentAt`, answered at `consumedAt` with a reply of `replyKind`. */
export interface GateSpan {
  sentAt: string;
  consumedAt: string | null;
  replyKind: string | null;
}

/** Every valid reply the owner can give (replies.ts), so this list cannot drift from it. */
type OwnerReplyKind = Exclude<ParsedReply['kind'], 'invalid'>;
const OWNER_REPLY_KIND_LIST = ['approve', 'reject', 'answers', 'retry', 'changes'] as const satisfies readonly OwnerReplyKind[];
// Compile-time check: a reply kind added to ParsedReply and missing here fails the build.
const OWNER_REPLY_KINDS_COMPLETE: Exclude<OwnerReplyKind, (typeof OWNER_REPLY_KIND_LIST)[number]> extends never ? true : never = true;
void OWNER_REPLY_KINDS_COMPLETE;

/** Reply kinds that mean the owner answered (as opposed to a gate closed by the agent: superseded, reassigned). */
export const OWNER_REPLY_KINDS: ReadonlySet<string> = new Set<string>(OWNER_REPLY_KIND_LIST);

/** Phase durations in ms; null where the database recorded nothing to derive it from. */
export interface Timings {
  /** Start of the first analyze run, ISO 8601. */
  startedAt: string | null;
  /** First analyze run start → completion, owner gate waits included. */
  elapsedMs: number | null;
  /** Sum of the analyze runs. */
  analyzeMs: number | null;
  /** Owner's gate waits (gate opened → owner reply), every gate kind; overlapping waits count once, model runs inside them do not count. */
  gateWaitMs: number | null;
  /** Implement loop as model run time: sum of the finished implement, review and fix runs. */
  implementLoopMs: number | null;
  /**
   * The same loop as a window: first implement run start → last smoke run
   * start, minus the earlier smoke runs and the owner waits inside it. Beyond
   * the runs it covers the test commands, the app setup before each smoke run
   * and any time lost to the environment.
   */
  implementWindowMs: number | null;
  /** Sum of the smoke runs. */
  smokeMs: number | null;
}

const at = (iso: string | null): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** Merges intervals into disjoint ones, sorted by start. */
function union(intervals: Array<{ from: number; to: number }>): Array<{ from: number; to: number }> {
  const merged: Array<{ from: number; to: number }> = [];
  for (const w of [...intervals].sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && w.from <= last.to) last.to = Math.max(last.to, w.to);
    else merged.push({ ...w });
  }
  return merged;
}

/** `a` minus `b`, both disjoint and sorted by start; the pieces of `a` that no interval of `b` covers. */
function subtract(a: ReadonlyArray<{ from: number; to: number }>, b: ReadonlyArray<{ from: number; to: number }>): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  for (const w of a) {
    let from = w.from;
    for (const r of b) {
      if (r.to <= from || r.from >= w.to) continue;
      if (r.from > from) out.push({ from, to: r.from });
      from = Math.max(from, r.to);
      if (from >= w.to) break;
    }
    if (from < w.to) out.push({ from, to: w.to });
  }
  return out;
}

/** Derives the phase durations of a ticket completed at `completedAt`. Pure. */
export function computeTimings(runs: readonly RunSpan[], gates: readonly GateSpan[], completedAt: string): Timings {
  const end = at(completedAt);
  const spans = runs
    .map((r) => ({ phase: r.phase, start: at(r.startedAt), finish: at(r.finishedAt) }))
    .filter((r): r is { phase: string; start: number; finish: number | null } => r.start !== null)
    .sort((a, b) => a.start - b.start);
  const ofPhase = (phase: string) => spans.filter((r) => r.phase === phase);
  const sumPhases = (phases: readonly string[]): number | null => {
    const done = spans.filter((r) => phases.includes(r.phase) && r.finish !== null && r.finish >= r.start);
    return done.length ? done.reduce((s, r) => s + (r.finish! - r.start), 0) : null;
  };
  const sumFinished = (phase: string) => sumPhases([phase]);

  const analyze = ofPhase('analyze');
  const started = analyze[0]?.start ?? null;
  const elapsedMs = started !== null && end !== null && end >= started ? end - started : null;

  // Merged into a union: a block gate opened while the estimate gate is still open is one wait, not two.
  // A wait that straddles the completion is cut there.
  const gateIntervals = union(
    gates
      .filter((g) => g.replyKind !== null && OWNER_REPLY_KINDS.has(g.replyKind))
      .map((g) => {
        const to = at(g.consumedAt);
        return { from: at(g.sentAt), to: to !== null && end !== null ? Math.min(to, end) : to };
      })
      .filter((w): w is { from: number; to: number } => w.from !== null && w.to !== null && w.to >= w.from),
  );
  // Time while a model run was going is not owner wait: an answered estimate gate is consumed only
  // after the re-analysis run its answers started.
  const runIntervals = union(spans.filter((r) => r.finish !== null && r.finish >= r.start).map((r) => ({ from: r.start, to: r.finish! })));
  const waits = subtract(gateIntervals, runIntervals);
  const gateWaitMs = waits.length ? waits.reduce((s, w) => s + (w.to - w.from), 0) : null;

  const firstImplement = ofPhase('implement')[0]?.start ?? null;
  const smokes = ofPhase('smoke');
  const lastSmoke = smokes.at(-1)?.start ?? null;
  let implementWindowMs: number | null = null;
  if (firstImplement !== null && lastSmoke !== null && lastSmoke >= firstImplement) {
    const overlap = (from: number, to: number) => Math.max(0, Math.min(to, lastSmoke) - Math.max(from, firstImplement));
    const earlierSmokes = smokes
      .slice(0, -1)
      .filter((r) => r.finish !== null)
      .reduce((s, r) => s + overlap(r.start, r.finish!), 0);
    const ownerWaits = waits.reduce((s, w) => s + overlap(w.from, w.to), 0);
    implementWindowMs = Math.max(0, lastSmoke - firstImplement - earlierSmokes - ownerWaits);
  }

  return {
    startedAt: started !== null ? new Date(started).toISOString() : null,
    elapsedMs,
    analyzeMs: sumFinished('analyze'),
    gateWaitMs,
    implementLoopMs: sumPhases(['implement', 'review', 'fix']),
    implementWindowMs,
    smokeMs: sumFinished('smoke'),
  };
}

/** What `ticket_metrics` keeps per ticket. */
export interface TicketMetrics extends Timings {
  ticketId: string;
  /** The title at completion, as `snapshotTitle` left it (untrusted text, bounded). */
  title: string;
  /** The approved estimate. */
  estimateHours: number | null;
  /** When the ticket was completed: the merge (M3 recorded SMOKE_PASSED). */
  completedAt: string;
  /** Null when the diff could not be read. */
  loc: LocStats | null;
}

/** A completed ticket as the analyze prompt shows it, for calibration. */
export interface CalibrationEntry {
  id: string;
  title: string;
  estimateHours: number | null;
  actualElapsedHours: number | null;
  /** The owner's gate waits, included in actualElapsedHours. */
  ownerWaitHours: number | null;
  /** Sum of the implement, review and fix runs. */
  implementationLoopHours: number | null;
  /** First implement start → last smoke start, minus earlier smoke runs and owner waits. */
  implementationWindowHours: number | null;
  locProd: { added: number; deleted: number } | null;
  locTest: { added: number; deleted: number } | null;
}

/** Milliseconds as hours, to two decimals. */
export const toHours = (ms: number | null): number | null => (ms === null ? null : Math.round(ms / 36_000) / 100);

/** Longest title kept in the metrics. */
export const TITLE_SNAPSHOT_CHARS = 120;

/** A ticket title as the metrics keep it: control, bidi and zero-width characters (newlines included) become spaces, cut to 120 chars. */
export function snapshotTitle(title: string): string {
  return title.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ').trim().slice(0, TITLE_SNAPSHOT_CHARS);
}

export function calibrationEntry(m: TicketMetrics): CalibrationEntry {
  return {
    id: m.ticketId,
    title: m.title,
    estimateHours: m.estimateHours,
    actualElapsedHours: toHours(m.elapsedMs),
    ownerWaitHours: toHours(m.gateWaitMs),
    implementationLoopHours: toHours(m.implementLoopMs),
    implementationWindowHours: toHours(m.implementWindowMs),
    locProd: m.loc ? { added: m.loc.prodAdded, deleted: m.loc.prodDeleted } : null,
    locTest: m.loc ? { added: m.loc.testAdded, deleted: m.loc.testDeleted } : null,
  };
}

/** One line for `status`: estimate vs actual, phases, and lines of code. */
export function formatMetrics(m: TicketMetrics): string {
  const h = (ms: number | null) => (ms === null ? '?' : `${toHours(ms)} h`);
  const est = m.estimateHours === null ? '?' : `${m.estimateHours} h`;
  const loc = m.loc
    ? `LOC prod +${m.loc.prodAdded}/-${m.loc.prodDeleted}, test +${m.loc.testAdded}/-${m.loc.testDeleted}, ${m.loc.filesChanged} file(s)`
    : 'LOC unknown';
  return `metrics: estimate ${est}, elapsed ${h(m.elapsedMs)} (analyze ${h(m.analyzeMs)}, owner wait ${h(m.gateWaitMs)}, implement loop ${h(m.implementLoopMs)} (window ${h(m.implementWindowMs)}), acceptance test ${h(m.smokeMs)}); ${loc}`;
}
