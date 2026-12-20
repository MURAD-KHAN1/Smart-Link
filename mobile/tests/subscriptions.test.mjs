import test from 'node:test';
import assert from 'node:assert/strict';
import { activationDate, expiryPreview, karachiDate, parsePaisa, readSubscription } from '../src/features/subscriptions/validation.ts';

test('dashboard reads the signed-in customer’s saved package and distinguishes absence from a bad response', () => {
  const subscription = {
    id: 'subscription', customerId: 'customer', packageId: 'package', packageName: 'Synthetic 25 Mbps',
    downloadMbps: 25, uploadMbps: 12, monthlyPaisa: 185075, durationDays: 30,
    activationAt: '2026-12-07T19:00:00.000Z', expiresAt: '2027-01-06T19:00:00.000Z',
    remainingDays: 29, remainingFraction: 0.95, subscriptionStatus: 'ACTIVE',
  };
  assert.deepEqual(readSubscription({ subscription }, 'customer'), { ...subscription, discountPaisa: 0, installationPaisa: 0 });
  assert.equal(readSubscription({ subscription: null }, 'customer'), null);
  assert.throws(() => readSubscription({ subscription }, 'other-customer'), /invalid subscription/);
  assert.throws(() => readSubscription({}, 'customer'), /invalid subscription/);
});

test('PKR amounts retain exact minor units and reject rounding or negative fees', () => {
  assert.equal(parsePaisa('1850.75'), 185075);
  assert.equal(parsePaisa('0.01'), 1);
  assert.equal(parsePaisa('100.1'), 10010);
  assert.equal(parsePaisa('0'), 0);
  for (const value of ['-1', '1.001', '1e3', '', 'NaN', '1,000', 'Infinity']) assert.ok(Number.isNaN(parsePaisa(value)));
});
test('activation and expiry previews consistently use midnight Karachi', () => {
  assert.equal(activationDate('2026-12-06'), '2026-12-05T19:00:00.000Z');
  assert.equal(expiryPreview('2026-12-06', 30), '2027-01-04T19:00:00.000Z');
  assert.equal(expiryPreview('2028-02-29', 1), '2028-02-29T19:00:00.000Z');
});
test('default form dates stay in YYYY-MM-DD across midnight in Karachi', () => {
  assert.equal(karachiDate(new Date('2026-12-06T18:59:59Z')), '2026-12-06');
  assert.equal(karachiDate(new Date('2026-12-06T19:00:00Z')), '2026-12-07');
});
test('invalid calendar dates cannot be silently normalized into other months', () => {
  for (const date of ['2026-02-29', '2026-04-31', '2026-13-01', '06/12/2026', '', '2026-12-06T00:00:00Z']) {
    assert.throws(() => activationDate(date));
    assert.equal(expiryPreview(date, 30), null);
  }
});
