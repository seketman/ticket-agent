import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Dpapi, isPlatformSupported } from '@primno/dpapi';
import { SECRET_NAME, SecretNotFoundError, type WritableSecretBackend } from './secretStore.js';

/**
 * Windows DPAPI (CurrentUser scope), called in-process through the
 * `@primno/dpapi` N-API addon (CryptProtectData / CryptUnprotectData).
 * No child process is involved: endpoint protection on the runner blocks
 * PowerShell launched from a Node script, which the previous backend used.
 *
 * Each secret lives in `<secretsDir>/<name>.dpapi` as the raw DPAPI blob.
 * Only the Windows user who wrote it can decrypt it.
 *
 * The optional entropy is `ticket-agent/v1/<name>`, so a blob copied to
 * another name's file does not decrypt. It is derived from public values, so
 * it is NOT a defence against another process running as the same Windows
 * user (design.md open item 12).
 */

/** The subset of the DPAPI addon this backend needs; injectable for tests. */
export interface DpapiBindings {
  protectData(data: Uint8Array, optionalEntropy: Uint8Array | null, scope: 'CurrentUser'): Uint8Array;
  unprotectData(data: Uint8Array, optionalEntropy: Uint8Array | null, scope: 'CurrentUser'): Uint8Array;
}

const ENTROPY_PREFIX = 'ticket-agent/v1/';

/** The native addon, or null where DPAPI is unavailable (every non-Windows platform). */
export function nativeDpapi(): DpapiBindings | null {
  return isPlatformSupported ? Dpapi : null;
}

export class DpapiSecretBackend implements WritableSecretBackend {
  constructor(
    private readonly secretsDir: string,
    private readonly dpapi: DpapiBindings | null = nativeDpapi(),
  ) {}

  private file(name: string): string {
    if (!SECRET_NAME.test(name)) throw new Error(`Invalid secret name "${name}": use letters, digits, "-" or "_".`);
    return path.join(this.secretsDir, `${name}.dpapi`);
  }

  private bindings(): DpapiBindings {
    if (!this.dpapi) {
      throw new Error(
        `DPAPI is Windows-only and its native module is not available on this system (${process.platform}). ` +
          'Use an "env:<VAR>" secretRef instead.',
      );
    }
    return this.dpapi;
  }

  async set(name: string, value: string): Promise<void> {
    if (!value) throw new Error('Refusing to store an empty secret.');
    const file = this.file(name);
    const dpapi = this.bindings();
    // Fresh, zero-offset copies: the addon reads the backing memory directly.
    const plain = new Uint8Array(Buffer.from(value, 'utf8'));
    let blob: Uint8Array;
    try {
      blob = dpapi.protectData(plain, entropy(name), 'CurrentUser');
    } catch (err) {
      throw new Error(`DPAPI could not encrypt "dpapi:${name}": ${reason(err)}`);
    } finally {
      plain.fill(0);
    }
    mkdirSync(this.secretsDir, { recursive: true });
    writeFileSync(file, blob, { mode: 0o600 });
  }

  async get(name: string): Promise<string> {
    const file = this.file(name);
    if (!existsSync(file)) {
      throw new SecretNotFoundError(`dpapi:${name}`, `Run "node dist/main.js secret set ${name}".`);
    }
    const dpapi = this.bindings();
    const blob = new Uint8Array(readFileSync(file));
    let plain: Uint8Array;
    try {
      plain = dpapi.unprotectData(blob, entropy(name), 'CurrentUser');
    } catch (err) {
      throw new Error(
        `Secret "dpapi:${name}" could not be decrypted for the current Windows user (${reason(err)}). ` +
          'It may be corrupted, written by another user or machine, or in an older format. ' +
          `Re-run "node dist/main.js secret set ${name}".`,
      );
    }
    const value = Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength).toString('utf8');
    plain.fill(0);
    return value;
  }
}

function entropy(name: string): Uint8Array {
  return new Uint8Array(Buffer.from(ENTROPY_PREFIX + name, 'utf8'));
}

/** The addon's own message (e.g. a Windows error code); never contains secret bytes. */
function reason(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}
