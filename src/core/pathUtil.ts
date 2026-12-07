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
