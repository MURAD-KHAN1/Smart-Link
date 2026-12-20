import test from 'node:test';
import assert from 'node:assert/strict';
import { registerCustomer } from '../src/features/auth/customer-registration.ts';

const customer = { customerId: 'synthetic-customer', status: 'ACTIVE', delivery: 'not_applicable' };
const details = { name: 'Synthetic Aman', phone: '03001234567', initialPassword: 'synthetic password' };
const subscription = { packageId: 'synthetic-package', activationAt: '2026-12-06T19:00:00.000Z' };
const confirmed = { ...customer, subscription: { id: 'synthetic-subscription', packageId: subscription.packageId, packageName: 'Synthetic plan' } };

test('selected package and activation are sent with customer creation without an address', async () => {
  const calls = [];
  const saved = await registerCustomer(async (path, options) => { calls.push({ path, ...options }); return confirmed; }, details, subscription);
  assert.deepEqual(calls, [{ path: '/auth/customers', body: { ...details, initialSubscription: subscription } }]);
  assert.equal(saved.customer.customerId, customer.customerId);
  assert.equal(saved.customer.subscription.packageName, 'Synthetic plan');
  assert.equal(saved.assignmentNotice, '');
});

test('customer creation accepts a city as its only address field', async () => {
  const payload = { ...details, city: 'Lahore' };
  await registerCustomer(async (_path, options) => {
    assert.deepEqual(options.body, payload);
    return customer;
  }, payload);
});

test('failed atomic creation reports failure without attempting a separate assignment or photo', async () => {
  let calls = 0;
  await assert.rejects(registerCustomer(async () => { calls++; throw new Error('Synthetic transaction failure'); }, details, subscription, 'synthetic-image'), /transaction failure/);
  assert.equal(calls, 1);
});

test('photo failure retains the saved customer for profile retry without duplicate creation', async () => {
  const calls = [];
  const saved = await registerCustomer(async (path) => {
    calls.push(path);
    if (path.endsWith('/photo')) throw new Error('Synthetic upload failure');
    return confirmed;
  }, details, subscription, 'synthetic-image');
  assert.deepEqual(calls, ['/auth/customers', '/auth/customers/synthetic-customer/photo']);
  assert.deepEqual(saved.customer, confirmed);
  assert.match(saved.photoError, /photo could not be uploaded/);
});

test('older creation response is checked against the persisted assignment', async () => {
  const calls = [];
  const saved = await registerCustomer(async path => {
    calls.push(path);
    return path.endsWith('/subscription') ? { subscription: confirmed.subscription } : customer;
  }, details, subscription);
  assert.deepEqual(calls, ['/auth/customers', '/auth/customers/synthetic-customer/subscription']);
  assert.deepEqual(saved.customer, confirmed);
  assert.equal(saved.assignmentNotice, '');
});

test('unconfirmed assignment keeps the saved customer available for retry', async () => {
  for (const subscriptionResponse of [null, { ...confirmed.subscription, packageId: 'different-package' }, new Error('Network unavailable')]) {
    const saved = await registerCustomer(async path => {
      if (!path.endsWith('/subscription')) return customer;
      if (subscriptionResponse instanceof Error) throw subscriptionResponse;
      return { subscription: subscriptionResponse };
    }, details, subscription);
    assert.equal(saved.customer.customerId, customer.customerId);
    assert.match(saved.assignmentNotice, /The customer was saved.*profile/);
  }
});

test('creating without a package preserves the legacy account-only request', async () => {
  await registerCustomer(async (_path, options) => { assert.deepEqual(options.body, details); return customer; }, details);
});

test('photo failure on an account-only registration reports only the saved account', async () => {
  const saved = await registerCustomer(async path => {
    if (path.endsWith('/photo')) throw new Error('Synthetic upload failure');
    return customer;
  }, details, undefined, 'synthetic-image');
  assert.match(saved.photoError, /The customer was saved/);
  assert.doesNotMatch(saved.photoError, /subscription/);
});
