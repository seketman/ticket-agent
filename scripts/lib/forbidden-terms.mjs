// Library for the forbidden-terms hooks. The CLI lives in
// scripts/forbidden-terms.mjs; keeping it separate means the CLI never has to
// detect whether it is the entry point, which is fragile across platforms.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const PLACEHOLDER = /<[^<>]+>/;
const ZERO_SHA = /^0+$/;
const SEPARATORS = '[^\\p{L}\\p{N}]*';

/**
 * Loads and validates the term list and the binary allowlist.
 * @param {string} configPath
 * @returns {{ ok: true, terms: string[], binaryAllow: string[] } | { ok: false, reason: string }}
 */
export function loadForbiddenTerms(configPath) {
  if (!existsSync(configPath)) {
    return {
      ok: false,
      reason: `${configPath} not found. The forbidden-terms check needs it; copy config.example.json to config.local.json and list the real terms.`,
    };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `${configPath} is not valid JSON (${err.message}).` };
  }
  const terms = raw?.forbiddenTerms;
  if (!Array.isArray(terms) || terms.length === 0 || !terms.every((t) => typeof t === 'string' && t.trim().length >= 2)) {
    return { ok: false, reason: 'forbiddenTerms in config.local.json must be a non-empty list of strings (2+ characters each).' };
  }
  if (terms.some((t) => PLACEHOLDER.test(t))) {
    return { ok: false, reason: 'forbiddenTerms in config.local.json still holds placeholders; list the real terms.' };
  }
  const allow = raw.forbiddenTermsBinaryAllow ?? [];
  if (!Array.isArray(allow) || !allow.every((g) => typeof g === 'string' && g.length > 0)) {
    return { ok: false, reason: 'forbiddenTermsBinaryAllow in config.local.json must be a list of glob strings.' };
  }
  return { ok: true, terms: terms.map((t) => t.trim()), binaryAllow: allow };
}

// Syntax characters only: other escapes are errors in unicode-mode patterns.
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * The pattern for one term: case-insensitive, and any run of non-alphanumeric
 * characters (or none) between the term's words. So "acme-secret" also
 * matches "Acme Secret", "acme_secret" and "AcmeSecret".
 *
 * Matching is by substring, not whole word: a leak inside a longer identifier
 * is still a leak. The cost is false positives for very short terms (a
 * 2-character term matches inside many ordinary words), so list distinctive
 * terms of 4+ characters where possible. 2 characters is only the floor.
 * @param {string} term
 */
export function termPattern(term) {
  const words = term.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return new RegExp(escapeRegExp(term), 'iu'); // a term made only of symbols
  return new RegExp(words.map(escapeRegExp).join(SEPARATORS), 'iu');
}

/**
 * Finds every forbidden term in `text`, line by line.
 * @param {string} text
 * @param {string[]} terms
 * @returns {Array<{ term: string, line: number }>}
 */
export function findForbiddenTerms(text, terms) {
  const patterns = terms.map(termPattern);
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    patterns.forEach((p, k) => {
      if (p.test(lines[i])) hits.push({ term: terms[k], line: i + 1 });
    });
  }
  return hits;
}

function swapBytes(buf) {
  const out = Buffer.from(buf.subarray(0, buf.length - (buf.length % 2)));
  out.swap16();
  return out;
}

/** Detects BOM-less UTF-16 by where the zero bytes sit: mostly odd offsets is LE, mostly even is BE. */
function guessUtf16(buf) {
  const n = Math.min(buf.length, 4096) & ~1;
  if (n < 4) return null;
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < n; i += 2) {
    if (buf[i] === 0) evenZeros++;
    if (buf[i + 1] === 0) oddZeros++;
  }
  const pairs = n / 2;
  if (oddZeros > pairs * 0.3 && evenZeros < pairs * 0.05) return 'utf16le';
  if (evenZeros > pairs * 0.3 && oddZeros < pairs * 0.05) return 'utf16be';
  return null;
}

/**
 * Decodes UTF-8 (with or without BOM) and UTF-16 LE/BE (with BOM, or detected
 * from the zero-byte pattern). Returns null for anything else that holds NUL
 * characters: such content can't be scanned reliably.
 * @param {Buffer} buf
 * @returns {string | null}
 */
export function decodeText(buf) {
  let text;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) text = buf.subarray(3).toString('utf8');
  else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le');
  else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) text = swapBytes(buf.subarray(2)).toString('utf16le');
  else if (!buf.includes(0)) text = buf.toString('utf8');
  else {
    const guess = guessUtf16(buf);
    if (guess === 'utf16le') text = buf.toString('utf16le');
    else if (guess === 'utf16be') text = swapBytes(buf).toString('utf16le');
    else return null;
  }
  return text.includes('\u0000') ? null : text;
}

/**
 * Minimal glob: `**` any path, `*` any run within one segment, `?` one
 * character. A glob without "/" matches the file name in any directory.
 * @param {string} glob
 */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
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

