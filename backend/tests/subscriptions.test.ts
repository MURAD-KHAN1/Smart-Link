import { describe, expect, it } from 'vitest';
import { DAY_MS, packageNameKey, subscriptionTiming } from '../src/services/subscriptionService.js';

describe('subscription server time', () => {
  const now = new Date('2026-12-06T00:00:00Z');
  const start = new Date(now.getTime() - 20 * DAY_MS);
  it.each([
    [-1, 'EXPIRED', 0], [0, 'EXPIRED', 0], [1, 'EXPIRING_SOON', 1],
    [3 * DAY_MS, 'EXPIRING_SOON', 3], [3 * DAY_MS + 1, 'ACTIVE', 4],
  ])('classifies the expiry boundary %s', (offset, status, days) => {
    const result = subscriptionTiming({ activationAt: start, expiresAt: new Date(now.getTime() + Number(offset)) }, now);
    expect(result.subscriptionStatus).toBe(status);
    expect(result.remainingDays).toBe(days);
    expect(result.serverNow).toBe(now.toISOString());
    expect(result.remainingFraction).toBeGreaterThanOrEqual(0);
    expect(result.remainingFraction).toBeLessThanOrEqual(1);
  });
  it('caps scheduled remaining days at purchased validity', () => {
    const result = subscriptionTiming({ activationAt: new Date(now.getTime() + 10 * DAY_MS), expiresAt: new Date(now.getTime() + 40 * DAY_MS) }, now);
    expect(result).toMatchObject({ subscriptionStatus: 'SCHEDULED', remainingDays: 30, remainingFraction: 1 });
  });
  it('uses instants consistently across the Karachi date boundary', () => {
    const expiry = new Date('2026-12-06T00:00:00+05:00');
    expect(subscriptionTiming({ activationAt: start, expiresAt: expiry }, new Date('2026-12-05T19:00:00Z')).subscriptionStatus).toBe('EXPIRED');
  });
  it('normalizes package names for duplicate prevention', () => {
    expect(packageNameKey('  Home   PLUS ')).toBe(packageNameKey('home plus'));
  });
  it('shows a full validity ring after renewal following a long expired gap', () => {
    const result = subscriptionTiming({ activationAt: new Date('2025-01-01Z'), expiresAt: new Date(now.getTime() + 30 * DAY_MS), durationDays: 30 }, now);
    expect(result).toMatchObject({ subscriptionStatus: 'ACTIVE', remainingDays: 30, remainingFraction: 1 });
  });
});
