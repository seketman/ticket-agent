/**
 * PreToolUse guard for `claude -p` model runs (design: Security and permissions).
 *
 * Wired by the orchestrator through the per-run `--settings` JSON. Claude Code
 * pipes the tool call as JSON on stdin; this script exits 0 to let it run and
 * 2 (reason on stderr) to deny it. It fails closed: a missing or unreadable
 * guard configuration, malformed input, or any internal error denies.
 *
 * The guard configuration comes from the TICKET_AGENT_GUARD environment
 * variable (JSON), set by the orchestrator on the model's process:
 *   { root, bash, branch, branches[], protected[], home, origin }
 *
 * Browser tools (Claude in Chrome, M3 smoke runs): without an `origin` every
 * one is denied; with one, `navigate` (alone or inside `browser_batch`) must
 * stay on that origin, and the tools that run page scripts or read local
 * files (`javascript_tool`, `file_upload`, `upload_image`) are always denied.
 *
 * It is a best-effort SECOND layer and stops only plain attempts. Text
 * matching cannot see through an interpreter (python -c, node -e, a script
 * file the model wrote), so a determined shell evades it. The git-level layer
 * (invalid push URL, no credential helper, scrubbed tokens) stops accidental
 * and plain pushes, not a hostile model either: it lives in the model's own
 * environment, so `GIT_CONFIG_COUNT=0` restores the user's credential helper
 * and a push to an explicit URL skips the push URL. Neither layer stops a
 * model that resets its environment and hides the command; only running the
 * model as a separate OS user does (design open item 28, required before
 * shell phases run outside sandbox mode).
 *
 * Every pattern must stay linear (one quantifier per gap): the hook runs
 * under Claude Code's timeout, and a hook killed at it does not block. A
 * command longer than MAX_COMMAND_CHARS is denied unread. Package managers
 * and interpreters are not denied (a build needs them), so the network
 * stays reachable from a shell run.
 *
 * Plain Node, no dependencies, fast: it runs before every tool call.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

export const GUARD_ENV = 'TICKET_AGENT_GUARD';

/** Tools never allowed, whatever the phase. */
const NEVER = new Set(['powershell', 'webfetch', 'websearch']);

/** File tools whose path must stay inside the root. */
const FILE_TOOLS = new Set(['read', 'edit', 'write', 'multiedit', 'notebookedit', 'grep', 'glob', 'ls']);

/** Programs never run from Bash: network clients, other shells and code-host CLIs. */
const DENIED_PROGRAMS = new Set([
  'gh',
  'hub',
  'az',
  'curl',
  'wget',
  'invoke-webrequest',
  'iwr',
  'invoke-restmethod',
  'irm',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'telnet',
  'ftp',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'powershell',
  'pwsh',
]);

/** Programs that run text as code (`eval git fetch`, `alias x="git fetch"; x`, `source f`): the text is never checked. */
const RUNS_TEXT = new Set(['eval', 'alias', 'builtin', 'source', '.']);

/** Words after which the next word is again a command (`env git push`, `xargs curl`). */
const WRAPPERS = new Set(['env', 'sudo', 'command', 'exec', 'xargs', 'nohup', 'time', 'nice', 'timeout', 'then', 'do', 'else', '!', 'start', 'call']);

/** Options that make the next word a command line (`sh -c`, `cmd /c`, `find -exec`). */
const COMMAND_INTRODUCERS = new Set(['-c', '/c', '/k', '-exec', '-execdir', '-command', '-encodedcommand']);

