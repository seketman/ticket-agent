import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  decodeText,
  findForbiddenTerms,
  isBinaryAllowed,
  loadForbiddenTerms,
  // @ts-expect-error plain JS module without type declarations
} from '../scripts/lib/forbidden-terms.mjs';
// @ts-expect-error plain JS module without type declarations
import { installHooks } from '../scripts/lib/install-hooks.mjs';
import { warnIfHooksMissing } from '../src/core/hooksCheck.js';
import { silentLogger } from './helpers/fixtures.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'forbidden-terms.mjs');

/** Isolated from the user's git config: no global hooks, fixed identity. */
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(tmpdir(), 'ta-no-global-gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

const git = (dir: string, args: string[], input?: string, env: NodeJS.ProcessEnv = GIT_ENV) =>
  execFileSync('git', args, { cwd: dir, env, input: input ?? '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000 }).trim();

function tempRepo(config?: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ta-hook-'));
  git(dir, ['init', '-q', '-b', 'main']);
  if (config !== undefined) writeFileSync(path.join(dir, 'config.local.json'), JSON.stringify(config));
  return dir;
}

function stage(dir: string, file: string, content: string | Buffer) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
  git(dir, ['add', '--', file]);
}

function commit(dir: string, file: string, content: string | Buffer, message = 'chore: change') {
  stage(dir, file, content);
  git(dir, ['commit', '-q', '--no-verify', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function runHook(dir: string, args: string[] = [], input?: string, env: NodeJS.ProcessEnv = GIT_ENV) {
  // A bounded wait: a stuck child must fail the test, not freeze the worker (spawnSync blocks timers).
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, env, input: input ?? '', encoding: 'utf8', timeout: 30_000 });
}

/** A copy of the hooks and their scripts in `dir`, installed the way `npm install` does. */
function installRealHooks(dir: string) {
  cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  cpSync(path.join(ROOT, '.githooks'), path.join(dir, '.githooks'), { recursive: true });
  expect(installHooks(dir)).toEqual({ installed: true });
}

const ZERO = '0'.repeat(40);
const utf16le = (s: string, bom = true) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(s, 'utf16le')]);
const utf16be = (s: string, bom = true) => {
  const body = Buffer.from(s, 'utf16le').swap16();
  return Buffer.concat([bom ? Buffer.from([0xfe, 0xff]) : Buffer.alloc(0), body]);
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x01, 0x02]);

describe('forbidden terms: matching', () => {
  it('matches case-insensitively and reports line numbers', () => {
    const hits = findForbiddenTerms('first line\nWorks for ACME-Secret here\nlast', ['acme-secret']);
    expect(hits).toEqual([{ term: 'acme-secret', line: 2 }]);
  });

  it.each(['Acme Secret', 'acme_secret', 'AcmeSecret', 'acme-secret', 'ACME.SECRET', 'acme -- secret', 'x/acme/secret/y'])(
    'ignores separators: "%s" matches acme-secret',
    (text) => {
      expect(findForbiddenTerms(text, ['acme-secret'])).toHaveLength(1);
    },
  );

  it('separators in the term itself do not matter either', () => {
    expect(findForbiddenTerms('built by acme-secret', ['Acme Secret'])).toHaveLength(1);
    expect(findForbiddenTerms('built by acme-secret', ['acme_secret'])).toHaveLength(1);
  });

  it('finds nothing in clean text', () => {
    expect(findForbiddenTerms('placeholder <org> only; acme alone; secret alone', ['acme-secret'])).toEqual([]);
  });

  it('fails closed on a missing file, an empty list or placeholders', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-terms-'));
    expect(loadForbiddenTerms(path.join(dir, 'config.local.json')).ok).toBe(false);
    const file = path.join(dir, 'c.json');
    writeFileSync(file, JSON.stringify({ forbiddenTerms: [] }));
    expect(loadForbiddenTerms(file).ok).toBe(false);
    writeFileSync(file, JSON.stringify({ forbiddenTerms: ['<client-name>'] }));
    expect(loadForbiddenTerms(file).ok).toBe(false);
    writeFileSync(file, JSON.stringify({ forbiddenTerms: ['acme-secret'], forbiddenTermsBinaryAllow: 'docs/*.png' }));
    expect(loadForbiddenTerms(file).ok).toBe(false);
    writeFileSync(file, JSON.stringify({ forbiddenTerms: ['acme-secret'] }));
    expect(loadForbiddenTerms(file)).toEqual({ ok: true, terms: ['acme-secret'], binaryAllow: [] });
  });
});

