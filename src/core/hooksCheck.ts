import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../logging/logger.js';

/** The hooks directory `npm run hooks:install` points core.hooksPath at. */
export const HOOKS_PATH = '.githooks';

function git(args: string[], cwd: string): string | undefined {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Warns (`hooks.not-installed`) when `packageDir` is the top level of a git
 * checkout whose local core.hooksPath is not `.githooks`: the forbidden-terms
 * hooks would not run on commit or push. Anything else (no git, an installed
 * package, a nested directory) is silent. Never throws: this is advice, not a
 * startup check.
 */
export function warnIfHooksMissing(packageDir: string, logger: Pick<Logger, 'warn'>): void {
  try {
    const top = git(['rev-parse', '--show-toplevel'], packageDir);
    if (!top || realpathSync(top) !== realpathSync(packageDir)) return;
    const hooksPath = git(['config', '--local', '--get', 'core.hooksPath'], packageDir);
    if (hooksPath && path.resolve(packageDir, hooksPath) === path.resolve(packageDir, HOOKS_PATH)) return;
    logger.warn('hooks.not-installed', {
      coreHooksPath: hooksPath ?? null,
      hint: 'The forbidden-terms git hooks are not active in this checkout. Run "npm run hooks:install".',
    });
  } catch {
    // Advice only; never fail startup over it.
  }
}
