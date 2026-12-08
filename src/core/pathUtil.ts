import path from 'node:path';

/**
 * True when `child` is `parent` or lies under it. Both are resolved with `p`,
 * so a caller checking paths of another platform passes `path.win32` or
 * `path.posix`; case is compared as given (normalize first on Windows).
 */
export function isInside(child: string, parent: string, p: path.PlatformPath = path): boolean {
  const rel = p.relative(p.resolve(parent), p.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

/** A ticket id made safe as a file or directory name (logs, worktrees, artifacts). */
export function safeId(id: string): string {
  return id.replace(/[^0-9A-Za-z_-]/g, '_');
}

/**
 * A directory entry whose last segment may hold `*` (`app.smoke.screenshotDirs`):
 * `parent` is everything before the last segment, `name` the pattern. Null for
 * a plain entry (no `*`). Trailing separators are ignored. `p` splits it.
 */
export function splitDirPattern(entry: string, p: path.PlatformPath = path): { parent: string; name: string } | null {
  if (!entry.includes('*')) return null;
  const trimmed = entry.replace(/[\\/]+$/, '');
  return { parent: p.dirname(trimmed), name: p.basename(trimmed) };
}

/**
 * Why an entry is not supported, or null when it is fine. Platform-agnostic.
 * Windows device-namespace paths (`\\?\`, `\\.\`) are refused for every entry:
 * the copy compares them as written and would never match, and the startup
 * overlap check cannot map forms such as `\\?\Volume{...}` back to a drive.
 */
export function dirPatternProblem(entry: string): string | null {
  if (/^[\\/]{2}[?.][\\/]/.test(entry)) return 'Windows device paths ("\\\\?\\", "\\\\.\\") are not supported; write the plain path, e.g. C:\\Users\\...';
  if (!entry.includes('*')) return null;
  if (entry.includes('?')) return 'only "*" is supported as a wildcard ("?" is not)';
  if (entry.includes('**')) return '"**" is not supported: "*" matches within the last path segment only';
  const trimmed = entry.replace(/[\\/]+$/, '');
  // Both separators, on every platform: Windows splits on "\" too, so "/tmp/a\*" would otherwise
  // pass here and become a bare "*" there.
  const segments = trimmed.split(/[\\/]/);
  if (segments.slice(0, -1).some((s) => s.includes('*'))) return 'a "*" is allowed only in the last path segment';
  if (segments.at(-1)!.startsWith('*')) return 'the last segment must start with a literal prefix, e.g. claude-chrome-screenshots-*';
  return null;
}

/** The last-segment pattern as a RegExp: `*` any run of characters within the segment, the rest literal. */
export function segmentMatcher(name: string, caseInsensitive: boolean): RegExp {
  const re = name
    .split('*')
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^\\\\/]*');
  return new RegExp(`^${re}$`, caseInsensitive ? 'i' : '');
}
