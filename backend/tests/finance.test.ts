import crypto from 'node:crypto';
import mongoose from 'mongoose';
import sharp from 'sharp';
import request from 'supertest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDatabase } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { Organization } from '../src/models/Organization.js';
import { BusinessProfile } from '../src/models/BusinessProfile.js';
import { User } from '../src/models/User.js';
import { Subscription } from '../src/models/Subscription.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { Session } from '../src/models/Session.js';
import { BillingPlan, FinancialClosing, Invoice, Notification, Payment, PaymentProof, PaymentSettings } from '../src/models/Finance.js';
import { buildSessionResponse, hashPassword } from '../src/services/authService.js';
import { invoiceAmounts, karachiBounds, referenceKey } from '../src/services/financeMath.js';
import { privateImage, screenEvidence } from '../src/services/paymentEvidence.js';
import { runBillingCycle } from '../src/services/financeService.js';
import { runFinanceJobs } from '../src/services/financeScheduler.js';
import { csv, textPdf } from '../src/services/financeReports.js';

let replica: MongoMemoryReplSet;
let app: ReturnType<typeof createApp>;
let org: mongoose.Types.ObjectId, foreignOrg: mongoose.Types.ObjectId, customer: mongoose.Types.ObjectId, foreignCustomer: mongoose.Types.ObjectId;
let ownerToken: string, customerToken: string, foreignToken: string, hash: string, image: string;
const auth = (token = ownerToken) => ({ Authorization: 'Bearer ' + token });
const api = (path: string) => '/api/auth/finance' + path;
const now = () => new Date().toISOString();
const issue = (extra = {}) => request(app).post(api('/invoices')).set(auth()).send({ customerId: String(customer), key: crypto.randomUUID(), dueAt: new Date(Date.now() + 7 * 86400000).toISOString(), reason: 'Authorized monthly invoice', ...extra });
const pay = (invoiceId: string, amountPaisa = 100000, extra = {}) => request(app).post(api('/payments')).set(auth()).send({ customerId: String(customer), key: crypto.randomUUID(), amountPaisa, method: 'CASH', paidAt: now(), allocations: [{ invoiceId, amountPaisa }], actualFundsConfirmed: true, reason: 'Actual received cash verified', ...extra });
beforeAll(async () => {
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1' } });
  env.MONGODB_URI = replica.getUri('wifi_app_test_finance_' + crypto.randomBytes(6).toString('hex'));
  await connectDatabase(); hash = await hashPassword('Synthetic finance test passphrase');
  image = (await sharp({ create: { width: 128, height: 128, channels: 3, background: '#2563EB' } }).png().toBuffer()).toString('base64');
});
beforeEach(async () => {
  app = createApp();
  org = (await Organization.create({ name: 'Finance Network', slug: 'finance-net' }))._id;
  foreignOrg = (await Organization.create({ name: 'Foreign Network', slug: 'foreign-net' }))._id;
  const owner = await User.create({ organizationId: org, name: 'Finance Owner', email: 'owner@finance.test', role: 'OWNER', status: 'ACTIVE', passwordHash: hash });
  customer = (await User.create({ organizationId: org, name: 'Finance Customer', email: 'customer@finance.test', role: 'CUSTOMER', status: 'ACTIVE', passwordHash: hash }))._id;
  foreignCustomer = (await User.create({ organizationId: foreignOrg, name: 'Foreign Customer', email: 'other@finance.test', role: 'CUSTOMER', status: 'ACTIVE', passwordHash: hash }))._id;
  ownerToken = (await buildSessionResponse(owner._id, org, true, 0, true)).accessToken;
  customerToken = (await buildSessionResponse(customer, org, false, 0, true)).accessToken;
  foreignToken = (await buildSessionResponse(foreignCustomer, foreignOrg, false, 0, true)).accessToken;
  await Subscription.create({ organizationId: org, customerId: customer, packageId: new mongoose.Types.ObjectId(), packageName: 'Fiber 20', downloadMbps: 20, uploadMbps: 10, monthlyPaisa: 110000, discountPaisa: 10000, installationPaisa: 50000, durationDays: 30, activationAt: new Date(Date.now() - 10 * 86400000), expiresAt: new Date(Date.now() + 20 * 86400000) });
});
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({}))); });
afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });

