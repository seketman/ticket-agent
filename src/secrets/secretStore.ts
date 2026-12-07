/**
 * Resolves `secretRef` values from config. Secrets are never stored in config
 * and never logged: callers pass resolved values to `Logger.redact`.
 */
export interface SecretStore {
  /** Resolves a ref such as "dpapi:azdo" or "env:AZDO_PAT". Throws if unset. */
  resolve(ref: string): Promise<string>;
}

export interface WritableSecretBackend {
  set(name: string, value: string): Promise<void>;
  get(name: string): Promise<string>;
}

export class SecretNotFoundError extends Error {
  constructor(ref: string, hint: string) {
    super(`Secret "${ref}" is not set. ${hint}`);
    this.name = 'SecretNotFoundError';
  }
}

export const SECRET_NAME = /^[A-Za-z0-9_-]+$/;

/** Shortest value accepted as a token; real PATs are far longer. */
export const MIN_SECRET_LENGTH = 20;

/**
 * Why a value can't be a token, or null if it looks like one. Tokens are a
 * single run of printable characters, so whitespace or a control character
 * means something else was entered: a paste shortcut read as a key, or a
 * command copied over the token in the clipboard. Never quotes the value.
 */
export function secretValueProblem(value: string): string | null {
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return 'the value contains spaces, line breaks or control characters (a paste shortcut may have been read as a key, or the clipboard held something else)';
  }
  if (value.length < MIN_SECRET_LENGTH) return `the value is only ${value.length} characters long; a token is at least ${MIN_SECRET_LENGTH}`;
  return null;
}

/** Routes each ref to its backend by scheme. */
export class CompositeSecretStore implements SecretStore {
  constructor(
    private readonly backends: {
      dpapi?: WritableSecretBackend;
      env?: NodeJS.ProcessEnv;
    },
  ) {}

  async resolve(ref: string): Promise<string> {
    const sep = ref.indexOf(':');
    const scheme = sep > 0 ? ref.slice(0, sep) : '';
    const name = ref.slice(sep + 1);
    switch (scheme) {
      case 'env': {
        const value = this.backends.env?.[name];
        if (!value) throw new SecretNotFoundError(ref, `Set the environment variable ${name}.`);
        return value;
      }
      case 'dpapi': {
        if (!this.backends.dpapi) {
          throw new Error(`Secret "${ref}": DPAPI is only available on Windows. Use an "env:<VAR>" ref for development.`);
        }
        return this.backends.dpapi.get(name);
      }
      default:
        throw new Error(`Unsupported secret ref "${ref}": expected "dpapi:<name>" or "env:<VAR>".`);
    }
  }
}