/** git subcommands that reach the network or rewrite the repository's plumbing. */
const DENIED_GIT = new Map([
  ['push', 'git push is not allowed: the orchestrator publishes branches'],
  ['send-pack', 'git send-pack is not allowed'],
  ['fetch', 'git fetch is not allowed: the orchestrator syncs the clone'],
  ['pull', 'git pull is not allowed: the orchestrator syncs the clone'],
  ['clone', 'git clone is not allowed'],
  ['ls-remote', 'git ls-remote is not allowed'],
  ['config', 'git config is not allowed'],
  ['credential', 'git credential is not allowed'],
  ['credential-store', 'git credential is not allowed'],
  ['credential-cache', 'git credential is not allowed'],
  ['credential-manager', 'git credential is not allowed'],
  ['credential-manager-core', 'git credential is not allowed'],
  ['worktree', 'git worktree is not allowed: the orchestrator manages worktrees'],
  ['update-ref', 'git update-ref is not allowed'],
  ['symbolic-ref', 'git symbolic-ref is not allowed'],
  ['replace', 'git replace is not allowed'],
  ['filter-branch', 'git filter-branch is not allowed'],
  ['filter-repo', 'git filter-repo is not allowed'],
  ['submodule', 'git submodule is not allowed'],
  ['bundle', 'git bundle is not allowed'],
  ['http-push', 'git http-push is not allowed'],
  ['http-fetch', 'git http-fetch is not allowed'],
  ['daemon', 'git daemon is not allowed'],
  ['send-email', 'git send-email is not allowed'],
  ['imap-send', 'git imap-send is not allowed'],
  ['receive-pack', 'git receive-pack is not allowed'],
  ['upload-pack', 'git upload-pack is not allowed'],
  ['upload-archive', 'git upload-archive is not allowed'],
  ['request-pull', 'git request-pull is not allowed'],
  ['fast-export', 'git fast-export is not allowed'],
]);

