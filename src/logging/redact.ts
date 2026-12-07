/**
 * Process-wide secret redaction for output that does not go through a
 * Logger, such as the CLI's top-level error message.
 */

/** Shorter values would mangle ordinary text; real secrets are never that short. */
export const MIN_SECRET_LENGTH = 8;

const registered = new Set<string>();

/**
 * The forms a secret can leak in: the value itself and the HTTP Basic
 * credential built from it (empty user, secret as password), as it appears
 * after "Authorization: Basic ".
 */
export function secretVariants(secret: string): string[] {
  if (secret.length < MIN_SECRET_LENGTH) return [];
  return [secret, Buffer.from(`:${secret}`, 'utf8').toString('base64')];
}

/** Replaces every variant of every secret in `set` with "[redacted]". */
export function scrubSecrets(text: string, set: Iterable<string>): string {
  let out = text;
  for (const s of set) out = out.split(s).join('[redacted]');
  return out;
}

/** Registers a secret (and its variants) with the process-wide redactor. */
export function registerSecret(secret: string): void {
  for (const v of secretVariants(secret)) registered.add(v);
}

/** Applies the process-wide redactor. */
export function redactText(text: string): string {
  return scrubSecrets(text, registered);
}
