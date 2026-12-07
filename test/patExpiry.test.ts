import { describe, expect, it } from 'vitest';
import { patExpiryStatus } from '../src/core/patExpiry.js';

const DAY = 24 * 60 * 60 * 1000;
// Expiry is treated as the start of the given day, UTC.
const EXPIRY = Date.parse('2026-03-10T00:00:00Z');
const at = (ms: number) => new Date(ms);

describe('PAT expiry status', () => {
  it('is ok well before the warning window', () => {
    expect(patExpiryStatus('2026-03-10', 3, at(EXPIRY - 10 * DAY))).toEqual({ status: 'ok', daysLeft: 10 });
  });

  it('is ok one day before the warning window opens', () => {
    expect(patExpiryStatus('2026-03-10', 3, at(EXPIRY - 4 * DAY))).toEqual({ status: 'ok', daysLeft: 4 });
  });

  it('warns exactly warnDays before expiry', () => {
    expect(patExpiryStatus('2026-03-10', 3, at(EXPIRY - 3 * DAY))).toEqual({ status: 'expiring', daysLeft: 3 });
  });

  it('warns with 0 days left in the last day before expiry', () => {
    expect(patExpiryStatus('2026-03-10', 3, at(EXPIRY - 1))).toEqual({ status: 'expiring', daysLeft: 0 });
  });

  it('with warnDays 0 still warns during the last day', () => {
    expect(patExpiryStatus('2026-03-10', 0, at(EXPIRY - 1))).toEqual({ status: 'expiring', daysLeft: 0 });
    expect(patExpiryStatus('2026-03-10', 0, at(EXPIRY - DAY - 1)).status).toBe('ok');
  });

  it('is expired from the first millisecond of the expiry day', () => {
    expect(patExpiryStatus('2026-03-10', 3, at(EXPIRY))).toEqual({ status: 'expired', daysLeft: 0 });
  });

  it('stays expired after the expiry day, with negative days left', () => {
    expect(patExpiryStatus('2026-03-10', 3, at(EXPIRY + 2 * DAY + 1))).toEqual({ status: 'expired', daysLeft: -3 });
  });

  it('throws on an unparseable date', () => {
    expect(() => patExpiryStatus('not-a-date', 3, at(EXPIRY))).toThrow(/Invalid PAT expiry date/);
  });
});