/** A shell expansion that can build or split words: `$x`, `${`, `$(`, `$1`, `$@*#?!-`, a backtick, `<(` or `>(`. */
const EXPANSION = /\$[a-z_{(0-9@*#?!-]|`|[<>]\(/;

/**
 * True when a `{` not preceded by `@` contains a `,` or `..` before its
 * closing `}` (bash brace expansion). One pass; nested braces keep the flag.
 */
function hasBraceExpansion(command) {
  let depth = 0;
  let flagged = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '{' && command[i - 1] !== '@') depth++;
    else if (c === '}' && depth > 0) {
      if (flagged) return true;
      depth--;
    } else if (depth > 0 && (c === ',' || (c === '.' && command[i + 1] === '.'))) flagged = true;
    if (depth === 0) flagged = false;
  }
  return false;
}

/** Longest Bash command the guard checks; a longer one is denied unread (every rule below stays linear well within it). */
export const MAX_COMMAND_CHARS = 8000;

const REMOTE_MUTATIONS = new Set(['show', 'add', 'set-url', 'remove', 'rm', 'rename', 'set-head', 'set-branches', 'prune', 'update']);
const BRANCH_MUTATIONS = new Set(['-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description']);
/** git global options that take a value as the next word. */
const GIT_VALUE_OPTIONS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path', '--super-prefix', '--list-cmds', '--attr-source']);
/**
 * The only `-c` / `--config-env` keys allowed: display settings. Every other key is denied, since many run
 * programs or reach the network (alias.*, core.fsmonitor, core.pager, diff.external, filter.*, credential.*, url.*, ...).
 */
const ALLOWED_CONFIG_KEY = /^(core\.pager=cat$|core\.quotepath(=|$)|color\.[a-z0-9.-]*(=|$)|user\.(name|email)(=|$)|advice\.[a-z0-9.-]*(=|$))/i;

/** A home-directory reference in a (lowercased) command: `~`, `$HOME`, `${HOME}`, `$USERPROFILE`, `%USERPROFILE%`, `$env:USERPROFILE`. */
const HOME_REF = /(^|[\s"'=:(;|&])~(?=$|[\/\\\s"';|&)])|\$\{?home\b|\$\{?userprofile\b|%userprofile%|\$env:userprofile/;
/** A home reference followed by a path with a glob character (`~/.ss?/id_rsa`). One unambiguous run per gap: linear. */
const HOME_GLOB = /(~|\$\{?home\}?|\$\{?userprofile\}?|%userprofile%)["']?[\/\\][^\s;|&*?[]*[*?[]/;
/** Leaf names of credential locations under the home directory. */
const CREDENTIAL_LEAF = /(^|[\s\/\\"'=])(\.(ssh|claude|aws|azure|netrc|npmrc|git-credentials)|\.config[\/\\]gh)(?=$|[\s\/\\"';|&)])/;
/** A `cd` target that is the home directory or under it. */
const HOME_TARGET = /^(~|\$\{?home\}?|\$\{?userprofile\}?|%userprofile%|\$env:userprofile)([\/\\]|$)/i;

/** Normalized form for comparisons: forward slashes, Git Bash drives as `c:/`, lowercase on Windows, no trailing slash. */
export function normPath(p, platform = process.platform) {
  let s = String(p).replace(/\\/g, '/');
  if (platform === 'win32') {
    const gitBash = /^\/([a-zA-Z])(\/|$)/.exec(s);
    if (gitBash) s = `${gitBash[1]}:/${s.slice(3)}`;
    s = s.toLowerCase();
  }
  if (s.length > 1 && s.endsWith('/') && !/^[a-z]:\/$/i.test(s)) s = s.slice(0, -1);
  return s;
}

/** The path with symlinks resolved as far as it exists (a file the model is about to write may not exist yet). */
function realish(p, platform) {
  if (platform !== process.platform) return p;
  try {
    return realpathSync.native(p);
  } catch {
    const parent = path.dirname(p);
    if (parent === p) return p;
    return path.join(realish(parent, platform), path.basename(p));
  }
}

function resolveFrom(root, p, platform) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  let s = String(p);
  if (platform === 'win32') {
    const gitBash = /^\/([a-zA-Z])(\/|$)/.exec(s);
    if (gitBash) s = `${gitBash[1]}:/${s.slice(3)}`;
  }
  return realish(P.resolve(root, s), platform);
}

function inside(child, parent, platform) {
  const c = normPath(child, platform);
  const q = normPath(parent, platform);
  return c === q || c.startsWith(q.endsWith('/') ? q : `${q}/`);
}

/** Every spelling of a protected path a shell command could use. */
function pathSpellings(p, home, platform) {
  const out = new Set();
  const n = normPath(p, platform);
  out.add(n);
  if (platform === 'win32') {
    const m = /^([a-z]):\/(.*)$/.exec(n);
    if (m) out.add(`/${m[1]}/${m[2]}`);
  }
  if (home) {
    const h = normPath(home, platform);
    if (n.startsWith(`${h}/`)) {
      const rest = n.slice(h.length + 1);
      for (const prefix of ['~/', '$home/', '${home}/', '%userprofile%/', '$env:userprofile/']) out.add(`${prefix}${rest}`.toLowerCase());
    }
  }
  return [...out].filter((s) => s.length > 3);
}


/**
 * A word as the shell passes it on: quotes removed and spliced (`pu""sh`,
 * `"pu"sh` → `push`), a backslash dropped before the character it escapes
 * (`\\push` → `push`; inside double quotes only before `$ \` " \\`, as
 * POSIX shells do, so `"C:\\Program Files"` keeps its backslashes). One pass,
 * linear.
 */
function dequote(word) {
  let out = '';
  let quote = null;
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else out += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && i + 1 < word.length && '$`"\\'.includes(word[i + 1])) out += word[++i];
      else out += c;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '\\' && i + 1 < word.length) out += word[++i];
    else out += c;
  }
  return out.trim();
}

/** The program a word names: basename, no quotes, no `.exe`, lowercase. */
function programOf(word) {
  const w = dequote(word).replace(/\\/g, '/');
  const base = w.slice(w.lastIndexOf('/') + 1).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com)$/, '');
}