/** @param {string} file @param {string[]} globs */
export function isBinaryAllowed(file, globs) {
  return globs.some((g) => {
    const re = globToRegExp(g);
    return re.test(file) || (!g.includes('/') && re.test(path.posix.basename(file)));
  });
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Parses `git diff --raw -z` / `git diff-tree --raw -z` output.
 * @returns {Array<{ mode: string, sha: string, path: string }>} the new side of each entry
 */
function parseRaw(out) {
  const parts = out.toString('utf8').split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const meta = parts[i];
    if (!meta.startsWith(':')) continue; // commit-id lines and the trailing empty string
    const [, newMode, , newSha, status] = meta.slice(1).split(' ');
    const twoPaths = status.startsWith('R') || status.startsWith('C');
    const file = twoPaths ? parts[i + 2] : parts[i + 1];
    i += twoPaths ? 2 : 1;
    entries.push({ mode: newMode, sha: newSha, path: file });
  }
  return entries;
}

/**
 * Scans one file version: its path always, its content when it decodes as text.
 * @param {{ label: string, path: string, content: Buffer | null }} file `content` null for submodules
 * @param {{ terms: string[], binaryAllow: string[] }} rules
 * @param {{ findings: Array<object>, unscannable: Set<string> }} result
 */
function scanFile(file, rules, result) {
  for (const hit of findForbiddenTerms(file.path, rules.terms)) result.findings.push({ where: `path ${file.label}`, term: hit.term });
  if (file.content === null) return;
  const text = decodeText(file.content);
  if (text === null) {
    if (!isBinaryAllowed(file.path, rules.binaryAllow)) result.unscannable.add(file.label);
    return;
  }
  for (const hit of findForbiddenTerms(text, rules.terms)) result.findings.push({ where: file.label, term: hit.term, line: hit.line });
}

const newResult = () => ({ findings: [], unscannable: new Set() });

/** Checks staged paths and staged blob contents. */
export function checkStaged(repoRoot, rules) {
  const result = newResult();
  const raw = git(['diff', '--cached', '--raw', '-z', '--no-renames', '--diff-filter=ACMRT'], repoRoot);
  for (const e of parseRaw(raw)) {
    const content = e.mode === '160000' ? null : git(['cat-file', 'blob', e.sha], repoRoot);
    scanFile({ label: e.path, path: e.path, content }, rules, result);
  }
  return result;
}

/** Checks a commit message as written. */
export function checkMessage(text, rules) {
  const result = newResult();
  for (const hit of findForbiddenTerms(text, rules.terms)) result.findings.push({ where: 'commit message', term: hit.term, line: hit.line });
  return result;
}

/**
 * Checks the identity the commit being made will carry, as git resolves it
 * (config, GIT_AUTHOR_* / GIT_COMMITTER_* and `--author`, which git exports to
 * the commit hooks). Only "Name <email>" is scanned, not the timestamp.
 */
export function checkIdentity(repoRoot, rules) {
  const result = newResult();
  for (const [role, variable] of [
    ['author', 'GIT_AUTHOR_IDENT'],
    ['committer', 'GIT_COMMITTER_IDENT'],
  ]) {
    const ident = git(['var', variable], repoRoot).toString('utf8').trim().replace(/\s+\d+\s+[+-]\d{4}$/, '');
    for (const hit of findForbiddenTerms(ident, rules.terms)) result.findings.push({ where: `${role} identity`, term: hit.term });
  }
  return result;
}

/** Concatenates check results. */
function merge(...results) {
  const out = newResult();
  for (const r of results) {
    out.findings.push(...r.findings);
    for (const u of r.unscannable) out.unscannable.add(u);
  }
  return out;
}

