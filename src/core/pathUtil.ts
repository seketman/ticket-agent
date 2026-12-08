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
