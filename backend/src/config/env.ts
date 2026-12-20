import 'dotenv/config';
import { z } from 'zod';

const hexKey = z.string().regex(/^[a-f\d]{64}$/i);
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production', 'demo']).default('development'),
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
  DELIVERY_MODE: z.enum(['file', 'resend', 'disabled']).default('file'),
  OWNER_EMAIL_PROVIDER: z.enum(['file', 'resend', 'disabled']).default('disabled'),
  RESEND_API_KEY: z.string().min(1).optional(),
  DELIVERY_ENCRYPTION_KEY: hexKey.optional(),
  PRODUCTION_RELEASE_APPROVED: z.enum(['true', 'false']).default('false'),
  DELIVERY_VERIFICATION_RECEIPT: z.string().optional(),
  DELIVERY_VERIFICATION_INBOX: z.email().optional(),
  EMAIL_FROM: z.email().optional(),
  TEST_PRIVATE_DIRECTORY: z.string().min(1).optional(),
  DEMO_EXPIRES_AT: z.iso.datetime({ offset: true }).optional(),
  DEMO_OWNER_PASSWORD: z.string().min(20).max(128).optional(),
  DEMO_CUSTOMER_PASSWORD: z.string().min(20).max(128).optional(),
  APP_LINK_BASE_URL: z.string().default('wifi-app:/'),
});

function validatedMongoTls(uri: string, rejectUnauthorized?: string) {
  const options = new URLSearchParams(uri.split('?')[1]);
  const tlsOptions = [...options].filter(([key]) => /^(tls|ssl)$/i.test(key));
  const insecure = [...options].some(([key, value]) => /^(tlsInsecure|tlsAllowInvalidCertificates|tlsAllowInvalidHostnames|tlsDisableCertificateRevocationCheck|tlsDisableOCSPEndpointCheck)$/i.test(key) && value.toLowerCase() !== 'false');
  return !(rejectUnauthorized === '0' || insecure || tlsOptions.some(([, value]) => value.toLowerCase() !== 'true')
    || (!uri.startsWith('mongodb+srv://') && !tlsOptions.length));
}

export function parseEnvironment(input: Record<string, string | undefined>) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(`Invalid environment fields: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  const config = parsed.data;
  if (!/^mongodb(?:\+srv)?:\/\//.test(config.MONGODB_URI)) throw new Error('Invalid MongoDB connection scheme');
  const path = config.MONGODB_URI.split('?')[0].split('/').at(-1) ?? '';
  const expected = config.NODE_ENV === 'test' ? /^wifi_app_test_[a-z\d_]+$/ : config.NODE_ENV === 'production' ? /^wifi_app_prod$/ : config.NODE_ENV === 'demo' ? /^wifi_app_demo$/ : /^(?:wifi_app_dev|wifiapp_dev)$/;
  if (!expected.test(path)) throw new Error('MongoDB database name must match the selected environment');
  if (config.JWT_ACCESS_SECRET.toLowerCase() === config.MFA_ENCRYPTION_KEY.toLowerCase()) throw new Error('Signing and encryption keys must be distinct');
  if ([config.JWT_ACCESS_SECRET, config.MFA_ENCRYPTION_KEY].some((key) => new Set(key).size < 12)) throw new Error('Use cryptographically generated independent secrets');
  const origins = config.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.some((origin) => { try { return new URL(origin).origin !== origin || !/^https?:/.test(origin); } catch { return true; } })) throw new Error('CORS origins must be exact HTTP(S) origins');
  if (!/^wifi-app:\/$|^https:\/\/[^?#]+$/.test(config.APP_LINK_BASE_URL)) throw new Error('Invalid application link base');
  if (config.NODE_ENV === 'production') {
    if (config.HTTPS_ENFORCED !== 'true' || config.TRUST_PROXY_HOPS < 1 || origins.length === 0 || origins.some((origin) => !origin.startsWith('https://'))) throw new Error('Production requires HTTPS, explicit proxy hops and HTTPS CORS origins');
    if (!validatedMongoTls(config.MONGODB_URI, input.NODE_TLS_REJECT_UNAUTHORIZED)) throw new Error('Production MongoDB requires validated TLS');
    if (!config.APP_LINK_BASE_URL.startsWith('https://') || !origins.includes(config.APP_LINK_BASE_URL)) throw new Error('Production release blocked: links require an HTTPS origin in CORS_ORIGINS');
    if (config.DELIVERY_MODE !== 'resend' || config.OWNER_EMAIL_PROVIDER !== 'resend'
      || !config.RESEND_API_KEY?.match(/^re_[A-Za-z0-9_-]{10,}$/) || !config.EMAIL_FROM
      || !config.DELIVERY_VERIFICATION_INBOX || !config.DELIVERY_ENCRYPTION_KEY
      || new Set(config.DELIVERY_ENCRYPTION_KEY.toLowerCase()).size < 12
      || [config.JWT_ACCESS_SECRET, config.MFA_ENCRYPTION_KEY].some(key => key.toLowerCase() === config.DELIVERY_ENCRYPTION_KEY!.toLowerCase())) {
      throw new Error('Production release blocked: configure verified Resend delivery and an independent delivery encryption key');
    }
  }
  if (config.NODE_ENV === 'demo') {
    if (config.HTTPS_ENFORCED !== 'true' || config.TRUST_PROXY_HOPS < 1 || !origins.length || origins.some(origin => !origin.startsWith('https://'))) throw new Error('Classroom demo requires HTTPS, explicit proxy hops and HTTPS CORS origins');
    if (!validatedMongoTls(config.MONGODB_URI, input.NODE_TLS_REJECT_UNAUTHORIZED)) throw new Error('Classroom MongoDB requires validated TLS');
    if (config.DELIVERY_MODE !== 'disabled' || config.OWNER_EMAIL_PROVIDER !== 'disabled'
      || config.RESEND_API_KEY || config.EMAIL_FROM || config.DELIVERY_ENCRYPTION_KEY || config.DELIVERY_VERIFICATION_INBOX
      || config.DELIVERY_VERIFICATION_RECEIPT || config.PRODUCTION_RELEASE_APPROVED === 'true') throw new Error('Classroom demo requires all delivery disabled and a separate environment');
    const remaining = Date.parse(config.DEMO_EXPIRES_AT ?? '') - Date.now();
    if (!(remaining > 0 && remaining <= 14 * 86400000)) throw new Error('Classroom demo must expire within 14 days');
    const passwords = [config.DEMO_OWNER_PASSWORD, config.DEMO_CUSTOMER_PASSWORD];
    const encryptionKeys = [config.JWT_ACCESS_SECRET.toLowerCase(), config.MFA_ENCRYPTION_KEY.toLowerCase()];
    if (passwords.some(password => !password || new Set(password).size < 12 || encryptionKeys.includes(password.toLowerCase()))
      || passwords[0] === passwords[1]) throw new Error('Classroom demo requires two independent random account passwords');
  }
  return config;
}

export const env = parseEnvironment(process.env);
export const corsOrigins = env.CORS_ORIGINS.split(',').map((value) => value.trim()).filter(Boolean);
