import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProcessRunner } from '../src/core/process.js';
import { createJsonlLogger } from '../src/logging/logger.js';
import { DpapiSecretBackend } from '../src/secrets/dpapi.js';
import { CompositeSecretStore, SecretNotFoundError } from '../src/secrets/secretStore.js';

/** Fake PowerShell: "encrypts" by reversing the base64 payload; records argv and stdin. */
function fakePowershell() {
  const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const run: ProcessRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input });
    const script = args[args.length - 1]!;
    const input = (opts?.input ?? '').trim();
    const out = Buffer.from(Buffer.from(input, 'base64').reverse()).toString('base64');
    expect(script).toMatch(script.includes('::Unprotect(') ? /Unprotect/ : /Protect/);
    return { code: 0, stdout: out + '\r\n', stderr: '' };
  };
  return { run, calls };
}

describe('secret store', () => {
  it('resolves env refs and reports unset ones', async () => {
    const store = new CompositeSecretStore({ env: { AZDO_PAT: 'value-from-env' } });
    expect(await store.resolve('env:AZDO_PAT')).toBe('value-from-env');
    await expect(store.resolve('env:MISSING')).rejects.toBeInstanceOf(SecretNotFoundError);
  });

  it('explains that dpapi refs need Windows', async () => {
    await expect(new CompositeSecretStore({ env: {} }).resolve('dpapi:azdo')).rejects.toThrow(/only available on Windows/);
  });

  it('round-trips through DPAPI without putting the secret on the command line', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-secrets-'));
    const { run, calls } = fakePowershell();
    const backend = new DpapiSecretBackend(path.join(dir, 'secrets'), run);

    await backend.set('azdo', 'super-secret-pat');
    const file = path.join(dir, 'secrets', 'azdo.dpapi');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).not.toContain('super-secret-pat');

    const store = new CompositeSecretStore({ dpapi: backend });
    expect(await store.resolve('dpapi:azdo')).toBe('super-secret-pat');

    for (const c of calls) {
      expect(c.cmd).toBe('powershell.exe');
      expect(c.args.join(' ')).not.toContain('super-secret-pat');
      expect(c.args.join(' ')).not.toContain(Buffer.from('super-secret-pat').toString('base64'));
    }
  });

  it('rejects path-like secret names and reports unset secrets', async () => {
    const backend = new DpapiSecretBackend(mkdtempSync(path.join(tmpdir(), 'ta-secrets-')), fakePowershell().run);
    await expect(backend.set('../escape', 'x')).rejects.toThrow(/Invalid secret name/);
    await expect(backend.get('missing')).rejects.toThrow(/secret set missing/);
  });
});

describe('logger', () => {
  it('writes JSONL and redacts registered secrets', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ta-logs-'));
    const logger = createJsonlLogger({ dir, console: false });
    logger.redact('super-secret-pat');
    logger.info('test.event', { detail: 'token super-secret-pat leaked?' });
    const lines = readFileSync(path.join(dir, 'orchestrator.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed).toMatchObject({ level: 'info', event: 'test.event', detail: 'token [redacted] leaked?' });
  });
});
