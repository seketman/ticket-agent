#!/usr/bin/env node
// Points this repository (local config only) at the versioned hooks in .githooks/.
// Runs from the npm "prepare" script with --if-git, so a plain `npm install`
// installs the hooks. With --if-git, anything other than a git checkout of
// this package is skipped with a note instead of failing the install, and a
// core.hooksPath already set to something else is left alone. Run without
// --if-git (`npm run hooks:install`) to replace such a value.
import path from 'node:path';
import { installHooks } from './lib/install-hooks.mjs';

const optional = process.argv.includes('--if-git');
const result = installHooks(path.resolve(import.meta.dirname, '..'), { replace: !optional });
if (result.installed) {
  if (result.replaced !== undefined) console.log(`Replaced core.hooksPath "${result.replaced}" (was set in this repository).`);
  console.log('Hooks installed: core.hooksPath = .githooks (this repository only).');
} else if (optional) {
  console.log(`Hooks not installed: ${result.reason}.`);
} else {
  console.error(`Hooks not installed: ${result.reason}.`);
  process.exitCode = 1;
}