/** Commands of a shell line, crudely: split on separators and subshell openers. Over-splitting only ever denies more. */
function segments(command) {
  return command
    .split(/\r?\n|;|&&|\|\||\||&|\$\(|`|\(|\)|\{|\}/)
    .map((s) => joinQuoted(s.trim().split(/\s+/).filter(Boolean)))
    .filter((words) => words.length);
}

/**
 * Words of a quoted string with spaces (`-m "Fix the push handler"`) joined
 * back into one word: one argument, which can never be a subcommand. A quote
 * that never closes joins to the end of the segment.
 */
function joinQuoted(words) {
  const out = [];
  let current = null;
  let quote = null;
  for (const w of words) {
    current = current === null ? w : `${current} ${w}`;
    // The quote still open at the end of this word, if any (the same rules as dequote).
    for (let k = 0; k < w.length; k++) {
      const c = w[k];
      if (quote === "'") {
        if (c === "'") quote = null;
      } else if (quote === '"') {
        if (c === '"') quote = null;
        else if (c === '\\') k++;
      } else if (c === "'" || c === '"') quote = c;
      else if (c === '\\') k++;
    }
    if (quote === null) {
      out.push(current);
      current = null;
    }
  }
  if (current !== null) out.push(current);
  return out;
}

/** True when the word has a `*`, `?` or `[` outside quotes and not escaped (a glob the shell expands). One pass. */
function hasUnquotedGlob(word) {
  let quote = null;
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (quote === "'") {
      if (c === "'") quote = null;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\') i++;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '\\') i++;
    else if (c === '*' || c === '?' || c === '[') return true;
  }
  return false;
}

/**
 * Each command found at a command position: the program, its dequoted
 * arguments and their raw spellings, whether a word at command position
 * (wrappers included) is a glob, and whether `xargs` wraps it.
 */
function commandsOf(command) {
  const found = [];
  for (const words of segments(command)) {
    let expect = true;
    let afterWrapper = false;
    let viaXargs = false;
    for (let i = 0; i < words.length; i++) {
      const raw = words[i];
      const word = dequote(raw);
      if (!word) continue;
      if (expect) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue; // VAR=value prefix
        if (afterWrapper && (word.startsWith('-') || /^\d+[smhd]?$/.test(word))) continue; // wrapper options
        const prog = programOf(word);
        const globProgram = hasUnquotedGlob(raw);
        if (WRAPPERS.has(prog) && !globProgram) {
          afterWrapper = true;
          if (prog === 'xargs') viaXargs = true;
          continue;
        }
        found.push({ prog, args: words.slice(i + 1).map(dequote), rawArgs: words.slice(i + 1), globProgram, viaXargs });
        expect = false;
        afterWrapper = false;
        viaXargs = false;
        continue;
      }
      if (COMMAND_INTRODUCERS.has(word.toLowerCase())) expect = true;
    }
  }
  return found;
}

function checkGit(args, guard, platform) {
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) break;
    // `--opt=value`, and `-c` with its value attached (`-calias.x=y`).
    const [flag, inline] =
      a.includes('=') && a.startsWith('--') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : a.startsWith('-c') && a.length > 2 ? ['-c', a.slice(2)] : [a, undefined];
    if (!GIT_VALUE_OPTIONS.has(flag)) continue;
    const value = inline ?? args[++i] ?? '';
    if (flag === '-C' || flag === '--git-dir' || flag === '--work-tree') {
      if (!inside(resolveFrom(guard.root, value, platform), guard.root, platform)) return `git ${flag} outside the working directory is not allowed`;
    }
    if ((flag === '-c' || flag === '--config-env') && !ALLOWED_CONFIG_KEY.test(value)) return `git ${flag} ${value.split('=')[0]} is not allowed`;
  }
  const sub = (args[i] ?? '').toLowerCase();
  const rest = args.slice(i + 1);
  if (DENIED_GIT.has(sub)) return DENIED_GIT.get(sub);
  // Not only the word taken as the subcommand: an unknown global option with a value (`--attr-source HEAD push`)
  // shifts it. Any later word naming a denied subcommand denies (quoted multi-word arguments are one word, so a
  // commit message is fine; a bare path named like one, e.g. `git add config`, is denied: write `config/`).
  for (const w of args.slice(i)) {
    const word = w.toLowerCase();
    if (DENIED_GIT.has(word)) return DENIED_GIT.get(word);
  }
  if (sub.startsWith('remote-')) return `git ${sub} is not allowed`;
  if (sub === 'remote' && rest.some((r) => REMOTE_MUTATIONS.has(r.toLowerCase()))) return 'changing git remotes is not allowed';
  if (sub === 'archive' && rest.some((r) => r.startsWith('--remote'))) return 'git archive --remote is not allowed';
  if (sub === 'branch' && rest.some((r) => BRANCH_MUTATIONS.has(r))) return 'deleting, renaming, copying or force-moving branches is not allowed';
  if (sub === 'checkout' || sub === 'switch') {
    if (rest.some((r) => ['-b', '-B', '--orphan', '--detach', '-c', '-C', '--create', '--force-create'].includes(r))) {
      return `git ${sub} to another or a new branch is not allowed: stay on the ticket branch`;
    }
    const dashes = rest.indexOf('--');
    const positional = (dashes === -1 ? rest : rest.slice(0, dashes))// `-` alone means the previous branch.
      .filter((r) => r === '-' || !r.startsWith('-'));
    const target = positional[0];
    if (target !== undefined && target !== guard.branch) {
      const t = target.toLowerCase();
      const known = (guard.branches ?? []).map((b) => b.toLowerCase());
      const remote = guard.remote ? `${guard.remote.toLowerCase()}/` : null;
      if (sub === 'switch' || known.includes(t) || (remote && t.startsWith(remote)) || t.startsWith('refs/') || /^[0-9a-f]{7,40}$/.test(t) || t === '-' || /^head[~^@]/.test(t)) {
        return `git ${sub} ${target} is not allowed: stay on the ticket branch${guard.branch ? ` (${guard.branch})` : ''}`;
      }
    }
  }
  return null;
}

function checkBash(command, guard, platform) {
  if (typeof command !== 'string' || !command.trim()) return 'empty Bash command';
  if (command.length > MAX_COMMAND_CHARS) return `the command is too long to check (${command.length} characters, at most ${MAX_COMMAND_CHARS})`;
  // Bash ANSI-C ($'\x70ush') and locale ($"...") quoting take escapes no text match can undo: denied outright.
  if (command.includes("$'") || command.includes('$"')) return 'ANSI-C or locale quoting ($\'...\' or $"...") is not allowed';
  const lower = normPath(command, 'linux').toLowerCase();
  // Spelling families no per-word check can follow; each scan is one linear pass.
  // Control characters (NUL and the like) end or hide words differently in the shell and here.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)) return 'control characters are not allowed in a command';
  // Line continuation: `git \<newline>push`, `gi\<newline>t fetch` (CRLF too).
  if (command.includes('\\\n') || command.includes('\\\r')) return 'a line continuation (backslash before a line break) is not allowed';
  // Brace expansion: `git {push,}`, `git pu{s,s}h`, `{git,fetch}`. `HEAD@{1}` and `{ cmd; }` groups stay allowed.
  if (hasBraceExpansion(command)) return 'brace expansion ({a,b} or {a..b}) is not allowed';
  // An expansion can split or build any word (`git$IFS fetch`, `git ${x:-fetch}`, `git \`echo\` fetch`, `git <(x) fetch`):
  // with one, no whole word may name git, a denied git subcommand or a denied program (so `echo $HOME && git status` is denied too).
  if (EXPANSION.test(lower)) {
    const named = lower.split(/[^a-z0-9_.-]+/).find((w) => w === 'git' || w === 'git.exe' || w.startsWith('git-') || DENIED_GIT.has(w) || DENIED_PROGRAMS.has(w));
    if (named) return `an expansion ($x, \`...\`, <(...)) together with "${named}" is not allowed`;
  }
  // Coarse nets that also see into interpreter strings: subprocess.run(['git', 'push']), os.system('git push').
  // One character class per gap, so it cannot backtrack (an earlier `\s*,?\s*['"]?\s*` took seconds on padded input).
  if (/\bgit(?:\.exe)?[\s,'"]*push\b/.test(lower)) return 'git push is not allowed: the orchestrator publishes branches';
  // A model with a shell controls its own environment: undoing the no-helper override or naming a helper is denied outright.
  if (/git_config_(count|parameters|global|system)|credential\.helper|credential-/.test(lower)) return 'changing git credential configuration is not allowed';
  if (/\bgit_(dir|work_tree|config\w*|common_dir|index_file|object_directory|alternate_object_directories|exec_path|ssh\w*|askpass|proxy_command|namespace)\b/.test(lower)) {
    return "changing git's environment (GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_*, ...) is not allowed";
  }
  // `g=git; $g push ...`: a push behind a variable expansion is not visible as git. Any command with both an expansion and the word push is denied.
  if (/\bpush\b/.test(lower) && /\$\{?[a-z_][a-z0-9_]*|\$\(|`/.test(lower)) return 'push behind a variable expansion is not allowed';
  // Credential locations through a home reference: `cat "$HOME"/.ssh/id_rsa`, `cd ~ && cat .ssh/id_rsa`, `cat ~/.ss?/id_rsa`.
  if (HOME_GLOB.test(lower)) return 'a glob under the home directory is not allowed';
  if (/(^|[\s;&|(])(cd|pushd|chdir)\s+["']?(~|\$\{?home\b|\$\{?userprofile\b|%userprofile%|\$env:userprofile)/.test(lower)) return 'cd to the home directory is not allowed';
  if (HOME_REF.test(lower) && CREDENTIAL_LEAF.test(lower)) return 'the command mentions a credential location under the home directory';
  for (const p of guard.protected ?? []) {
    for (const spelling of pathSpellings(p, guard.home, platform)) {
      if (lower.includes(spelling.toLowerCase())) return `the command mentions a protected path (${path.basename(p)})`;
    }
  }
  for (const { prog, args, rawArgs, globProgram, viaXargs } of commandsOf(command)) {
    // `/usr/bin/g?t push`, `/usr/bin/cu* x`: the shell picks the program, not the text.
    if (globProgram) return 'a glob in a program name is not allowed';
    if (RUNS_TEXT.has(prog)) return `${prog} is not allowed: it runs text the guard cannot check`;
    if (DENIED_PROGRAMS.has(prog)) return `${prog} is not allowed in this run`;
    const isGit = prog === 'git' || prog.startsWith('git-');
    // `echo fetch | xargs git`: the subcommand arrives on stdin.
    if (viaXargs && (isGit || DENIED_PROGRAMS.has(prog))) return `xargs ${prog} is not allowed`;
    // `git fe?ch` once a file named fetch exists: a glob that could become the subcommand (no / and no .) is denied.
    if (isGit && rawArgs.some((r) => hasUnquotedGlob(r) && !/[/.]/.test(r))) return 'a glob in a git argument that could name a subcommand is not allowed';
    if (prog === 'cd' || prog === 'pushd' || prog === 'chdir') {
      const target = args.find((a) => !a.startsWith('-'));
      const home = guard.home ? normPath(guard.home, platform).toLowerCase() : null;
      if (target === undefined || HOME_TARGET.test(target) || (home && normPath(target, platform).toLowerCase() === home)) return `${prog} to the home directory is not allowed`;
    }
    // `git-push`, `git-upload-pack`: the dashed forms of git subcommands.
    const why = prog === 'git' ? checkGit(args, guard, platform) : prog.startsWith('git-') ? checkGit([prog.slice(4), ...args], guard, platform) : null;
    if (why) return why;
  }
  return null;
}

function checkFileTool(tool, input, guard, platform) {
  const targets = [input.file_path, input.notebook_path, input.path].filter((v) => typeof v === 'string' && v.length);
  if (tool === 'glob' && typeof input.pattern === 'string') {
    const P = platform === 'win32' ? path.win32 : path.posix;
    if (P.isAbsolute(input.pattern) || /^\/[a-zA-Z]\//.test(input.pattern)) targets.push(input.pattern.replace(/[*?[{].*$/, ''));
  }
  for (const t of targets) {
    if (/(^|[\\/])\.\.([\\/]|$)/.test(t) && !inside(resolveFrom(guard.root, t, platform), guard.root, platform)) return `${tool} outside the working directory is not allowed`;
    const abs = resolveFrom(guard.root, t, platform);
    if (!inside(abs, guard.root, platform)) return `${tool} outside the working directory is not allowed`;
    for (const p of guard.protected ?? []) if (inside(abs, p, platform)) return `${tool} of a protected path is not allowed`;
  }
  return null;
}

/** Prefix of the Claude in Chrome tools. */
const CHROME_PREFIX = 'mcp__claude-in-chrome__';

/** Chrome tools never allowed: page scripts can read the session's tokens and send them anywhere; uploads read local files. */
const CHROME_DENIED = new Set(['javascript_tool', 'file_upload', 'upload_image']);

/**
 * The Chrome tools a smoke run may use (fail closed: a tool not listed, e.g.
 * one a new extension version adds, is denied until reviewed and added).
 * Open item 33: check this list against the extension on the runner.
 */
const CHROME_ALLOWED = new Set([
  'navigate',
  'computer',
  'read_page',
  'find',
  'form_input',
  'get_page_text',
  'tabs_context_mcp',
  'tabs_create_mcp',
  'tabs_close_mcp',
  'browser_batch',
  'read_console_messages',
  'read_network_requests',
  'resize_window',
  'gif_creator',
  'list_connected_browsers',
  'select_browser',
  'switch_browser',
]);

/** A Chrome tool's short name: lower-cased first, then the prefix stripped (so any casing of the prefix is recognized). */
function chromeToolName(name) {
  const lower = name.toLowerCase();
  return lower.startsWith(CHROME_PREFIX) ? lower.slice(CHROME_PREFIX.length) : lower;
}

/**
 * The origin `navigate` would reach: a scheme-less URL defaults to https
 * (as the tool does), a path is resolved against the allowed origin. Null
 * when it cannot be parsed (denied).
 */
function navigationOrigin(url, allowed) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const u = url.trim();
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return new URL(u).origin;
    if (u.startsWith('/') && !u.startsWith('//')) return new URL(u, allowed).origin;
    if (/^[a-z][a-z0-9+.-]*:/i.test(u) && !/^[^:/]+:\d/.test(u)) return null; // javascript:, data:, file: and the like
    return new URL(`https://${u}`).origin;
  } catch {
    return null;
  }
}

/** One Chrome tool call (also each item of a browser_batch). */
function checkChrome(name, input, guard) {
  if (typeof guard.origin !== 'string' || !guard.origin) return 'browser tools are not allowed in this phase';
  if (CHROME_DENIED.has(name)) return `${name} is not allowed in a smoke run`;
  if (!CHROME_ALLOWED.has(name)) return `the browser tool ${name} is not on the smoke run's allowlist`;
  if (name === 'browser_batch') {
    const actions = Array.isArray(input.actions) ? input.actions : null;
    if (!actions) return 'browser_batch without actions';
    for (const a of actions) {
      if (!a || typeof a !== 'object' || typeof a.name !== 'string') return 'malformed browser_batch action';
      const inner = chromeToolName(a.name);
      if (inner === 'browser_batch') return 'browser_batch cannot be nested';
      const why = checkChrome(inner, a.input && typeof a.input === 'object' ? a.input : {}, guard);
      if (why) return why;
    }
    return null;
  }
  if (name === 'navigate') {
    const url = input.url;
    if (url === 'back' || url === 'forward') return null; // history of a tab that only ever went to the allowed origin
    const origin = navigationOrigin(url, guard.origin);
    if (!origin || origin.toLowerCase() !== String(guard.origin).toLowerCase()) return `navigate outside ${guard.origin} is not allowed`;
  }
  return null;
}

/**
 * The decision for one tool call: null to allow, or the reason to deny.
 * Throws only on a malformed guard configuration (the caller denies).
 */
export function decide(input, guard, platform = process.platform) {
  if (!guard || typeof guard.root !== 'string' || !guard.root) throw new Error('guard configuration without a root');
  // Compared in real form on both sides (e.g. /tmp → /private/tmp on macOS).
  guard = { ...guard, root: realish(guard.root, platform) };
  if (!input || typeof input !== 'object' || typeof input.tool_name !== 'string') return 'malformed hook input';
  const tool = input.tool_name.toLowerCase();
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (NEVER.has(tool)) return `${input.tool_name} is never allowed`;
  if (tool === 'bash') return guard.bash === true ? checkBash(toolInput.command, guard, platform) : 'Bash is not allowed in this phase';
  if (FILE_TOOLS.has(tool)) return checkFileTool(tool, toolInput, guard, platform);
  if (tool.startsWith(CHROME_PREFIX)) return checkChrome(chromeToolName(tool), toolInput, guard);
  return null;
}

/** The guard configuration from the environment; throws when missing or malformed. */
export function guardFromEnv(env = process.env) {
  const raw = env[GUARD_ENV];
  if (!raw) throw new Error(`${GUARD_ENV} is not set`);
  const guard = JSON.parse(raw);
  if (!guard || typeof guard.root !== 'string') throw new Error(`${GUARD_ENV} has no root`);
  return guard;
}
