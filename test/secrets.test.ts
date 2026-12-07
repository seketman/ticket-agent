import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createJsonlLogger } from '../src/logging/logger.js';
import { type DpapiBindings, DpapiSecretBackend } from '../src/secrets/dpapi.js';
import { CompositeSecretStore, SecretNotFoundError, secretValueProblem } from '../src/secrets/secretStore.js';

const MAGIC = Buffer.from('FAKEDPAPI');

/**
 * Fake DPAPI: the "blob" is MAGIC, the entropy length and bytes, then the
 * reversed plaintext. Unprotect fails, like the real API, on a foreign blob or
 * different entropy.
 */
function fakeDpapi(): DpapiBindings & { scopes: string[] } {
  const scopes: string[] = [];
  return {
    scopes,
    protectData(data, entropy, scope) {
      scopes.push(scope);
      const e = Buffer.from(entropy ?? new Uint8Array());
      return Buffer.concat([MAGIC, Buffer.from([e.length]), e, Buffer.from(data).reverse()]);
    },
    unprotectData(blob, entropy, scope) {
      scopes.push(scope);
      const b = Buffer.from(blob);
      const e = Buffer.from(entropy ?? new Uint8Array());
      const len = b[MAGIC.length];
      const stored = b.subarray(MAGIC.length + 1, MAGIC.length + 1 + (len ?? 0));
      if (!b.subarray(0, MAGIC.length).equals(MAGIC) || len === undefined || !stored.equals(e)) {
        throw new Error('Encryption/Decryption failed. Error code: 13');
      }
      return Buffer.from(b.subarray(MAGIC.length + 1 + len)).reverse();
    },
  };
}

function tempSecretsDir(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), 'ta-secrets-')), 'secrets');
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

  it('round-trips through DPAPI in CurrentUser scope, storing only the blob', async () => {
    const dir = tempSecretsDir();
    const dpapi = fakeDpapi();
    const backend = new DpapiSecretBackend(dir, dpapi);

    await backend.set('azdo', 'super-secret-pat-ü');
    const file = path.join(dir, 'azdo.dpapi');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file).includes(Buffer.from('super-secret-pat-ü'))).toBe(false);

    const store = new CompositeSecretStore({ dpapi: backend });
    expect(await store.resolve('dpapi:azdo')).toBe('super-secret-pat-ü');
    expect(new Set(dpapi.scopes)).toEqual(new Set(['CurrentUser']));
  });

  it('binds each blob to its secret name through the entropy', async () => {
    const dir = tempSecretsDir();
    const backend = new DpapiSecretBackend(dir, fakeDpapi());
    await backend.set('azdo', 'super-secret-pat');
    copyFileSync(path.join(dir, 'azdo.dpapi'), path.join(dir, 'graph.dpapi'));

    const err = await backend.get('graph').then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/could not be decrypted.*Re-run "node dist\/main\.js secret set graph"/);
    expect(err?.message).not.toContain('super-secret-pat');
  });

  it('asks to re-run "secret set" when the file is corrupted', async () => {
    const dir = tempSecretsDir();
    const backend = new DpapiSecretBackend(dir, fakeDpapi());
    await backend.set('azdo', 'super-secret-pat');
    writeFileSync(path.join(dir, 'azdo.dpapi'), 'not a DPAPI blob\n');
    await expect(backend.get('azdo')).rejects.toThrow(/could not be decrypted.*secret set azdo/);
  });

  it.skipIf(process.platform === 'win32')('reports that DPAPI is Windows-only when the native module is unavailable', async () => {
    const backend = new DpapiSecretBackend(tempSecretsDir());
    await expect(backend.set('azdo', 'x')).rejects.toThrow(/DPAPI is Windows-only/);
    await expect(new DpapiSecretBackend(tempSecretsDir(), null).set('azdo', 'x')).rejects.toThrow(/DPAPI is Windows-only/);
  });

  it('rejects path-like secret names and reports unset secrets', async () => {
    const backend = new DpapiSecretBackend(tempSecretsDir(), fakeDpapi());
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

describe('secretValueProblem', () => {
  it.each([
    ['a token-shaped value', 'A'.repeat(84), false],
    ['a GitHub fine-grained token shape', 'github_pat_' + 'x'.repeat(82), false],
    ['a Ctrl+V read as a key', '\u0016', true],
    ['a command copied over the token', 'Get-Clipboard | node dist\\main.js secret set azdo', true],
    ['several lines', 'line-one-is-long-enough\nline-two', true],
    ['a tab', 'abcdefghij\tabcdefghij', true],
    ['a too-short value', 'abc123', true],
    ['19 characters', 'x'.repeat(19), true],
    ['exactly 20 characters', 'x'.repeat(20), false],
    ['a DEL character', 'x'.repeat(20) + '\u007f', true],
    ['a non-breaking space', 'x'.repeat(20) + ' ', true],
  ])('%s -> rejected = %s', (_label, value, rejected) => {
    const problem = secretValueProblem(value as string);
    expect(problem !== null).toBe(rejected);
    if (problem) expect(problem).not.toContain(value as string);
  });
});
