const DAY_MS = 24 * 60 * 60 * 1000;

export type PatExpiryStatus =
  | { status: 'ok'; daysLeft: number }
  | { status: 'expiring'; daysLeft: number }
  | { status: 'expired'; daysLeft: number };

/**
 * `expiresAt` is the date DevOps showed when the PAT was created ("yyyy-MM-dd").
 * The token is treated as expired from the start of that day (UTC), to stay on
 * the safe side of the exact expiry time.
 */
export function patExpiryStatus(expiresAt: string, warnDays: number, now: Date): PatExpiryStatus {
  const expiry = Date.parse(`${expiresAt}T00:00:00Z`);
  if (Number.isNaN(expiry)) throw new Error(`Invalid PAT expiry date "${expiresAt}"`);
  const daysLeft = Math.floor((expiry - now.getTime()) / DAY_MS);
  if (now.getTime() >= expiry) return { status: 'expired', daysLeft };
  if (daysLeft <= warnDays) return { status: 'expiring', daysLeft };
  return { status: 'ok', daysLeft };
}
