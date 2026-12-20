import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { generate, generateSecret } from 'otplib';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/config/database.js';
import { assertProductionDelivery, makeDeliveryReceipt } from '../src/config/deliveryVerification.js';
import { env, parseEnvironment } from '../src/config/env.js';
import { Invitation } from '../src/models/Invitation.js';
import { Organization } from '../src/models/Organization.js';
import { PasswordReset } from '../src/models/PasswordReset.js';
import { Session } from '../src/models/Session.js';
import { User } from '../src/models/User.js';
import { AccountDelivery, processAccountDelivery } from '../src/services/accountDelivery.js';
import { createEmailReset, provisionOwner, reissueOwnerActivation } from '../src/services/accountService.js';
import { buildSessionResponse, hashPassword } from '../src/services/authService.js';
import { encryptMfaSecret } from '../src/services/mfaService.js';
import { createOwnerRecoveryEmail } from '../src/services/ownerRecovery.js';

const original = { ...env };
const app = createApp();
const password = 'Synthetic test passphrase';
const configuration = {
  ...process.env, NODE_ENV: 'production', MONGODB_URI: 'mongodb+srv://synthetic.invalid/wifi_app_prod',
  HTTPS_ENFORCED: 'true', TRUST_PROXY_HOPS: '1', CORS_ORIGINS: 'https://accounts.example.test',
  APP_LINK_BASE_URL: 'https://accounts.example.test', DELIVERY_MODE: 'resend', OWNER_EMAIL_PROVIDER: 'resend',
  EMAIL_FROM: 'security@example.test', RESEND_API_KEY: 're_' + randomBytes(18).toString('hex'),
  DELIVERY_ENCRYPTION_KEY: randomBytes(32).toString('hex'), DELIVERY_VERIFICATION_INBOX: 'qa@example.test',
};
let replica: MongoMemoryReplSet;
let hash: string;
let fetchMock: ReturnType<typeof vi.fn>;
let sent: { email: string; subject: string; text: string; key: string }[];
const bearer = (token: string) => ({ Authorization: 'Bearer ' + token });

