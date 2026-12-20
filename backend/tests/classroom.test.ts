import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { generate } from 'otplib';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { classroomAccounts } from '../src/config/classroom.js';
import { connectDatabase } from '../src/config/database.js';
import { assertProductionDelivery } from '../src/config/deliveryVerification.js';
import { env, parseEnvironment } from '../src/config/env.js';
import { Invoice, PaymentProof } from '../src/models/Finance.js';
import { Organization } from '../src/models/Organization.js';
import { Session } from '../src/models/Session.js';
import { User } from '../src/models/User.js';
import { AccountDelivery } from '../src/services/accountDelivery.js';
import { seedClassroom } from '../src/services/classroomSeed.js';

const hex = () => randomBytes(32).toString('hex');
const original = { ...env };
const configuration = {
  ...process.env,
  NODE_ENV: 'demo',
  HTTPS_ENFORCED: 'true',
  TRUST_PROXY_HOPS: '1',
  CORS_ORIGINS: 'https://classroom.example.test',
  MONGODB_URI: 'mongodb+srv://synthetic.invalid/wifi_app_demo',
  DELIVERY_MODE: 'disabled',
  OWNER_EMAIL_PROVIDER: 'disabled',
  DEMO_EXPIRES_AT: new Date(Date.now() + 86400000).toISOString(),
  DEMO_OWNER_PASSWORD: hex(),
  DEMO_CUSTOMER_PASSWORD: hex(),
};
let replica: MongoMemoryReplSet;
let app: ReturnType<typeof createApp>;
const https = { 'X-Forwarded-Proto': 'https' };
const bearer = (accessToken: string) => ({ ...https, Authorization: 'Bearer ' + accessToken });
const login = (email: string, password: string, organizationSlug = classroomAccounts.slug) =>
  request(app).post('/api/auth/login').set(https).send({ organizationSlug, email, password });

beforeAll(async () => {
  const password = hex();
  replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: 'wifi_app_demo', auth: {
      enable: true, customRootPwd: hex(), extraUsers: [{ createUser: 'classroom-test', pwd: password,
        database: 'wifi_app_demo', roles: [{ role: 'readWrite', db: 'wifi_app_demo' }] }],
    } },
  });
  Object.assign(env, parseEnvironment(configuration));
  // Only the in-memory MongoDB fixture uses loopback without TLS. Its principal is scoped to the demo database.
  env.MONGODB_URI = replica.getUri('wifi_app_demo').replace('mongodb://', 'mongodb://classroom-test:' + password + '@');
  await connectDatabase();
  const db = mongoose.connection.db!;
  const unrelated = db.collection('synthetic_startup_sentinel');
  await unrelated.insertOne({ synthetic: true });
  await expect(seedClassroom()).rejects.toThrow('nonempty unmarked demo database');
  expect(await unrelated.countDocuments()).toBe(1);
  await unrelated.deleteMany({});
  await Promise.all([seedClassroom(), seedClassroom()]);
  app = createApp();
});
afterAll(async () => {
  Object.assign(env, original);
  await mongoose.disconnect();
  await replica?.stop();
});

it('accepts only isolated, HTTPS, delivery-disabled and time-limited demo configuration', () => {
  expect(parseEnvironment(configuration)).toMatchObject({ NODE_ENV: 'demo', DELIVERY_MODE: 'disabled' });
  for (const invalid of [
    { MONGODB_URI: 'mongodb+srv://synthetic.invalid/wifi_app_prod' },
    { MONGODB_URI: configuration.MONGODB_URI + '?tlsAllowInvalidCertificates=true' },
    { HTTPS_ENFORCED: 'false' }, { TRUST_PROXY_HOPS: '0' }, { DELIVERY_MODE: 'file' },
    { OWNER_EMAIL_PROVIDER: 'resend' }, { RESEND_API_KEY: hex() }, { PRODUCTION_RELEASE_APPROVED: 'true' },
    { DEMO_EXPIRES_AT: new Date(0).toISOString() }, { DEMO_EXPIRES_AT: new Date(Date.now() + 15 * 86400000).toISOString() },
    { DEMO_OWNER_PASSWORD: configuration.DEMO_CUSTOMER_PASSWORD },
  ]) expect(() => parseEnvironment({ ...configuration, ...invalid })).toThrow();

  const production = parseEnvironment({ ...configuration, NODE_ENV: 'production',
    MONGODB_URI: 'mongodb+srv://synthetic.invalid/wifi_app_prod',
    DELIVERY_MODE: 'resend', OWNER_EMAIL_PROVIDER: 'resend',
    APP_LINK_BASE_URL: configuration.CORS_ORIGINS, RESEND_API_KEY: 're_' + hex(),
    EMAIL_FROM: 'security@example.test', DELIVERY_ENCRYPTION_KEY: hex(), DELIVERY_VERIFICATION_INBOX: 'qa@example.test',
    DELIVERY_VERIFICATION_RECEIPT: undefined });
  const previous = { ...env };
  try {
    Object.assign(env, production);
    expect(() => assertProductionDelivery()).toThrow('verified Resend inbox');
  } finally { Object.assign(env, previous); }
});

