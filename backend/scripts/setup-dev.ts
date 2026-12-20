import crypto from 'node:crypto';
import { writeFile } from 'node:fs/promises';

async function main() {
// wx refuses to overwrite an existing user configuration.
await writeFile('.env', [
  'NODE_ENV=development', 'PORT=4000',
  'MONGODB_URI=mongodb://127.0.0.1:27017/wifi_app_dev?replicaSet=wifiAppDevelopment',
  `JWT_ACCESS_SECRET=${crypto.randomBytes(32).toString('hex')}`,
  `MFA_ENCRYPTION_KEY=${crypto.randomBytes(32).toString('hex')}`,
  'JWT_ACCESS_TTL_SECONDS=900', 'SESSION_TTL_DAYS=30', 'INVITATION_TTL_HOURS=48',
  'PASSWORD_RESET_TTL_MINUTES=15', 'MFA_CHALLENGE_TTL_SECONDS=300',
  'CORS_ORIGINS=http://localhost:8081', 'TRUST_PROXY_HOPS=0', 'HTTPS_ENFORCED=false',
  'DELIVERY_MODE=file', 'APP_LINK_BASE_URL=wifi-app:/', '',
].join('\n'), { flag: 'wx', mode: 0o600 });
console.info('Created local development configuration. Secret values were not printed.');

}
main().catch(() => { console.error('Configuration already exists or cannot be written; no file overwritten.'); process.exit(1); });

