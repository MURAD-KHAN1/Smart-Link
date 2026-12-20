import test from 'node:test';
import assert from 'node:assert/strict';
import { allocationForInvoice, percentageBasisPoints } from '../src/features/subscriptions/validation.ts';
import { canRequestRenewal, emptySettings, paymentStatusLabel, receivingAccounts } from '../src/features/finance/types.ts';

test('customers without a payable subscription invoice can request a renewal near or after expiry', () => {
  assert.equal(canRequestRenewal('EXPIRED'), true);
  assert.equal(canRequestRenewal('EXPIRING_SOON', { lines: [{ kind: 'INSTALLATION' }] }), true);
  assert.equal(canRequestRenewal('EXPIRED', { lines: [{ kind: 'SUBSCRIPTION' }] }), false);
  assert.equal(canRequestRenewal('ACTIVE'), false);
  assert.equal(canRequestRenewal(undefined), false);
});

test('Pay Bill displays only enabled, fully configured receiving accounts', () => {
  assert.deepEqual(receivingAccounts(emptySettings), []);
  const settings = {
    ...emptySettings, enabledMethods: ['CASH', 'EASYPAISA', 'BANK', 'OTHER'],
    easypaisaName: 'Synthetic ISP', easypaisaNumber: '03001234567',
    jazzcashName: 'Disabled account', jazzcashNumber: '03001234568',
    bankName: 'Synthetic bank', accountTitle: 'Synthetic ISP',
  };
  assert.deepEqual(receivingAccounts(settings).map(account => account.method), ['EASYPAISA']);
  assert.deepEqual(receivingAccounts({ ...settings, accountNumber: 'Synthetic IBAN' }).map(account => account.method), ['EASYPAISA', 'BANK']);
});

test('unverified payment requests show a pending status to customers', () => {
  for (const status of ['SUBMITTED', 'NEEDS_VERIFICATION', 'UNDER_REVIEW', 'SUSPICIOUS']) {
    assert.equal(paymentStatusLabel(status), 'Pending verification');
  }
  assert.equal(paymentStatusLabel('REJECTED'), 'Rejected');
  assert.equal(paymentStatusLabel('PARTIALLY_PAID'), 'Partially paid');
});

test('financial percentage inputs use exact integer basis points', () => {
  assert.equal(percentageBasisPoints('2.55'), 255);
  assert.equal(percentageBasisPoints('100.00'), 10000);
  assert.equal(percentageBasisPoints('0'), 0);
  for (const value of ['100.01', '-1', '2.555', '', 'Infinity']) assert.throws(() => percentageBasisPoints(value));
});
test('partial and full payments preserve exact invoice allocations', () => {
  assert.deepEqual(allocationForInvoice(40000, 100000, false), { allocatedPaisa: 40000, creditPaisa: 0 });
  assert.deepEqual(allocationForInvoice(100000, 100000, false), { allocatedPaisa: 100000, creditPaisa: 0 });
});
test('overpayments and prepayments require explicit credit authorization', () => {
  assert.throws(() => allocationForInvoice(120000, 100000, false));
  assert.deepEqual(allocationForInvoice(120000, 100000, true), { allocatedPaisa: 100000, creditPaisa: 20000 });
  assert.deepEqual(allocationForInvoice(20000, 0, true), { allocatedPaisa: 0, creditPaisa: 20000 });
  for (const amount of [0, -1, 0.5, NaN, Infinity]) assert.throws(() => allocationForInvoice(amount, 100000, true));
});