describe('financial mathematics', () => {
  it('uses integer paisa and documented fixed-then-percentage rounding', () => {
    expect(invoiceAmounts([10000, 5000], 1000, 1000)).toEqual({ subtotalPaisa: 15000, discountPaisa: 2400, totalPaisa: 12600 });
    expect(invoiceAmounts([1], 0, 5000).totalPaisa).toBe(0);
    expect(() => invoiceAmounts([1.5])).toThrow(); expect(() => invoiceAmounts([100], 101)).toThrow();
    expect(referenceKey('EASYPAISA', ' ab-123 ')).toBe('AB123'); expect(referenceKey('BANK', 'ab-123')).toBe('AB-123');
    expect(karachiBounds(new Date('2026-12-05T20:00:00Z')).day.toISOString()).toBe('2026-12-05T19:00:00.000Z');
    expect(csv([['=HYPERLINK("unsafe")']])).toContain("'=HYPERLINK");
    expect(csv([[-20000]])).toContain('"-20000"');
    expect(textPdf('Report', ['Test']).subarray(0, 8).toString()).toBe('%PDF-1.4');
  });
});
describe('transactional billing and payments', () => {
  it('repairs an expired PKR 5,000 subscription with one current bill and settles verified partial proofs', async () => {
    const expiresAt = new Date(Date.now() - 3 * 86400000);
    await Subscription.updateOne({ customerId: customer }, { $set: {
      packageName: 'Synthetic High Class', downloadMbps: 150, uploadMbps: 100,
      monthlyPaisa: 500000, discountPaisa: 0, installationPaisa: 1000000,
      activationAt: new Date(expiresAt.getTime() - 30 * 86400000), expiresAt,
    } });
    expect(await Invoice.countDocuments({})).toBe(0);
    expect(await BillingPlan.countDocuments({ enabled: true })).toBe(0);
    const queue = () => request(app).post(api('/renewal-candidates')).set(auth()).send({});
    expect((await queue()).body.candidates).toMatchObject([{ customerId: String(customer), expired: true, hasPayableInvoice: false }]);
    const createRenewal = () => request(app).post(api('/invoices/renewal')).set(auth(customerToken)).send({ expectedExpiresAt: expiresAt.toISOString() });
    const authRenewal = await Promise.all([createRenewal(), createRenewal()]);
    expect(authRenewal.every(result => result.status === 200)).toBe(true);
    const [renewal, retry] = authRenewal;
    const invoiceId = renewal.body.id;
    expect(retry.body.id).toBe(invoiceId);
    expect((await request(app).post(api('/customers/' + customer + '/renewal-invoice')).set(auth()).send({})).body.id).toBe(invoiceId);
    expect(await Invoice.countDocuments({})).toBe(1);
    expect((await queue()).body.candidates).toMatchObject([{ customerId: String(customer), expired: true, hasPayableInvoice: true }]);
    const open = () => request(app).get(api('/invoices/' + invoiceId)).set(auth(customerToken));
    const invoice = (await open()).body.invoice;
    expect(invoice).toMatchObject({ totalPaisa: 500000, paidPaisa: 0, outstandingPaisa: 500000, monthlyPaisa: 500000 });
    expect(invoice.lines.map((line: { kind: string }) => line.kind)).toEqual(['SUBSCRIPTION']);
    expect(Date.parse(invoice.periodStart)).toBeGreaterThan(expiresAt.getTime());
    await PaymentSettings.create({ organizationId: org, enabledMethods: ['EASYPAISA'], easypaisaName: 'Synthetic ISP', easypaisaNumber: '03001234567' });
    const submitProof = (reference: string, amountPaisa: number, evidence: string) => request(app).post(api('/proofs')).set(auth(customerToken)).send({ invoiceId, key: crypto.randomUUID(), method: 'EASYPAISA', amountPaisa, reference, paidAt: now(), image: evidence, notes: 'Synthetic test evidence' });
    const collected = async () => (await request(app).post(api('/reports')).set(auth()).send({ start: new Date(Date.now() - 86400000).toISOString(), end: new Date(Date.now() + 86400000).toISOString() })).body.todayPaisa;
    const first = await submitProof('DEMO-PARTIAL-01', 500000, image);
    expect(first.status).toBe(201);
    expect(await collected()).toBe(0);
    expect((await request(app).get(api('/proofs/' + first.body.id + '/image')).set(auth())).body.image).toBeTruthy();
    const approve = (id: string, verifiedAmountPaisa: number, adjustmentReason?: string) => request(app).post(api('/proofs/' + id + '/review')).set(auth()).send({ action: 'APPROVED', reason: 'Synthetic funds checked', actualFundsConfirmed: true, verifiedAmountPaisa, adjustmentReason });
    expect((await approve(first.body.id, 200000)).status).toBe(400);
    expect((await approve(first.body.id, 200000, 'Only PKR 2,000 received')).status).toBe(200);
    expect(await collected()).toBe(200000);
    expect((await open()).body.invoice).toMatchObject({ paidPaisa: 200000, outstandingPaisa: 300000, status: 'PARTIALLY_PAID' });
    expect((await Subscription.findOne({ customerId: customer }))!.expiresAt).toEqual(expiresAt);
    expect(await PaymentProof.findById(first.body.id)).toMatchObject({ amountPaisa: 500000, verifiedAmountPaisa: 200000, adjustmentReason: 'Only PKR 2,000 received' });
    const secondImage = (await sharp(Buffer.from('<svg width="320" height="100"><rect width="320" height="100" fill="white"/><text x="10" y="50">SYNTHETIC REMAINING BALANCE</text></svg>')).png().toBuffer()).toString('base64');
    const second = await submitProof('DEMO-REMAINDER-02', 300000, secondImage);
    expect(second.status).toBe(201);
    const approvals = await Promise.all([approve(second.body.id, 300000), approve(second.body.id, 300000)]);
    expect(approvals.map(result => result.status)).toEqual([200, 200]);
    expect(new Set(approvals.map(result => result.body.paymentId)).size).toBe(1);
    expect((await approve(second.body.id, 200000, 'Changed retry')).status).toBe(409);
    expect((await open()).body.invoice).toMatchObject({ paidPaisa: 500000, outstandingPaisa: 0, status: 'PAID' });
    expect(await collected()).toBe(500000);
    expect(await Payment.countDocuments({ customerId: customer })).toBe(2);
    expect(await AuditLog.countDocuments({ event: 'subscription.payment_renewed' })).toBe(1);
    const renewed = (await Invoice.findById(invoiceId))!;
    expect(renewed.renewalPreviousExpiry).toEqual(expiresAt);
    expect(renewed.renewalNewExpiry?.getTime()).toBeGreaterThan(Date.now() + 29 * 86400000);
    expect((await createRenewal()).body).toMatchObject({ id: invoiceId, outstandingPaisa: 0 });
    expect(await Invoice.countDocuments({})).toBe(1);
    expect((await queue()).body.candidates).toEqual([]);
  });

  it('reuses a renewal bill when an authorized recurring cycle overlaps it', async () => {
    const sub = (await Subscription.findOneAndUpdate({ customerId: customer }, { expiresAt: new Date(Date.now() - 86400000) }, { returnDocument: 'after' }))!;
    const result = await request(app).post(api('/invoices/renewal')).set(auth(customerToken)).send({ expectedExpiresAt: sub.expiresAt.toISOString() });
    expect(result.status).toBe(200);
    const invoice = (await Invoice.findById(result.body.id))!;
    await BillingPlan.create({ organizationId: org, customerId: customer, subscriptionId: sub._id, enabled: true, snapshot: sub.toObject(), nextCycleStart: invoice.periodStart! });
    await runBillingCycle(String(org), String(customer));
    expect(await Invoice.countDocuments({})).toBe(1);
    expect((await BillingPlan.findOne({ customerId: customer }))?.nextCycleStart).toEqual(invoice.periodEnd);
  });

  it('completes registration, billing and private payment review through the normal API', async () => {
    const password = 'Synthetic finance test passphrase';
    const ownerLogin = await request(app).post('/api/auth/login').send({
      organizationSlug: 'finance-net', email: 'owner@finance.test', password,
    });
    expect(ownerLogin.status).toBe(200);
    const ownerHeaders = auth(ownerLogin.body.accessToken);
    expect((await request(app).post('/api/auth/verify-password').set(ownerHeaders).send({ password })).status).toBe(204);
    const pkg = await request(app).post('/api/auth/packages').set(ownerHeaders).send({
      name: 'Synthetic workflow fiber', downloadMbps: 20, uploadMbps: 10, monthlyPaisa: 200000, durationDays: 30,
    });
    expect(pkg.status).toBe(201);
    const registration = {
      name: 'Synthetic workflow customer', phone: '03001234567',
      initialPassword: password,
      initialSubscription: { packageId: pkg.body.id, activationAt: new Date(Date.now() - 86400000).toISOString() },
    };
    const registrations = await Promise.all([1, 2].map(() =>
      request(app).post('/api/auth/customers').set(ownerHeaders).send(registration)));
    expect(registrations.map(result => result.status).sort()).toEqual([201, 409]);
    const { customerId, subscription: saved } = registrations.find(result => result.status === 201)!.body;
    expect(saved).toMatchObject({ packageId: pkg.body.id, packageName: 'Synthetic workflow fiber' });
    expect(await Subscription.countDocuments({ organizationId: org, customerId })).toBe(1);
    expect((await request(app).post('/api/auth/subscriptions/stats').set(ownerHeaders).send({})).body)
      .toMatchObject({ active: 2, unassigned: 0, packages: 1 });

    const customerLogin = await request(app).post('/api/auth/login').send({
      organizationSlug: 'finance-net', phone: registration.phone, password,
    });
    expect(customerLogin.status).toBe(200);
    const customerHeaders = auth(customerLogin.body.accessToken);
    const subscription = () => request(app).get('/api/auth/me/subscription').set(customerHeaders);
    const initial = (await subscription()).body.subscription;
    expect(initial).toMatchObject({ id: saved.id, packageId: pkg.body.id, monthlyPaisa: 200000, downloadMbps: 20, subscriptionStatus: 'ACTIVE', activationAt: registration.initialSubscription.activationAt });
    const ownerView = await request(app).get('/api/auth/customers/' + customerId + '/subscription').set(ownerHeaders);
    expect(ownerView.body.subscription).toMatchObject({ id: saved.id, expiresAt: initial.expiresAt });
    const invoice = await issue({ customerId });
    expect(invoice.status).toBe(201);
    const invoiceId = invoice.body.id;
    const invoiceList = () => request(app).post(api('/invoices/list')).set(customerHeaders).send({});
    const openBill = () => request(app).get(api('/invoices/' + invoiceId)).set(customerHeaders);
    expect((await openBill()).body.invoice).toMatchObject({ number: invoice.body.number, totalPaisa: 200000, paidPaisa: 0, outstandingPaisa: 200000 });
    const manual = await pay(invoiceId, 100000, { customerId });
    expect(manual.status).toBe(201);
    expect((await invoiceList()).body.invoices[0]).toMatchObject({ status: 'PARTIALLY_PAID', outstandingPaisa: 100000 });
    expect((await openBill()).body.invoice).toMatchObject({ status: 'PARTIALLY_PAID', paidPaisa: 100000, outstandingPaisa: 100000 });
    expect((await subscription()).body.subscription.expiresAt).toBe(initial.expiresAt);

    const settings = await request(app).post(api('/settings')).set(ownerHeaders).send({
      enabledMethods: ['EASYPAISA'], easypaisaName: 'Synthetic ISP', easypaisaNumber: '03001234568', reason: 'Synthetic payment settings',
    });
    expect(settings.status).toBe(204);
    expect((await request(app).get(api('/settings')).set(customerHeaders)).body.settings).toMatchObject({ enabledMethods: ['EASYPAISA'], easypaisaName: 'Synthetic ISP' });
    const syntheticEvidence = (await sharp(Buffer.from(
      '<svg width="320" height="100"><rect width="100%" height="100%" fill="white"/><text x="10" y="50">SYNTHETIC TEST EVIDENCE</text></svg>',
    )).png().toBuffer()).toString('base64');
    const proof = await request(app).post(api('/proofs')).set(customerHeaders).send({
      invoiceId, key: crypto.randomUUID(), method: 'EASYPAISA', amountPaisa: 100000,
      reference: 'SYNTHETIC-WORKFLOW', paidAt: now(), image: syntheticEvidence,
    });
    expect(proof.status).toBe(201);
    const pending = await request(app).post(api('/proofs/list')).set(ownerHeaders).send({ customerId });
    expect(pending.body.proofs[0]).toMatchObject({ id: proof.body.id, packageName: 'Synthetic workflow fiber', invoiceTotalPaisa: 200000, outstandingPaisa: 100000 });
    expect((await request(app).get(api('/proofs/' + proof.body.id + '/image')).set(ownerHeaders)).body.image).toBeTruthy();
    const collections = () => request(app).post(api('/reports')).set(ownerHeaders)
      .send({ start: new Date(Date.now() - 86400000).toISOString(), end: new Date(Date.now() + 86400000).toISOString() });
    expect((await collections()).body).toMatchObject({ todayPaisa: 100000, monthPaisa: 100000, pendingRequests: 1 });
    const approve = () => request(app).post(api('/proofs/' + proof.body.id + '/review')).set(ownerHeaders).send({
      action: 'APPROVED', actualFundsConfirmed: true, reason: 'Simulated verification of synthetic funds',
    });
    expect((await approve()).status).toBe(200);
    expect((await approve()).status).toBe(200);
    expect((await invoiceList()).body.invoices[0]).toMatchObject({ status: 'PAID', outstandingPaisa: 0 });
    expect((await openBill()).body.invoice).toMatchObject({ status: 'PAID', paidPaisa: 200000, outstandingPaisa: 0 });
    expect(Date.parse((await subscription()).body.subscription.expiresAt) - Date.parse(initial.expiresAt)).toBe(30 * 86400000);
    expect(await Payment.countDocuments({ organizationId: org, customerId })).toBe(2);
    expect((await collections()).body).toMatchObject({ todayPaisa: 200000, monthPaisa: 200000, pendingRequests: 0, outstandingPaisa: 0 });
    const history = await request(app).post(api('/payments/list')).set(customerHeaders).send({});
    expect(history.body.payments).toHaveLength(2);
    expect(history.body.payments[0]).toMatchObject({ proofId: proof.body.id, allocations: [{ invoiceId, invoiceNumber: invoice.body.number, amountPaisa: 100000 }] });

    expect((await request(app).get('/api/auth/me').set(customerHeaders)).body.name).toBe(registration.name);
    expect((await request(app).post('/api/owner-profile').set(ownerHeaders).send({ name: 'Synthetic updated owner', phone: '' })).status).toBe(204);
    expect((await request(app).get('/api/owner-profile').set(ownerHeaders)).body.name).toBe('Synthetic updated owner');
    expect((await request(app).post('/api/auth/logout').send({ refreshToken: customerLogin.body.refreshToken })).status).toBe(204);
    expect((await subscription()).status).toBe(401);
    await mongoose.disconnect();
    await connectDatabase();
    app = createApp();
    const relogin = await request(app).post('/api/auth/login').send({ organizationSlug: 'finance-net', phone: registration.phone, password });
    expect(relogin.status).toBe(200);
    expect((await request(app).get(api('/invoices/' + invoiceId)).set(auth(relogin.body.accessToken))).body.invoice).toMatchObject({ status: 'PAID', outstandingPaisa: 0 });
    expect((await collections()).body.todayPaisa).toBe(200000);
  });
  it('keeps invoice and receipt branding snapshots when the business changes', async () => {
    await BusinessProfile.create({ organizationId: org, details: { name: 'Original Synthetic Brand', contactNumber: '03000000000', invoiceFooter: 'Original footer' } });
    const invoice = await issue(); expect(invoice.status).toBe(201);
    const payment = await pay(invoice.body.id); expect(payment.status).toBe(201);
    await BusinessProfile.updateOne({ organizationId: org }, { $set: { details: { name: 'Changed Synthetic Brand', contactNumber: '03999999999', invoiceFooter: 'Changed footer' } } });
    await Organization.updateOne({ _id: org }, { name: 'Changed Synthetic Brand' });
    const saved = await Invoice.findById(invoice.body.id);
    expect(saved!.brandingSnapshot.name).toBe('Original Synthetic Brand');
    const receipt = await Payment.findById(payment.body.id);
    expect(receipt!.brandingSnapshot.name).toBe('Original Synthetic Brand');
    const doc = await request(app).post(api('/invoices/' + invoice.body.id + '/document')).set(auth()).send({});
    expect(doc.status).toBe(200);
    const pdf = Buffer.from(doc.body.base64, 'base64').toString();
    expect(pdf).toContain('Original Synthetic Brand'); expect(pdf).not.toContain('Changed Synthetic Brand');
  });
  it('creates snapshot invoices, prevents duplicates and does not double count prior debt', async () => {
    const key = crypto.randomUUID(), dueAt = new Date(Date.now() + 7 * 86400000).toISOString(); const first = await issue({ key, dueAt }); expect(first.status).toBe(201);
    expect((await issue({ key, dueAt })).body.id).toBe(first.body.id);
    expect((await issue({ key, dueAt, fixedDiscountPaisa: 100 })).status).toBe(409);
    expect((await issue()).status).toBe(409);
    const saved = await Invoice.findById(first.body.id); expect(saved!.totalPaisa).toBe(100000); expect(saved!.monthlyPaisa).toBe(110000);
    await Subscription.updateOne({ customerId: customer }, { monthlyPaisa: 210000 });
    expect((await Invoice.findById(first.body.id))!.totalPaisa).toBe(100000);
    await issue({ periodStart: new Date(Date.now() + 31 * 86400000).toISOString() });
    const report = await request(app).post(api('/reports')).set(auth()).send({ start: '2020-01-01T00:00:00Z', end: '2029-01-01T00:00:00Z' });
    expect(report.body.outstandingPaisa).toBe(300000);
  });
  it('fully settles after partial payments and renews exactly once under retries', async () => {
    const invoice = await issue(); const before = (await Subscription.findOne({ customerId: customer }))!.expiresAt.getTime();
    expect((await pay(invoice.body.id, 40000)).status).toBe(201);
    expect((await Subscription.findOne({ customerId: customer }))!.expiresAt.getTime()).toBe(before);
    const key = crypto.randomUUID(), paidAt = now(); const attempts = await Promise.all([1, 2].map(() => pay(invoice.body.id, 60000, { key, paidAt })));
    expect(attempts.every(r => r.status === 201)).toBe(true);
    expect(await Payment.countDocuments({})).toBe(2);
    expect((await Subscription.findOne({ customerId: customer }))!.expiresAt.getTime()).toBe(before + 30 * 86400000);
    expect(await AuditLog.countDocuments({ event: 'subscription.payment_renewed' })).toBe(1);
  });
  it('does not renew installation-only invoices and requires explicit credit authorization', async () => {
    const invoice = await issue({ includeSubscription: false, includeInstallation: true });
    const before = (await Subscription.findOne({ customerId: customer }))!.expiresAt;
    expect((await pay(invoice.body.id, 60000, { allocations: [{ invoiceId: invoice.body.id, amountPaisa: 50000 }] })).status).toBe(400);
    expect((await pay(invoice.body.id, 60000, { allocations: [{ invoiceId: invoice.body.id, amountPaisa: 50000 }], allowCredit: true })).status).toBe(201);
    expect((await Subscription.findOne({ customerId: customer }))!.expiresAt).toEqual(before);
    expect((await Payment.findOne())!.creditPaisa).toBe(10000);
  });
  it('reserves provider-aware references and rejects duplicate financial credit', async () => {
    const invoice = await issue();
    expect((await pay(invoice.body.id, 40000, { method: 'EASYPAISA', reference: 'AB-123' })).status).toBe(201);
    expect((await pay(invoice.body.id, 40000, { method: 'EASYPAISA', reference: ' ab123 ' })).status).toBe(409);
    expect((await Invoice.findById(invoice.body.id))!.paidPaisa).toBe(40000);
  });
  it('rolls back invoice, payment and renewal when audit persistence fails', async () => {
    const invoice = await issue(); const before = (await Subscription.findOne({ customerId: customer }))!.expiresAt;
    vi.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('Synthetic failure'));
    expect((await pay(invoice.body.id)).status).toBe(500);
    expect(await Payment.countDocuments({})).toBe(0); expect((await Invoice.findById(invoice.body.id))!.paidPaisa).toBe(0);
    expect((await Subscription.findOne({ customerId: customer }))!.expiresAt).toEqual(before);
  });
  it('reverses payments once and requires explicit expiry reconciliation', async () => {
    const invoice = await issue(); const before = (await Subscription.findOne({ customerId: customer }))!.expiresAt;
    const payment = await pay(invoice.body.id); expect(payment.status).toBe(201);
    const extended = (await Subscription.findOne({ customerId: customer }))!.expiresAt;
    for (let i = 0; i < 2; i++) expect((await request(app).post(api('/payments/' + payment.body.id + '/reverse')).set(auth()).send({ reason: 'Incorrect recorded payment' })).status).toBe(204);
    expect((await Invoice.findById(invoice.body.id))!.paidPaisa).toBe(0); expect((await Invoice.findById(invoice.body.id))!.renewalState).toBe('NEEDS_REVIEW');
    expect((await Subscription.findOne({ customerId: customer }))!.expiresAt).toEqual(extended);
    expect((await request(app).post(api('/invoices/' + invoice.body.id + '/reconcile')).set(auth()).send({ action: 'RESTORE_EXPIRY', reason: 'Restore original service boundary' })).status).toBe(204);
    expect((await Subscription.findOne({ customerId: customer }))!.expiresAt).toEqual(before);
    expect((await request(app).post(api('/payments/' + payment.body.id + '/document')).set(auth()).send({})).status).toBe(409);
  });
  it('prevents expiry rollback after a later subscription change', async () => {
    const invoice = await issue(); const payment = await pay(invoice.body.id);
    await Subscription.updateOne({ customerId: customer }, { $inc: { durationDays: 1 }, $set: { expiresAt: new Date(Date.now() + 100 * 86400000) } });
    await request(app).post(api('/payments/' + payment.body.id + '/reverse')).set(auth()).send({ reason: 'Reversed with later changes' });
    expect((await request(app).post(api('/invoices/' + invoice.body.id + '/reconcile')).set(auth()).send({ action: 'RESTORE_EXPIRY', reason: 'Unsafe rollback attempt' })).status).toBe(409);
  });
  it('corrects amounts with append-only dated adjustments and preserves original receipt amounts', async () => {
    const invoice = await issue(); const payment = await pay(invoice.body.id, 40000);
    const adjustmentKey = crypto.randomUUID();
    const correction = { key: adjustmentKey, amountPaisa: 60000, allocations: [{ invoiceId: invoice.body.id, amountPaisa: 60000 }], reason: 'Counted cash again and confirmed correction', actualFundsConfirmed: true };
    for (let i = 0; i < 2; i++) expect((await request(app).post(api('/payments/' + payment.body.id + '/correct')).set(auth()).send(correction)).status).toBe(204);
    expect((await request(app).post(api('/payments/' + payment.body.id + '/correct')).set(auth()).send({ ...correction, amountPaisa: 50000 })).status).toBe(409);
    const row = await Payment.findById(payment.body.id); expect(row!.amountPaisa).toBe(40000); expect(row!.effectiveAmountPaisa).toBe(60000);
    expect((await Invoice.findById(invoice.body.id))!.paidPaisa).toBe(60000);
    const report = await request(app).post(api('/reports')).set(auth()).send({ start: '2020-01-01T00:00:00Z', end: '2029-01-01T00:00:00Z' });
    expect(report.body.collectedPaisa).toBe(60000); expect(report.body.adjustments).toHaveLength(1);
    await request(app).post(api('/payments/' + payment.body.id + '/reverse')).set(auth()).send({ reason: 'Reversed corrected payment' });
    const after = await request(app).post(api('/reports')).set(auth()).send({ start: '2020-01-01T00:00:00Z', end: '2029-01-01T00:00:00Z' });
    expect(after.body.collectedPaisa).toBe(0); expect(after.body.reversedPaisa).toBe(60000);
  });
  it('allocates customer credit without recording a second collection', async () => {
    const invoice = await issue({ includeSubscription: false, includeInstallation: true });
    const payment = await pay(invoice.body.id, 60000, { allowCredit: true, allocations: [{ invoiceId: invoice.body.id, amountPaisa: 50000 }] });
    const second = await issue({ includeSubscription: false, charges: [{ description: 'Additional approved charge', amountPaisa: 20000 }] });
    const input = { key: crypto.randomUUID(), allocations: [{ invoiceId: second.body.id, amountPaisa: 10000 }], reason: 'Apply available customer credit' };
    for (let i = 0; i < 2; i++) expect((await request(app).post(api('/payments/' + payment.body.id + '/allocate')).set(auth()).send(input)).status).toBe(204);
    expect((await Payment.findById(payment.body.id))!.creditPaisa).toBe(0); expect((await Invoice.findById(second.body.id))!.paidPaisa).toBe(10000); expect(await Payment.countDocuments()).toBe(1);
  });
  it('recovers authorized missed billing cycles idempotently and pauses after fee changes', async () => {
    const startAt = new Date(Date.now() - 61 * 86400000).toISOString();
    expect((await request(app).post(api('/billing-plan')).set(auth()).send({ customerId: String(customer), enabled: true, startAt, acknowledgeCatchUp: true, reason: 'Explicitly authorize historical cycles' })).status).toBe(204);
    const runs = await Promise.all([1, 2].map(() => request(app).post(api('/billing/run')).set(auth()).send({ customerId: String(customer) })));
    expect(runs.every(r => r.status === 200)).toBe(true); expect(await Invoice.countDocuments({})).toBe(3);
    await Subscription.updateOne({ customerId: customer }, { monthlyPaisa: 120000 });
    await BillingPlan.updateOne({ customerId: customer }, { nextCycleStart: new Date() });
    await runBillingCycle(String(org), String(customer)); expect((await BillingPlan.findOne())!.enabled).toBe(false);
  });
  it('renews expired subscriptions from server time while preserving the saved package fee', async () => {
    await Subscription.updateOne({ customerId: customer }, { activationAt: new Date(Date.now() - 60 * 86400000), expiresAt: new Date(Date.now() - 30 * 86400000) });
    const invoice = await issue(); const before = Date.now(); expect((await pay(invoice.body.id)).status).toBe(201);
    const sub = await Subscription.findOne({ customerId: customer });
    expect(sub!.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * 86400000);
    expect(sub!.expiresAt.getTime()).toBeLessThan(Date.now() + 30 * 86400000 + 1000);
    expect(sub!.monthlyPaisa).toBe(110000); expect(sub!.discountPaisa).toBe(10000);
  });
  it('grants zero-charge invoice entitlement without fabricating a received payment', async () => {
    const before = (await Subscription.findOne({ customerId: customer }))!.expiresAt.getTime();
    const invoice = await issue({ discountBps: 10000 }); expect(invoice.status).toBe(201);
    expect((await Invoice.findById(invoice.body.id))!.totalPaisa).toBe(0);
    expect((await Subscription.findOne({ customerId: customer }))!.expiresAt.getTime()).toBe(before + 30 * 86400000);
    expect(await Payment.countDocuments()).toBe(0);
    const history = await request(app).post(api('/subscription-history/list')).set(auth(customerToken)).send({});
    expect(history.body.events.some((e: { action: string }) => e.action === 'subscription.zero_invoice_renewed')).toBe(true);
  });
  it('preserves immutable financial closing snapshots after reversals', async () => {
    const invoice = await issue(); const payment = await pay(invoice.body.id);
    const yesterday = new Date(Date.now() - 86400000); const closeDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Karachi' }).format(yesterday);
    await Payment.updateOne({ _id: payment.body.id }, { verifiedAt: new Date(yesterday.getTime() - 3600000) });
    const response = await request(app).post(api('/closings')).set(auth()).send({ period: 'DAY', date: closeDate, reason: 'Daily financial closing' }); expect(response.status).toBe(201);
    const before = (await FinancialClosing.findById(response.body.id))!.snapshot;
    await request(app).post(api('/payments/' + payment.body.id + '/reverse')).set(auth()).send({ reason: 'Later adjustment' });
    const retry = await request(app).post(api('/closings')).set(auth()).send({ period: 'DAY', date: closeDate, reason: 'Retry closing request' });
    expect(retry.body.id).toBe(response.body.id); expect((await FinancialClosing.findById(response.body.id))!.snapshot).toEqual(before);
  });
});
describe('private payment evidence and financial authorization', () => {
  async function submit() {
    const invoice = await issue();
    await PaymentSettings.create({ organizationId: org, enabledMethods: ['EASYPAISA'], easypaisaNumber: '03001234567', easypaisaName: 'ISP' });
    const proof = await request(app).post(api('/proofs')).set(auth(customerToken)).send({ invoiceId: invoice.body.id, key: crypto.randomUUID(), method: 'EASYPAISA', amountPaisa: 100000, reference: 'TX-123456', paidAt: now(), image });
    expect(proof.status).toBe(201); return { invoice, proof };
  }
  it('validates actual image types and safely handles OCR failure and duplicate images', async () => {
    await expect(privateImage(Buffer.from('not a real image').toString('base64'))).rejects.toMatchObject({ status: 400 });
    await expect(privateImage('a'.repeat(1400004))).rejects.toMatchObject({ status: 400 });
    const { proof } = await submit(); const row = await PaymentProof.findById(proof.body.id).lean(); expect(row!.image).toBeUndefined();
    const processed = await privateImage(image);
    const screening = await screenEvidence(String(org), { reference: 'TX-123456', method: 'EASYPAISA', amountPaisa: 100000, paidAt: now() }, processed, { name: 'unavailable-test-provider', extract: async () => { throw Error('Offline'); } });
    expect(screening.ocrAvailable).toBe(false); expect(screening.fundsVerified).toBe(false); expect(screening.warnings.some(w => w.includes('Identical'))).toBe(true);
    expect((await request(app).get(api('/proofs/' + proof.body.id + '/image')).set(auth(customerToken))).body.image).toBeTruthy();
    expect((await request(app).get(api('/proofs/' + proof.body.id + '/image')).set(auth(foreignToken))).status).toBe(404);
  });
  it('requires actual-funds confirmation and approves concurrent requests exactly once', async () => {
    const { proof } = await submit();
    const url = api('/proofs/' + proof.body.id + '/review');
    expect((await request(app).post(url).set(auth()).send({ action: 'APPROVED', reason: 'Looks convincing' })).status).toBe(400);
    const results = await Promise.all([1, 2].map(() => request(app).post(url).set(auth()).send({ action: 'APPROVED', actualFundsConfirmed: true, reason: 'Checked actual receiving account' })));
    expect(results.every(r => r.status === 200)).toBe(true); expect(await Payment.countDocuments({})).toBe(1);
    expect(await AuditLog.countDocuments({ event: 'subscription.payment_renewed' })).toBe(1);
  });
  it('enforces customer-only ownership and owner-only financial mutations', async () => {
    const invoice = await issue();
    const current = (await Subscription.findOne({ customerId: customer }))!;
    expect((await request(app).post(api('/invoices/renewal')).set(auth(foreignToken)).send({ expectedExpiresAt: current.expiresAt.toISOString(), customerId: String(customer) })).status).toBe(400);
    expect((await request(app).post(api('/customers/' + customer + '/renewal-invoice')).set(auth(customerToken)).send({})).status).toBe(403);
    expect((await request(app).post(api('/renewal-candidates')).set(auth(customerToken)).send({})).status).toBe(403);
    const other = await request(app).post(api('/invoices/list')).set(auth(foreignToken)).send({ customerId: String(customer) }); expect(other.body.invoices).toHaveLength(0);
    expect((await request(app).post(api('/invoices/' + invoice.body.id + '/document')).set(auth(foreignToken)).send({})).status).toBe(404);
    expect((await request(app).get(api('/invoices/' + invoice.body.id)).set(auth(foreignToken))).status).toBe(404);
    expect((await request(app).post(api('/invoices/' + invoice.body.id + '/document')).set(auth(customerToken)).send({})).body.base64).toBeTruthy();
    for (const path of ['/invoices', '/payments', '/settings', '/reports/export', '/closings', '/billing-plan']) expect((await request(app).post(api(path)).set(auth(customerToken)).send({})).status).toBe(403);
    expect((await request(app).post(api('/payments')).set(auth()).send({ customerId: String(foreignCustomer) })).status).toBe(400);
    expect((await request(app).post(api('/settings')).set(auth()).send({ enabledMethods: ['CASH'], walletPin: '1234', reason: 'Disallowed credential' })).status).toBe(400);
    expect((await issue({ customerId: String(foreignCustomer) })).status).toBe(404);
    expect((await pay(invoice.body.id, 100000, { customerId: String(foreignCustomer) })).status).toBe(404);
    expect((await request(app).post(api('/reports/export')).set(auth(customerToken)).send({ start: '2020-01-01T00:00:00Z', end: '2029-01-01T00:00:00Z', format: 'CSV' })).status).toBe(403);
    expect((await request(app).post(api('/invoices/list')).send({})).status).toBe(401);
  });
  it('allows safe rejection and a new submission without reopening old evidence', async () => {
    const { proof, invoice } = await submit();
    const expiry = (await Subscription.findOne({ customerId: customer }))!.expiresAt;
    const url = api('/proofs/' + proof.body.id + '/review');
    expect((await request(app).post(url).set(auth()).send({ action: 'REJECTED', reason: '' })).status).toBe(400);
    expect((await request(app).post(url).set(auth()).send({ action: 'REJECTED', reason: 'Reference needs correction' })).status).toBe(204);
    expect(await Payment.countDocuments({})).toBe(0);
    expect((await Invoice.findById(invoice.body.id))?.paidPaisa).toBe(0);
    expect((await Subscription.findOne({ customerId: customer }))?.expiresAt).toEqual(expiry);
    const rejected = await request(app).post(api('/proofs/list')).set(auth(customerToken)).send({});
    expect(rejected.body.proofs[0]).toMatchObject({ status: 'REJECTED', reviewReason: 'Reference needs correction', outstandingPaisa: 100000 });
    const replacement = await request(app).post(api('/proofs')).set(auth(customerToken)).send({ invoiceId: invoice.body.id, key: crypto.randomUUID(), method: 'EASYPAISA', amountPaisa: 100000, reference: 'CORRECTED-123456', paidAt: now(), image });
    expect(replacement.status).toBe(201); expect(replacement.body.id).not.toBe(proof.body.id);
    expect((await request(app).post(url).set(auth()).send({ action: 'APPROVED', actualFundsConfirmed: true, reason: 'Cannot reopen rejected proof' })).status).toBe(409);
  });
  it('prevents duplicate active images and provides tenant-scoped PDF and CSV exports', async () => {
    const { invoice, proof } = await submit();
    const duplicate = await request(app).post(api('/proofs')).set(auth(customerToken)).send({ invoiceId: invoice.body.id, key: crypto.randomUUID(), method: 'EASYPAISA', amountPaisa: 100000, reference: 'OTHER-REF-123456', paidAt: now(), image });
    expect(duplicate.status).toBe(409);
    const differentImage = (await sharp({ create: { width: 128, height: 128, channels: 3, background: '#10B981' } }).png().toBuffer()).toString('base64');
    const repeatedReference = await request(app).post(api('/proofs')).set(auth(customerToken)).send({ invoiceId: invoice.body.id, key: crypto.randomUUID(), method: 'EASYPAISA', amountPaisa: 100000, reference: 'TX-123456', paidAt: now(), image: differentImage });
    expect(repeatedReference.body.code).toBe('DUPLICATE_PAYMENT_PROOF');
    expect((await request(app).post(api('/proofs/' + proof.body.id + '/review')).set(auth(customerToken)).send({ action: 'APPROVED', actualFundsConfirmed: true, reason: 'Forbidden customer approval' })).status).toBe(403);
    for (const format of ['PDF', 'CSV']) {
      const result = await request(app).post(api('/reports/export')).set(auth()).send({ start: '2020-01-01T00:00:00Z', end: '2029-01-01T00:00:00Z', format });
      expect(result.status).toBe(200); expect(result.body.base64).toBeTruthy();
      expect(Buffer.from(result.body.base64, 'base64').toString()).not.toContain('Foreign Customer');
    }
  });
  it('keeps receiving accounts and QR images within their organization and audits changes', async () => {
    const settings = { enabledMethods: ['EASYPAISA'], easypaisaName: 'Finance ISP', easypaisaNumber: '03001234567', qrImage: image, reason: 'Authorized receiving account update' };
    expect((await request(app).post(api('/settings')).set(auth()).send({ ...settings, easypaisaNumber: '' })).status).toBe(400);
    expect((await request(app).post(api('/settings')).set(auth()).send(settings)).status).toBe(204);
    const ours = await request(app).get(api('/settings')).set(auth(customerToken));
    expect(ours.status).toBe(200);
    expect(ours.body.settings.enabledMethods).toEqual(['EASYPAISA']);
    expect(ours.body.settings.easypaisaNumber).toBe('03001234567'); expect(ours.body.settings.qrImage).toBeUndefined(); expect(ours.body.settings.hasQr).toBe(true);
    expect((await request(app).get(api('/settings/qr')).set(auth(customerToken))).body.image).toBeTruthy();
    expect((await request(app).get(api('/settings/qr')).set(auth(foreignToken))).status).toBe(404);
    expect((await request(app).get(api('/settings')).set(auth(foreignToken))).body.settings.easypaisaNumber).toBeUndefined();
    expect(await AuditLog.countDocuments({ event: 'finance.receiving_accounts_updated' })).toBe(1);
  });
  it('requires current owner verification for financial writes', async () => {
    await Session.updateMany({ organizationId: org }, { $set: { passwordVerifiedAt: null } });
    expect((await issue()).status).toBe(403);
    expect((await request(app).post(api('/settings')).set(auth()).send({ enabledMethods: ['CASH'], reason: 'Stale verification test' })).status).toBe(403);
  });
  it('deduplicates scheduled notifications and protects read/unread states', async () => {
    await Subscription.updateOne({ customerId: customer }, { expiresAt: new Date(Date.now() + 86400000) });
    await runFinanceJobs(); await runFinanceJobs();
    expect(await Notification.countDocuments({ userId: customer, type: 'SUBSCRIPTION_EXPIRING_SOON' })).toBe(1);
    const row = await Notification.findOne({ userId: customer });
    const legacy = await Notification.create({ organizationId: org, userId: customer, key: 'legacy-ticket', type: 'SUPPORT_CREATED', message: 'Historical notification' });
    const list = await request(app).post(api('/notifications/list')).set(auth(customerToken)).send({});
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ total: 1, unread: 1, notifications: [{ id: String(row!._id) }] });
    expect((await request(app).post(api('/notifications/' + legacy._id + '/read')).set(auth(customerToken)).send({ read: true })).status).toBe(404);
    expect(await Notification.exists({ _id: legacy._id, readAt: null })).toBeTruthy();
    expect((await request(app).post(api('/notifications/' + row!._id + '/read')).set(auth(foreignToken)).send({ read: true })).status).toBe(404);
    expect((await request(app).post(api('/notifications/' + row!._id + '/read')).set(auth(customerToken)).send({ read: true })).status).toBe(204);
  });
  it('sends each Karachi expiry milestone once and hides reminders after renewal', async () => {
    const expiresAt = new Date('2026-12-20T19:00:00.000Z');
    await Subscription.updateOne({ customerId: customer }, { activationAt: new Date('2026-11-20T19:00:00.000Z'), expiresAt });
    const stages = [
      { at: '2026-12-17T19:00:00Z', prefix: 'EXPIRING_SOON' },
      { at: '2026-12-18T19:00:00Z', prefix: null },
      { at: '2026-12-19T19:00:00Z', prefix: 'EXPIRING_TOMORROW' },
      { at: '2026-12-20T19:00:00Z', prefix: 'EXPIRING_TODAY' },
      { at: '2026-12-21T19:00:00Z', prefix: 'EXPIRED' },
      { at: '2026-12-22T19:00:00Z', prefix: null },
    ];
    const keys: string[] = [];
    for (const { at, prefix } of stages) {
      const clock = new Date(at);
      await Promise.all([runFinanceJobs(clock), runFinanceJobs(clock)]);
      if (prefix) keys.push(prefix + ':' + expiresAt.toISOString());
      expect((await Notification.find({ userId: customer }).distinct('key')).sort()).toEqual([...keys].sort());
    }
    const list = () => request(app).post(api('/notifications/list')).set(auth(customerToken)).send({});
    expect((await list()).body).toMatchObject({ total: 4, unread: 4 });
    await Subscription.updateOne({ customerId: customer }, { expiresAt: new Date('2027-01-20T19:00:00Z') });
    expect((await list()).body).toMatchObject({ total: 0, unread: 0, notifications: [] });
    expect(await Notification.countDocuments({ userId: customer })).toBe(4);
  });
  it('returns tenant-scoped upcoming subscriptions and expired counts on the owner dashboard', async () => {
    const expiresAt = new Date(Date.now() + 86400000);
    const subscription = (await Subscription.findOneAndUpdate({ customerId: customer }, { expiresAt }, { returnDocument: 'after' }).lean())!;
    const { _id, ...details } = subscription;
    await Subscription.create({ ...details, customerId: foreignCustomer, organizationId: foreignOrg });
    const stats = (upcomingPage = 1) => request(app).post('/api/auth/subscriptions/stats').set(auth()).send({ upcomingPage });
    expect((await stats()).body).toMatchObject({ expired: 0, expiring: 1, upcoming: [{ customerId: String(customer), name: 'Finance Customer', expiresAt: expiresAt.toISOString() }] });
    await Subscription.updateOne({ _id }, { expiresAt: new Date(Date.now() - 1) });
    expect((await stats()).body).toMatchObject({ expired: 1, expiring: 0, upcoming: [] });
    const upcomingCustomers = await User.insertMany(Array.from({ length: 7 }, (_, index) => ({
      organizationId: org, name: 'Upcoming Customer ' + index, role: 'CUSTOMER', status: 'ACTIVE', passwordHash: hash,
    })));
    await Subscription.insertMany(upcomingCustomers.map(({ _id: customerId }, index) => ({
      ...details, customerId, expiresAt: new Date(expiresAt.getTime() + index * 1000),
    })));
    const firstPage = (await stats()).body;
    expect(firstPage.upcoming).toHaveLength(6);
    expect(firstPage).toMatchObject({ expired: 1, expiring: 7, hasMoreUpcoming: true });
    expect((await stats(2)).body).toMatchObject({
      upcoming: [{ customerId: String(upcomingCustomers[6]._id) }], hasMoreUpcoming: false,
    });
  });
});
