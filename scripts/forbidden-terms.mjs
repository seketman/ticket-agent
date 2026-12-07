#!/usr/bin/env node
// Rejects commits and pushes that would publish any term from `forbiddenTerms`
// in config.local.json. Terms match case-insensitively, ignoring separators
// ("acme-secret" also catches "Acme Secret", "acme_secret", "AcmeSecret").
//
// Fails closed: if config.local.json is missing, unreadable, or its list is
// empty or still holds placeholders, the commit or push is rejected. Without
// the real list the hook cannot tell a clean commit from a leaking one. Binary
// files that can't be scanned are rejected too, unless a glob in
// `forbiddenTermsBinaryAllow` covers them.
//
// Plain JavaScript (no build step) so the hooks run straight from a clone,
// in Git for Windows' bash or any POSIX shell.
//
// Usage:
//   node scripts/forbidden-terms.mjs                          # check the index (pre-commit)
//   node scripts/forbidden-terms.mjs --message <file>         # check a commit message and identity (commit-msg)
//   node scripts/forbidden-terms.mjs --pre-push <remote> <url> # check what a push publishes; updates on stdin

import { main } from './lib/forbidden-terms.mjs';

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`forbidden-terms: rejected, the check itself failed: ${err.message}\n`);
  process.exitCode = 1;
}
