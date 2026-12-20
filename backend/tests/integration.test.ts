import crypto from 'node:crypto';
import sharp from 'sharp';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { generate } from 'otplib';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { Organization, type OrganizationRecord } from '../src/models/Organization.js';
import { User, type UserDocument } from '../src/models/User.js';
import { Session } from '../src/models/Session.js';
import { RefreshToken } from '../src/models/RefreshToken.js';
import { Invitation } from '../src/models/Invitation.js';
import { PasswordReset } from '../src/models/PasswordReset.js';
import { MfaChallenge } from '../src/models/MfaChallenge.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { InternetPackage } from '../src/models/InternetPackage.js';
import { Subscription } from '../src/models/Subscription.js';
import { RateLimitBucket } from '../src/services/rateLimit.js';
import { OwnerOtp } from '../src/models/OwnerOtp.js';
import { recoveryEmail, requestOwnerOtp, verifyOwnerOtp, otpHash } from '../src/services/ownerRecovery.js';
import { buildSessionResponse, hashPassword, hashRefreshToken, verifyPassword } from '../src/services/authService.js';
import { provisionOwner, hashOpaqueToken, privateDirectory } from '../src/services/accountService.js';

const password = 'Synthetic long passphrase 2026!';
let replica: MongoMemoryReplSet;
let app: ReturnType<typeof createApp>;
let hash: string;
let owner: UserDocument, customer: UserDocument, otherCustomer: UserDocument;
let organization: mongoose.HydratedDocument<OrganizationRecord>;
let otherOrg: mongoose.HydratedDocument<OrganizationRecord>;
const originalTestPrivateDirectory = env.TEST_PRIVATE_DIRECTORY;
const temporaryRoot = path.resolve(tmpdir());
const testDirectoryPrefix = 'wifi-app-integration-';
let testPrivateDirectory: string | undefined;
const opaque = () => crypto.randomBytes(48).toString('base64url');
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const login = (email = 'customer@example.test', organizationSlug = 'synthetic-net', passphrase = password) =>
  request(app).post('/api/auth/login').send({ organizationSlug, email, password: passphrase });
const ownerAuth = () => buildSessionResponse(owner._id, organization._id, true, owner.authVersion, true);

describe('owner recovery, profile and branding', () => {
  it('verifies an owner OTP once and revokes sessions when its reset authorization is used', async () => {
    let code = '';
    const send = vi.spyOn(recoveryEmail, 'send').mockImplementation(async (_email, value) => { code = value; });
    try {
      const active = await ownerAuth();
      await requestOwnerOtp(organization.slug, owner.email!);
      expect(code).toMatch(/^\d{6}$/);
      const stored = await OwnerOtp.findOne({ userId: owner._id }).select('+codeHash');
      expect(stored!.codeHash).not.toBe(code); expect(stored!.codeHash).toBe(otpHash(String(owner._id), code));
      await requestOwnerOtp(organization.slug, owner.email!); expect(send).toHaveBeenCalledTimes(1);
      const token = await verifyOwnerOtp(organization.slug, owner.email!, code);
      await expect(verifyOwnerOtp(organization.slug, owner.email!, code)).rejects.toThrow();
      expect((await request(app).post('/api/auth/reset-password').send({ token, password: password + ' recovered' })).status).toBe(200);
      expect((await request(app).get('/api/auth/me').set(bearer(active.accessToken))).status).toBe(401);
      expect((await request(app).post('/api/auth/reset-password').send({ token, password: password + ' replayed' })).status).toBe(400);
    } finally { send.mockRestore(); }
  });
  it('expires OTPs and locks verification after five wrong attempts', async () => {
    let code = '';
    const send = vi.spyOn(recoveryEmail, 'send').mockImplementation(async (_email, value) => { code = value; });
    try {
      await requestOwnerOtp(organization.slug, owner.email!);
      const wrong = code === '000000' ? '000001' : '000000';
      for (let i = 0; i < 5; i++) await expect(verifyOwnerOtp(organization.slug, owner.email!, wrong)).rejects.toThrow();
      await expect(verifyOwnerOtp(organization.slug, owner.email!, code)).rejects.toThrow();
      await OwnerOtp.updateOne({ userId: owner._id }, { $set: { attempts: 0, expiresAt: new Date(Date.now() - 1) } });
      await expect(verifyOwnerOtp(organization.slug, owner.email!, code)).rejects.toThrow();
      expect((await request(app).post('/api/auth/owner-recovery/request').send({ organizationSlug: organization.slug, email: 'unknown@example.test' })).status).toBe(202);
    } finally { send.mockRestore(); }
  });
  it('protects owner profile edits and revokes sessions after a password change', async () => {
    const o = await ownerAuth();
    const c = await buildSessionResponse(customer._id, organization._id, false, customer.authVersion, false);
    expect((await request(app).get('/api/owner-profile').set(bearer(c.accessToken))).status).toBe(403);
    const profile = await request(app).get('/api/owner-profile').set(bearer(o.accessToken));
    expect(profile.status).toBe(200); expect(profile.body.passwordHash).toBeUndefined();
    expect((await request(app).post('/api/owner-profile').set(bearer(o.accessToken)).send({ name: 'Updated Owner', phone: '+923001234567' })).status).toBe(204);
    const sessions = await request(app).get('/api/owner-profile/sessions').set(bearer(o.accessToken));
    expect(sessions.body.sessions.some((s: { current: boolean }) => s.current)).toBe(true);
    expect((await request(app).post('/api/owner-profile/password').set(bearer(o.accessToken)).send({ currentPassword: password, newPassword: 'short' })).status).toBe(400);
    expect((await request(app).post('/api/owner-profile/password').set(bearer(o.accessToken)).send({ currentPassword: password, newPassword: password + ' changed' })).status).toBe(204);
    expect((await request(app).get('/api/auth/me').set(bearer(o.accessToken))).status).toBe(401);
    expect(await verifyPassword((await User.findById(owner._id).select('+passwordHash'))!.passwordHash, password + ' changed')).toBe(true);
  });
  it('keeps editable business branding private to its organization', async () => {
    const o = await ownerAuth();
    const c = await buildSessionResponse(customer._id, organization._id, false, customer.authVersion, false);
    const outsider = await buildSessionResponse(otherCustomer._id, otherOrg._id, false, otherCustomer.authVersion, false);
    expect((await request(app).post('/api/business').set(bearer(c.accessToken)).send({ revision: 0, details: { name: 'Forbidden' } })).status).toBe(403);
    expect((await request(app).post('/api/business').set(bearer(o.accessToken)).send({ revision: 0, details: { name: 'Updated Synthetic Network', invoiceFooter: 'Thank you' } })).status).toBe(204);
    expect((await request(app).post('/api/business').set(bearer(o.accessToken)).send({ revision: 0, details: { name: 'Stale edit' } })).status).toBe(409);
    const image = (await sharp({ create: { width: 40, height: 40, channels: 3, background: '#10B981' } }).png().toBuffer()).toString('base64');
    expect((await request(app).post('/api/business/image').set(bearer(o.accessToken)).send({ kind: 'logo', image })).status).toBe(204);
    const own = await request(app).get('/api/business').set(bearer(c.accessToken));
    expect(own.body.details.name).toBe('Updated Synthetic Network'); expect(own.body.logo).toBeTruthy();
    const other = await request(app).get('/api/business').set(bearer(outsider.accessToken));
    expect(other.body.logo).toBeNull(); expect(other.body.details.name).toBe('Other Synthetic Network');
    for (const kind of ['DAILY', 'MONTHLY', 'YEARLY', 'OUTSTANDING', 'STATEMENT', 'SUBSCRIPTION_HISTORY']) {
      const result = await request(app).post('/api/auth/finance/documents/report').set(bearer(o.accessToken)).send({ kind, start: '2026-12-01T00:00:00+05:00', end: '2026-12-02T00:00:00+05:00', customerId: String(customer._id) });
      expect(result.status).toBe(200); expect(Buffer.from(result.body.base64, 'base64').subarray(0, 8).toString()).toBe('%PDF-1.4');
    }
    expect((await request(app).post('/api/auth/finance/documents/report').set(bearer(c.accessToken)).send({ kind: 'DAILY', start: '2026-12-01T00:00:00+05:00', end: '2026-12-02T00:00:00+05:00' })).status).toBe(403);
  });
});
async function invitation(token = opaque(), expiresAt = new Date(Date.now() + 60000)) {
  const record = await Invitation.create({ organizationId: organization._id, invitedBy: owner._id, email: 'invited@example.test', name: 'Synthetic Invitee', tokenHash: hashOpaqueToken(token), expiresAt });
  return { token, record };
}
async function reset(token = opaque(), expiresAt = new Date(Date.now() + 60000)) {
  const record = await PasswordReset.create({ organizationId: organization._id, userId: customer._id, authVersion: customer.authVersion, tokenHash: hashOpaqueToken(token), expiresAt });
  return { token, record };
}
async function ownerChallenge() {
  const signedIn = await login(owner.email);
  expect(signedIn.status).toBe(200); expect(signedIn.body.accessToken).toBeTypeOf('string');
  const challenge = await request(app).post('/api/auth/mfa/challenge').set(bearer(signedIn.body.accessToken)).send({});
  expect(challenge.status).toBe(200); expect(challenge.body.stepUp).toBe(true);
  return { signedIn: signedIn.body, challenge: challenge.body };
}
async function enrollOwner() {
  const { signedIn, challenge } = await ownerChallenge();
  const setup = await request(app).post('/api/auth/mfa/enroll').send({ challengeToken: challenge.challengeToken });
  expect(setup.status).toBe(200);
  const code = await generate({ secret: setup.body.secret });
  const result = await request(app).post('/api/auth/mfa/verify').send({ challengeToken: challenge.challengeToken, code });
  expect(result.status).toBe(200);
  return { signedIn, challenge, secret: setup.body.secret as string, code, result: result.body };
}

beforeAll(async () => {
  // Delivery and permission changes stay inside a directory owned by this run.
  testPrivateDirectory = await mkdtemp(path.join(temporaryRoot, testDirectoryPrefix));
  env.TEST_PRIVATE_DIRECTORY = testPrivateDirectory;
  // URI is generated internally; no externally configured test DB is ever cleaned.
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1' } });
  env.MONGODB_URI = replica.getUri(`wifi_app_test_${crypto.randomBytes(8).toString('hex')}`);
  await connectDatabase();
  hash = await hashPassword(password);
});
beforeEach(async () => {
  app = createApp();
  organization = await Organization.create({ name: 'Synthetic Network', slug: 'synthetic-net' });
  otherOrg = await Organization.create({ name: 'Other Synthetic Network', slug: 'other-net' });
  owner = await User.create({ organizationId: organization._id, email: 'owner@example.test', name: 'Synthetic Owner', role: 'OWNER', status: 'ACTIVE', passwordHash: hash });
  customer = await User.create({ organizationId: organization._id, email: 'customer@example.test', name: 'Synthetic Customer', role: 'CUSTOMER', status: 'ACTIVE', passwordHash: hash });
  otherCustomer = await User.create({ organizationId: otherOrg._id, email: customer.email, name: 'Other Synthetic Customer', role: 'CUSTOMER', status: 'ACTIVE', passwordHash: hash });
});
afterEach(async () => {
  env.DELIVERY_MODE = 'disabled';
  await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
  if (testPrivateDirectory) {
    const directory = path.resolve(testPrivateDirectory);
    if (path.dirname(directory) !== temporaryRoot || !path.basename(directory).startsWith(testDirectoryPrefix)) {
      throw new Error('Refusing cleanup outside the integration test temporary directory');
    }
    await rm(path.join(directory, 'outbox'), { recursive: true, force: true });
  }
});
async function removeTestDirectory() {
  if (!testPrivateDirectory) return;
  const directory = path.resolve(testPrivateDirectory);
  if (path.dirname(directory) !== temporaryRoot || !path.basename(directory).startsWith(testDirectoryPrefix)) {
    throw new Error('Refusing cleanup outside the integration test temporary directory');
  }
  await rm(directory, { recursive: true, force: true });
}
afterAll(async () => {
  try {
    try { await mongoose.disconnect(); }
    finally { if (replica) await replica.stop(); }
  } finally {
    env.TEST_PRIVATE_DIRECTORY = originalTestPrivateDirectory;
    await removeTestDirectory();
  }
});

