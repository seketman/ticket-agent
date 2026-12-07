import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ProcessRunner } from '../core/process.js';
import { SECRET_NAME, SecretNotFoundError, type WritableSecretBackend } from './secretStore.js';

/**
 * Windows DPAPI (CurrentUser scope) through Windows PowerShell's
 * ProtectedData class. Node does the file I/O; PowerShell only encrypts or
 * decrypts. Values travel over stdin/stdout as base64, never on the command
 * line, so they don't show up in process listings.
 *
 * Ciphertext lives in `<secretsDir>/<name>.dpapi` and only the Windows user
 * who wrote it can decrypt it.
 */
const PS_PREFIX =
  "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; " +
  '$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
  '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser; ';

const PROTECT = PS_PREFIX + '[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($in, $null, $scope))';
const UNPROTECT =
  PS_PREFIX + '[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($in, $null, $scope))';

const POWERSHELL = 'powershell.exe';
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];

export class DpapiSecretBackend implements WritableSecretBackend {
  constructor(
    private readonly secretsDir: string,
    private readonly run: ProcessRunner,
  ) {}

  private file(name: string): string {
    if (!SECRET_NAME.test(name)) throw new Error(`Invalid secret name "${name}": use letters, digits, "-" or "_".`);
    return path.join(this.secretsDir, `${name}.dpapi`);
  }

  async set(name: string, value: string): Promise<void> {
    if (!value) throw new Error('Refusing to store an empty secret.');
    const file = this.file(name);
    const cipher = await this.powershell(PROTECT, Buffer.from(value, 'utf8').toString('base64'), 'protect');
    mkdirSync(this.secretsDir, { recursive: true });
    writeFileSync(file, cipher + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  async get(name: string): Promise<string> {
    const file = this.file(name);
    if (!existsSync(file)) {
      throw new SecretNotFoundError(`dpapi:${name}`, `Run "node dist/main.js secret set ${name}".`);
    }
    const plain = await this.powershell(UNPROTECT, readFileSync(file, 'utf8').trim(), 'unprotect');
    return Buffer.from(plain, 'base64').toString('utf8');
  }

  private async powershell(script: string, inputBase64: string, op: string): Promise<string> {
    const result = await this.run(POWERSHELL, [...PS_ARGS, script], { input: inputBase64 });
    const out = result.stdout.trim();
    if (result.code !== 0 || !/^[A-Za-z0-9+/=]+$/.test(out)) {
      // stderr comes from PowerShell, not from the secret; still keep it short.
      throw new Error(`DPAPI ${op} failed (exit ${result.code}): ${result.stderr.trim().slice(0, 300)}`);
    }
    return out;
  }
}
