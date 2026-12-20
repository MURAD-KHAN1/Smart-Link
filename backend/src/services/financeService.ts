import crypto from 'node:crypto';
import { BusinessProfile } from '../models/BusinessProfile.js';
import mongoose, { type ClientSession, type HydratedDocument, type InferSchemaType } from 'mongoose';
import { ApiError } from '../middleware/error.js';
import { User } from '../models/User.js';
import { Organization } from '../models/Organization.js';
import { Subscription } from '../models/Subscription.js';
import { AuditLog } from '../models/AuditLog.js';
import { BillingPlan, FinancialAdjustment, Invoice, Notification, Payment, PaymentProof } from '../models/Finance.js';
import { DAY_MS } from './subscriptionService.js';
import { invoiceAmounts, referenceKey } from './financeMath.js';

export type FinanceActor = { organizationId: string; sub: string; name?: string };
type Snapshot = { _id: mongoose.Types.ObjectId; packageId: mongoose.Types.ObjectId; packageName: string; downloadMbps: number; uploadMbps: number; monthlyPaisa: number; installationPaisa: number; discountPaisa: number; durationDays: number };
type InvoiceDoc = HydratedDocument<InferSchemaType<typeof Invoice.schema>>;
export async function financeTransaction<T>(callback: (session: ClientSession) => Promise<T>) {
  const session = await mongoose.startSession();
  try { return await session.withTransaction(() => callback(session)); }
  catch (error) {
    if ((error as { code?: number }).code === 11000) throw new ApiError(409, 'Duplicate financial record or transaction reference');
    throw error;
  } finally { await session.endSession(); }
}
export async function financeAudit(session: ClientSession, actor: FinanceActor, event: string, targetId: string, previousData: unknown, newData: unknown, reason: string) {
  const owner = actor.sub ? await User.findOne({ _id: actor.sub, organizationId: actor.organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session) : null;
  if (actor.sub && !owner) throw new ApiError(403, 'Forbidden');
  await AuditLog.create([{ organizationId: actor.organizationId, actorId: owner?._id, actorName: owner?.name ?? 'Automatic billing', event, targetId, previousData, newData, reason, correlationId: crypto.randomUUID() }], { session });
}
export async function notify(session: ClientSession, organizationId: string, userId: string, key: string, type: string, message: string, targetId?: string) {
  if (type !== 'SECURITY' && await User.exists({ _id: userId, organizationId, 'notificationPreferences.billing': false }).session(session)) return;
  await Notification.updateOne({ organizationId, userId, key }, { $setOnInsert: { type, message, targetId } }, { upsert: true, session });
}
export async function notifyOwners(session: ClientSession, org: string, key: string, type: string, message: string, target?: string) {
  const owners = await User.find({ organizationId: org, role: 'OWNER', status: 'ACTIVE' }).session(session);
  for (const owner of owners) await notify(session, org, String(owner._id), key, type, message, target);
}
async function lockCustomer(session: ClientSession, org: string, id: string) {
  const customer = await User.findOneAndUpdate({ _id: id, organizationId: org, role: 'CUSTOMER' }, { $inc: { subscriptionRevision: 1 } }, { session, returnDocument: 'after' });
  if (!customer) throw new ApiError(404, 'Customer not found');
  return customer;
}
const number = (prefix: string) => prefix + '-' + new Date().toISOString().slice(0, 10).replaceAll('-', '') + '-' + crypto.randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase();
const fingerprint = (input: unknown) => crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
export type InvoiceInput = { customerId: string; key: string; includeSubscription: boolean; includeInstallation: boolean; charges: { description: string; amountPaisa: number }[]; fixedDiscountPaisa: number; discountBps: number; dueAt: string; periodStart?: string; notes: string; reason: string };
export async function createInvoice(session: ClientSession, actor: FinanceActor, input: InvoiceInput, storedSnapshot?: Snapshot) {
  const requestHash = fingerprint({ customerId: input.customerId, includeSubscription: input.includeSubscription, includeInstallation: input.includeInstallation, charges: input.charges, fixedDiscountPaisa: input.fixedDiscountPaisa, discountBps: input.discountBps, dueAt: input.dueAt, periodStart: input.periodStart });
  const customer = await lockCustomer(session, actor.organizationId, input.customerId);
  const existing = await Invoice.findOne({ organizationId: actor.organizationId, key: input.key }).session(session);
  if (existing) {
    if (String(existing.customerId) !== input.customerId || (existing.requestHash && existing.requestHash !== requestHash)) throw new ApiError(409, 'Idempotency key belongs to a different invoice request');
    return existing;
  }
  if (customer.status === 'ARCHIVED') throw new ApiError(409, 'Cannot issue new invoices to archived customers');
  const org = await Organization.findById(actor.organizationId).session(session);
  const sub = storedSnapshot ?? await Subscription.findOne({ organizationId: actor.organizationId, customerId: input.customerId }).session(session);
  if ((input.includeSubscription || input.includeInstallation) && !sub) throw new ApiError(400, 'Assign a package before issuing package charges');
  const lines: { kind: 'SUBSCRIPTION' | 'INSTALLATION' | 'ADDITIONAL'; description: string; amountPaisa: number }[] = [];
  if (input.includeSubscription && sub) lines.push({ kind: 'SUBSCRIPTION', description: sub.packageName + ' internet service', amountPaisa: sub.monthlyPaisa - sub.discountPaisa });
  if (input.includeInstallation && sub) lines.push({ kind: 'INSTALLATION', description: 'Installation', amountPaisa: sub.installationPaisa });
  for (const charge of input.charges) lines.push({ kind: 'ADDITIONAL', ...charge });
  if (!lines.length) throw new ApiError(400, 'At least one charge is required');
  let amounts;
  try { amounts = invoiceAmounts(lines.map(l => l.amountPaisa), input.fixedDiscountPaisa, input.discountBps); }
  catch { throw new ApiError(400, 'Invalid invoice amounts or discounts'); }
  const start = new Date(input.periodStart ?? Date.now());
  const end = input.includeSubscription && sub ? new Date(start.getTime() + sub.durationDays * DAY_MS) : undefined;
  if (input.includeSubscription && sub) {
    const overlap = await Invoice.exists({ organizationId: actor.organizationId, customerId: customer._id, lifecycle: 'OPEN', subscriptionId: sub._id, periodStart: { $lt: end }, periodEnd: { $gt: start } }).session(session);
    if (overlap) throw new ApiError(409, 'A subscription invoice already covers this period');
  }
  const previousInvoices = await Invoice.find({ organizationId: actor.organizationId, customerId: customer._id, lifecycle: 'OPEN' }).select('totalPaisa paidPaisa').session(session).lean();
  const previousOutstandingPaisa = previousInvoices.reduce((sum, i) => sum + i.totalPaisa - i.paidPaisa, 0);
  const branding = await BusinessProfile.findOne({ organizationId: actor.organizationId }).select('+logo').session(session).lean();
  const [invoice] = await Invoice.create([{
    brandingSnapshot: branding ? { ...branding.details, logo: branding.logo?.toString('base64') } : { name: org!.name },
    organizationId: actor.organizationId, customerId: customer._id, key: input.key, requestHash, number: number('INV'), customerName: customer.name, customerPhone: customer.phone, organizationName: org!.name,
    ...(sub ? { packageId: sub.packageId, subscriptionId: sub._id, packageName: sub.packageName, downloadMbps: sub.downloadMbps, uploadMbps: sub.uploadMbps, durationDays: sub.durationDays, monthlyPaisa: sub.monthlyPaisa, packageDiscountPaisa: sub.discountPaisa } : {}),
    periodStart: input.includeSubscription ? start : undefined, periodEnd: end, issuedAt: new Date(), dueAt: new Date(input.dueAt), lines, ...amounts,
    fixedDiscountPaisa: input.fixedDiscountPaisa, discountBps: input.discountBps, previousOutstandingPaisa, notes: input.notes, createdBy: actor.sub || undefined,
  }], { session });
  await financeAudit(session, actor, 'finance.invoice_created', String(invoice._id), null, invoice.toObject(), input.reason);
  await notify(session, actor.organizationId, input.customerId, 'invoice:' + invoice._id, 'INVOICE', 'New invoice ' + invoice.number, String(invoice._id));
  if (invoice.totalPaisa === 0) await settleRenewal(session, actor, invoice);
  return invoice;
}

async function settleRenewal(session: ClientSession, actor: FinanceActor, invoice: InvoiceDoc) {
  if (invoice.paidPaisa < invoice.totalPaisa || !invoice.lines.some(l => l.kind === 'SUBSCRIPTION') || !['NONE', 'ROLLED_BACK'].includes(invoice.renewalState)) return;
  const sub = await Subscription.findOne({ _id: invoice.subscriptionId, customerId: invoice.customerId, organizationId: actor.organizationId }).session(session);
  if (!sub || String(sub.packageId) !== String(invoice.packageId) || sub.activationAt > new Date()) {
    invoice.renewalState = 'NEEDS_REVIEW'; await invoice.save({ session });
    await notifyOwners(session, actor.organizationId, 'renewal-review:' + invoice._id, 'RECONCILIATION', 'Settled invoice requires subscription review: ' + invoice.number, String(invoice._id));
    return;
  }
  const before = sub.toObject();
  // One fully settled service invoice buys its snapshotted validity; expired service starts now.
  const expiry = new Date(Math.max(sub.expiresAt.getTime(), Date.now()) + invoice.durationDays! * DAY_MS);
  invoice.renewalPreviousExpiry = sub.expiresAt; invoice.renewalNewExpiry = expiry; invoice.renewedAt = new Date(); invoice.renewalState = 'APPLIED';
  sub.expiresAt = expiry;
  await sub.save({ session }); await invoice.save({ session });
  await financeAudit(session, actor, invoice.totalPaisa === 0 ? 'subscription.zero_invoice_renewed' : 'subscription.payment_renewed', String(invoice.customerId), before, { ...sub.toObject(), invoiceId: invoice._id }, (invoice.totalPaisa === 0 ? 'Authorized zero-charge service invoice settled: ' : 'Verified payment fully settled ') + invoice.number);
  await notify(session, actor.organizationId, String(invoice.customerId), 'renewed:' + invoice._id + ':' + expiry.toISOString(), 'SUBSCRIPTION_RENEWED', (invoice.totalPaisa === 0 ? 'Subscription renewed under zero-charge invoice ' : 'Subscription renewed after payment of ') + invoice.number, String(invoice._id));
}
export type PaymentInput = { customerId: string; key: string; amountPaisa: number; method: 'CASH' | 'EASYPAISA' | 'JAZZCASH' | 'BANK' | 'OTHER'; reference?: string; paidAt: string; allocations: { invoiceId: string; amountPaisa: number }[]; notes: string; reason: string; allowCredit: boolean };
async function allocate(session: ClientSession, actor: FinanceActor, customerId: string, allocations: PaymentInput['allocations']) {
  if (new Set(allocations.map(a => a.invoiceId)).size !== allocations.length) throw new ApiError(400, 'Duplicate invoice allocation');
  for (const allocation of allocations) {
    const invoice = await Invoice.findOne({ _id: allocation.invoiceId, organizationId: actor.organizationId, customerId, lifecycle: 'OPEN' }).session(session);
    if (!invoice) throw new ApiError(404, 'Invoice not found');
    if (allocation.amountPaisa > invoice.totalPaisa - invoice.paidPaisa) throw new ApiError(409, 'Allocation exceeds outstanding invoice balance');
    invoice.paidPaisa += allocation.amountPaisa;
    await invoice.save({ session }); await settleRenewal(session, actor, invoice);
  }
}
export async function recordPayment(session: ClientSession, actor: FinanceActor, input: PaymentInput, proof?: { id: string; imageHash: string }) {
  const requestHash = fingerprint({ customerId: input.customerId, amountPaisa: input.amountPaisa, method: input.method, reference: input.reference ? referenceKey(input.method, input.reference) : undefined, paidAt: input.paidAt, allocations: input.allocations, allowCredit: input.allowCredit });
  const customer = await lockCustomer(session, actor.organizationId, input.customerId);
  const existing = await Payment.findOne({ organizationId: actor.organizationId, key: input.key }).session(session);
  if (existing) {
    if (String(existing.customerId) !== input.customerId || existing.amountPaisa !== input.amountPaisa || (existing.requestHash && existing.requestHash !== requestHash)) throw new ApiError(409, 'Idempotency conflict');
    return existing;
  }
  const allocated = input.allocations.reduce((sum, a) => sum + a.amountPaisa, 0);
  if (allocated > input.amountPaisa || (!input.allowCredit && allocated !== input.amountPaisa)) throw new ApiError(400, 'Explicit customer credit authorization required for unallocated money');
  if (!['CASH'].includes(input.method) && !input.reference?.trim()) throw new ApiError(400, 'Transaction reference is required');
  const branding = await BusinessProfile.findOne({ organizationId: actor.organizationId }).select('+logo').session(session).lean();
  const [payment] = await Payment.create([{
    brandingSnapshot: branding ? { ...branding.details, logo: branding.logo?.toString('base64') } : { name: (await Organization.findById(actor.organizationId).session(session).select('name').lean())!.name },
    organizationId: actor.organizationId, customerId: input.customerId, customerName: customer.name, key: input.key, requestHash, receiptNumber: number('RCT'),
    amountPaisa: input.amountPaisa, creditPaisa: input.amountPaisa - allocated, method: input.method, reference: input.reference,
    referenceKey: input.reference?.trim() ? referenceKey(input.method, input.reference) : undefined,
    paidAt: new Date(input.paidAt), verifiedAt: new Date(), verifiedBy: actor.sub, allocations: input.allocations, notes: input.notes,
    source: proof ? 'SCREENSHOT_MANUALLY_VERIFIED' : 'OWNER_RECORDED', proofId: proof?.id, imageHash: proof?.imageHash,
  }], { session });
  await allocate(session, actor, input.customerId, input.allocations);
  await financeAudit(session, actor, 'finance.payment_verified', String(payment._id), null, payment.toObject(), input.reason);
  await notify(session, actor.organizationId, input.customerId, 'payment:' + payment._id, 'PAYMENT_APPROVED', 'Verified payment recorded: ' + payment.receiptNumber, String(payment._id));
  return payment;
}
export async function allocateCredit(actor: FinanceActor, id: string, allocations: PaymentInput['allocations'], key: string, reason: string) {
  const requestHash = fingerprint({ id, allocations });
  return financeTransaction(async session => {
    const payment = await Payment.findOne({ _id: id, organizationId: actor.organizationId, state: 'VERIFIED' }).session(session);
    if (!payment) throw new ApiError(404, 'Verified payment not found');
    await lockCustomer(session, actor.organizationId, String(payment.customerId));
    const prior = await FinancialAdjustment.findOne({ organizationId: actor.organizationId, key }).session(session);
    if (prior) { if (String(prior.paymentId) !== id || prior.requestHash !== requestHash) throw new ApiError(409, 'Idempotency conflict'); return; }
    const amount = allocations.reduce((sum, a) => sum + a.amountPaisa, 0);
    if (amount <= 0 || amount > payment.creditPaisa) throw new ApiError(400, 'Allocation exceeds available credit');
    const before = payment.toObject();
    await allocate(session, actor, String(payment.customerId), allocations);
    payment.creditPaisa -= amount; payment.allocations.push(...allocations.map(a => ({ invoiceId: new mongoose.Types.ObjectId(a.invoiceId), amountPaisa: a.amountPaisa })));
    await payment.save({ session });
    await FinancialAdjustment.create([{ organizationId: actor.organizationId, customerId: payment.customerId, paymentId: payment._id, kind: 'CREDIT_ALLOCATION', amountPaisa: amount, key, requestHash, actorId: actor.sub, reason, previous: before, next: payment.toObject() }], { session });
    await financeAudit(session, actor, 'finance.credit_allocated', id, before, payment.toObject(), reason);
  });
}
export async function reversePayment(actor: FinanceActor, id: string, reason: string) {
  return financeTransaction(async session => {
    const payment = await Payment.findOne({ _id: id, organizationId: actor.organizationId }).session(session);
    if (!payment) throw new ApiError(404, 'Payment not found');
    await lockCustomer(session, actor.organizationId, String(payment.customerId));
    if (payment.state === 'REVERSED') return;
    const before = payment.toObject();
    for (const allocation of payment.allocations) {
      const invoice = await Invoice.findOne({ _id: allocation.invoiceId, organizationId: actor.organizationId, customerId: payment.customerId }).session(session);
      if (!invoice || invoice.paidPaisa < allocation.amountPaisa) throw new ApiError(409, 'Financial reconciliation required');
      invoice.paidPaisa -= allocation.amountPaisa;
      if (['APPLIED', 'KEPT'].includes(invoice.renewalState)) invoice.renewalState = 'NEEDS_REVIEW';
      await invoice.save({ session });
    }
    payment.state = 'REVERSED'; payment.creditPaisa = 0; await payment.save({ session });
    await FinancialAdjustment.create([{ organizationId: actor.organizationId, customerId: payment.customerId, paymentId: payment._id, kind: 'REVERSAL', amountPaisa: payment.effectiveAmountPaisa ?? payment.amountPaisa, key: 'reverse:' + id, reason, actorId: actor.sub, previous: before, next: payment.toObject() }], { session });
    await financeAudit(session, actor, 'finance.payment_reversed', id, before, payment.toObject(), reason);
    await notifyOwners(session, actor.organizationId, 'reversed:' + id, 'RECONCILIATION', 'Payment reversed; review linked subscription expiry: ' + payment.receiptNumber, id);
    await notify(session, actor.organizationId, String(payment.customerId), 'reversed:' + id, 'PAYMENT_REVERSED', 'Payment reversed: ' + payment.receiptNumber + '. Reason: ' + reason, id);
  });
}
/** Original received amount stays immutable; a dated adjustment supplies the correction. */
export async function correctPayment(actor: FinanceActor, id: string, input: { key: string; amountPaisa: number; allocations: PaymentInput['allocations']; allowCredit: boolean; reason: string }) {
  const requestHash = fingerprint({ id, amountPaisa: input.amountPaisa, allocations: input.allocations, allowCredit: input.allowCredit });
  return financeTransaction(async session => {
    const payment = await Payment.findOne({ _id: id, organizationId: actor.organizationId, state: 'VERIFIED' }).session(session);
    if (!payment) throw new ApiError(404, 'Verified payment not found');
    await lockCustomer(session, actor.organizationId, String(payment.customerId));
    const retry = await FinancialAdjustment.findOne({ organizationId: actor.organizationId, key: input.key }).session(session);
    if (retry) { if (String(retry.paymentId) !== id || retry.requestHash !== requestHash) throw new ApiError(409, 'Idempotency conflict'); return; }
    const allocated = input.allocations.reduce((sum, a) => sum + a.amountPaisa, 0);
    if (new Set(input.allocations.map(a => a.invoiceId)).size !== input.allocations.length || allocated > input.amountPaisa || (!input.allowCredit && allocated !== input.amountPaisa)) throw new ApiError(400, 'Invalid correction allocation or unauthorized credit');
    const before = payment.toObject();
    const previous = new Map<string, number>();
    for (const a of payment.allocations) previous.set(String(a.invoiceId), (previous.get(String(a.invoiceId)) ?? 0) + a.amountPaisa);
    const next = new Map(input.allocations.map(a => [a.invoiceId, a.amountPaisa]));
    for (const invoiceId of new Set([...previous.keys(), ...next.keys()])) {
      const invoice = await Invoice.findOne({ _id: invoiceId, organizationId: actor.organizationId, customerId: payment.customerId, lifecycle: 'OPEN' }).session(session);
      if (!invoice) throw new ApiError(404, 'Open invoice not found');
      const delta = (next.get(invoiceId) ?? 0) - (previous.get(invoiceId) ?? 0);
      if (invoice.paidPaisa + delta < 0 || invoice.paidPaisa + delta > invoice.totalPaisa) throw new ApiError(409, 'Correction exceeds invoice balance');
      const wasPaid = invoice.paidPaisa === invoice.totalPaisa;
      invoice.paidPaisa += delta;
      if (wasPaid && invoice.paidPaisa < invoice.totalPaisa && ['APPLIED', 'KEPT'].includes(invoice.renewalState)) invoice.renewalState = 'NEEDS_REVIEW';
      await invoice.save({ session }); await settleRenewal(session, actor, invoice);
    }
    const signedDeltaPaisa = input.amountPaisa - (payment.effectiveAmountPaisa ?? payment.amountPaisa);
    payment.effectiveAmountPaisa = input.amountPaisa; payment.creditPaisa = input.amountPaisa - allocated;
    payment.allocations.splice(0, payment.allocations.length, ...input.allocations.map(a => ({ invoiceId: new mongoose.Types.ObjectId(a.invoiceId), amountPaisa: a.amountPaisa })));
    await payment.save({ session });
    await FinancialAdjustment.create([{ organizationId: actor.organizationId, customerId: payment.customerId, paymentId: payment._id, kind: 'AMOUNT_CORRECTION', amountPaisa: Math.abs(signedDeltaPaisa), signedDeltaPaisa, key: input.key, requestHash, actorId: actor.sub, reason: input.reason, previous: before, next: payment.toObject() }], { session });
    await financeAudit(session, actor, 'finance.payment_amount_corrected', id, before, payment.toObject(), input.reason);
    await notify(session, actor.organizationId, String(payment.customerId), 'correction:' + input.key, 'PAYMENT_ADJUSTED', 'Payment adjusted with reason: ' + input.reason, id);
  });
}
export async function reconcileInvoice(actor: FinanceActor, id: string, action: 'KEEP_EXPIRY' | 'RESTORE_EXPIRY', reason: string) {
  return financeTransaction(async session => {
    const invoice = await Invoice.findOne({ _id: id, organizationId: actor.organizationId, renewalState: 'NEEDS_REVIEW' }).session(session);
    if (!invoice) throw new ApiError(409, 'No unresolved renewal reconciliation');
    await lockCustomer(session, actor.organizationId, String(invoice.customerId));
    const sub = await Subscription.findOne({ _id: invoice.subscriptionId, organizationId: actor.organizationId, customerId: invoice.customerId }).session(session);
    const before = sub?.toObject();
    if (action === 'RESTORE_EXPIRY') {
      if (invoice.paidPaisa >= invoice.totalPaisa) throw new ApiError(409, 'A fully settled invoice requires keeping its service entitlement');
      if (!sub || !invoice.renewalPreviousExpiry || !invoice.renewalNewExpiry || sub.expiresAt.getTime() !== invoice.renewalNewExpiry.getTime()) throw new ApiError(409, 'Later subscription changes prevent safe expiry rollback; use subscription correction with a reason');
      sub.expiresAt = invoice.renewalPreviousExpiry; await sub.save({ session });
      invoice.renewalState = 'ROLLED_BACK';
    } else invoice.renewalState = 'KEPT';
    await invoice.save({ session });
    await financeAudit(session, actor, 'subscription.payment_reconciled', String(invoice.customerId), before, { subscription: sub?.toObject(), invoiceId: id, action }, reason);
  });
}

export async function runBillingCycle(organizationId: string, customerId: string) {
  return financeTransaction(async session => {
    if (!await Organization.exists({ _id: organizationId, status: 'ACTIVE' }).session(session)) return { generated: 0 };
    const customer = await lockCustomer(session, organizationId, customerId);
    const plan = await BillingPlan.findOne({ organizationId, customerId, enabled: true }).session(session);
    if (!plan || customer.status === 'ARCHIVED' || plan.nextCycleStart > new Date()) return { generated: 0 };
    const start = plan.nextCycleStart;
    const snapshot = plan.snapshot as Snapshot;
    const actor = { organizationId, sub: '' };
    const current = await Subscription.findOne({ _id: plan.subscriptionId, organizationId, customerId }).session(session);
    if (!current || String(current.packageId) !== String(snapshot.packageId) || current.monthlyPaisa !== snapshot.monthlyPaisa || current.discountPaisa !== snapshot.discountPaisa || current.durationDays !== snapshot.durationDays) {
      plan.enabled = false; await plan.save({ session });
      await notifyOwners(session, organizationId, 'billing-paused:' + plan._id + ':' + plan.revision, 'BILLING_REVIEW', 'Billing paused after package or fee change. Review and re-enable this customer billing plan.', customerId);
      await financeAudit(session, actor, 'finance.billing_plan_paused', customerId, { enabled: true }, { enabled: false }, 'Subscription differs from authorized billing snapshot');
      return { generated: 0 };
    }
    const end = new Date(start.getTime() + snapshot.durationDays * DAY_MS);
    const covering = await Invoice.findOne({ organizationId, customerId, subscriptionId: current._id, lifecycle: 'OPEN', periodStart: { $lt: end }, periodEnd: { $gt: start } }).sort({ periodEnd: -1 }).session(session);
    if (covering?.periodEnd) {
      plan.nextCycleStart = covering.periodEnd;
      await plan.save({ session });
      return { generated: 0 };
    }
    await createInvoice(session, actor, { customerId, key: 'cycle:' + plan._id + ':' + start.toISOString(), includeSubscription: true, includeInstallation: false, charges: [], fixedDiscountPaisa: 0, discountBps: 0, dueAt: new Date(start.getTime() + plan.dueDays * DAY_MS).toISOString(), periodStart: start.toISOString(), notes: 'Opt-in recurring billing; stored plan price. Outstanding debt remains on previous invoices.', reason: 'Authorized recurring billing cycle' }, snapshot);
    plan.nextCycleStart = new Date(start.getTime() + snapshot.durationDays * DAY_MS);
    await plan.save({ session });
    return { generated: 1 };
  });
}

export async function requestRenewalInvoice(organizationId: string, customerId: string, expectedExpiresAt?: string, ownerId?: string) {
  return financeTransaction(async session => {
    const customer = await lockCustomer(session, organizationId, customerId);
    if (customer.status !== 'ACTIVE' || !await Organization.exists({ _id: organizationId, status: 'ACTIVE' }).session(session)) throw new ApiError(409, 'Subscription is unavailable', 'RENEWAL_UNAVAILABLE');
    const subscription = await Subscription.findOne({ organizationId, customerId }).session(session);
    if (!subscription) throw new ApiError(409, 'Subscription is unavailable', 'RENEWAL_UNAVAILABLE');
    const scope = { organizationId, customerId, subscriptionId: subscription._id, packageId: subscription.packageId };
    const prior = await Invoice.findOne({ ...scope, lifecycle: 'OPEN', 'lines.kind': 'SUBSCRIPTION', $expr: { $lt: ['$paidPaisa', '$totalPaisa'] } }).sort({ dueAt: 1, _id: 1 }).session(session);
    if (prior) return prior;

    const now = Date.now();
    const expiresAt = subscription.expiresAt.getTime();
    const key = 'renewal:' + subscription.id + ':' + expiresAt;
    const requestedKey = expectedExpiresAt ? 'renewal:' + subscription.id + ':' + Date.parse(expectedExpiresAt) : key;
    const openRequest = await Invoice.findOne({ ...scope, key: { $regex: '^' + requestedKey + '(?::|$)' }, lifecycle: 'OPEN' }).session(session);
    if (openRequest) return openRequest;
    if ((expectedExpiresAt && Date.parse(expectedExpiresAt) !== expiresAt) || subscription.activationAt.getTime() > now || expiresAt > now + 3 * DAY_MS || subscription.monthlyPaisa <= subscription.discountPaisa) {
      throw new ApiError(409, 'This subscription needs no payable renewal now. Refresh or contact the owner.', 'RENEWAL_UNAVAILABLE');
    }

    const start = Math.max(expiresAt, now);
    const closed = await Invoice.findOne({ ...scope, lifecycle: { $in: ['CANCELLED', 'VOIDED'] }, key: { $regex: '^' + key + '(?::|$)' } }).sort({ _id: -1 }).session(session);
    const actor = { organizationId, sub: ownerId ?? '' };
    const invoice = await createInvoice(session, actor, {
      customerId, key: closed ? key + ':' + closed.id : key, includeSubscription: true,
      includeInstallation: false, charges: [], fixedDiscountPaisa: 0, discountBps: 0,
      periodStart: new Date(start).toISOString(), dueAt: new Date(start + 7 * DAY_MS).toISOString(),
      notes: '', reason: 'Requested the current subscription renewal',
    }, subscription);
    if (!ownerId) await AuditLog.create([{ organizationId, actorId: customer._id, actorName: customer.name, event: 'finance.renewal_bill_requested', targetId: invoice.id, newData: { subscriptionId: subscription.id }, reason: 'Customer requested their renewal invoice', correlationId: crypto.randomUUID() }], { session });
    return invoice;
  });
}

export async function approveProof(actor: FinanceActor, id: string, reason: string, allowCredit: boolean, verifiedAmountPaisa?: number, adjustmentReason?: string, reviewNotes?: string) {
  return financeTransaction(async session => {
    const proof = await PaymentProof.findOne({ _id: id, organizationId: actor.organizationId }).session(session);
    if (!proof) throw new ApiError(404, 'Payment proof not found');
    const amount = verifiedAmountPaisa ?? proof.amountPaisa;
    if (proof.status === 'APPROVED') {
      if (verifiedAmountPaisa !== undefined && amount !== (proof.verifiedAmountPaisa ?? proof.amountPaisa)) throw new ApiError(409, 'Use the audited payment correction workflow for an approved payment', 'PROOF_ALREADY_APPROVED');
      return { paymentId: String(proof.paymentId) };
    }
    if (amount !== proof.amountPaisa && !adjustmentReason) throw new ApiError(400, 'Explain why the verified amount differs from the submission', 'PROOF_ADJUSTMENT_REQUIRED');
    if (['REJECTED', 'CANCELLED'].includes(proof.status)) throw new ApiError(409, 'Closed payment proof cannot be approved');
    const invoice = await Invoice.findOne({ _id: proof.invoiceId, organizationId: actor.organizationId, customerId: proof.customerId, lifecycle: 'OPEN' }).session(session);
    if (!invoice || invoice.totalPaisa <= invoice.paidPaisa) throw new ApiError(409, 'Invoice has no outstanding balance');
    const payment = await recordPayment(session, actor, { customerId: String(proof.customerId), key: 'proof:' + proof._id, amountPaisa: amount, method: proof.method as PaymentInput['method'], reference: proof.reference, paidAt: proof.paidAt.toISOString(), allocations: [{ invoiceId: String(invoice._id), amountPaisa: Math.min(amount, invoice.totalPaisa - invoice.paidPaisa) }], notes: reviewNotes ?? reason, reason, allowCredit }, { id, imageHash: proof.imageHash });
    const previousReview = { status: proof.status, reviewReason: proof.reviewReason };
    proof.status = 'APPROVED'; proof.reviewReason = reason; proof.reviewedBy = new mongoose.Types.ObjectId(actor.sub); proof.reviewedAt = new Date(); proof.paymentId = payment._id;
    proof.verifiedAmountPaisa = amount;
    proof.adjustmentReason = amount === proof.amountPaisa ? undefined : adjustmentReason;
    proof.reviewNotes = reviewNotes;
    await proof.save({ session });
    await financeAudit(session, actor, 'finance.proof_approved', id, previousReview, { status: proof.status, paymentId: payment._id, submittedAmountPaisa: proof.amountPaisa, verifiedAmountPaisa: amount, adjustmentReason: proof.adjustmentReason, reviewNotes }, reason);
    return { paymentId: String(payment._id) };
  });
}