describe('database-backed authentication security', () => {
  it('requires production owner MFA enrollment before issuing a session', async () => {
    const previousEnvironment = env.NODE_ENV;
    try {
      env.NODE_ENV = 'production';
      const signedIn = await login(owner.email);
      expect(signedIn.status).toBe(200);
      expect(signedIn.body).toMatchObject({ mfaRequired: true, enrollmentRequired: true });
      expect(signedIn.body.accessToken).toBeUndefined();
      expect(await Session.countDocuments({ userId: owner._id })).toBe(0);
    } finally {
      env.NODE_ENV = previousEnvironment;
    }
  });
  it('atomically creates a password customer with the selected package and reads it after a new app instance', async () => {
    const auth = await ownerAuth();
    const pkg = { name: 'Synthetic Presentation', downloadMbps: 25, uploadMbps: 12, monthlyPaisa: 185075, installationPaisa: 25000, durationDays: 30 };
    const created = await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send(pkg);
    expect(created.status).toBe(201);
    const packageId = created.body.id;
    const activationAt = new Date(Date.now() - 86400000).toISOString();
    const input = { name: 'Synthetic Aman', phone: '03001234567', initialPassword: password, initialSubscription: { packageId, activationAt } };
    const saved = await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(input);
    expect(saved.status).toBe(201); expect(saved.body.status).toBe('ACTIVE');
    const persisted = await Subscription.findOne({ organizationId: organization._id, customerId: saved.body.customerId });
    expect(saved.body.subscription).toEqual({ id: String(persisted?._id), packageId, packageName: pkg.name });
    expect(persisted).toMatchObject({ packageName: pkg.name, monthlyPaisa: 185075, downloadMbps: 25, uploadMbps: 12, durationDays: 30 });
    expect(persisted!.activationAt.toISOString()).toBe(activationAt);
    expect(persisted!.expiresAt.getTime()).toBe(Date.parse(activationAt) + 30 * 86400000);
    await mongoose.disconnect();
    await connectDatabase();
    app = createApp();
    const signedIn = await request(app).post('/api/auth/login').send({ organizationSlug: organization.slug, phone: input.phone, password });
    expect(signedIn.status).toBe(200);
    const own = await request(app).get('/api/auth/me/subscription').set(bearer(signedIn.body.accessToken));
    const profile = await request(app).get('/api/auth/customers/' + saved.body.customerId + '/subscription').set(bearer(auth.accessToken));
    // These requests have different server instants; compare persisted fields separately from the live clock.
    expect({ ...own.body.subscription, serverNow: undefined, remainingFraction: undefined }).toEqual({ ...profile.body.subscription, serverNow: undefined, remainingFraction: undefined });
    expect(own.body.subscription.remainingFraction).toBeCloseTo(profile.body.subscription.remainingFraction, 5);
    expect(own.body.subscription.remainingDays).toBeGreaterThanOrEqual(28);
    expect((await request(app).post('/api/auth/logout').send({ refreshToken: signedIn.body.refreshToken })).status).toBe(204);
    const relogin = await request(app).post('/api/auth/login').send({ organizationSlug: organization.slug, phone: input.phone, password });
    expect(relogin.status).toBe(200);
    expect((await request(app).get('/api/auth/me/subscription').set(bearer(relogin.body.accessToken))).body.subscription)
      .toMatchObject({ id: saved.body.subscription.id, packageId, packageName: pkg.name, monthlyPaisa: pkg.monthlyPaisa });
    expect((await request(app).post('/api/auth/subscriptions/stats').set(bearer(auth.accessToken)).send({})).body).toMatchObject({ total: 2, active: 1, unassigned: 1, packages: 1 });
    expect(await AuditLog.countDocuments({ event: 'subscription.assigned', targetId: saved.body.customerId })).toBe(1);
  });
  it.each(['ARCHIVED', 'foreign', 'missing'])('does not leave a customer when the selected package is %s', async kind => {
    const auth = await ownerAuth();
    const pkg = await InternetPackage.create({ organizationId: kind === 'foreign' ? otherOrg._id : organization._id, name: 'Unavailable', nameKey: 'unavailable', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 100000, status: kind === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE' });
    const result = await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send({ name: 'Synthetic Rollback', phone: '03001234567', initialPassword: password, initialSubscription: { packageId: kind === 'missing' ? String(new mongoose.Types.ObjectId()) : String(pkg._id), activationAt: new Date().toISOString() } });
    expect(result.status).toBe(404);
    expect(await User.countDocuments({ name: 'Synthetic Rollback' })).toBe(0);
    expect(await Subscription.countDocuments({})).toBe(0);
  });
  it('rolls back the customer on subscription failure and permits a safe retry', async () => {
    const auth = await ownerAuth();
    const pkg = await InternetPackage.create({ organizationId: organization._id, name: 'Retry', nameKey: 'retry', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 100000 });
    const input = { name: 'Synthetic Retry', phone: '03001234567', initialPassword: password, initialSubscription: { packageId: String(pkg._id), activationAt: new Date().toISOString() } };
    const fail = vi.spyOn(Subscription, 'create').mockRejectedValueOnce(new Error('Synthetic persistence failure'));
    try { expect((await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(input)).status).toBe(500); }
    finally { fail.mockRestore(); }
    expect(await User.countDocuments({ name: input.name })).toBe(0);
    expect((await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(input)).status).toBe(201);
    expect(await User.countDocuments({ name: input.name })).toBe(1);
    expect(await Subscription.countDocuments({ organizationId: organization._id })).toBe(1);
  });
  it('rejects an invalid initial activation and keeps sensitive-action verification intact', async () => {
    const auth = await ownerAuth();
    const input = { name: 'Synthetic Invalid', phone: '03001234567', initialPassword: password, initialSubscription: { packageId: String(new mongoose.Types.ObjectId()), activationAt: '2026-02-30' } };
    expect((await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(input)).status).toBe(400);
    const stale = await buildSessionResponse(owner._id, organization._id, false, owner.authVersion, false);
    expect((await request(app).post('/api/auth/customers').set(bearer(stale.accessToken)).send(input)).status).toBe(403);
    expect(await User.countDocuments({ name: input.name })).toBe(0);
  });
  it('exposes only the authenticated customer subscription and rejects customer mutations', async () => {
    const auth = await ownerAuth(); const mine = await login(); const theirs = await login(otherCustomer.email, 'other-net');
    const pkg = await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ name: 'Private service', downloadMbps: 15, uploadMbps: 8, monthlyPaisa: 100000 });
    const url = '/api/auth/customers/' + customer._id + '/subscription';
    const input = { packageId: pkg.body.id, activationAt: new Date().toISOString(), reason: 'Initial service' };
    expect((await request(app).post(url).set(bearer(auth.accessToken)).send(input)).status).toBe(204);
    const own = await request(app).get('/api/auth/me/subscription').set(bearer(mine.body.accessToken));
    expect(own.status).toBe(200); expect(own.body.subscription.customerId).toBe(String(customer._id));
    expect(own.body.subscription.durationDays).toBe(30); expect(own.body.subscription.remainingDays).toBe(30);
    expect(own.body.subscription.netMonthlyPaisa).toBe(100000); expect(own.body.serverNow).toBeTruthy();
    expect((await request(app).get('/api/auth/me/subscription').set(bearer(theirs.body.accessToken))).body.subscription).toBeNull();
    expect((await request(app).get('/api/auth/me/subscription')).status).toBe(401);
    for (const suffix of ['', '/history', '/renew', '/extend', '/correct']) {
      expect((await request(app).post(url + suffix).set(bearer(mine.body.accessToken)).send(input)).status).toBe(403);
    }
    expect((await request(app).get(url).set(bearer(theirs.body.accessToken))).status).toBe(403);
    expect((await request(app).get('/api/auth/me/subscription?customerId=' + customer._id).set(bearer(theirs.body.accessToken))).status).toBe(400);
  });
  it('isolates every package and subscription operation between tenants', async () => {
    const auth = await ownerAuth();
    const foreign = await InternetPackage.create({ organizationId: otherOrg._id, name: 'Other service', nameKey: 'other service', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 100000 });
    const input = { name: 'Changed', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 150000, reason: 'Tenant check' };
    expect((await request(app).post('/api/auth/packages/list').set(bearer(auth.accessToken)).send({ status: 'ALL' })).body.packages).toEqual([]);
    for (const [action, status] of [['update', 404], ['history', 404], ['archive', 409], ['restore', 409]] as const) {
      expect((await request(app).post('/api/auth/packages/' + foreign._id + '/' + action).set(bearer(auth.accessToken)).send(action === 'update' ? input : action === 'history' ? {} : { reason: 'Tenant check' })).status).toBe(status);
    }
    const url = '/api/auth/customers/' + otherCustomer._id + '/subscription';
    expect((await request(app).get(url).set(bearer(auth.accessToken))).status).toBe(404);
    for (const action of ['history', 'renew', 'extend', 'correct']) {
      expect((await request(app).post(url + '/' + action).set(bearer(auth.accessToken)).send(action === 'history' ? {} : { reason: 'Tenant check' })).status).toBe(404);
    }
    expect((await request(app).post('/api/auth/customers/' + customer._id + '/subscription').set(bearer(auth.accessToken)).send({ packageId: String(foreign._id), activationAt: new Date().toISOString(), reason: 'Tenant check' })).status).toBe(404);
    expect(await Subscription.countDocuments({})).toBe(0);
    expect(await AuditLog.countDocuments({ event: /^package\.|^subscription\./ })).toBe(0);
  });
  it('preserves override prices through upgrades, downgrades and package edits', async () => {
    const auth = await ownerAuth(); const url = '/api/auth/customers/' + customer._id + '/subscription';
    const create = async (name: string, price: number, speed: number) => request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ name, downloadMbps: speed, uploadMbps: speed / 2, monthlyPaisa: price });
    const low = await create('Basic', 100000, 10); const high = await create('Premium', 250000, 50);
    const assign = (id: string, offset: number, price: number) => request(app).post(url).set(bearer(auth.accessToken)).send({ packageId: id, activationAt: new Date(Date.now() - offset).toISOString(), monthlyPaisa: price, discountPaisa: 5000, reason: 'Owner approved fee' });
    expect((await assign(low.body.id, 30000, 95000)).status).toBe(204);
    expect((await assign(high.body.id, 20000, 225000)).status).toBe(204);
    expect((await assign(low.body.id, 10000, 90000)).status).toBe(204);
    const current = (await request(app).get(url).set(bearer(auth.accessToken))).body.subscription;
    expect(current).toMatchObject({ downloadMbps: 10, monthlyPaisa: 90000, netMonthlyPaisa: 85000 });
    const history = (await request(app).post(url + '/history').set(bearer(auth.accessToken)).send({})).body.events;
    expect(history).toHaveLength(3); expect(history[0].previous.monthlyPaisa).toBe(225000); expect(history[0].next.monthlyPaisa).toBe(90000);
    expect(history.every((e: { timestamp: string; actorName: string }) => e.timestamp.endsWith('Z') && e.actorName === owner.name)).toBe(true);
    expect(await Subscription.countDocuments({ customerId: customer._id })).toBe(1);
  });
  it('prevents overlapping assignments and applies stale expiry changes only once', async () => {
    const auth = await ownerAuth(); const url = '/api/auth/customers/' + customer._id + '/subscription';
    const pkg = await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ name: 'Concurrent', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 100000 });
    const initial = { packageId: pkg.body.id, activationAt: new Date(Date.now() - 10000).toISOString(), reason: 'Initial service' };
    expect((await request(app).post(url).set(bearer(auth.accessToken)).send(initial)).status).toBe(204);
    const duplicate = await request(app).post(url).set(bearer(auth.accessToken)).send({
      ...initial, packageId: initial.packageId.toUpperCase(), activationAt: new Date().toISOString(),
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('SUBSCRIPTION_ALREADY_ASSIGNED');
    expect((await request(app).post(url).set(bearer(auth.accessToken)).send({ ...initial, activationAt: new Date(Date.now() + 86400000).toISOString(), monthlyPaisa: 95000 })).status).toBe(409);
    const before = (await request(app).get(url).set(bearer(auth.accessToken))).body.subscription;
    const changes = await Promise.all([1, 2].map(() => request(app).post(url + '/renew').set(bearer(auth.accessToken)).send({ reason: 'Manual renewal', expectedExpiresAt: before.expiresAt })));
    expect(changes.map(r => r.status).sort()).toEqual([204, 409]);
    const after = (await request(app).get(url).set(bearer(auth.accessToken))).body.subscription;
    expect(Date.parse(after.expiresAt) - Date.parse(before.expiresAt)).toBe(30 * 86400000);
    expect((await request(app).post(url + '/extend').set(bearer(auth.accessToken)).send({ days: 4, reason: '' })).status).toBe(400);
    expect((await request(app).post(url + '/correct').set(bearer(auth.accessToken)).send({ expiresAt: initial.activationAt, reason: 'Invalid correction' })).status).toBe(400);
  });
  it('reports scheduled subscriptions separately from active and unassigned customers', async () => {
    const auth = await ownerAuth();
    const pkg = await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ name: 'Future', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 100000 });
    const url = '/api/auth/customers/' + customer._id + '/subscription';
    expect((await request(app).post(url).set(bearer(auth.accessToken)).send({ packageId: pkg.body.id, activationAt: new Date(Date.now() + 10 * 86400000).toISOString(), reason: 'Scheduled installation' })).status).toBe(204);
    const sub = (await request(app).get(url).set(bearer(auth.accessToken))).body.subscription;
    expect(sub).toMatchObject({ subscriptionStatus: 'SCHEDULED', remainingDays: 30, remainingFraction: 1 });
    expect((await request(app).post(url + '/renew').set(bearer(auth.accessToken)).send({ reason: 'Too early' })).status).toBe(409);
    const stats = (await request(app).post('/api/auth/subscriptions/stats').set(bearer(auth.accessToken)).send({})).body;
    expect(stats).toMatchObject({ total: 1, unassigned: 0, active: 0, expired: 0, expiring: 0, packages: 1 });
  });
  it('rolls back package writes when the protected audit write fails', async () => {
    const auth = await ownerAuth();
    const failure = vi.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('Synthetic audit failure'));
    try {
      expect((await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ name: 'Atomic', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 100000 })).status).toBe(500);
      expect(await InternetPackage.countDocuments({ organizationId: organization._id })).toBe(0);
    } finally { failure.mockRestore(); }
  });
  it('validates integer minor units and literal package search and sorting', async () => {
    const auth = await ownerAuth(); const base = { downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 100000 };
    expect((await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ ...base, name: 'Invalid', monthlyPaisa: 1.25 })).status).toBe(400);
    for (const [name, price] of [['Home Plus', 100000], ['Special $', 200000]] as const) {
      expect((await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ ...base, name, monthlyPaisa: price })).status).toBe(201);
    }
    expect((await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ ...base, name: ' HOME   PLUS ' })).status).toBe(409);
    const literal = await request(app).post('/api/auth/packages/list').set(bearer(auth.accessToken)).send({ search: '$' });
    expect(literal.body.packages).toHaveLength(1); expect(literal.body.packages[0].name).toBe('Special $');
    const sorted = await request(app).post('/api/auth/packages/list').set(bearer(auth.accessToken)).send({ sort: 'priceHigh' });
    expect(sorted.body.packages.map((p: { monthlyPaisa: number }) => p.monthlyPaisa)).toEqual([200000, 100000]);
  });
  it('prevents duplicates against legacy package names without rewriting historical records', async () => {
    const auth = await ownerAuth();
    const legacy = await InternetPackage.create({ organizationId: organization._id, name: 'Legacy   Plus', nameKey: 'legacy   plus', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 123456 });
    const input = { name: 'legacy plus', downloadMbps: 20, uploadMbps: 10, monthlyPaisa: 200000 };
    expect((await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send(input)).status).toBe(409);
    expect((await InternetPackage.findById(legacy._id))?.monthlyPaisa).toBe(123456);
    expect(await InternetPackage.countDocuments({ organizationId: organization._id })).toBe(1);
  });
  it('enforces subscription expiry, duplicate handling and historical price snapshots', async () => {
    const auth = await ownerAuth(); const body = { name: 'Service', downloadMbps: 10, uploadMbps: 5, monthlyPaisa: 120000, installationPaisa: 25000, durationDays: 30, description: '' };
    const pkg = await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send(body); const url = '/api/auth/customers/' + customer._id + '/subscription';
    const activationAt = new Date(Date.now() - 29 * 86400000).toISOString(); const input = { packageId: pkg.body.id, activationAt, reason: 'Initial assignment', discountPaisa: 1000 };
    const attempts = await Promise.all([1,2].map(() => request(app).post(url).set(bearer(auth.accessToken)).send(input))); expect(attempts.map((x) => x.status).sort()).toEqual([204,409]);
    let sub = (await request(app).get(url).set(bearer(auth.accessToken))).body.subscription; expect(sub.installationPaisa).toBe(25000); expect(sub.subscriptionStatus).toBe('EXPIRING_SOON'); expect(sub.remainingDays).toBe(1);
    expect((await request(app).post(url + '/correct').set(bearer(auth.accessToken)).send({ expiresAt: new Date(Date.now() - 86400000).toISOString(), reason: 'Date correction' })).status).toBe(204);
    sub = (await request(app).get(url).set(bearer(auth.accessToken))).body.subscription; expect(sub.subscriptionStatus).toBe('EXPIRED');
    expect((await request(app).post(url + '/renew').set(bearer(auth.accessToken)).send({ reason: 'Renew service' })).status).toBe(204);
    expect((await request(app).get(url).set(bearer(auth.accessToken))).body.subscription.subscriptionStatus).toBe('ACTIVE');
    expect((await request(app).post('/api/auth/packages/' + pkg.body.id + '/history').set(bearer(auth.accessToken)).send({})).body.events[0].actorName).toBe(owner.name);
    const history = await request(app).post(url + '/history').set(bearer(auth.accessToken)).send({}); expect(history.body.events).toHaveLength(3); expect(history.body.events.every((v: { reason: string }) => !!v.reason)).toBe(true);
  });
  it('manages tenant packages and auditable subscription changes', async () => {
    const auth = await ownerAuth(); const limited = await login(); const body = { name: 'Starter', downloadMbps: 20, uploadMbps: 10, monthlyPaisa: 185000, installationPaisa: 50000, durationDays: 30, description: '' };
    expect((await request(app).post('/api/auth/packages').set(bearer(limited.body.accessToken)).send(body)).status).toBe(403);
    const stale = await login(owner.email); await Session.updateOne({ _id: (jwt.decode(stale.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } });
    expect((await request(app).post('/api/auth/packages').set(bearer(stale.body.accessToken)).send(body)).status).toBe(403);
    const created = await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send(body); expect(created.status).toBe(201); const id = created.body.id;
    expect((await request(app).post('/api/auth/packages').set(bearer(auth.accessToken)).send({ ...body, name: 'starter' })).status).toBe(409);
    expect((await request(app).post('/api/auth/packages/list').set(bearer(auth.accessToken)).send({ search: '.*' })).body.packages).toHaveLength(0);
    const assign = '/api/auth/customers/' + customer._id + '/subscription'; const initial = { packageId: id, activationAt: new Date(Date.now() - 1000).toISOString(), discountPaisa: 10000, reason: 'New service' };
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/subscription').set(bearer(auth.accessToken)).send(initial)).status).toBe(404);
    expect((await request(app).post(assign).set(bearer(auth.accessToken)).send(initial)).status).toBe(204);
    const current = await request(app).get(assign).set(bearer(auth.accessToken)); expect(current.body.subscription.monthlyPaisa).toBe(185000); expect(current.body.subscription.discountPaisa).toBe(10000);
    expect((await request(app).post('/api/auth/packages/' + id + '/update').set(bearer(auth.accessToken)).send({ ...body, monthlyPaisa: 200000, reason: 'Price adjustment' })).status).toBe(204);
    expect((await request(app).get(assign).set(bearer(auth.accessToken))).body.subscription.monthlyPaisa).toBe(185000);
    expect((await request(app).post(assign + '/extend').set(bearer(auth.accessToken)).send({ days: 5, reason: 'Extension' })).status).toBe(204);
    const history = await request(app).post(assign + '/history').set(bearer(auth.accessToken)).send({}); expect(history.status).toBe(200); expect(history.body.events).toHaveLength(2);
    expect((await request(app).post('/api/auth/packages/' + id + '/archive').set(bearer(auth.accessToken)).send({ reason: 'Discontinued' })).status).toBe(204);
    expect((await request(app).post(assign).set(bearer(auth.accessToken)).send(initial)).status).toBe(404);
    expect((await request(app).post('/api/auth/packages/' + id + '/restore').set(bearer(auth.accessToken)).send({ reason: 'Service restored' })).status).toBe(204);
    const packageHistory = await request(app).post('/api/auth/packages/' + id + '/history').set(bearer(auth.accessToken)).send({}); expect(packageHistory.body.events).toHaveLength(4);
    expect(await InternetPackage.countDocuments({ organizationId: organization._id })).toBe(1); expect(await Subscription.countDocuments({ organizationId: organization._id, customerId: customer._id })).toBe(1);
    const stats = await request(app).post('/api/auth/subscriptions/stats').set(bearer(auth.accessToken)).send({}); expect(stats.status).toBe(200); expect(stats.body.total).toBe(1); expect(stats.body.active).toBe(1); expect(stats.body.unassigned).toBe(0);
  });
  it('reports unassigned customers without fabricating subscription status', async () => { const auth = await ownerAuth(); const stats = await request(app).post('/api/auth/subscriptions/stats').set(bearer(auth.accessToken)).send({}); expect(stats.status).toBe(200); expect(stats.body.total).toBe(1); expect(stats.body.unassigned).toBe(1); expect(stats.body.expired).toBe(0); expect(stats.body.active).toBe(0); });
  it('returns tenant-scoped profile details and real account counts', async () => {
    const auth = await ownerAuth(); const body = { name: 'Profile Customer', phone: '03001234567', city: 'Lahore', installationDate: '2026-12-01', notes: 'Synthetic notes', initialPassword: 'password8' };
    const created = await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(body); expect(created.status).toBe(201);
    const data = await request(app).get('/api/auth/customers/' + created.body.customerId + '/profile').set(bearer(auth.accessToken));
    expect(data.status).toBe(200); expect(data.body.city).toBe(body.city); expect(data.body.installationDate).toBe(body.installationDate); expect(data.body.notes).toBe(body.notes); expect(data.body.createdByName).toBe(owner.name); expect(JSON.stringify(data.body)).not.toContain(body.initialPassword);
    expect((await request(app).get('/api/auth/customers/' + otherCustomer._id + '/profile').set(bearer(auth.accessToken))).status).toBe(404);
    const stats = await request(app).post('/api/auth/customers/stats').set(bearer(auth.accessToken)).send({}); expect(stats.status).toBe(200); expect(stats.body.total).toBe(2); expect(stats.body.ACTIVE).toBe(2);
    expect((await request(app).post('/api/auth/customers/' + created.body.customerId + '/archive').set(bearer(auth.accessToken)).send({ reason: 'Account closed' })).status).toBe(200);
    expect((await request(app).post('/api/auth/customers/stats').set(bearer(auth.accessToken)).send({})).body.total).toBe(1);
    expect((await request(app).post('/api/auth/customers/' + created.body.customerId + '/restore').set(bearer(auth.accessToken)).send({ reason: 'Account restored' })).status).toBe(200);
    expect((await request(app).post('/api/auth/customers/' + created.body.customerId + '/block').set(bearer(auth.accessToken)).send({ reason: 'Account review' })).status).toBe(200);
    const blocked = await request(app).post('/api/auth/customers/stats').set(bearer(auth.accessToken)).send({}); expect(blocked.body.total).toBe(2); expect(blocked.body.BLOCKED).toBe(1);
    expect((await request(app).post('/api/auth/customers/' + created.body.customerId + '/unblock').set(bearer(auth.accessToken)).send({ reason: 'Review complete' })).status).toBe(200);
    expect((await request(app).post('/api/auth/customers/stats').set(bearer(auth.accessToken)).send({})).body.ACTIVE).toBe(2);
  });
  it('lets customers manage their own name, city and private photo without changing credentials', async () => {
    const own = await login();
    const other = await buildSessionResponse(otherCustomer._id, otherOrg._id, false, otherCustomer.authVersion, false);
    const token = bearer(own.body.accessToken);
    const url = '/api/auth/me/profile';
    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).post(url).set(token).send({ name: 'Synthetic updated customer', city: 'Lahore', customerId: String(otherCustomer._id) })).status).toBe(400);
    expect((await request(app).post(url).set(token).send({ name: 'Synthetic updated customer', city: 'Lahore' })).status).toBe(204);
    const image = (await sharp({ create: { width: 64, height: 64, channels: 3, background: '#10B981' } }).png().toBuffer()).toString('base64');
    expect((await request(app).post(url + '/photo').set(token).send({ image })).status).toBe(204);
    const profile = await request(app).get(url).set(token);
    expect(profile.body).toMatchObject({ name: 'Synthetic updated customer', email: customer.email, city: 'Lahore' });
    expect(profile.body).not.toHaveProperty('passwordHash');
    expect(Buffer.from(profile.body.photo, 'base64').subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect((await request(app).get(url).set(bearer(other.accessToken))).body).toMatchObject({ name: otherCustomer.name, photo: null });
    expect((await request(app).post(url + '/photo').set(token).send({ image: null })).status).toBe(204);
    expect((await request(app).get(url).set(token)).body.photo).toBeNull();
  });
  it('resets customer passwords with owner authorization and revokes sessions', async () => {
    const auth = await ownerAuth(); const logged = await login(); const stale = await login(owner.email); await Session.updateOne({ _id: (jwt.decode(stale.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } }); const endpoint = '/api/auth/customers/' + customer._id + '/reset-password';
    expect((await request(app).post(endpoint).set(bearer(stale.body.accessToken)).send({ password: 'newpass8', identityConfirmed: true })).status).toBe(403);
    expect((await request(app).post(endpoint).set(bearer(logged.body.accessToken)).send({ password: 'newpass8', identityConfirmed: true })).status).toBe(403);
    expect((await request(app).post(endpoint).set(bearer(auth.accessToken)).send({ password: 'newpass8', identityConfirmed: false })).status).toBe(400);
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/reset-password').set(bearer(auth.accessToken)).send({ password: 'newpass8', identityConfirmed: true })).status).toBe(404);
    expect((await request(app).post(endpoint).set(bearer(auth.accessToken)).send({ password: 'newpass8', identityConfirmed: true })).status).toBe(204);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: logged.body.refreshToken })).status).toBe(401);
    expect((await login(customer.email, organization.slug, 'newpass8')).status).toBe(200);
    expect(await AuditLog.countDocuments({ event: 'customer.password_reset', targetId: String(customer._id), actorId: owner._id })).toBe(1);
  });
  it('validates and privately stores customer profile photos with tenant isolation', async () => {
    const auth = await ownerAuth(); const endpoint = '/api/auth/customers/' + customer._id + '/photo';
    const image = (await sharp({ create: { width: 32, height: 32, channels: 3, background: '#123456' } }).png().toBuffer()).toString('base64');
    expect((await request(app).post(endpoint).set(bearer(auth.accessToken)).send({ image: Buffer.from('not-an-image'.repeat(20)).toString('base64') })).status).toBe(400);
    expect((await request(app).post(endpoint).set(bearer(auth.accessToken)).send({ image })).status).toBe(204);
    expect((await request(app).get('/api/auth/customers/' + customer._id + '/profile').set(bearer(auth.accessToken))).body.hasPhoto).toBe(true);
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/photo').set(bearer(auth.accessToken)).send({ image })).status).toBe(404);
    expect((await request(app).delete(endpoint).set(bearer(auth.accessToken))).status).toBe(204);
    expect((await request(app).get('/api/auth/customers/' + customer._id + '/profile').set(bearer(auth.accessToken))).body.hasPhoto).toBe(false);
  });
  it('creates customer passwords and securely changes them from the account', async () => {
    const auth = await ownerAuth(); const initialPassword = 'pass1234'; const nextPassword = 'newpass8';
    const body = { name: 'Password Customer', phone: '03001234567', initialPassword };
    const member = await login(); expect((await request(app).post('/api/auth/customers').set(bearer(member.body.accessToken)).send(body)).status).toBe(403);
    expect((await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send({ ...body, initialPassword: '1234567' })).status).toBe(400);
    const created = await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(body);
    expect(created.status).toBe(201); expect(created.body.status).toBe('ACTIVE'); expect(JSON.stringify(created.body)).not.toContain(initialPassword);
    const user = await User.findById(created.body.customerId).select('+passwordHash'); expect(user?.passwordHash).toMatch(/^\$argon2id\$/); expect(await verifyPassword(user!.passwordHash, initialPassword)).toBe(true);
    await User.collection.updateOne({ _id: user!._id }, { $set: { mustChangePassword: true } });
    const first = await request(app).post('/api/auth/login').send({ organizationSlug: 'synthetic-net', phone: body.phone, password: initialPassword }); expect(first.status).toBe(200);
    expect((await request(app).get('/api/auth/me').set(bearer(first.body.accessToken))).status).toBe(200);
    const change = (currentPassword: string, newPassword: string) => request(app).post('/api/auth/change-password').set(bearer(first.body.accessToken)).send({ currentPassword, newPassword });
    expect((await change('incorrect', nextPassword)).status).toBe(400); expect((await change(initialPassword, 'short')).status).toBe(400); expect((await change(initialPassword, initialPassword)).status).toBe(400);
    expect((await change(initialPassword, nextPassword)).status).toBe(204);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: first.body.refreshToken })).status).toBe(401);
    expect((await request(app).post('/api/auth/login').send({ organizationSlug: 'synthetic-net', phone: body.phone, password: initialPassword })).status).toBe(401);
    const next = await request(app).post('/api/auth/login').send({ organizationSlug: 'synthetic-net', phone: body.phone, password: nextPassword }); expect(next.status).toBe(200);
    expect((await request(app).get('/api/auth/me').set(bearer(next.body.accessToken))).status).toBe(200);
    expect(await AuditLog.countDocuments({ event: 'customer.password_account_created', targetId: String(user?._id) })).toBe(1);
    expect(await AuditLog.countDocuments({ event: 'customer.password_changed', targetId: String(user?._id) })).toBe(1);
  });
  it('preserves invitation revocation and owner password strength', async () => {
    const auth = await ownerAuth(); const token = opaque();
    const old = await Invitation.create({ organizationId: organization._id, invitedBy: owner._id, email: 'invite@example.test', name: 'Old Invitation', tokenHash: hashOpaqueToken(token), expiresAt: new Date(Date.now() + 60000) });
    const generated = await request(app).post('/api/auth/customers/generate-password').set(bearer(auth.accessToken)).send({}); expect(generated.status).toBe(200);
    const body = { name: 'Password Invite', phone: '03001234568', email: 'invite@example.test', initialPassword: generated.body.password };
    expect((await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(body)).status).toBe(201);
    expect((await Invitation.findById(old._id))?.revokedAt).toBeTruthy(); expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(400);
    const resetToken = opaque(); await PasswordReset.create({ organizationId: organization._id, userId: owner._id, authVersion: owner.authVersion, tokenHash: hashOpaqueToken(resetToken), expiresAt: new Date(Date.now() + 60000) });
    expect((await request(app).post('/api/auth/reset-password').send({ token: resetToken, password: 'pass1234' })).status).toBe(400);
    expect((await request(app).post('/api/auth/reset-password').send({ token: resetToken, password: 'long-owner-passphrase' })).status).toBe(200);
  });
  it('uses session-bound fresh password verification for development sensitive actions', async () => {
    await User.updateOne({ _id: owner._id }, { $set: { mfaEnabled: true, mfaSecretEncrypted: 'preserved-existing-data' } });
    const first = await login(owner.email); expect(first.status).toBe(200); expect(first.body.mfaRequired).toBeUndefined();
    const second = await login(owner.email); expect(second.status).toBe(200);
    const sid = (jwt.decode(first.body.accessToken) as jwt.JwtPayload).sid;
    const sid2 = (jwt.decode(second.body.accessToken) as jwt.JwtPayload).sid;
    await Session.updateMany({ _id: { $in: [sid, sid2] } }, { $set: { passwordVerifiedAt: new Date(Date.now() - (env.MFA_CHALLENGE_TTL_SECONDS + 1) * 1000) } });
    const auth = bearer(first.body.accessToken); const endpoint = '/api/auth/customers/' + customer._id + '/block';
    expect((await request(app).post('/api/auth/customers/list').set(auth).send({})).status).toBe(200);
    const denied = await request(app).post(endpoint).set(auth).send({ reason: 'Account review' });
    expect(denied.status).toBe(403); expect(denied.body.code).toBe('PASSWORD_REAUTH_REQUIRED');
    expect((await request(app).post('/api/auth/verify-password').set(auth).send({ password: 'wrong password' })).status).toBe(403);
    expect((await request(app).post(endpoint).set(auth).send({ reason: 'Account review' })).status).toBe(403);
    expect((await request(app).post('/api/auth/verify-password').set(auth).send({ password })).status).toBe(204);
    expect((await request(app).post(endpoint).set(bearer(second.body.accessToken)).send({ reason: 'Account review' })).status).toBe(403);
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/block').set(auth).send({ reason: 'Account review' })).status).toBe(404);
    const customerLogin = await login(); expect((await request(app).post('/api/auth/verify-password').set(bearer(customerLogin.body.accessToken)).send({ password })).status).toBe(403);
    expect((await request(app).post(endpoint).set(auth).send({ reason: 'Account review' })).status).toBe(200);
    expect(await AuditLog.countDocuments({ event: 'password_verification.succeeded', actorId: owner._id })).toBe(1);
    expect(await AuditLog.countDocuments({ event: 'password_verification.failed', actorId: owner._id })).toBe(1);
    expect((await User.findById(owner._id).select('+mfaSecretEncrypted'))?.mfaSecretEncrypted).toBe('preserved-existing-data');
  });
  it('activates phone-only customers privately with a single-use tenant-scoped invitation', async () => {
    env.DELIVERY_MODE = 'file'; const auth = await ownerAuth(); const limited = await login(owner.email); const customerSession = await login();
    const one = await User.create({ organizationId: organization._id, name: 'Phone One', phone: '+923001234567', phoneKey: '+923001234567', role: 'CUSTOMER', status: 'INVITED', passwordHash: hash });
    const two = await User.create({ organizationId: organization._id, name: 'Phone Two', phone: '+923001234568', phoneKey: '+923001234568', role: 'CUSTOMER', status: 'INVITED', passwordHash: hash });
    const endpoint = '/api/auth/customers/' + one._id + '/invitation';
    await Session.updateOne({ _id: (jwt.decode(limited.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } });
    expect((await request(app).post(endpoint).set(bearer(limited.body.accessToken)).send({})).status).toBe(403);
    expect((await request(app).post(endpoint).set(bearer(customerSession.body.accessToken)).send({})).status).toBe(403);
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/invitation').set(bearer(auth.accessToken)).send({})).status).toBe(404);
    expect((await request(app).post(endpoint).set(bearer(auth.accessToken)).send({})).body.delivery).toBe('private_outbox');
    expect((await request(app).post('/api/auth/customers/' + two._id + '/invitation').set(bearer(auth.accessToken)).send({})).body.delivery).toBe('private_outbox');
    const dir = path.join(privateDirectory(), 'outbox'); const files = await readdir(dir);
    const entries = await Promise.all(files.map(async (file) => JSON.parse(await readFile(path.join(dir, file), 'utf8'))));
    const entry = entries.find((item) => item.phone === one.phone); expect(entry.email).toBeUndefined();
    const token = new URL(entry.link).searchParams.get('token');
    const activated = await request(app).post('/api/auth/activate').send({ token, password }); expect(activated.status).toBe(200);
    expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(400);
    expect(await User.countDocuments({ organizationId: organization._id, phone: one.phone })).toBe(1);
    expect((await User.findById(one._id))?.status).toBe('ACTIVE');
    expect((await request(app).post('/api/auth/login').send({ organizationSlug: organization.slug, phone: one.phone, password })).status).toBe(200);
    const history = await request(app).post('/api/auth/customers/' + one._id + '/history').set(bearer(auth.accessToken)).send({});
    expect(history.body.events.map((event: { action: string }) => event.action)).toEqual(expect.arrayContaining(['invitation.sent', 'customer.activated']));
  });
  it('rejects expired, replaced and blocked or archived phone invitations', async () => {
    env.DELIVERY_MODE = 'file'; const auth = await ownerAuth();
    const phoneUser = await User.create({ organizationId: organization._id, name: 'Phone Test', phone: '+923001234569', role: 'CUSTOMER', status: 'INVITED', passwordHash: hash });
    const endpoint = '/api/auth/customers/' + phoneUser._id; const send = () => request(app).post(endpoint + '/invitation').set(bearer(auth.accessToken)).send({});
    expect((await send()).status).toBe(200); const dir = path.join(privateDirectory(), 'outbox');
    const readEntries = async () => Promise.all((await readdir(dir)).map(async (file) => JSON.parse(await readFile(path.join(dir, file), 'utf8'))));
    const first = (await readEntries())[0]; const oldToken = new URL(first.link).searchParams.get('token');
    await Invitation.updateOne({ customerId: phoneUser._id }, { $set: { lastIssuedAt: new Date(Date.now() - 31000) } });
    expect((await send()).status).toBe(200); const second = (await readEntries()).find((entry) => entry.link !== first.link);
    const token = new URL(second.link).searchParams.get('token');
    expect((await request(app).post('/api/auth/activate').send({ token: oldToken, password })).status).toBe(400);
    await User.updateOne({ _id: phoneUser._id }, { $set: { status: 'BLOCKED' } }); expect((await send()).status).toBe(409);
    expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(400);
    await User.updateOne({ _id: phoneUser._id }, { $set: { status: 'ARCHIVED' } }); expect((await send()).status).toBe(409);
    expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(400);
    await User.updateOne({ _id: phoneUser._id }, { $set: { status: 'INVITED' } });
    await Invitation.updateOne({ customerId: phoneUser._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(400);
  });
  it('authenticates active customers by normalized Pakistan phone within their tenant', async () => {
    await User.updateOne({ _id: customer._id }, { $set: { phone: '0300 1234567', phoneKey: '03001234567' } });
    await User.updateOne({ _id: otherCustomer._id }, { $set: { phone: '+92 300 1234567', phoneKey: '+923001234567' } });
    const phoneLogin = (phone: string, slug = 'synthetic-net', pass = password) => request(app).post('/api/auth/login').send({ organizationSlug: slug, phone, password: pass });
    const local = await phoneLogin('03001234567'); expect(local.status).toBe(200); expect(local.body.user.id).toBe(String(customer._id));
    expect((await phoneLogin('+92 300 1234567')).body.user.id).toBe(String(customer._id));
    expect((await phoneLogin('923001234567', 'other-net')).body.user.id).toBe(String(otherCustomer._id));
    expect((await phoneLogin('03001234567', 'unknown-net')).status).toBe(401);
    expect((await phoneLogin('03001234567', 'synthetic-net', 'wrong password')).status).toBe(401);
    expect((await login(customer.email)).status).toBe(200);
    await User.updateOne({ _id: owner._id }, { $set: { phone: '03111234567' } });
    expect((await phoneLogin('03111234567')).status).toBe(401);
    expect((await login(owner.email)).status).toBe(200);
    expect((await request(app).post('/api/auth/login').send({ organizationSlug: 'synthetic-net', phone: '03001234567', email: customer.email, password })).status).toBe(400);
  });
  it('rejects inactive phone login and keeps email-free sessions valid', async () => {
    const phoneLogin = () => request(app).post('/api/auth/login').send({ organizationSlug: 'synthetic-net', phone: '+923001234567', password });
    await User.updateOne({ _id: customer._id }, { $set: { phone: '+923001234567' }, $unset: { email: 1 } });
    for (const status of ['INVITED', 'BLOCKED', 'ARCHIVED']) { await User.updateOne({ _id: customer._id }, { $set: { status } }); expect((await phoneLogin()).status).toBe(401); }
    await User.updateOne({ _id: customer._id }, { $set: { status: 'ACTIVE' } });
    const active = await phoneLogin(); expect(active.status).toBe(200); expect(active.body.user.email).toBeNull();
    expect((await request(app).get('/api/auth/me').set(bearer(active.body.accessToken))).status).toBe(200);
    await User.create({ organizationId: organization._id, email: 'ambiguous@example.test', name: 'Duplicate legacy', phone: '0300 1234567', role: 'CUSTOMER', status: 'ACTIVE', passwordHash: hash });
    expect((await phoneLogin()).status).toBe(401);
  });
  it('saves phone-only customers pending activation and enforces tenant phone uniqueness', async () => {
    const auth = await ownerAuth(); const limited = await login(owner.email);
    const body = { name: 'Phone Only', phone: '03001234567' };
    const create = (token: string, data: object) => request(app).post('/api/auth/customers').set(bearer(token)).send(data);
    await Session.updateOne({ _id: (jwt.decode(limited.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } });
    expect((await create(limited.body.accessToken, body)).status).toBe(403);
    const created = await create(auth.accessToken, body);
    expect(created.status).toBe(201); expect(created.body.delivery).toBe('not_applicable');
    const saved = await User.findById(created.body.customerId); expect(saved?.email).toBeUndefined(); expect(saved?.status).toBe('INVITED'); expect(saved?.city).toBeUndefined();
    expect(await Invitation.countDocuments({ customerId: saved?._id })).toBe(0);
    expect((await create(auth.accessToken, { ...body, name: 'Duplicate', phone: '+92 300 1234567' })).status).toBe(409);
    const other = await create(auth.accessToken, { ...body, name: 'Second Phone', phone: '03001234568' }); expect(other.status).toBe(201);
    const updated = await request(app).post('/api/auth/customers/' + saved?._id + '/update').set(bearer(auth.accessToken)).send({ ...body, city: 'Karachi' });
    expect(updated.status).toBe(200); expect((await User.findById(saved?._id))?.city).toBe('Karachi');
    const cleared = await request(app).post('/api/auth/customers/' + saved?._id + '/update').set(bearer(auth.accessToken)).send({ ...body, city: '' });
    expect(cleared.status).toBe(200); expect((await User.findById(saved?._id))?.city).toBe('');
    expect((await request(app).post('/api/auth/customers/' + saved?._id + '/update').set(bearer(auth.accessToken)).send({ ...body, phone: '03001234568' })).status).toBe(409);
    const attempts = await Promise.all([1, 2].map(() => create(auth.accessToken, { ...body, phone: '03001234569' })));
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
  });
  it('manages customer invitations with MFA, tenant isolation and single-use replacement', async () => {
    env.DELIVERY_MODE = 'file';
    const auth = await ownerAuth(); const limited = await login(owner.email); const customerSession = await login();
    const invited = await User.create({ organizationId: organization._id, email: 'invite-management@example.test', name: 'Invitation Test', role: 'CUSTOMER', status: 'INVITED', passwordHash: hash });
    const endpoint = '/api/auth/customers/' + invited._id + '/invitation';
    const send = (token: string) => request(app).post(endpoint).set(bearer(token)).send({});
    await Session.updateOne({ _id: (jwt.decode(limited.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } });
    expect((await send(limited.body.accessToken)).status).toBe(403);
    expect((await send(customerSession.body.accessToken)).status).toBe(403);
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/invitation').set(bearer(auth.accessToken)).send({})).status).toBe(404);
    expect((await send(auth.accessToken)).body.delivery).toBe('private_outbox');
    const directory = path.join(privateDirectory(), 'outbox');
    const entries = async () => Promise.all((await readdir(directory)).map(async (name) => JSON.parse(await readFile(path.join(directory, name), 'utf8'))));
    const first = (await entries())[0]; const firstToken = new URL(first.link).searchParams.get('token');
    expect((await send(auth.accessToken)).status).toBe(429);
    await Invitation.updateOne({ customerId: invited._id }, { $set: { lastIssuedAt: new Date(Date.now() - 31000) } });
    expect((await send(auth.accessToken)).body.delivery).toBe('private_outbox');
    const all = await entries(); const replacement = all.find((entry) => entry.link !== first.link); const replacementToken = new URL(replacement.link).searchParams.get('token');
    const list = await request(app).post('/api/auth/customers/list').set(bearer(auth.accessToken)).send({ status: 'INVITED' });
    expect(list.body.customers[0].invitation.delivery).toBe('private_outbox');
    expect((await request(app).post('/api/auth/activate').send({ token: firstToken, password })).status).toBe(400);
    expect((await request(app).post('/api/auth/activate').send({ token: replacementToken, password })).status).toBe(200);
    expect((await request(app).post('/api/auth/activate').send({ token: replacementToken, password })).status).toBe(400);
    expect(await User.countDocuments({ organizationId: organization._id, email: invited.email })).toBe(1);
    const history = await request(app).post('/api/auth/customers/' + invited._id + '/history').set(bearer(auth.accessToken)).send({});
    expect(history.body.events.map((event: { action: string }) => event.action)).toEqual(expect.arrayContaining(['invitation.sent', 'invitation.resent']));
    expect((await send(auth.accessToken)).status).toBe(409);
  });
  it('rejects invitations for blocked and archived customers and revokes failed delivery', async () => {
    const auth = await ownerAuth();
    const invited = await User.create({ organizationId: organization._id, email: 'blocked-invite@example.test', name: 'Blocked Invite', role: 'CUSTOMER', status: 'INVITED', passwordHash: hash });
    const endpoint = '/api/auth/customers/' + invited._id;
    const send = () => request(app).post(endpoint + '/invitation').set(bearer(auth.accessToken)).send({});
    env.DELIVERY_MODE = 'disabled'; expect((await send()).body.delivery).toBe('unavailable');
    expect((await Invitation.findOne({ customerId: invited._id }))?.revokedAt).toBeTruthy();
    expect((await request(app).post(endpoint + '/block').set(bearer(auth.accessToken)).send({ reason: 'Account review' })).status).toBe(200);
    expect((await send()).status).toBe(409);
    expect((await request(app).post(endpoint + '/archive').set(bearer(auth.accessToken)).send({ reason: 'Account closure' })).status).toBe(200);
    expect((await send()).status).toBe(409);
  });
  it('registers one tenant-scoped customer and activates the same account after MFA', async () => {
    env.DELIVERY_MODE = 'file';
    const payload = { name: 'New Customer', email: 'new-customer@example.test', phone: '+92 300 1234567' };
    const unverified = await login(owner.email);
    await Session.updateOne({ _id: (jwt.decode(unverified.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } });
    expect((await request(app).post('/api/auth/customers').set(bearer(unverified.body.accessToken)).send(payload)).status).toBe(403);
    const customerLogin = await login();
    expect((await request(app).post('/api/auth/customers').set(bearer(customerLogin.body.accessToken)).send(payload)).status).toBe(403);
    expect((await request(app).post('/api/auth/customers').send(payload)).status).toBe(401);
    const auth = await ownerAuth();
    expect((await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send({ ...payload, phone: 'invalid' })).status).toBe(400);
    const responses = await Promise.all([1, 2].map(() => request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(payload)));
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    const result = responses.find((response) => response.status === 201)!;
    expect(result.body.delivery).toBe('private_outbox');
    const created = await User.findById(result.body.customerId);
    expect(created?.status).toBe('INVITED'); expect(created?.phone).toBe('+923001234567');
    expect(created?.city).toBeUndefined();
    expect(String(created?.organizationId)).toBe(String(organization._id));
    expect(await User.countDocuments({ organizationId: organization._id, email: payload.email })).toBe(1);
    const names = await readdir(path.join(privateDirectory(), 'outbox'));
    const entries = await Promise.all(names.map(async (name) => JSON.parse(await readFile(path.join(privateDirectory(), 'outbox', name), 'utf8'))));
    const delivered = entries.find((entry) => entry.email === payload.email);
    const token = new URL(delivered.link).searchParams.get('token');
    expect(token).toBeTruthy();
    expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(200);
    expect((await User.findById(created!._id))?.status).toBe('ACTIVE');
    expect(await User.countDocuments({ organizationId: organization._id, email: payload.email })).toBe(1);
    const otherOwner = await User.create({ organizationId: otherOrg._id, email: 'other-owner@example.test', name: 'Other Owner', role: 'OWNER', status: 'ACTIVE', passwordHash: hash });
    const otherAuth = await buildSessionResponse(otherOwner._id, otherOrg._id, true, otherOwner.authVersion, true);
    expect((await request(app).post('/api/auth/customers').set(bearer(otherAuth.accessToken)).send(payload)).status).toBe(201);
    expect(await User.countDocuments({ organizationId: otherOrg._id, email: payload.email })).toBe(1);
  });
  it('keeps the customer when invitation delivery is unavailable', async () => {
    env.DELIVERY_MODE = 'disabled';
    const auth = await ownerAuth();
    const response = await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send({ name: 'Saved Customer', email: 'saved@example.test', phone: '03001234567' });
    expect(response.status).toBe(201); expect(response.body.delivery).toBe('unavailable');
    expect((await User.findById(response.body.customerId))?.status).toBe('INVITED');
    expect((await Invitation.findOne({ organizationId: organization._id, email: 'saved@example.test' }))?.revokedAt).toBeTruthy();
  });
  it('lists only the owner tenant customers with fresh MFA and stable pagination', async () => {
    const ownerSession = await ownerAuth();
    const limited = await login(owner.email);
    const customerSession = await login();
    expect((await request(app).post('/api/auth/customers/list').send({})).status).toBe(401);
    expect((await request(app).post('/api/auth/customers/list').set(bearer(limited.body.accessToken)).send({})).status).toBe(200);
    expect((await request(app).post('/api/auth/customers/list').set(bearer(customerSession.body.accessToken)).send({})).status).toBe(403);
    expect((await request(app).post('/api/auth/customers/list').set(bearer(ownerSession.accessToken)).send({ cursor: 'invalid' })).status).toBe(400);
    expect((await request(app).post('/api/auth/customers/list').set(bearer(ownerSession.accessToken)).send({ organizationId: String(otherOrg._id) })).status).toBe(400);
    await User.insertMany(Array.from({ length: 22 }, (_, i) => ({ organizationId: organization._id, email: 'list-' + i + '@example.test', name: 'Customer ' + i, phone: '03001234567', role: 'CUSTOMER', status: 'INVITED', passwordHash: hash })));
    const first = await request(app).post('/api/auth/customers/list').set(bearer(ownerSession.accessToken)).send({});
    expect(first.status).toBe(200); expect(first.body.total).toBe(23); expect(first.body.customers).toHaveLength(20);
    expect(first.body.customers[0]).toHaveProperty('phone');
    expect(Object.keys(first.body.customers[0]).sort()).toEqual(['email', 'id', 'invitation', 'name', 'phone', 'status']);
    const second = await request(app).post('/api/auth/customers/list').set(bearer(ownerSession.accessToken)).send({ cursor: first.body.nextCursor });
    expect(second.status).toBe(200); expect(second.body.customers).toHaveLength(3); expect(second.body.nextCursor).toBeNull();
    const ids = [...first.body.customers, ...second.body.customers].map((item) => item.id);
    expect(new Set(ids).size).toBe(23); expect(ids).not.toContain(String(otherCustomer._id)); expect(ids).not.toContain(String(owner._id));
    await Session.updateOne({ _id: (jwt.decode(ownerSession.accessToken) as jwt.JwtPayload).sid }, { mfaVerifiedAt: new Date(Date.now() - (env.MFA_CHALLENGE_TTL_SECONDS + 1) * 1000) });
    expect((await request(app).post('/api/auth/customers/list').set(bearer(ownerSession.accessToken)).send({})).status).toBe(200);
  });
  it('searches and filters customers safely with stable sorted pagination', async () => {
    const auth = await ownerAuth();
    await User.insertMany(Array.from({ length: 24 }, (_, i) => ({ organizationId: organization._id, email: 'search-' + i + '@example.test', name: i < 22 ? 'Alpha Customer' : 'Zulu Customer', phone: i === 0 ? '+92 333 7654321' : '03001234567', role: 'CUSTOMER', status: i % 2 ? 'ACTIVE' : 'INVITED', passwordHash: hash })));
    const list = (body: object) => request(app).post('/api/auth/customers/list').set(bearer(auth.accessToken)).send(body);
    expect((await list({ search: 'alpha' })).body.total).toBe(22);
    expect((await list({ search: '7654321' })).body.total).toBe(1);
    expect((await list({ search: 'search-3@example.test' })).body.total).toBe(1);
    expect((await list({ search: String(customer._id).slice(-8) })).body.customers[0].id).toBe(String(customer._id));
    expect((await list({ search: '.*' })).body.total).toBe(0);
    expect((await list({ search: { $ne: null } })).status).toBe(400);
    expect((await list({ search: 'x'.repeat(81) })).status).toBe(400);
    expect((await list({ status: 'ACTIVE' })).body.total).toBe(13);
    expect((await list({ status: 'DISABLED' })).body.total).toBe(0);
    expect((await list({ sort: 'unknown' })).status).toBe(400);
    expect((await list({ cursor: String(otherCustomer._id) })).status).toBe(400);
    for (const sort of ['alphabetical', 'newest', 'oldest']) {
      const first = await list({ sort });
      const second = await list({ sort, cursor: first.body.nextCursor });
      expect(first.status).toBe(200); expect(second.status).toBe(200);
      const all = [...first.body.customers, ...second.body.customers];
      expect(all).toHaveLength(25); expect(new Set(all.map((c) => c.id)).size).toBe(25);
      expect(all.some((c) => c.id === String(otherCustomer._id))).toBe(false);
      if (sort === 'alphabetical') expect(all.map((c) => c.name)).toEqual([...all.map((c) => c.name)].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'accent' })));
    }
  });
  it('edits customers with MFA and verifies email changes once', async () => {
    env.DELIVERY_MODE = 'file';
    const auth = await ownerAuth(); const limited = await login(owner.email); const customerSession = await login();
    const body = { name: 'Updated Customer', phone: '03001234567', email: 'changed@example.test' };
    const legacyAddress = { city: 'Lahore', installationAddress: '12 Old Test Street', area: 'Sector A', streetNumber: '12', houseNumber: 'A', landmark: 'Test Square' };
    await User.collection.updateOne({ _id: customer._id }, { $set: legacyAddress });
    const endpoint = '/api/auth/customers/' + customer._id + '/update';
    expect((await request(app).post(endpoint).send(body)).status).toBe(401);
    await Session.updateOne({ _id: (jwt.decode(limited.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } });
    expect((await request(app).post(endpoint).set(bearer(limited.body.accessToken)).send(body)).status).toBe(403);
    expect((await request(app).post(endpoint).set(bearer(customerSession.body.accessToken)).send(body)).status).toBe(403);
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/update').set(bearer(auth.accessToken)).send(body)).status).toBe(404);
    expect((await request(app).post(endpoint).set(bearer(auth.accessToken)).send({ ...body, email: owner.email })).status).toBe(409);
    expect((await request(app).post(endpoint).set(bearer(auth.accessToken)).send({ ...body, role: 'OWNER' })).status).toBe(400);
    const updated = await request(app).post(endpoint).set(bearer(auth.accessToken)).send(body);
    expect(updated.status).toBe(200); expect(updated.body.emailChange).toBe('pending');
    const before = await User.findById(customer._id); expect(before?.email).toBe(customer.email); expect(before?.name).toBe(body.name);
    expect(await User.collection.findOne({ _id: customer._id })).toMatchObject(legacyAddress);
    for (const suffix of ['', '/profile']) {
      const detail = await request(app).get('/api/auth/customers/' + customer._id + suffix).set(bearer(auth.accessToken));
      expect(detail.body.city).toBe(legacyAddress.city);
      for (const key of Object.keys(legacyAddress).filter(key => key !== 'city')) {
        expect(detail.body).not.toHaveProperty(key);
      }
    }
    expect(await AuditLog.countDocuments({ event: 'customer.updated', targetId: String(customer._id) })).toBe(1);
    const files = await readdir(path.join(privateDirectory(), 'outbox'));
    const entry = JSON.parse(await readFile(path.join(privateDirectory(), 'outbox', files[0]), 'utf8'));
    const token = new URL(entry.link).searchParams.get('token');
    expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(200);
    expect((await User.findById(customer._id))?.email).toBe(body.email);
    expect((await request(app).post('/api/auth/verify-email').send({ token })).status).toBe(400);
    expect((await request(app).get('/api/auth/me').set(bearer(customerSession.body.accessToken))).status).toBe(401);
    expect(await AuditLog.countDocuments({ event: 'customer.email_verified', targetId: String(customer._id) })).toBe(1);
  });
  it('reissues activation to the verified email for an invited customer', async () => {
    env.DELIVERY_MODE = 'file'; const auth = await ownerAuth();
    const customerBody = { name: 'Invited Customer', phone: '03001234567', email: 'old@example.test' };
    const created = await request(app).post('/api/auth/customers').set(bearer(auth.accessToken)).send(customerBody);
    expect(created.status).toBe(201);
    const edited = await request(app).post('/api/auth/customers/' + created.body.customerId + '/update').set(bearer(auth.accessToken)).send({ ...customerBody, email: 'new@example.test' });
    expect(edited.status).toBe(200);
    const directory = path.join(privateDirectory(), 'outbox');
    let entries = await Promise.all((await readdir(directory)).map(async (name) => JSON.parse(await readFile(path.join(directory, name), 'utf8'))));
    const oldToken = new URL(entries.find((item) => item.kind === 'invitation').link).searchParams.get('token');
    const token = new URL(entries.find((item) => item.kind === 'verify-email').link).searchParams.get('token');
    expect((await request(app).post('/api/auth/verify-email').send({ token })).body.invitationDelivery).toBe('private_outbox');
    expect((await request(app).post('/api/auth/activate').send({ token: oldToken, password })).status).toBe(400);
    entries = await Promise.all((await readdir(directory)).map(async (name) => JSON.parse(await readFile(path.join(directory, name), 'utf8'))));
    const newToken = new URL(entries.find((item) => item.kind === 'invitation' && item.email === 'new@example.test').link).searchParams.get('token');
    expect((await request(app).post('/api/auth/activate').send({ token: newToken, password })).status).toBe(200);
    expect((await User.findById(created.body.customerId))?.email).toBe('new@example.test');
  });
  it('archives and restores atomically with session revocation and tenant-scoped audit history', async () => {
    const auth = await ownerAuth(); const limited = await login(owner.email); const customerSession = await login();
    const url = '/api/auth/customers/' + customer._id + '/archive';
    expect((await request(app).post(url).send({ reason: 'Account closed' })).status).toBe(401);
    await Session.updateOne({ _id: (jwt.decode(limited.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } });
    expect((await request(app).post(url).set(bearer(limited.body.accessToken)).send({ reason: 'Account closed' })).status).toBe(403);
    expect((await request(app).post(url).set(bearer(customerSession.body.accessToken)).send({ reason: 'Account closed' })).status).toBe(403);
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/archive').set(bearer(auth.accessToken)).send({ reason: 'Account closed' })).status).toBe(404);
    expect((await request(app).post(url).set(bearer(auth.accessToken)).send({ reason: '' })).status).toBe(400);
    const pending = await reset();
    const attempts = await Promise.all([1, 2].map(() => request(app).post(url).set(bearer(auth.accessToken)).send({ reason: 'Account closed' })));
    expect(attempts.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await User.findById(customer._id))?.status).toBe('ARCHIVED');
    expect((await request(app).get('/api/auth/me').set(bearer(customerSession.body.accessToken))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: customerSession.body.refreshToken })).status).toBe(401);
    expect((await login()).status).toBe(401);
    expect((await request(app).post('/api/auth/reset-password').send({ token: pending.token, password })).status).toBe(400);
    const list = await request(app).post('/api/auth/customers/list').set(bearer(auth.accessToken)).send({}); expect(list.body.total).toBe(0);
    const archived = await request(app).post('/api/auth/customers/archived/list').set(bearer(auth.accessToken)).send({ search: customer.email });
    expect(archived.status).toBe(200); expect(archived.body.total).toBe(1); expect(archived.body.customers[0].reason).toBe('Account closed');
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/history').set(bearer(auth.accessToken)).send({})).status).toBe(404);
    const restoreUrl = '/api/auth/customers/' + customer._id + '/restore';
    const restores = await Promise.all([1, 2].map(() => request(app).post(restoreUrl).set(bearer(auth.accessToken)).send({ reason: 'Customer returned' })));
    expect(restores.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await User.findById(customer._id))?.status).toBe('ACTIVE');
    expect((await request(app).get('/api/auth/me').set(bearer(customerSession.body.accessToken))).status).toBe(401);
    expect((await request(app).post('/api/auth/customers/list').set(bearer(auth.accessToken)).send({})).body.total).toBe(1);
    const history = await request(app).post('/api/auth/customers/' + customer._id + '/history').set(bearer(auth.accessToken)).send({});
    expect(history.status).toBe(200); expect(history.body.events).toHaveLength(2);
    expect(new Set(history.body.events.map((e: { id: string }) => e.id)).size).toBe(2);
    expect(history.body.events.every((e: { actorName: string; actorId: string; correlationId: string; timestamp: string }) => e.actorName === owner.name && e.actorId === String(owner._id) && e.correlationId && e.timestamp)).toBe(true);
    expect(history.body.events.map((e: { reason: string }) => e.reason).sort()).toEqual(['Account closed', 'Customer returned']);
    expect((await request(app).post('/api/auth/customers/' + customer._id + '/history').set(bearer(limited.body.accessToken)).send({})).status).toBe(200);
  });
  it('restores invited customers without restoring revoked invitation tokens', async () => {
    const auth = await ownerAuth(); const token = opaque();
    const invited = await User.create({ organizationId: organization._id, email: 'archived-invite@example.test', name: 'Invited Person', role: 'CUSTOMER', status: 'INVITED', passwordHash: hash });
    await Invitation.create({ organizationId: organization._id, customerId: invited._id, invitedBy: owner._id, email: invited.email, name: invited.name, tokenHash: hashOpaqueToken(token), expiresAt: new Date(Date.now() + 60000) });
    expect((await request(app).post('/api/auth/customers/' + invited._id + '/archive').set(bearer(auth.accessToken)).send({ reason: 'Test archive' })).status).toBe(200);
    expect((await request(app).post('/api/auth/customers/' + invited._id + '/restore').set(bearer(auth.accessToken)).send({ reason: 'Test restore' })).status).toBe(200);
    expect((await User.findById(invited._id))?.status).toBe('INVITED');
    expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(400);
  });
  it('blocks and unblocks customers with fresh MFA, session revocation and audit history', async () => {
    const auth = await ownerAuth(); const unverified = await login(owner.email); const customerSession = await login();
    const endpoint = '/api/auth/customers/' + customer._id + '/block';
    await Session.updateOne({ _id: (jwt.decode(unverified.body.accessToken) as jwt.JwtPayload).sid }, { $set: { passwordVerifiedAt: null } });
    expect((await request(app).post(endpoint).send({ reason: 'Account review' })).status).toBe(401);
    expect((await request(app).post(endpoint).set(bearer(unverified.body.accessToken)).send({ reason: 'Account review' })).status).toBe(403);
    expect((await request(app).post(endpoint).set(bearer(customerSession.body.accessToken)).send({ reason: 'Account review' })).status).toBe(403);
    expect((await request(app).post('/api/auth/customers/' + otherCustomer._id + '/block').set(bearer(auth.accessToken)).send({ reason: 'Account review' })).status).toBe(404);
    expect((await request(app).post(endpoint).set(bearer(auth.accessToken)).send({ reason: '' })).status).toBe(400);
    const resetData = await reset();
    const attempts = await Promise.all([1, 2].map(() => request(app).post(endpoint).set(bearer(auth.accessToken)).send({ reason: 'Account review' })));
    expect(attempts.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await User.findById(customer._id))?.status).toBe('BLOCKED');
    expect((await login()).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(bearer(customerSession.body.accessToken))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: customerSession.body.refreshToken })).status).toBe(401);
    expect((await request(app).post('/api/auth/reset-password').send({ token: resetData.token, password })).status).toBe(400);
    const blocked = await request(app).post('/api/auth/customers/list').set(bearer(auth.accessToken)).send({ status: 'BLOCKED' });
    expect(blocked.status).toBe(200); expect(blocked.body.total).toBe(1); expect(blocked.body.customers[0].id).toBe(String(customer._id));
    const unblock = '/api/auth/customers/' + customer._id + '/unblock';
    const attempts2 = await Promise.all([1, 2].map(() => request(app).post(unblock).set(bearer(auth.accessToken)).send({ reason: 'Review complete' })));
    expect(attempts2.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await User.findById(customer._id))?.status).toBe('ACTIVE');
    expect((await request(app).get('/api/auth/me').set(bearer(customerSession.body.accessToken))).status).toBe(401);
    expect((await login()).status).toBe(200);
    const history = await request(app).post('/api/auth/customers/' + customer._id + '/history').set(bearer(auth.accessToken)).send({});
    expect(history.body.events).toHaveLength(2);
    expect(history.body.events.map((e: { action: string }) => e.action).sort()).toEqual(['customer.blocked', 'customer.unblocked']);
    expect(history.body.events.every((e: { actorName: string; reason: string; timestamp: string }) => e.actorName === owner.name && e.reason && e.timestamp)).toBe(true);
  });
  it('keeps invited customers blocked through archive restore and requires activation after unblock', async () => {
    const auth = await ownerAuth(); const token = opaque();
    const invited = await User.create({ organizationId: organization._id, email: 'blocked-invite@example.test', name: 'Invited Person', role: 'CUSTOMER', status: 'INVITED', passwordHash: hash });
    await Invitation.create({ organizationId: organization._id, customerId: invited._id, invitedBy: owner._id, email: invited.email, name: invited.name, tokenHash: hashOpaqueToken(token), expiresAt: new Date(Date.now() + 60000) });
    const root = '/api/auth/customers/' + invited._id;
    expect((await request(app).post(root + '/block').set(bearer(auth.accessToken)).send({ reason: 'Account review' })).status).toBe(200);
    expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(400);
    expect((await request(app).post(root + '/archive').set(bearer(auth.accessToken)).send({ reason: 'Archive review' })).status).toBe(200);
    expect((await request(app).post(root + '/unblock').set(bearer(auth.accessToken)).send({ reason: 'Review complete' })).status).toBe(409);
    expect((await request(app).post(root + '/restore').set(bearer(auth.accessToken)).send({ reason: 'Restore review' })).status).toBe(200);
    expect((await User.findById(invited._id))?.status).toBe('BLOCKED');
    expect((await request(app).post(root + '/unblock').set(bearer(auth.accessToken)).send({ reason: 'Review complete' })).status).toBe(200);
    expect((await User.findById(invited._id))?.status).toBe('INVITED');
    expect((await request(app).post('/api/auth/activate').send({ token, password })).status).toBe(400);
    expect((await login(invited.email)).status).toBe(401);
  });
  it('creates exactly one zero-second Session expiry TTL index', async () => {
    const indexes = await Session.collection.indexes();
    const expiry = indexes.filter((index) => index.key.expiresAt === 1);
    expect(expiry).toHaveLength(1); expect(expiry[0].expireAfterSeconds).toBe(0);
    for (const model of [RefreshToken, Invitation, PasswordReset, MfaChallenge]) {
      const ttl = (await model.collection.indexes()).filter((index) => index.key.expiresAt === 1);
      expect(ttl).toHaveLength(1); expect(ttl[0].expireAfterSeconds).toBe(0);
    }
  });
  it('provisions an organization and owner atomically with an audit event', async () => {
    const result = await provisionOwner({ organizationName: 'Provisioned Synthetic', organizationSlug: 'provisioned-net', email: 'initial@example.test', name: 'Initial Owner', password });
    const user = await User.findById(result.userId).select('+passwordHash');
    expect(user!.role).toBe('OWNER'); expect(String(user!.organizationId)).toBe(result.organizationId);
    expect(await verifyPassword(user!.passwordHash, password)).toBe(true);
    expect(await AuditLog.countDocuments({ event: 'owner.provisioned' })).toBe(1);
    await expect(provisionOwner({ organizationName: 'Duplicate', organizationSlug: 'provisioned-net', email: 'other@example.test', name: 'Other Owner', password })).rejects.toMatchObject({ status: 409 });
    expect(await Organization.countDocuments({ slug: 'provisioned-net' })).toBe(1);
    await expect(provisionOwner({ organizationName: 'No privileges', organizationSlug: 'bad-net', email: 'bad@example.test', name: 'Bad Owner', password, role: 'OWNER' })).rejects.toThrow();
  });
  it('authenticates customers with tenant-aware identity and hashes stored refresh tokens', async () => {
    const first = await login(); const second = await login(customer.email, 'other-net');
    expect(first.status).toBe(200); expect(second.status).toBe(200);
    expect(first.body.user.id).toBe(String(customer._id)); expect(second.body.user.id).toBe(String(otherCustomer._id));
    expect(first.body.user.organization.slug).toBe('synthetic-net');
    expect(first.body.user.passwordHash).toBeUndefined();
    expect(await RefreshToken.exists({ tokenHash: hashRefreshToken(first.body.refreshToken) })).toBeTruthy();
    const me = await request(app).get('/api/auth/me').set(bearer(first.body.accessToken));
    expect(me.status).toBe(200); expect(me.body.id).toBe(String(customer._id));
  });
  it('returns matching generic failures for unknown identity and wrong passwords', async () => {
    const wrong = await login(customer.email, 'synthetic-net', 'wrong long passphrase');
    const unknown = await login('nobody@example.test'); const tenant = await login(customer.email, 'unknown-net');
    expect([wrong.status, unknown.status, tenant.status]).toEqual([401, 401, 401]);
    expect(wrong.body).toEqual(unknown.body); expect(unknown.body).toEqual(tenant.body);
  });
  it('rejects disabled accounts and suspended organizations for login and existing sessions', async () => {
    const initial = await login();
    await User.updateOne({ _id: customer._id }, { status: 'DISABLED' });
    expect((await login()).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(bearer(initial.body.accessToken))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: initial.body.refreshToken })).status).toBe(401);
    await User.updateOne({ _id: customer._id }, { status: 'ACTIVE' });
    await Organization.updateOne({ _id: organization._id }, { status: 'SUSPENDED' });
    expect((await login()).status).toBe(401);
  });
  it('allows at most one concurrent refresh and revokes its family after replay', async () => {
    const initial = await login();
    const responses = await Promise.all([1, 2].map(() => request(app).post('/api/auth/refresh').send({ refreshToken: initial.body.refreshToken })));
    expect(responses.map((res) => res.status).sort()).toEqual([200, 401]);
    const success = responses.find((res) => res.status === 200)!;
    const family = await Session.findOne({ userId: customer._id });
    expect(family!.rotationCounter).toBe(1); expect(family!.revokedAt).toBeTruthy(); expect(family!.replayDetectedAt).toBeTruthy();
    expect(await RefreshToken.countDocuments({ sessionId: family!._id })).toBe(2);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: success.body.refreshToken })).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(bearer(success.body.accessToken))).status).toBe(401);
  });
  it('rotates tokens normally and invalidates descendants when an old token is reused', async () => {
    const initial = await login();
    const next = await request(app).post('/api/auth/refresh').send({ refreshToken: initial.body.refreshToken });
    expect(next.status).toBe(200); expect(next.body.refreshToken).not.toBe(initial.body.refreshToken);
    expect((await request(app).get('/api/auth/me').set(bearer(next.body.accessToken))).status).toBe(200);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: initial.body.refreshToken })).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(bearer(next.body.accessToken))).status).toBe(401);
  });
  it('rejects expired sessions independently of delayed TTL cleanup', async () => {
    const initial = await login();
    await Session.updateMany({ userId: customer._id }, { expiresAt: new Date(Date.now() - 1000) });
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: initial.body.refreshToken })).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(bearer(initial.body.accessToken))).status).toBe(401);
  });
  it('logout invalidates access and refresh; logout-all invalidates every session', async () => {
    const first = await login(); const second = await login();
    expect((await request(app).post('/api/auth/logout').send({ refreshToken: first.body.refreshToken })).status).toBe(204);
    expect((await request(app).get('/api/auth/me').set(bearer(first.body.accessToken))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: first.body.refreshToken })).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(bearer(second.body.accessToken))).status).toBe(200);
    expect((await request(app).post('/api/auth/logout-all').set(bearer(second.body.accessToken)).send({})).status).toBe(204);
    expect((await request(app).get('/api/auth/me').set(bearer(second.body.accessToken))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: second.body.refreshToken })).status).toBe(401);
  });
  it('rejects wrong JWT algorithms, audience, issuer, missing claims and expired tokens', async () => {
    const initial = await login(); const claims = jwt.decode(initial.body.accessToken) as jwt.JwtPayload;
    delete claims.iat; delete claims.exp; delete claims.iss; delete claims.aud;
    for (const options of [{ algorithm: 'HS384' as const }, { audience: 'wrong' }, { issuer: 'wrong' }, { expiresIn: -1 }]) {
      const token = jwt.sign(claims, env.JWT_ACCESS_SECRET, { algorithm: 'HS256', audience: 'wifi-app-mobile', issuer: 'wifi-app', expiresIn: 900, ...options });
      expect((await request(app).get('/api/auth/me').set(bearer(token))).status).toBe(401);
    }
    delete claims.sid;
    const token = jwt.sign(claims, env.JWT_ACCESS_SECRET, { audience: 'wifi-app-mobile', issuer: 'wifi-app', expiresIn: 900 });
    expect((await request(app).get('/api/auth/me').set(bearer(token))).status).toBe(401);
  });
  it('enforces role and tenant isolation without revealing another tenant resource', async () => {
    const customerLogin = await login(); const ownerLogin = await ownerAuth();
    expect((await request(app).get('/api/auth/customers/' + customer._id).set(bearer(ownerLogin.accessToken))).status).toBe(200);
    expect((await request(app).get('/api/auth/customers/' + otherCustomer._id).set(bearer(ownerLogin.accessToken))).status).toBe(404);
    expect((await request(app).get('/api/auth/customers/' + otherCustomer._id).set(bearer(customerLogin.body.accessToken))).status).toBe(403);
    expect((await request(app).post('/api/auth/invitations').set(bearer(customerLogin.body.accessToken)).send({ email: 'new@example.test', name: 'New Customer' })).status).toBe(403);
    expect((await request(app).get('/api/auth/me')).status).toBe(401);
  });
  it('rejects injected identities, extra privilege fields and unexpected query parameters', async () => {
    expect((await request(app).post('/api/auth/login?role=OWNER').send({ organizationSlug: 'synthetic-net', email: customer.email, password })).status).toBe(400);
    expect((await request(app).post('/api/auth/login').send({ organizationSlug: 'synthetic-net', email: { $ne: null }, password })).status).toBe(400);
    expect((await request(app).post('/api/auth/login').send({ organizationSlug: 'synthetic-net', email: customer.email, password, role: 'OWNER' })).status).toBe(400);
    const session = await login();
    expect((await request(app).get('/api/auth/me?organizationId=other').set(bearer(session.body.accessToken))).status).toBe(400);
    const token = await invitation();
    expect((await request(app).post('/api/auth/activate').send({ token: token.token, password, role: 'OWNER' })).status).toBe(400);
  });
  it('consumes invitations atomically exactly once and assigns only CUSTOMER', async () => {
    const data = await invitation();
    const results = await Promise.all([1, 2].map(() => request(app).post('/api/auth/activate').send({ token: data.token, password })));
    expect(results.map((result) => result.status).sort()).toEqual([200, 400]);
    const activated = await User.findOne({ organizationId: organization._id, email: 'invited@example.test' });
    expect(activated!.role).toBe('CUSTOMER');
    expect(await User.countDocuments({ email: 'invited@example.test' })).toBe(1);
  });
  it('rejects expired, revoked and suspended-tenant invitations', async () => {
    const data = await invitation(undefined, new Date(Date.now() - 1000));
    expect((await request(app).post('/api/auth/activate').send({ token: data.token, password })).status).toBe(400);
    await Invitation.updateOne({ _id: data.record._id }, { expiresAt: new Date(Date.now() + 60000), revokedAt: new Date() });
    expect((await request(app).post('/api/auth/activate').send({ token: data.token, password })).status).toBe(400);
    await Invitation.updateOne({ _id: data.record._id }, { revokedAt: null });
    await Organization.updateOne({ _id: organization._id }, { status: 'SUSPENDED' });
    expect((await request(app).post('/api/auth/activate').send({ token: data.token, password })).status).toBe(400);
  });
  it('delivers development invitations privately and enforces tenant-scoped revocation', async () => {
    env.DELIVERY_MODE = 'file';
    const auth = await ownerAuth();
    const issued = await request(app).post('/api/auth/invitations').set(bearer(auth.accessToken)).send({ email: 'delivery@example.test', name: 'Synthetic Delivery' });
    expect(issued.status).toBe(201); expect(issued.body.token).toBeUndefined();
    expect(privateDirectory()).toBe(testPrivateDirectory);
    const directory = path.join(privateDirectory(), 'outbox');
    const names = await readdir(directory);
    expect(names).toHaveLength(1);
    for (const name of names) {
      const file = path.join(directory, name); const content = JSON.parse(await readFile(file, 'utf8'));
      expect(content.email).toBe('delivery@example.test');
      expect(content.developmentOnly).toBe(true); expect(content.link).toContain('wifi-app://activate?token=');
    }
    await Invitation.updateOne({ _id: issued.body.invitation.id }, { organizationId: otherOrg._id });
    expect((await request(app).delete('/api/auth/invitations/' + issued.body.invitation.id).set(bearer(auth.accessToken))).status).toBe(404);
    await Invitation.updateOne({ _id: issued.body.invitation.id }, { organizationId: organization._id });
    expect((await request(app).delete('/api/auth/invitations/' + issued.body.invitation.id).set(bearer(auth.accessToken))).status).toBe(204);
  });
  it('returns generic forgot-password responses and rate limits by account', async () => {
    const known = await request(app).post('/api/auth/forgot-password').send({ organizationSlug: 'synthetic-net', email: customer.email });
    const missing = await request(app).post('/api/auth/forgot-password').send({ organizationSlug: 'synthetic-net', email: 'unknown@example.test' });
    expect(known.status).toBe(202); expect(known.body).toEqual(missing.body);
    for (let i = 0; i < 4; i++) await request(app).post('/api/auth/forgot-password').send({ organizationSlug: 'synthetic-net', email: customer.email });
    expect((await request(app).post('/api/auth/forgot-password').send({ organizationSlug: 'synthetic-net', email: customer.email })).status).toBe(429);
  });
  it('resets once atomically, revokes sessions and invalidates other reset links', async () => {
    const initial = await login(); const data = await reset(); const additional = await reset();
    const results = await Promise.all([1, 2].map(() => request(app).post('/api/auth/reset-password').send({ token: data.token, password: 'Changed synthetic passphrase!' })));
    expect(results.map((result) => result.status).sort()).toEqual([200, 400]);
    expect((await request(app).get('/api/auth/me').set(bearer(initial.body.accessToken))).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: initial.body.refreshToken })).status).toBe(401);
    expect((await request(app).post('/api/auth/reset-password').send({ token: additional.token, password })).status).toBe(400);
    expect((await login()).status).toBe(401);
    expect((await login(customer.email, 'synthetic-net', 'Changed synthetic passphrase!')).status).toBe(200);
  });
  it('rejects expired reset tokens and short passwords', async () => {
    const expired = await reset(undefined, new Date(Date.now() - 1000));
    expect((await request(app).post('/api/auth/reset-password').send({ token: expired.token, password })).status).toBe(400);
    const valid = await reset();
    expect((await request(app).post('/api/auth/reset-password').send({ token: valid.token, password: 'short' })).status).toBe(400);
  });
  it('requires fresh password verification for sensitive APIs while retaining optional MFA', async () => {
    const direct = await login(owner.email); expect(direct.status).toBe(200);
    const invitationId = new mongoose.Types.ObjectId();
    expect((await request(app).delete('/api/auth/invitations/' + invitationId).set(bearer(direct.body.accessToken))).status).toBe(404);
    const enrolled = await enrollOwner();
    expect((await request(app).delete('/api/auth/invitations/' + invitationId).set(bearer(enrolled.result.accessToken))).status).toBe(403);
    expect((await request(app).post('/api/auth/verify-password').set(bearer(enrolled.result.accessToken)).send({ password })).status).toBe(204);
    expect((await request(app).delete('/api/auth/invitations/' + invitationId).set(bearer(enrolled.result.accessToken))).status).toBe(404);
    await Session.updateOne({ _id: (jwt.decode(enrolled.result.accessToken) as jwt.JwtPayload).sid }, { passwordVerifiedAt: new Date(Date.now() - (env.MFA_CHALLENGE_TTL_SECONDS + 1) * 1000) });
    expect((await request(app).delete('/api/auth/invitations/' + invitationId).set(bearer(enrolled.result.accessToken))).status).toBe(403);
  });
  it('requires owner MFA enrollment, encrypts secrets and stores hashed recovery codes', async () => {
    const enrolled = await enrollOwner();
    expect(enrolled.result.recoveryCodes).toHaveLength(10);
    const stored = await User.findById(owner._id).select('+mfaSecretEncrypted +mfaRecoveryCodeHashes');
    expect(stored!.mfaEnabled).toBe(true); expect(stored!.mfaSecretEncrypted).not.toContain(enrolled.secret);
    expect(stored!.mfaRecoveryCodeHashes).toHaveLength(10); expect(stored!.mfaRecoveryCodeHashes).not.toContain(enrolled.result.recoveryCodes[0]);
    expect((await request(app).get('/api/auth/me').set(bearer(enrolled.result.accessToken))).status).toBe(200);
    expect((await request(app).post('/api/auth/mfa/verify').send({ challengeToken: enrolled.challenge.challengeToken, code: enrolled.code })).status).toBe(401);
  });
  it('blocks TOTP reuse and consumes recovery codes only once under concurrency', async () => {
    const enrolled = await enrollOwner();
    const challenge1 = (await ownerChallenge()).challenge;
    expect(challenge1.enrollmentRequired).toBe(false);
    expect((await request(app).post('/api/auth/mfa/verify').send({ challengeToken: challenge1.challengeToken, code: enrolled.code })).status).toBe(401);
    const challenge2 = (await ownerChallenge()).challenge;
    const results = await Promise.all([challenge1, challenge2].map((challenge) => request(app).post('/api/auth/mfa/recover').send({ challengeToken: challenge.challengeToken, recoveryCode: enrolled.result.recoveryCodes[0] })));
    expect(results.map((result) => result.status).sort()).toEqual([200, 401]);
    expect((await User.findById(owner._id).select('+mfaRecoveryCodeHashes'))!.mfaRecoveryCodeHashes).toHaveLength(9);
  });
  it('rejects expired MFA challenges and limits failed verification attempts', async () => {
    const challenge = (await ownerChallenge()).challenge;
    await MfaChallenge.updateOne({ tokenHash: hashOpaqueToken(challenge.challengeToken) }, { expiresAt: new Date(Date.now() - 1000) });
    expect((await request(app).post('/api/auth/mfa/enroll').send({ challengeToken: challenge.challengeToken })).status).toBe(401);
    const fresh = (await ownerChallenge()).challenge;
    for (let i = 0; i < 6; i++) expect((await request(app).post('/api/auth/mfa/verify').send({ challengeToken: fresh.challengeToken, code: '000000' })).status).toBe(401);
    expect((await MfaChallenge.findOne({ tokenHash: hashOpaqueToken(fresh.challengeToken) }))!.attempts).toBe(5);
  });
  it('enforces login account and distributed IP limits', async () => {
    for (let i = 0; i < 10; i++) expect((await login(customer.email, 'synthetic-net', 'wrong password long')).status).toBe(401);
    expect((await login()).status).toBe(429);
    await RateLimitBucket.deleteMany({});
    for (let i = 0; i < 100; i++) expect((await request(app).post('/api/auth/refresh').send({ refreshToken: opaque() })).status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: opaque() })).status).toBe(429);
  });
  it('maps malformed JSON, oversize bodies and unknown routes without exposing internals', async () => {
    expect((await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{broken')).status).toBe(400);
    expect((await request(app).post('/api/auth/login').send({ password: 'a'.repeat(20000) })).status).toBe(413);
    const response = await request(app).get('/missing'); expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'Not found' });
    const health = await request(app).get('/health'); expect(health.headers['x-content-type-options']).toBe('nosniff');
  });
});