beforeAll(async () => {
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1, dbName: 'wifi_app_test_production_delivery' } });
  env.MONGODB_URI = replica.getUri('wifi_app_test_production_delivery');
  await connectDatabase();
  hash = await hashPassword(password);
});
afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})));
  Object.assign(env, parseEnvironment(configuration), { HTTPS_ENFORCED: 'false', TRUST_PROXY_HOPS: 0, DELIVERY_VERIFICATION_RECEIPT: undefined });
  sent = [];
  fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://api.resend.com/emails');
    const message = JSON.parse(String(init.body));
    sent.push({ email: message.to[0], subject: message.subject, text: message.text, key: new Headers(init.headers).get('Idempotency-Key')! });
    return new Response(null, { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { Object.assign(env, original); vi.unstubAllGlobals(); });

async function ownerFixture(slug = 'synthetic-isp') {
  const organization = await Organization.create({ name: 'Synthetic ISP', slug, status: 'ACTIVE' });
  const secret = generateSecret();
  const owner = await User.create({ organizationId: organization._id, email: slug + '@example.test',
    emailVerifiedAt: new Date(), name: 'Synthetic Owner', passwordHash: hash, role: 'OWNER', status: 'ACTIVE',
    mfaEnabled: true, mfaSecretEncrypted: encryptMfaSecret(secret) });
  const session = () => buildSessionResponse(owner._id, organization._id, true, owner.authVersion);
  return { organization, owner, secret, session, auth: bearer((await session()).accessToken) };
}
const tick = () => processAccountDelivery(async (kind, slug, email, session) => {
  if (kind === 'request-password-reset') await createEmailReset(slug, email, session);
  else await createOwnerRecoveryEmail(slug, email, session);
});
function tokenFrom(text: string) {
  const url = new URL(text.match(/https:\/\/[^\s]+/)![0]);
  expect(url.search).toBe('');
  return new URLSearchParams(url.hash.slice(1)).get('token')!;
}

it('rejects unsafe TLS and links and requires the verified receipt and release approval', () => {
  for (const option of ['tls=false', 'tlsAllowInvalidCertificates=true', 'tLsInSeCuRe=true', 'tlsAllowInvalidHostnames=true']) {
    expect(() => parseEnvironment({ ...configuration, MONGODB_URI: configuration.MONGODB_URI + '?' + option })).toThrow('validated TLS');
  }
  expect(() => parseEnvironment({ ...configuration, NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toThrow('validated TLS');
  expect(() => parseEnvironment({ ...configuration, APP_LINK_BASE_URL: 'wifi-app:/' })).toThrow('links require');
  expect(() => assertProductionDelivery()).toThrow('verified Resend inbox');
  env.DELIVERY_VERIFICATION_RECEIPT = makeDeliveryReceipt(randomBytes(16).toString('hex'));
  expect(() => assertProductionDelivery()).toThrow('approve the production checklist');
  env.PRODUCTION_RELEASE_APPROVED = 'true';
  expect(() => assertProductionDelivery()).not.toThrow();
  env.EMAIL_FROM = 'different@example.test';
  expect(() => assertProductionDelivery()).toThrow('verified Resend inbox');
});

it('queues invitations transactionally, retries with one provider key, and consumes activation once', async () => {
  const { auth } = await ownerFixture();
  const customer = await request(app).post('/api/auth/customers').set(auth)
    .send({ name: 'Synthetic Customer', email: 'new@example.test', phone: '03001234567' });
  expect(customer.status).toBe(201);
  expect(customer.body).toMatchObject({ status: 'INVITED', delivery: 'pending' });
  expect(fetchMock).not.toHaveBeenCalled();
  let job = await AccountDelivery.findOne({ kind: 'invitation' }).select('+encryptedMessage');
  expect(job?.encryptedMessage).toBeTruthy();
  expect(JSON.stringify(job)).not.toContain('new@example.test');
  fetchMock.mockImplementationOnce(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://api.resend.com/emails');
    const key = new Headers(init.headers).get('Idempotency-Key');
    expect(key).toBe('smart-link-account/' + job!._id);
    return new Response(null, { status: 429, headers: { 'Retry-After': '10' } });
  });
  await tick();
  job = await AccountDelivery.findById(job!._id);
  expect(job?.attempts).toBe(1);
  expect(job!.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(9000);
  await tick();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await AccountDelivery.updateOne({ _id: job!._id }, { $set: { nextAttemptAt: new Date(0) } });
  await Promise.all([tick(), tick()]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(sent).toHaveLength(1);
  expect(sent[0].key).toBe('smart-link-account/' + job!._id);
  expect(await AccountDelivery.findById(job!._id).select('+encryptedMessage')).toMatchObject({ state: 'accepted' });
  expect((await AccountDelivery.findById(job!._id).select('+encryptedMessage'))?.encryptedMessage).toBeUndefined();
  const token = tokenFrom(sent[0].text);
  const activate = () => request(app).post('/api/auth/activate').send({ token, password });
  expect((await activate()).status).toBe(200);
  expect((await activate()).status).toBe(400);
  expect((await User.findById(customer.body.customerId).select('+emailVerifiedAt'))?.emailVerifiedAt).toBeInstanceOf(Date);
});

it('delays reset eligibility until the worker, keeps the response generic, and rejects expired reset tokens', async () => {
  const { auth, organization } = await ownerFixture();
  const customer = await User.create({ organizationId: organization._id, email: 'verified@example.test',
    emailVerifiedAt: new Date(), role: 'CUSTOMER', status: 'ACTIVE', name: 'Test Customer', passwordHash: hash });
  const submit = (email: string) => request(app).post('/api/auth/forgot-password').send({ email, organizationSlug: organization.slug });
  const present = await submit(customer.email!);
  const absent = await submit('unknown@example.test');
  expect(present.status).toBe(202);
  expect(absent.status).toBe(202);
  expect(present.body).toEqual(absent.body);
  expect(await AccountDelivery.countDocuments({ kind: 'request-password-reset' })).toBe(2);
  expect(await PasswordReset.countDocuments()).toBe(0);
  await tick(); await tick(); await tick();
  expect(sent).toHaveLength(1);
  const reset = (token: string) => request(app).post('/api/auth/reset-password').send({ token, password });
  await PasswordReset.updateMany({ userId: customer._id }, { $set: { expiresAt: new Date(Date.now() - 1) } });
  expect((await reset(tokenFrom(sent[0].text))).status).toBe(400);
  const changed = await request(app).post('/api/auth/customers/' + customer._id + '/update').set(auth)
    .send({ name: customer.name, email: 'replacement@example.test', phone: '03001230000' });
  expect(changed.body).toEqual({ emailChange: 'pending', delivery: 'pending' });
  await tick();
  const token = tokenFrom(sent[1].text);
  const verify = () => request(app).post('/api/auth/verify-email').send({ token });
  expect((await User.findById(customer._id))?.email).toBe(customer.email);
  expect((await verify()).status).toBe(200);
  expect((await verify()).status).toBe(400);
  expect((await User.findById(customer._id))?.email).toBe('replacement@example.test');
});

it('requires in-person confirmation, scopes handoff to the tenant, and revokes sessions on phone recovery', async () => {
  const { auth, organization } = await ownerFixture();
  const other = await ownerFixture('other-tenant');
  const created = await request(app).post('/api/auth/customers').set(auth).send({ name: 'Phone Customer', phone: '03001234567' });
  expect(created.status).toBe(201);
  const base = '/api/auth/customers/' + created.body.customerId;
  const invite = () => request(app).post(base + '/invitation').set(auth);
  expect((await invite().send({})).status).toBe(400);
  const activation = await invite().send({ identityConfirmed: true });
  expect(activation.body).toMatchObject({ delivery: 'in_person', token: expect.any(String) });
  expect((await request(app).post('/api/auth/activate').send({ token: activation.body.token, password })).status).toBe(200);
  const login = await request(app).post('/api/auth/login').send({ organizationSlug: organization.slug, phone: '03001234567', password });
  expect(login.status).toBe(200);
  const recover = () => request(app).post(base + '/phone-recovery');
  expect((await recover().set(other.auth).send({ identityConfirmed: true })).status).toBe(404);
  expect((await recover().set(bearer(login.body.accessToken)).send({ identityConfirmed: true })).status).toBe(403);
  expect((await recover().set(auth).send({})).status).toBe(400);
  const old = await recover().set(auth).send({ identityConfirmed: true });
  const next = await recover().set(auth).send({ identityConfirmed: true });
  const change = (token: string) => request(app).post('/api/auth/reset-password').send({ token, password: password + ' changed' });
  expect((await change(old.body.token)).status).toBe(400);
  expect((await change(next.body.token)).status).toBe(200);
  expect((await change(next.body.token)).status).toBe(400);
  expect((await request(app).get('/api/auth/me').set(bearer(login.body.accessToken))).status).toBe(401);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('keeps pending owners inactive and replaces the old activation before MFA enrollment', async () => {
  const owner = { organizationName: 'New Test ISP', organizationSlug: 'new-isp', email: 'owner@example.test', name: 'New Test Owner' };
  const created = await provisionOwner(owner);
  const login = () => request(app).post('/api/auth/login').send({ organizationSlug: owner.organizationSlug, email: owner.email, password });
  expect((await login()).status).toBe(401);
  await tick();
  await reissueOwnerActivation({ organizationSlug: owner.organizationSlug, email: owner.email });
  await tick();
  expect(sent).toHaveLength(2);
  const activate = (token: string, value = password) => request(app).post('/api/auth/activate').send({ token, password: value });
  expect((await activate(tokenFrom(sent[0].text))).status).toBe(400);
  expect((await activate(tokenFrom(sent[1].text), 'shortpass')).status).toBe(400);
  expect((await activate(tokenFrom(sent[1].text))).status).toBe(200);
  expect(await User.findById(created.userId).select('+emailVerifiedAt')).toMatchObject({ role: 'OWNER', status: 'ACTIVE', emailVerifiedAt: expect.any(Date) });
  expect((await login()).body).toMatchObject({ enrollmentRequired: true });
  await expect(reissueOwnerActivation({ organizationSlug: owner.organizationSlug, email: owner.email })).rejects.toThrow('Pending owner not found');
});

it('does not send revoked or expired invitations, and fails readiness without a database', async () => {
  const { auth } = await ownerFixture();
  const send = (email: string) => request(app).post('/api/auth/invitations').set(auth).send({ name: 'Example Recipient', email });
  const issued = await send('revoked@example.test');
  expect(issued.status).toBe(201);
  expect((await request(app).delete('/api/auth/invitations/' + issued.body.invitation.id).set(auth)).status).toBe(204);
  await tick();
  const expired = await send('expired@example.test');
  await Invitation.updateOne({ _id: expired.body.invitation.id }, { $set: { expiresAt: new Date(0) } });
  await tick();
  expect(fetchMock).not.toHaveBeenCalled();
  expect((await request(app).get('/ready')).status).toBe(200);
  await mongoose.disconnect();
  try {
    expect((await request(app).get('/ready')).status).toBe(503);
    env.MONGODB_URI = replica.getUri('wifi_app_test_production_delivery');
    await expect(connectDatabase()).rejects.toThrow('authenticated database principal');
  }
  finally {
    Object.assign(env, original, { MONGODB_URI: replica.getUri('wifi_app_test_production_delivery') });
    await connectDatabase();
  }
});

it('binds MFA re-verification to the issuing session without minting a new session', async () => {
  const fixture = await ownerFixture();
  const otherSession = bearer((await fixture.session()).accessToken);
  await Session.updateMany({ userId: fixture.owner._id }, { $set: { mfaVerifiedAt: new Date(0) } });
  const profile = (auth: ReturnType<typeof bearer>) => request(app).get('/api/owner-profile/sessions').set(auth);
  const blocked = await profile(fixture.auth);
  expect(blocked.status).toBe(403);
  expect(blocked.body.code).toBe('MFA_REAUTH_REQUIRED');
  const challenge = await request(app).post('/api/auth/mfa/challenge').set(fixture.auth).send({});
  expect(challenge.body.stepUp).toBe(true);
  const proof = { challengeToken: challenge.body.challengeToken, code: await generate({ secret: fixture.secret }) };
  const verify = (auth: ReturnType<typeof bearer>) => request(app).post('/api/auth/mfa/step-up/verify').set(auth).send(proof);
  expect((await request(app).post('/api/auth/mfa/verify').send(proof)).status).toBe(401);
  expect((await verify(otherSession)).status).toBe(422);
  expect((await verify(fixture.auth)).status).toBe(204);
  expect((await verify(fixture.auth)).status).toBe(422);
  expect((await profile(fixture.auth)).status).toBe(200);
  expect((await profile(otherSession)).status).toBe(403);
  expect(await Session.countDocuments({ userId: fixture.owner._id })).toBe(2);
});

it('queues verified owner recovery codes and keeps authenticator enrollment after password recovery', async () => {
  const { organization, owner } = await ownerFixture();
  const start = await request(app).post('/api/auth/owner-recovery/request').send({ organizationSlug: organization.slug, email: owner.email });
  expect(start.status).toBe(202);
  expect(fetchMock).not.toHaveBeenCalled();
  await tick(); await tick();
  expect(sent).toHaveLength(1);
  expect(sent[0].email).toBe(owner.email);
  const code = sent[0].text.match(/\b[0-9]{6}\b/)?.[0];
  const verify = () => request(app).post('/api/auth/owner-recovery/verify').send({ organizationSlug: organization.slug, email: owner.email, code });
  const verified = await verify();
  expect(verified.status).toBe(200);
  expect((await verify()).status).toBe(400);
  const nextPassword = password + ' restored';
  expect((await request(app).post('/api/auth/reset-password').send({ token: verified.body.token, password: nextPassword })).status).toBe(200);
  const login = await request(app).post('/api/auth/login').send({ organizationSlug: organization.slug, email: owner.email, password: nextPassword });
  expect(login.body).toMatchObject({ mfaRequired: true, enrollmentRequired: false });
  expect(login.body.accessToken).toBeUndefined();
});
