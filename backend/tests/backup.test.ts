import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptBackup, encryptBackup, isolatedRestoreUri } from '../scripts/backupCrypto.js';
describe('encrypted backup safeguards', () => {
  it('authenticates encrypted content and rejects wrong keys and tampering', () => {
    const key = crypto.randomBytes(32); const original = Buffer.from('Synthetic backup data only');
    const encrypted = encryptBackup(original, key);
    expect(decryptBackup(encrypted, key)).toEqual(original);
    expect(encrypted.includes(original)).toBe(false);
    expect(() => decryptBackup(encrypted, crypto.randomBytes(32))).toThrow();
    encrypted[encrypted.length - 1] ^= 1;
    expect(() => decryptBackup(encrypted, key)).toThrow();
  });
  it('rejects live, remote and ambiguous restoration targets', () => {
    expect(isolatedRestoreUri('mongodb://127.0.0.1:27018/wifi_app_restore_test_1234567890abcdef')).toBe('wifi_app_restore_test_1234567890abcdef');
    for (const uri of ['mongodb://127.0.0.1/wifi_app_dev', 'mongodb+srv://example.test/wifi_app_prod', 'mongodb://localhost/wifi_app_restore_test_1234567890abcdef', 'mongodb://127.0.0.1/wifi_app_restore_test_1234567890abcdef?replicaSet=live']) expect(() => isolatedRestoreUri(uri)).toThrow();
  });
});
