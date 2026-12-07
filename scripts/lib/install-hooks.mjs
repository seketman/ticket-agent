// Points a repository (local config only) at the versioned hooks in .githooks/.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

const HOOKS_PATH = '.githooks';

/**
 * Installs the hooks for the package in `packageDir`, but only when that
 * directory is the top level of a git work tree. Anything else (no git on
 * PATH, a tarball or registry install, the package nested inside another
 * repository) is a skip, never an error, so `npm install` can't fail on it.
 *
 * A local core.hooksPath already pointing somewhere else (e.g. another hook
 * manager) is left alone unless `replace` is true; then the result names the
 * value it replaced.
 * @param {string} packageDir
 * @param {{ replace?: boolean }} [options]
 * @returns {{ installed: true, replaced?: string } | { installed: false, reason: string }}
 */
export function installHooks(packageDir, { replace = false } = {}) {
  let top;
  try {
    top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: packageDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return { installed: false, reason: 'not inside a git work tree (or git is not on PATH)' };
  }
  if (realpathSync(top) !== realpathSync(packageDir)) {
    return { installed: false, reason: `the package is not the top level of its git repository (${top})` };
  }
  const hooksDir = path.join(packageDir, '.githooks');
  if (!existsSync(hooksDir)) return { installed: false, reason: 'no .githooks directory' };

  const existing = currentHooksPath(packageDir);
  const foreign = existing !== undefined && path.resolve(packageDir, existing) !== path.resolve(hooksDir);
  if (foreign && !replace) {
    return {
      installed: false,
      reason: `core.hooksPath is already set to "${existing}" in this repository; left unchanged. Run "npm run hooks:install" to replace it with ${HOOKS_PATH}`,
    };
  }

  execFileSync('git', ['config', '--local', 'core.hooksPath', HOOKS_PATH], { cwd: packageDir, stdio: 'ignore' });
  // Git for Windows ignores the executable bit; on macOS/Linux make sure it is set.
  if (process.platform !== 'win32') {
    for (const f of readdirSync(hooksDir)) chmodSync(path.join(hooksDir, f), 0o755);
  }
  return foreign ? { installed: true, replaced: existing } : { installed: true };
}

/** The local core.hooksPath, or undefined when unset. */
function currentHooksPath(dir) {
  try {
    const value = execFileSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return value || undefined;
  } catch {
    return undefined; // exit 1: not set
  }
}