it('has an idempotent synthetic seed and refuses cleartext or uninvited access', async () => {
  expect((await request(app).get('/ready')).status).toBe(200);
  expect((await request(app).post('/api/auth/login').send({})).status).toBe(400);
  expect((await request(app).get('/api/auth/me').set(https)).status).toBe(401);
  expect((await login('another@example.test', configuration.DEMO_CUSTOMER_PASSWORD)).status).toBe(401);
  expect((await login(classroomAccounts.customerEmail, configuration.DEMO_CUSTOMER_PASSWORD, 'other-demo')).status).toBe(401);
  expect((await login(classroomAccounts.customerEmail, hex())).status).toBe(401);
  await seedClassroom();
  expect(await Organization.countDocuments()).toBe(1);
  expect(await User.countDocuments()).toBe(2);
  expect(await Invoice.countDocuments()).toBe(1);
});

it('blocks account creation, direct recovery, email handlers and receiving-account changes', async () => {
  const outgoing = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Live delivery must not be attempted'));
  try {
    for (const route of ['forgot-password', 'reset-password', 'owner-recovery/request', 'owner-recovery/verify',
      'mfa/recover', 'activate', 'verify-email', 'invitations', 'customers', 'customers/generate-password',
      'customers/111111111111111111111111/phone-recovery', 'customers/111111111111111111111111/reset-password',
      'customers/111111111111111111111111/invitation', 'finance/settings']) {
      expect((await request(app).post('/api/auth/' + route).set(https).send({})).status).toBe(404);
    }
    expect(outgoing).not.toHaveBeenCalled();
    expect(await AccountDelivery.countDocuments()).toBe(0);
  } finally { outgoing.mockRestore(); }
});

it('preserves owner MFA, scoped dashboards, and simulated proof submission and review', async () => {
  const customer = await login(classroomAccounts.customerEmail, configuration.DEMO_CUSTOMER_PASSWORD);
  expect(customer.status).toBe(200);
  const customerAuth = bearer(customer.body.accessToken);
  const owner = await login(classroomAccounts.ownerEmail, configuration.DEMO_OWNER_PASSWORD);
  expect(owner.body).toMatchObject({ mfaRequired: true, enrollmentRequired: true });
  expect(owner.body.accessToken).toBeUndefined();
  const challengeToken = owner.body.challengeToken;
  const enrolled = await request(app).post('/api/auth/mfa/enroll').set(https).send({ challengeToken });
  expect(enrolled.status).toBe(200);
  const authenticated = await request(app).post('/api/auth/mfa/verify').set(https)
    .send({ challengeToken, code: await generate({ secret: enrolled.body.secret }) });
  expect(authenticated.status).toBe(200);
  expect(authenticated.body.recoveryCodes).toBeUndefined();
  const ownerAuth = bearer(authenticated.body.accessToken);
  expect((await request(app).post('/api/auth/packages/list').set(customerAuth).send({})).status).toBe(403);
  expect((await request(app).post('/api/auth/packages/list').set(ownerAuth).send({})).body.packages).toHaveLength(1);
  expect((await request(app).get('/api/auth/me/subscription').set(customerAuth)).status).toBe(200);
  expect((await request(app).post('/api/auth/customers/stats').set(ownerAuth).send({})).body).toMatchObject({ ACTIVE: 1 });
  const invoices = await request(app).post('/api/auth/finance/invoices/list').set(customerAuth).send({});
  expect(invoices.status).toBe(200);
  expect(invoices.body.invoices).toHaveLength(1);
  const invoice = invoices.body.invoices[0];
  const proof = { invoiceId: invoice.id, key: 'classroom-sample-' + hex(), amountPaisa: invoice.totalPaisa, paidAt: new Date().toISOString() };
  const submit = () => request(app).post('/api/auth/finance/proofs').set(customerAuth);
  expect((await submit().send({ ...proof, image: 'synthetic-stand-in-for-disallowed-upload' })).status).toBe(400);
  const created = await submit().send(proof);
  expect(created.status).toBe(201);
  expect((await submit().send(proof)).body.id).toBe(created.body.id);
  const saved = await PaymentProof.findById(created.body.id);
  expect(saved).toMatchObject({ method: 'OTHER', reference: expect.stringMatching(/^DEMO-/), screening: { provider: 'classroom-simulation', fundsVerified: false } });
  const proofImage = await request(app).get('/api/auth/finance/proofs/' + created.body.id + '/image').set(ownerAuth);
  expect(proofImage.status).toBe(200);
  expect(proofImage.body).toMatchObject({ mime: 'image/jpeg', image: expect.any(String) });
  const review = () => request(app).post('/api/auth/finance/proofs/' + created.body.id + '/review').set(ownerAuth);
  expect((await review().send({ action: 'APPROVED', reason: 'Classroom simulation', actualFundsConfirmed: true })).status).toBe(200);
  expect((await Invoice.findById(invoice.id))?.paidPaisa).toBe(invoice.totalPaisa);
  await Session.updateMany({ userId: authenticated.body.user.id }, { $set: { mfaVerifiedAt: new Date(0) } });
  expect((await request(app).post('/api/auth/packages/list').set(ownerAuth).send({})).body).toMatchObject({ code: 'MFA_REAUTH_REQUIRED' });
});

it('stops authenticated API access and readiness at the configured end time', async () => {
  const customer = await login(classroomAccounts.customerEmail, configuration.DEMO_CUSTOMER_PASSWORD);
  expect(customer.status).toBe(200);
  const expires = env.DEMO_EXPIRES_AT;
  env.DEMO_EXPIRES_AT = new Date(0).toISOString();
  try {
    expect((await request(app).get('/ready')).status).toBe(503);
    expect((await request(app).get('/api/auth/me').set(bearer(customer.body.accessToken))).status).toBe(410);
  } finally { env.DEMO_EXPIRES_AT = expires; }
});
