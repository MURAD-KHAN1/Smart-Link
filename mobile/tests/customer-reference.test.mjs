import test from 'node:test';
import assert from 'node:assert/strict';
import { customerReference, installationDateLabel } from '../src/features/auth/customer-reference.ts';

test('customer references preserve all ID bits, remain stable, and do not collide on matching suffixes', () => {
  const ids = ['000000000000000000000001', 'ffffffffffffffffffffffff', '507f1f77bcf86cd799439011', '607f1f77bcf86cd799439011'];
  const references = ids.map(customerReference);
  assert.equal(new Set(references).size, ids.length);
  for (const id of ids) {
    assert.equal(customerReference(id), customerReference(id.toUpperCase()));
    assert.match(customerReference(id), /^CUS-[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{4}$/);
  }
  assert.equal(customerReference(''), 'Customer');
});

test('installation dates display professionally without shifting the Karachi calendar day', () => {
  assert.equal(installationDateLabel('2026-12-07'), '7 Dec 2026');
  assert.equal(installationDateLabel(null), 'Not assigned');
});
