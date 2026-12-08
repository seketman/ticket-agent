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

/** Credentials embedded in a URL ("https://user:token@host") become "https://[redacted]@host". */
export function scrubUrlCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@');
}

/** Applies the process-wide redactor, plus URL credentials. */
export function redactText(text: string): string {
  return scrubUrlCredentials(scrubSecrets(text, registered));
}

/** A short, redacted excerpt of external output (git or model stderr) for errors, logs and emails. */
export const EXCERPT_CHARS = 300;
export function excerpt(text: string, max = EXCERPT_CHARS): string {
  // Control characters first: a secret split by them is whole again before the redactor looks.
  const clean = redactText(text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')).trim();
  return clean.length > max ? `…${clean.slice(-max)}` : clean;
}

/** Text from the tracker or the model, made safe for a terminal: control characters (and so escape sequences) become "?". */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}
