import crypto from 'node:crypto';
export function encryptBackup(data: Buffer, key: Buffer) {
  if (key.length !== 32) throw new Error('Backup key must contain 32 bytes');
  const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('WIFI-BACKUP-1'));
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([Buffer.from('WFB1'), iv, cipher.getAuthTag(), ciphertext]);
}
export function decryptBackup(data: Buffer, key: Buffer) {
  if (key.length !== 32 || data.length < 33 || data.subarray(0, 4).toString() !== 'WFB1') throw new Error('Invalid encrypted backup');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(4, 16));
  decipher.setAAD(Buffer.from('WIFI-BACKUP-1')); decipher.setAuthTag(data.subarray(16, 32));
  return Buffer.concat([decipher.update(data.subarray(32)), decipher.final()]);
}
export function isolatedRestoreUri(uri: string) {
  const parsed = new URL(uri);
  if (parsed.protocol !== 'mongodb:' || parsed.hostname !== '127.0.0.1' || parsed.username || parsed.password || parsed.search || !/^\/wifi_app_restore_test_[a-f\d]{16}$/.test(parsed.pathname)) throw new Error('Restore requires a credential-free loopback URI with a fresh wifi_app_restore_test_<16 hex> database and no query options');
  return parsed.pathname.slice(1);
}
