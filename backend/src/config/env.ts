import 'dotenv/config';
import { z } from 'zod';

const hexKey = z.string().regex(/^[a-f\d]{64}$/i);
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  BIND_HOST: z.enum(['0.0.0.0', '127.0.0.1']).default('0.0.0.0'),
  MONGODB_URI: z.string().min(1),
  JWT_ACCESS_SECRET: hexKey,
  MFA_ENCRYPTION_KEY: hexKey,
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(900),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(30),
  INVITATION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(48),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(1).max(30).default(15),
  MFA_CHALLENGE_TTL_SECONDS: z.coerce.number().int().min(60).max(300).default(300),
  CORS_ORIGINS: z.string().default('http://localhost:8081'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  HTTPS_ENFORCED: z.enum(['true', 'false']).default('false'),
  DELIVERY_MODE: z.enum(['file', 'disabled']).default('file'),
  OWNER_EMAIL_PROVIDER: z.enum(['file', 'resend', 'disabled']).default('disabled'),
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.email().optional(),
  TEST_PRIVATE_DIRECTORY: z.string().min(1).optional(),
  APP_LINK_BASE_URL: z.string().default('wifi-app:/'),
});

export function parseEnvironment(input: Record<string, string | undefined>) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(`Invalid environment fields: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  const config = parsed.data;
  if (!/^mongodb(?:\+srv)?:\/\//.test(config.MONGODB_URI)) throw new Error('Invalid MongoDB connection scheme');
  const path = config.MONGODB_URI.split('?')[0].split('/').at(-1) ?? '';
  const expected = config.NODE_ENV === 'test' ? /^wifi_app_test_[a-z\d_]+$/ : config.NODE_ENV === 'production' ? /^wifi_app_prod$/ : /^(?:wifi_app_dev|wifiapp_dev)$/;
  if (!expected.test(path)) throw new Error('MongoDB database name must match the selected environment');
  if (config.JWT_ACCESS_SECRET === config.MFA_ENCRYPTION_KEY) throw new Error('Signing and encryption keys must be distinct');
  if ([config.JWT_ACCESS_SECRET, config.MFA_ENCRYPTION_KEY].some((key) => new Set(key).size < 12)) throw new Error('Use cryptographically generated independent secrets');
  const origins = config.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.some((origin) => { try { return new URL(origin).origin !== origin || !/^https?:/.test(origin); } catch { return true; } })) throw new Error('CORS origins must be exact HTTP(S) origins');
  if (!/^wifi-app:\/$|^https:\/\/[^?#]+$/.test(config.APP_LINK_BASE_URL)) throw new Error('Invalid application link base');
  if (config.NODE_ENV === 'production') {
    if (config.HTTPS_ENFORCED !== 'true' || config.TRUST_PROXY_HOPS < 1 || origins.length === 0 || origins.some((origin) => !origin.startsWith('https://'))) throw new Error('Production requires HTTPS, explicit proxy hops and HTTPS CORS origins');
    if (!config.MONGODB_URI.startsWith('mongodb+srv://') && !/[?&]tls=true(?:&|$)/.test(config.MONGODB_URI)) throw new Error('Production MongoDB requires TLS');
    throw new Error('Production release blocked: verified invitation/password-reset delivery adapter is not implemented');
  }
  return config;
}

export const env = parseEnvironment(process.env);
export const corsOrigins = env.CORS_ORIGINS.split(',').map((value) => value.trim()).filter(Boolean);