describe('forbidden terms: decoding', () => {
  it('decodes UTF-16 LE and BE, with and without a BOM', () => {
    const text = 'line one\nbuilt for Acme Secret\n';
    expect(decodeText(utf16le(text))).toBe(text);
    expect(decodeText(utf16be(text))).toBe(text);
    expect(decodeText(utf16le(text, false))).toBe(text);
    expect(decodeText(utf16be(text, false))).toBe(text);
  });

  it('strips a UTF-8 BOM', () => {
    expect(decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hello')]))).toBe('hello');
  });

  it('returns null for real binaries', () => {
    expect(decodeText(PNG)).toBeNull();
    expect(decodeText(Buffer.from([0x00, 0x00, 0x00, 0x01, 0xff, 0x10, 0x00, 0x7f]))).toBeNull();
  });

  it('matches allowlist globs', () => {
    expect(isBinaryAllowed('docs/img/logo.png', ['*.png'])).toBe(true);
    expect(isBinaryAllowed('docs/img/logo.png', ['docs/**/*.png'])).toBe(true);
    expect(isBinaryAllowed('docs/logo.png', ['docs/**/*.png'])).toBe(true);
    expect(isBinaryAllowed('src/logo.png', ['docs/*.png'])).toBe(false);
    expect(isBinaryAllowed('docs/logo.pngx', ['*.png'])).toBe(false);
  });
});

describe('forbidden terms: pre-commit against a real index', () => {
  const config = { forbiddenTerms: ['acme-secret', 'Example Corp'] };

  it('passes clean staged content', () => {
    const dir = tempRepo(config);
    stage(dir, 'readme.md', 'Nothing to see here.\n');
    expect(runHook(dir).status).toBe(0);
  });

  it('rejects staged content with a term in any case or spelling', () => {
    const dir = tempRepo(config);
    stage(dir, 'notes.md', 'line one\nbuilt for EXAMPLE_CORP\n');
    const res = runHook(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('notes.md:2');
  });

  it('rejects a term in a staged path', () => {
    const dir = tempRepo(config);
    stage(dir, 'AcmeSecret/notes.txt', 'clean\n');
    const res = runHook(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('path AcmeSecret/notes.txt');
  });

  it('checks the staged version, not the working tree', () => {
    const dir = tempRepo(config);
    stage(dir, 'a.txt', 'acme-secret\n');
    writeFileSync(path.join(dir, 'a.txt'), 'clean now but not staged\n');
    expect(runHook(dir).status).toBe(1);
  });

  it('finds terms in UTF-16 files', () => {
    const dir = tempRepo(config);
    stage(dir, 'le.txt', utf16le('clean\r\nfor Acme Secret\r\n'));
    stage(dir, 'be.txt', utf16be('for acme_secret\n', false));
    stage(dir, 'ok.txt', utf16le('clean text only\n'));
    const res = runHook(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('le.txt:2');
    expect(res.stderr).toContain('be.txt:1');
    expect(res.stderr).not.toContain('ok.txt');
  });

  it('fails closed on binaries it cannot scan, listing them', () => {
    const dir = tempRepo(config);
    stage(dir, 'img/logo.png', PNG);
    stage(dir, 'readme.md', 'clean\n');
    const res = runHook(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/binary and can't be scanned/);
    expect(res.stderr).toContain('img/logo.png');
    expect(res.stderr).toContain('forbiddenTermsBinaryAllow');
  });

  it('accepts allowlisted binaries but still checks their paths', () => {
    const dir = tempRepo({ ...config, forbiddenTermsBinaryAllow: ['img/*.png'] });
    stage(dir, 'img/logo.png', PNG);
    expect(runHook(dir).status).toBe(0);
    stage(dir, 'img/acme-secret.png', PNG);
    const res = runHook(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('path img/acme-secret.png');
  });

  it('fails closed when config.local.json is missing', () => {
    const dir = tempRepo();
    stage(dir, 'a.txt', 'clean\n');
    const res = runHook(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/config\.local\.json not found/);
  });
});

describe('forbidden terms: commit-msg', () => {
  const config = { forbiddenTerms: ['acme-secret'] };

  it('rejects a term in the message, including "#" lines that git may keep', () => {
    const dir = tempRepo(config);
    const msg = path.join(dir, 'MSG');
    writeFileSync(msg, 'feat: add poller\n# comment line\n');
    expect(runHook(dir, ['--message', msg]).status).toBe(0);
    writeFileSync(msg, 'feat: poller for Acme Secret\n');
    expect(runHook(dir, ['--message', msg]).status).toBe(1);
    // With --cleanup=verbatim (or -m without an editor) this line is committed; the hook can't tell, so it rejects.
    writeFileSync(msg, 'feat: add poller\n# acme-secret\n');
    expect(runHook(dir, ['--message', msg]).status).toBe(1);
  });

  it('rejects a forbidden term in the author or committer identity', () => {
    const dir = tempRepo(config);
    const msg = path.join(dir, 'MSG');
    writeFileSync(msg, 'feat: add poller\n');
    const author = runHook(dir, ['--message', msg], '', { ...GIT_ENV, GIT_AUTHOR_EMAIL: 'dev@acme-secret.example.com' });
    expect(author.status).toBe(1);
    expect(author.stderr).toContain('author identity');
    const committer = runHook(dir, ['--message', msg], '', { ...GIT_ENV, GIT_COMMITTER_NAME: 'Acme Secret Bot' });
    expect(committer.status).toBe(1);
    expect(committer.stderr).toContain('committer identity');
    expect(committer.stderr).not.toContain('author identity');
  });

  it('blocks a real git commit made with a leaking --author through the installed hook', () => {
    const dir = tempRepo(config);
    installRealHooks(dir);
    stage(dir, 'a.txt', 'clean\n');
    const res = spawnSync('git', ['commit', '-q', '-m', 'chore: add a file', '--author', 'Someone <someone@acme-secret.example.com>'], {
      cwd: dir,
      env: GIT_ENV,
      encoding: 'utf8',
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('author identity');
    expect(spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: dir, env: GIT_ENV }).status).not.toBe(0);
    git(dir, ['commit', '-q', '-m', 'chore: add a file']); // the same commit with a clean identity goes through
  });
});

describe('forbidden terms: pre-push', () => {
  const config = { forbiddenTerms: ['acme-secret'] };

  function withRemote() {
    const remote = mkdtempSync(path.join(tmpdir(), 'ta-remote-'));
    git(remote, ['init', '-q', '--bare', '-b', 'main']);
    const dir = tempRepo(config);
    git(dir, ['remote', 'add', 'origin', remote]);
    return { dir, remote };
  }

  const prePush = (dir: string, updates: string) => runHook(dir, ['--pre-push', 'origin', 'unused-url'], updates);

  it('passes clean new commits on a new branch', () => {
    const { dir } = withRemote();
    const sha = commit(dir, 'a.txt', 'clean\n');
    expect(prePush(dir, `refs/heads/main ${sha} refs/heads/main ${ZERO}\n`).status).toBe(0);
  });

  it('rejects a term in a file of any new commit, not only the tip', () => {
    const { dir } = withRemote();
    commit(dir, 'a.txt', 'acme secret leaked\n');
    commit(dir, 'a.txt', 'cleaned up\n');
    const tip = git(dir, ['rev-parse', 'HEAD']);
    const res = prePush(dir, `refs/heads/main ${tip} refs/heads/main ${ZERO}\n`);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/[0-9a-f]{10}:a\.txt:1/);
  });

  it('rejects a term in a commit message, "#" lines included', () => {
    const { dir } = withRemote();
    stage(dir, 'a.txt', 'clean\n');
    git(dir, ['commit', '-q', '--no-verify', '--cleanup=verbatim', '-m', 'feat: x\n\n# AcmeSecret']);
    const tip = git(dir, ['rev-parse', 'HEAD']);
    const res = prePush(dir, `refs/heads/main ${tip} refs/heads/main ${ZERO}\n`);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/commit [0-9a-f]{10} message:3/);
  });

  it('rejects a term in the branch name', () => {
    const { dir } = withRemote();
    const sha = commit(dir, 'a.txt', 'clean\n');
    const res = prePush(dir, `refs/heads/feature/acme_secret ${sha} refs/heads/feature/acme_secret ${ZERO}\n`);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('ref feature/acme_secret');
  });

  it('only checks commits the remote does not have yet', () => {
    const { dir } = withRemote();
    commit(dir, 'old.txt', 'acme-secret from before the term was listed\n');
    git(dir, ['push', '-q', '--no-verify', 'origin', 'main']);
    const base = git(dir, ['rev-parse', 'HEAD']);
    const tip = commit(dir, 'new.txt', 'clean\n');
    expect(prePush(dir, `refs/heads/main ${tip} refs/heads/main ${base}\n`).status).toBe(0);
  });

  it('fails closed on unscannable binaries in pushed commits', () => {
    const { dir } = withRemote();
    const sha = commit(dir, 'logo.png', PNG);
    const res = prePush(dir, `refs/heads/main ${sha} refs/heads/main ${ZERO}\n`);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('logo.png');
  });

  it('rejects a forbidden term in the author or committer of a new commit', () => {
    const { dir } = withRemote();
    stage(dir, 'a.txt', 'clean\n');
    git(dir, ['commit', '-q', '--no-verify', '-m', 'chore: clean'], undefined, { ...GIT_ENV, GIT_AUTHOR_NAME: 'AcmeSecret Dev' });
    stage(dir, 'b.txt', 'clean\n');
    git(dir, ['commit', '-q', '--no-verify', '-m', 'chore: clean'], undefined, { ...GIT_ENV, GIT_COMMITTER_EMAIL: 'ci@acme-secret.example.com' });
    const tip = git(dir, ['rev-parse', 'HEAD']);
    const res = prePush(dir, `refs/heads/main ${tip} refs/heads/main ${ZERO}\n`);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/commit [0-9a-f]{10} author/);
    expect(res.stderr).toMatch(/commit [0-9a-f]{10} committer/);
  });

  it('ignores ref deletions', () => {
    const { dir } = withRemote();
    commit(dir, 'a.txt', 'clean\n');
    expect(prePush(dir, `(delete) ${ZERO} refs/heads/old ${'1'.repeat(40)}\n`).status).toBe(0);
  });

  it('blocks a real git push through the installed hook', () => {
    const { dir, remote } = withRemote();
    installRealHooks(dir);
    commit(dir, 'notes.md', 'for Acme-Secret\n'); // --no-verify skips the commit hooks, not pre-push
    const push = spawnSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir, env: GIT_ENV, encoding: 'utf8' });
    expect(push.status).not.toBe(0);
    expect(push.stderr).toContain('push rejected');
    expect(spawnSync('git', ['rev-parse', '--verify', '-q', 'refs/heads/main'], { cwd: remote, env: GIT_ENV }).status).not.toBe(0);
  });
});

describe('hook installation', () => {
  it('installs into a git checkout of the package', () => {
    const dir = tempRepo();
    mkdirSync(path.join(dir, '.githooks'));
    writeFileSync(path.join(dir, '.githooks', 'pre-commit'), '#!/bin/sh\n');
    expect(installHooks(dir)).toEqual({ installed: true });
    expect(git(dir, ['config', '--local', 'core.hooksPath'])).toBe('.githooks');
  });

  it('skips, without throwing, outside a git repository (e.g. a tarball install)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-nogit-'));
    const result = installHooks(dir);
    expect(result.installed).toBe(false);
    expect(result.reason).toMatch(/not inside a git work tree/);
  });

  it('skips when the package is nested inside another repository', () => {
    const outer = tempRepo();
    const pkg = path.join(outer, 'node_modules', 'ticket-agent');
    mkdirSync(path.join(pkg, '.githooks'), { recursive: true });
    const result = installHooks(pkg);
    expect(result.installed).toBe(false);
    expect(result.reason).toMatch(/not the top level/);
    expect(spawnSync('git', ['config', '--local', 'core.hooksPath'], { cwd: outer, env: GIT_ENV }).status).not.toBe(0);
  });

  it('leaves a foreign core.hooksPath alone unless asked to replace it', () => {
    const dir = tempRepo();
    mkdirSync(path.join(dir, '.githooks'));
    git(dir, ['config', '--local', 'core.hooksPath', '.husky']);
    const skipped = installHooks(dir);
    expect(skipped.installed).toBe(false);
    expect(skipped.reason).toMatch(/already set to "\.husky"/);
    expect(git(dir, ['config', '--local', 'core.hooksPath'])).toBe('.husky');

    expect(installHooks(dir, { replace: true })).toEqual({ installed: true, replaced: '.husky' });
    expect(git(dir, ['config', '--local', 'core.hooksPath'])).toBe('.githooks');
    expect(installHooks(dir)).toEqual({ installed: true }); // already ours: nothing replaced
  });

  it('the prepare path (--if-git) skips a foreign core.hooksPath; hooks:install replaces it and says so', () => {
    const dir = tempRepo();
    cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
    cpSync(path.join(ROOT, '.githooks'), path.join(dir, '.githooks'), { recursive: true });
    git(dir, ['config', '--local', 'core.hooksPath', 'custom-hooks']);
    const setup = path.join(dir, 'scripts', 'setup-hooks.mjs');

    const prepare = spawnSync(process.execPath, [setup, '--if-git'], { cwd: dir, env: GIT_ENV, encoding: 'utf8' });
    expect(prepare.status).toBe(0);
    expect(prepare.stdout).toMatch(/Hooks not installed: core\.hooksPath is already set to "custom-hooks"/);
    expect(git(dir, ['config', '--local', 'core.hooksPath'])).toBe('custom-hooks');

    const explicit = spawnSync(process.execPath, [setup], { cwd: dir, env: GIT_ENV, encoding: 'utf8' });
    expect(explicit.status).toBe(0);
    expect(explicit.stdout).toContain('Replaced core.hooksPath "custom-hooks"');
    expect(git(dir, ['config', '--local', 'core.hooksPath'])).toBe('.githooks');
  });

  it('the setup script exits 0 with --if-git outside a repository and 1 without it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-nogit-'));
    cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
    const setup = path.join(dir, 'scripts', 'setup-hooks.mjs');
    expect(spawnSync(process.execPath, [setup, '--if-git'], { cwd: dir, env: GIT_ENV }).status).toBe(0);
    expect(spawnSync(process.execPath, [setup], { cwd: dir, env: GIT_ENV }).status).toBe(1);
  });
});

describe('hooks startup warning', () => {
  const warnings = (dir: string) => {
    const logger = silentLogger();
    warnIfHooksMissing(dir, logger);
    return logger.lines.filter((l) => l.event === 'hooks.not-installed');
  };

  it('warns in a checkout of the package whose core.hooksPath is not .githooks', () => {
    const dir = tempRepo();
    expect(warnings(dir)).toEqual([expect.objectContaining({ level: 'warn', data: expect.objectContaining({ coreHooksPath: null }) })]);
    git(dir, ['config', '--local', 'core.hooksPath', '.husky']);
    expect(warnings(dir)).toHaveLength(1);
  });

  it('is silent once the hooks are installed, and outside a checkout of the package', () => {
    const dir = tempRepo();
    git(dir, ['config', '--local', 'core.hooksPath', '.githooks']);
    expect(warnings(dir)).toEqual([]);
    expect(warnings(mkdtempSync(path.join(tmpdir(), 'ta-nogit-')))).toEqual([]);
    const nested = path.join(tempRepo(), 'node_modules', 'ticket-agent');
    mkdirSync(nested, { recursive: true });
    expect(warnings(nested)).toEqual([]);
  });
});
