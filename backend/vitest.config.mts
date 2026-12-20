import { randomBytes } from 'node:crypto';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    fileParallelism: false, testTimeout: 20000, hookTimeout: 120000,
    env: { NODE_ENV: 'test', MONGODB_URI: 'mongodb://127.0.0.1:27017/wifi_app_test_bootstrap',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      DELIVERY_MODE: 'disabled' },
  },
});