const shortRef = (ref) => ref.replace(/^refs\/(heads|tags)\//, '');

/**
 * Checks what a push would publish, from the pre-push hook's stdin:
 * ref names, and for every new commit its author and committer identity,
 * its message, changed paths and the content of every added or modified file.
 * @param {string} repoRoot
 * @param {string} remote the remote's name (or URL) as git passed it
 * @param {string} updates the hook's stdin
 */
export function checkPush(repoRoot, remote, updates, rules) {
  const result = newResult();
  const seenCommits = new Set();
  const seenBlobs = new Set();
  for (const line of updates.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
    if (!localSha || ZERO_SHA.test(localSha)) continue; // deleting a remote ref publishes nothing
    for (const ref of new Set([shortRef(localRef), shortRef(remoteRef)])) {
      for (const hit of findForbiddenTerms(ref, rules.terms)) result.findings.push({ where: `ref ${ref}`, term: hit.term });
    }
    if (git(['cat-file', '-t', localSha], repoRoot).toString('utf8').trim() === 'tag') {
      const tag = git(['cat-file', 'tag', localSha], repoRoot).toString('utf8');
      for (const hit of findForbiddenTerms(tag, rules.terms)) result.findings.push({ where: `tag ${shortRef(localRef)}`, term: hit.term, line: hit.line });
    }
    for (const commit of newCommits(repoRoot, remote, localSha, remoteSha)) {
      if (seenCommits.has(commit)) continue;
      seenCommits.add(commit);
      const short = commit.slice(0, 10);
      const [author, committer] = git(['log', '-1', '--format=%an <%ae>%n%cn <%ce>', commit], repoRoot).toString('utf8').split('\n');
      for (const [role, ident] of [
        ['author', author ?? ''],
        ['committer', committer ?? ''],
      ]) {
        for (const hit of findForbiddenTerms(ident, rules.terms)) result.findings.push({ where: `commit ${short} ${role}`, term: hit.term });
      }
      const message = git(['log', '-1', '--format=%B', commit], repoRoot).toString('utf8');
      for (const hit of findForbiddenTerms(message, rules.terms)) {
        result.findings.push({ where: `commit ${short} message`, term: hit.term, line: hit.line });
      }
      const raw = git(['diff-tree', '-r', '-z', '--raw', '--root', '-m', '--no-renames', '--no-commit-id', '--diff-filter=ACMRT', commit], repoRoot);
      for (const e of parseRaw(raw)) {
        const key = `${e.sha}\0${e.path}`;
        if (seenBlobs.has(key)) continue;
        seenBlobs.add(key);
        const content = e.mode === '160000' ? null : git(['cat-file', 'blob', e.sha], repoRoot);
        scanFile({ label: `${short}:${e.path}`, path: e.path, content }, rules, result);
      }
    }
  }
  return result;
}

/** Commits reachable from `localSha` that the remote does not have yet. */
function newCommits(repoRoot, remote, localSha, remoteSha) {
  const list = (args) => git(['rev-list', ...args], repoRoot).toString('utf8').split('\n').filter(Boolean);
  if (remoteSha && !ZERO_SHA.test(remoteSha)) {
    try {
      return list([`${remoteSha}..${localSha}`]);
    } catch {
      // The remote tip is not in this clone (e.g. a force-push over unfetched work): fall through.
    }
  }
  // New branch, or unknown remote tip: everything not already on any ref of this remote.
  return list([localSha, '--not', `--remotes=${remote}`]);
}

function report(verb, result) {
  const unscannable = [...result.unscannable];
  if (!result.findings.length && !unscannable.length) return 0;
  if (result.findings.length) {
    process.stderr.write(`forbidden-terms: ${verb} rejected. Forbidden terms found:\n`);
    for (const f of result.findings) process.stderr.write(`  ${f.where}${f.line ? `:${f.line}` : ''}  "${f.term}"\n`);
    process.stderr.write('Remove them (real values belong only in config.local.json) and try again.\n');
  }
  if (unscannable.length) {
    process.stderr.write(`forbidden-terms: ${verb} rejected. These files are binary and can't be scanned for forbidden terms:\n`);
    for (const f of unscannable) process.stderr.write(`  ${f}\n`);
    process.stderr.write('If they are safe, add matching globs to "forbiddenTermsBinaryAllow" in config.local.json.\n');
  }
  return 1;
}

/**
 * @param {string[]} argv
 * @param {() => string} readStdin used by --pre-push
 */
export function main(argv, readStdin = () => readFileSync(0, 'utf8')) {
  const prePush = argv[0] === '--pre-push';
  const verb = prePush ? 'push' : 'commit';
  const repoRoot = git(['rev-parse', '--show-toplevel'], process.cwd()).toString('utf8').trim();
  const loaded = loadForbiddenTerms(path.join(repoRoot, 'config.local.json'));
  if (!loaded.ok) {
    process.stderr.write(`forbidden-terms: ${verb} rejected. ${loaded.reason}\n`);
    return 1;
  }

  if (prePush) {
    const remote = argv[1];
    if (!remote) {
      process.stderr.write('forbidden-terms: --pre-push needs the remote name.\n');
      return 1;
    }
    return report(verb, checkPush(repoRoot, remote, readStdin(), loaded));
  }

  if (argv[0] === '--message') {
    const file = argv[1];
    if (!file) {
      process.stderr.write('forbidden-terms: --message needs a file path.\n');
      return 1;
    }
    // Every line is scanned, "#" comment lines included. Whether git strips
    // them depends on commit.cleanup, on --cleanup and on whether an editor
    // ran, and a hook can't see the last two. A term in git's own template
    // comments (branch name, file list) is rejected elsewhere anyway.
    // The identity is checked here rather than in pre-commit so it is reported once per commit.
    return report(verb, merge(checkMessage(readFileSync(file, 'utf8'), loaded), checkIdentity(repoRoot, loaded)));
  }

  return report(verb, checkStaged(repoRoot, loaded));
}
