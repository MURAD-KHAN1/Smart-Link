import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { requireAuth, requireFreshMfa, requireRole, requireSensitiveRead } from '../middleware/auth.js';
import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.js';
import { Invoice, Payment, PaymentProof, PaymentSettings, BillingPlan, Notification, FinancialClosing, FinancialAdjustment } from '../models/Finance.js';
import { Subscription } from '../models/Subscription.js';
import { User } from '../models/User.js';
import { Organization } from '../models/Organization.js';
import { allocateCredit, approveProof, correctPayment, createInvoice, financeAudit, financeTransaction, notify, notifyOwners, reconcileInvoice, recordPayment, requestRenewalInvoice, reversePayment, runBillingCycle } from '../services/financeService.js';
import { invoiceStatus, MAX_PAISA, referenceKey } from '../services/financeMath.js';
import { financialReport, csv, textPdf, brandedPdf } from '../services/financeReports.js';
import { privateImage, screenEvidence, localOcrStatus, classroomProofImage } from '../services/paymentEvidence.js';
import { enforceAccountLimit } from '../services/rateLimit.js';
import { AuditLog } from '../models/AuditLog.js';
import { BusinessProfile } from '../models/BusinessProfile.js';
import { DAY_MS } from '../services/subscriptionService.js';
import { currentExpiryReminderKeys, expiryReminderKeyPattern } from '../services/subscriptionReminders.js';

export const financeRouter = Router();
financeRouter.use(requireAuth);
financeRouter.use(async (req, _res, next) => {
  try { await enforceAccountLimit('finance-user:' + req.auth!.organizationId + ':' + req.auth!.sub, 90, 60000); next(); } catch (error) { next(error); }
});
financeRouter.use((req, res, next) => req.auth!.role === 'OWNER' ? requireSensitiveRead(req, res, next) : next());
const owner = [requireRole('OWNER'), requireFreshMfa];
const id = z.string().regex(/^[a-f\d]{24}$/i);
const key = z.string().min(8).max(180).regex(/^[a-zA-Z0-9:_-]+$/);
const reason = z.string().trim().min(3).max(500);
const money = z.number().int().min(0).max(MAX_PAISA);
const positiveMoney = money.refine(v => v > 0);
const date = z.iso.datetime({ offset: true });
const methods = z.enum(['CASH', 'EASYPAISA', 'JAZZCASH', 'BANK', 'OTHER']);
const proofMethods = z.enum(['EASYPAISA', 'JAZZCASH', 'BANK', 'OTHER']);
const allocation = z.object({ invoiceId: id, amountPaisa: positiveMoney }).strict();
const actor = (req: Request) => ({ organizationId: req.auth!.organizationId, sub: req.auth!.sub });
financeRouter.get('/ocr/status', requireRole('OWNER'), async (_req, res) => { res.json(await localOcrStatus()); });
const scope = (req: Request, customerId?: string) => ({ organizationId: req.auth!.organizationId, ...(req.auth!.role === 'CUSTOMER' ? { customerId: req.auth!.sub } : customerId ? { customerId } : {}) });
const safe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const paymentInput = z.object({ customerId: id, key, amountPaisa: positiveMoney, method: methods, reference: z.string().trim().max(120).optional(), paidAt: date, allocations: z.array(allocation).max(30), allowCredit: z.boolean().default(false), notes: z.string().trim().max(1000).default(''), reason, actualFundsConfirmed: z.literal(true) }).strict();
const invoiceInput = z.object({ customerId: id, key, includeSubscription: z.boolean().default(true), includeInstallation: z.boolean().default(false), charges: z.array(z.object({ description: z.string().trim().min(2).max(160), amountPaisa: positiveMoney }).strict()).max(20).default([]), fixedDiscountPaisa: money.default(0), discountBps: z.number().int().min(0).max(10000).default(0), dueAt: date, periodStart: date.optional(), notes: z.string().trim().max(1000).default(''), reason }).strict();
const proofBase = z.object({ invoiceId: id, key, amountPaisa: positiveMoney, paidAt: date }).strict();
const proofInput = proofBase.extend({ method: proofMethods, reference: z.string().trim().min(3).max(120),
  image: z.string().max(1400000), notes: z.string().trim().max(1000).default('') });
async function parseProof(body: unknown) {
  if (env.NODE_ENV !== 'demo') return proofInput.parse(body);
  const input = proofBase.parse(body);
  const reference = 'DEMO-' + crypto.createHash('sha256').update(input.key).digest('hex').slice(0, 16).toUpperCase();
  return { ...input, method: 'OTHER' as const, reference, image: await classroomProofImage(reference, input.amountPaisa), notes: '' };
}

const listing = z.object({ customerId: id.optional(), page: z.number().int().min(1).max(10000).default(1), search: z.string().trim().max(80).default(''), status: z.string().max(30).default('ALL'), method: methods.optional(), sort: z.enum(['newest', 'oldest', 'due', 'amount']).default('newest') }).strict();

financeRouter.post('/invoices', ...owner, async (req, res) => {
  const input = invoiceInput.parse(req.body);
  const invoice = await financeTransaction(session => createInvoice(session, actor(req), input));
  res.status(201).json({ id: String(invoice!._id), number: invoice!.number });
});
financeRouter.post('/invoices/renewal', requireRole('CUSTOMER'), async (req, res) => {
  const { expectedExpiresAt } = z.object({ expectedExpiresAt: date }).strict().parse(req.body);
  const { organizationId, sub } = req.auth!;
  const invoice = await requestRenewalInvoice(organizationId, sub, expectedExpiresAt);
  res.json({ id: invoice.id, number: invoice.number, outstandingPaisa: invoice.totalPaisa - invoice.paidPaisa });
});
financeRouter.post('/customers/:id/renewal-invoice', ...owner, async (req, res) => {
  z.object({}).strict().parse(req.body ?? {});
  const { organizationId, sub } = req.auth!;
  const invoice = await requestRenewalInvoice(organizationId, id.parse(req.params.id), undefined, sub);
  res.json({ id: invoice.id, number: invoice.number, outstandingPaisa: invoice.totalPaisa - invoice.paidPaisa });
});
financeRouter.post('/renewal-candidates', requireRole('OWNER'), async (req, res) => {
  const { page } = z.object({ page: z.number().int().min(1).max(10000).default(1) }).strict().parse(req.body ?? {});
  const organizationId = new mongoose.Types.ObjectId(req.auth!.organizationId);
  const now = new Date();
  const candidates = await Subscription.aggregate([
    { $match: { organizationId, activationAt: { $lte: now }, expiresAt: { $lte: new Date(now.getTime() + 3 * DAY_MS) }, $expr: { $gt: ['$monthlyPaisa', { $ifNull: ['$discountPaisa', 0] }] } } },
    { $lookup: { from: User.collection.name, localField: 'customerId', foreignField: '_id', pipeline: [{ $match: { organizationId, role: 'CUSTOMER', status: 'ACTIVE' } }, { $project: { name: 1 } }], as: 'customer' } },
    { $unwind: '$customer' },
    { $sort: { expiresAt: 1, _id: 1 } },
    { $skip: (page - 1) * 20 }, { $limit: 21 },
    { $lookup: { from: Invoice.collection.name, let: { subscription: '$_id', customer: '$customerId', package: '$packageId' }, pipeline: [
      { $match: { organizationId, lifecycle: 'OPEN', 'lines.kind': 'SUBSCRIPTION', $expr: { $and: [
        { $eq: ['$subscriptionId', '$$subscription'] }, { $eq: ['$customerId', '$$customer'] }, { $eq: ['$packageId', '$$package'] }, { $gt: ['$totalPaisa', '$paidPaisa'] },
      ] } } },
      { $limit: 1 }, { $project: { _id: 1 } },
    ], as: 'payable' } },
    { $project: { _id: 0, customerId: { $toString: '$customerId' }, name: '$customer.name', packageName: 1, expiresAt: 1, expired: { $lte: ['$expiresAt', now] }, hasPayableInvoice: { $gt: [{ $size: '$payable' }, 0] } } },
  ]);
  res.json({ candidates: candidates.slice(0, 20), hasMore: candidates.length > 20 });
});
financeRouter.post('/invoices/list', async (req, res) => {
  const input = listing.parse(req.body ?? {});
  const filter = scope(req, input.customerId);
  const org = new mongoose.Types.ObjectId(filter.organizationId);
  const match = { organizationId: org, ...('customerId' in filter ? { customerId: new mongoose.Types.ObjectId(filter.customerId) } : {}), ...(input.search ? { $or: [{ number: { $regex: safe(input.search), $options: 'i' } }, { customerName: { $regex: safe(input.search), $options: 'i' } }] } : {}) };
  const status = { $switch: { branches: [
    { case: { $ne: ['$lifecycle', 'OPEN'] }, then: '$lifecycle' }, { case: { $gte: ['$paidPaisa', '$totalPaisa'] }, then: 'PAID' },
    { case: { $gt: ['$paidPaisa', 0] }, then: 'PARTIALLY_PAID' }, { case: { $lt: ['$dueAt', new Date()] }, then: 'OVERDUE' },
  ], default: 'UNPAID' } };
  const order: Record<string, 1 | -1> = input.sort === 'due' ? { dueAt: 1, _id: 1 } : input.sort === 'amount' ? { totalPaisa: -1, _id: -1 } : { _id: input.sort === 'oldest' ? 1 : -1 };
  const result = await Invoice.aggregate([{ $match: match }, { $addFields: { status, outstandingPaisa: { $cond: [{ $eq: ['$lifecycle', 'OPEN'] }, { $subtract: ['$totalPaisa', '$paidPaisa'] }, 0] }, overdue: { $and: [{ $eq: ['$lifecycle', 'OPEN'] }, { $lt: ['$dueAt', new Date()] }, { $lt: ['$paidPaisa', '$totalPaisa'] }] } } }, ...(input.status === 'ALL' ? [] : [{ $match: input.status === 'OVERDUE' ? { overdue: true } : input.status === 'OUTSTANDING' ? { outstandingPaisa: { $gt: 0 } } : { status: input.status } }]), { $sort: order }, { $facet: { rows: [{ $skip: (input.page - 1) * 20 }, { $limit: 20 }], count: [{ $count: 'total' }] } }]);
  res.json({ invoices: result[0].rows.map((i: { _id: mongoose.Types.ObjectId }) => ({ ...i, id: String(i._id) })), total: result[0].count[0]?.total ?? 0, page: input.page });
});
financeRouter.get('/invoices/:id', async (req, res) => {
  const invoice = await Invoice.findOne({ _id: id.parse(req.params.id), ...scope(req) }).lean();
  if (!invoice) throw new ApiError(404, 'Invoice not found', 'INVOICE_NOT_FOUND');
  const { number, customerId, customerName, packageName, monthlyPaisa, packageDiscountPaisa, periodStart, periodEnd, paidPaisa, totalPaisa, dueAt, issuedAt, lines, renewalState } = invoice;
  res.json({ invoice: {
    id: String(invoice._id), number, customerId: String(customerId), customerName, packageName,
    monthlyPaisa, packageDiscountPaisa, periodStart, periodEnd, paidPaisa, totalPaisa, dueAt, issuedAt, lines, renewalState, status: invoiceStatus(invoice),
    outstandingPaisa: invoice.lifecycle === 'OPEN' ? Math.max(0, totalPaisa - paidPaisa) : 0,
  } });
});
financeRouter.post('/invoices/:id/status', ...owner, async (req, res) => {
  const invoiceId = id.parse(req.params.id); const input = z.object({ status: z.enum(['CANCELLED', 'VOIDED']), reason }).strict().parse(req.body);
  await financeTransaction(async session => {
    const invoice = await Invoice.findOne({ _id: invoiceId, organizationId: req.auth!.organizationId }).session(session);
    if (!invoice) throw new ApiError(404, 'Invoice not found');
    if (invoice.paidPaisa > 0 || ['APPLIED', 'NEEDS_REVIEW'].includes(invoice.renewalState)) throw new ApiError(409, 'Reverse and reconcile settled payments before closing an invoice');
    const previous = invoice.toObject(); invoice.lifecycle = input.status; await invoice.save({ session });
    await financeAudit(session, actor(req), 'finance.invoice_' + input.status.toLowerCase(), invoiceId, previous, invoice.toObject(), input.reason);
    await notify(session, req.auth!.organizationId, String(invoice.customerId), 'invoice-status:' + invoiceId + ':' + input.status, 'INVOICE_STATUS', invoice.number + ' ' + input.status.toLowerCase(), invoiceId);
  }); res.status(204).end();
});
financeRouter.post('/invoices/:id/reconcile', ...owner, async (req, res) => {
  const input = z.object({ action: z.enum(['KEEP_EXPIRY', 'RESTORE_EXPIRY']), reason }).strict().parse(req.body);
  await reconcileInvoice(actor(req), id.parse(req.params.id), input.action, input.reason); res.status(204).end();
});
financeRouter.post('/payments', ...owner, async (req, res) => {
  const input = paymentInput.parse(req.body);
  if (env.NODE_ENV === 'demo' && (!['CASH', 'OTHER'].includes(input.method) || input.reference)) {
    throw new ApiError(400, 'Use a simulated payment method without a real transaction reference');
  }
  if (new Date(input.paidAt).getTime() > Date.now() + 60000) throw new ApiError(400, 'Payment date cannot be in the future');
  const payment = await financeTransaction(session => recordPayment(session, actor(req), input));
  res.status(201).json({ id: String(payment!._id), receiptNumber: payment!.receiptNumber });
});
financeRouter.post('/payments/list', async (req, res) => {
  const input = listing.parse(req.body ?? {});
  const filter: Record<string, unknown> = { ...scope(req, input.customerId), ...(input.status === 'ALL' ? {} : { state: input.status }), ...(input.method ? { method: input.method } : {}), ...(input.search ? { $or: [{ receiptNumber: { $regex: safe(input.search), $options: 'i' } }, { reference: { $regex: safe(input.search), $options: 'i' } }, { customerName: { $regex: safe(input.search), $options: 'i' } }] } : {}) };
  const payments = await Payment.find(filter).sort({ _id: input.sort === 'oldest' ? 1 : -1 }).skip((input.page - 1) * 20).limit(20).lean();
  const invoiceIds = payments.flatMap(payment => payment.allocations.map(allocation => allocation.invoiceId));
  const invoices = await Invoice.find({ ...scope(req, input.customerId), _id: { $in: invoiceIds } }).select('number customerId').lean();
  const byId = new Map(invoices.map(invoice => [String(invoice._id), invoice]));
  const verifiers = await User.find({ organizationId: req.auth!.organizationId, role: 'OWNER', _id: { $in: payments.map(payment => payment.verifiedBy) } }).select('name').lean();
  const verifierNames = new Map(verifiers.map(verifier => [String(verifier._id), verifier.name]));
  res.json({ payments: payments.map(p => ({ ...p, id: String(p._id), verifierName: verifierNames.get(String(p.verifiedBy)), allocations: p.allocations.map(allocation => {
    const invoice = byId.get(String(allocation.invoiceId));
    return { ...allocation, invoiceNumber: invoice && invoice.customerId.equals(p.customerId) ? invoice.number : undefined };
  }) })), total: await Payment.countDocuments(filter), page: input.page });
});
financeRouter.post('/payments/:id/reverse', ...owner, async (req, res) => { const input = z.object({ reason }).strict().parse(req.body); await reversePayment(actor(req), id.parse(req.params.id), input.reason); res.status(204).end(); });
financeRouter.post('/payments/:id/allocate', ...owner, async (req, res) => { const input = z.object({ key, allocations: z.array(allocation).min(1).max(30), reason }).strict().parse(req.body); await allocateCredit(actor(req), id.parse(req.params.id), input.allocations, input.key, input.reason); res.status(204).end(); });
financeRouter.post('/payments/:id/correct', ...owner, async (req, res) => {
  const input = z.object({ key, amountPaisa: positiveMoney, allocations: z.array(allocation).max(30), allowCredit: z.boolean().default(false), reason, actualFundsConfirmed: z.literal(true) }).strict().parse(req.body);
  await correctPayment(actor(req), id.parse(req.params.id), input); res.status(204).end();
});
financeRouter.post('/payments/:id/adjust-note', ...owner, async (req, res) => {
  const paymentId = id.parse(req.params.id); const input = z.object({ key, notes: z.string().trim().max(1000), reason }).strict().parse(req.body);
  await financeTransaction(async session => {
    const payment = await Payment.findOne({ _id: paymentId, organizationId: req.auth!.organizationId }).session(session);
    if (!payment) throw new ApiError(404, 'Payment not found');
    if (await FinancialAdjustment.exists({ organizationId: req.auth!.organizationId, key: input.key }).session(session)) return;
    const before = payment.notes; payment.notes = input.notes; await payment.save({ session });
    await FinancialAdjustment.create([{ organizationId: req.auth!.organizationId, customerId: payment.customerId, paymentId, kind: 'NOTE_CORRECTION', key: input.key, amountPaisa: 0, reason: input.reason, actorId: req.auth!.sub, previous: { notes: before }, next: { notes: input.notes } }], { session });
    await financeAudit(session, actor(req), 'finance.payment_note_corrected', paymentId, { notes: before }, { notes: input.notes }, input.reason);
  }); res.status(204).end();
});

financeRouter.get('/settings', async (req, res) => {
  const settings = await PaymentSettings.findOne({ organizationId: req.auth!.organizationId }).lean();
  const hasQr = !!await PaymentSettings.exists({ organizationId: req.auth!.organizationId, qrImage: { $exists: true } });
  res.json({ settings: { ...(settings ?? { enabledMethods: ['CASH'] }), hasQr }, providerApisConnected: false });
});
financeRouter.get('/settings/qr', async (req, res) => {
  const settings = await PaymentSettings.findOne({ organizationId: req.auth!.organizationId }).select('+qrImage').lean();
  if (!settings?.qrImage) throw new ApiError(404, 'QR image not configured');
  res.json({ image: settings.qrImage.toString('base64'), mime: 'image/jpeg' });
});
financeRouter.post('/settings', ...owner, async (req, res) => {
  const text = z.string().trim().max(180).default('');
  const input = z.object({ enabledMethods: z.array(methods).min(1).max(5), easypaisaName: text, easypaisaNumber: text, jazzcashName: text, jazzcashNumber: text, bankName: text, accountTitle: text, accountNumber: text, businessContact: text, instructions: z.string().trim().max(1500).default(''), qrImage: z.string().max(1400000).optional(), removeQr: z.boolean().default(false), reason }).strict().parse(req.body);
  if (new Set(input.enabledMethods).size !== input.enabledMethods.length || (input.enabledMethods.includes('EASYPAISA') && (!input.easypaisaName || !input.easypaisaNumber)) || (input.enabledMethods.includes('JAZZCASH') && (!input.jazzcashName || !input.jazzcashNumber)) || (input.enabledMethods.includes('BANK') && (!input.bankName || !input.accountTitle || !input.accountNumber))) throw new ApiError(400, 'Complete the enabled receiving accounts');
  const image = input.qrImage ? await privateImage(input.qrImage) : null;
  if (input.removeQr && image) throw new ApiError(400, 'Choose QR replacement or removal, not both');
  const { reason: changeReason, removeQr } = input;
  const values = { enabledMethods: input.enabledMethods, easypaisaName: input.easypaisaName, easypaisaNumber: input.easypaisaNumber, jazzcashName: input.jazzcashName, jazzcashNumber: input.jazzcashNumber, bankName: input.bankName, accountTitle: input.accountTitle, accountNumber: input.accountNumber, businessContact: input.businessContact, instructions: input.instructions };
  await financeTransaction(async session => {
    const previous = await PaymentSettings.findOne({ organizationId: req.auth!.organizationId }).session(session).lean();
    await PaymentSettings.findOneAndUpdate({ organizationId: req.auth!.organizationId }, { $set: { ...values, ...(image ? { qrImage: image.image } : {}) }, ...(removeQr ? { $unset: { qrImage: 1 } } : {}) }, { session, upsert: true });
    await financeAudit(session, actor(req), 'finance.receiving_accounts_updated', req.auth!.organizationId, previous, { ...values, qrChanged: !!image || removeQr }, changeReason);
  }); res.status(204).end();
});

financeRouter.post('/proofs', requireRole('CUSTOMER'), async (req, res) => {
  await enforceAccountLimit('proof:' + req.auth!.organizationId + ':' + req.auth!.sub, 15, 3600000);
  const input = await parseProof(req.body);
  const previous = await PaymentProof.findOne({ ...scope(req), key: input.key }).lean();
  const originalHash = crypto.createHash('sha256').update(Buffer.from(input.image, 'base64')).digest('hex');
  const normalizedReference = referenceKey(input.method, input.reference);
  const sameRequest = (row: { invoiceId: mongoose.Types.ObjectId; method: string; amountPaisa: number; referenceKey: string; paidAt: Date; originalHash: string; notes?: string | null }) => String(row.invoiceId) === input.invoiceId && row.method === input.method && row.amountPaisa === input.amountPaisa && row.referenceKey === normalizedReference && row.paidAt.getTime() === Date.parse(input.paidAt) && row.originalHash === originalHash && (row.notes ?? '') === input.notes;
  if (previous) { if (!sameRequest(previous)) throw new ApiError(409, 'Idempotency conflict'); res.json({ id: String(previous._id), status: previous.status }); return; }
  if (new Date(input.paidAt).getTime() > Date.now() + 60000) throw new ApiError(400, 'Payment date cannot be in the future');
  const invoice = await Invoice.findOne({ _id: input.invoiceId, ...scope(req), lifecycle: 'OPEN' }).lean();
  if (!invoice || invoice.paidPaisa >= invoice.totalPaisa) throw new ApiError(404, 'Outstanding invoice not found', 'INVOICE_NOT_PAYABLE');
  const settings = await PaymentSettings.findOne({ organizationId: req.auth!.organizationId }).lean();
  if (!settings?.enabledMethods.includes(input.method)) throw new ApiError(400, 'Payment method is not enabled by your organization', 'PAYMENT_METHOD_DISABLED');
  const image = await privateImage(input.image); const screening = await screenEvidence(req.auth!.organizationId, input, image);
  const proof = await financeTransaction(async session => {
    // Serialize submissions for this customer, including simultaneous retries.
    const customer = await User.findOneAndUpdate({ _id: req.auth!.sub, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: 'ACTIVE' }, { $inc: { subscriptionRevision: 1 } }, { session });
    if (!customer) throw new ApiError(403, 'Customer unavailable');
    const retry = await PaymentProof.findOne({ ...scope(req), key: input.key }).session(session); if (retry) { if (!sameRequest(retry)) throw new ApiError(409, 'Idempotency conflict'); return retry; }
    const current = await Invoice.findOne({ _id: invoice._id, ...scope(req), lifecycle: 'OPEN' }).session(session).lean();
    if (!current || current.paidPaisa >= current.totalPaisa) throw new ApiError(404, 'Outstanding invoice not found', 'INVOICE_NOT_PAYABLE');
    const active = await PaymentSettings.exists({ organizationId: req.auth!.organizationId, enabledMethods: input.method }).session(session);
    if (!active) throw new ApiError(400, 'Payment method is no longer enabled', 'PAYMENT_METHOD_DISABLED');
    const duplicate = await PaymentProof.exists({
      ...scope(req), status: { $in: ['SUBMITTED', 'UNDER_REVIEW', 'NEEDS_VERIFICATION', 'SUSPICIOUS', 'APPROVED'] },
      $or: [{ imageHash: image.imageHash }, { referenceKey: normalizedReference, method: input.method }],
    }).session(session);
    if (duplicate) throw new ApiError(409, 'Screenshot or reference already submitted', 'DUPLICATE_PAYMENT_PROOF');
    const warnings = [...screening.warnings];
    if (input.amountPaisa > current.totalPaisa - current.paidPaisa) warnings.push('Amount exceeds outstanding invoice; explicit owner credit allocation is required');
    const [row] = await PaymentProof.create([{ ...scope(req), customerName: customer.name, invoiceId: current._id, invoiceNumber: current.number, key: input.key, method: input.method, amountPaisa: input.amountPaisa, reference: input.reference, referenceKey: normalizedReference, paidAt: new Date(input.paidAt), notes: input.notes, ...image, screening: { ...screening, warnings }, status: warnings.some(w => /already exists|Identical|differs|incomplete/.test(w)) ? 'SUSPICIOUS' : screening.ocrAvailable ? 'SUBMITTED' : 'NEEDS_VERIFICATION' }], { session });
    await AuditLog.create([{ organizationId: req.auth!.organizationId, actorId: customer._id, actorName: customer.name, event: 'finance.proof_submitted', targetId: String(row._id), previousData: null, newData: { invoiceId: invoice._id, amountPaisa: row.amountPaisa, method: row.method, reference: row.reference, imageHash: row.imageHash, status: row.status }, reason: 'Customer submitted private payment evidence for manual verification' }], { session });
    await Notification.updateOne({ organizationId: req.auth!.organizationId, userId: req.auth!.sub, key: 'proof:' + row._id }, { $setOnInsert: { type: 'PAYMENT_SUBMITTED', message: 'Payment evidence submitted for ' + invoice.number, targetId: String(row._id) } }, { upsert: true, session });
    await notifyOwners(session, req.auth!.organizationId, 'proof:' + row._id, 'PAYMENT_REVIEW', 'Review payment proof from ' + customer.name, String(row._id));
    return row;
  }); res.status(201).json({ id: String(proof!._id), status: proof!.status });
});
financeRouter.post('/proofs/list', async (req, res) => {
  const input = listing.parse(req.body ?? {}); const filter: Record<string, unknown> = { ...scope(req, input.customerId), ...(input.status === 'ALL' ? {} : { status: input.status }), ...(input.method ? { method: input.method } : {}), ...(input.search ? { $or: [{ customerName: { $regex: safe(input.search), $options: 'i' } }, { reference: { $regex: safe(input.search), $options: 'i' } }, { invoiceNumber: { $regex: safe(input.search), $options: 'i' } }] } : {}) };
  const rows = await PaymentProof.find(filter).sort({ _id: input.sort === 'oldest' ? 1 : -1 }).skip((input.page - 1) * 20).limit(20).lean();
  const invoices = await Invoice.find({ ...scope(req, input.customerId), _id: { $in: rows.map(row => row.invoiceId) } }).select('customerId packageName totalPaisa paidPaisa lifecycle').lean();
  const byId = new Map(invoices.map(invoice => [String(invoice._id), invoice]));
  const reviewers = await User.find({ organizationId: req.auth!.organizationId, role: 'OWNER', _id: { $in: rows.flatMap(row => row.reviewedBy ? [row.reviewedBy] : []) } }).select('name').lean();
  const reviewerNames = new Map(reviewers.map(reviewer => [String(reviewer._id), reviewer.name]));
  const proofs = rows.map(p => {
    const linked = byId.get(String(p.invoiceId));
    const invoice = linked?.customerId.equals(p.customerId) ? linked : undefined;
    return { ...p, id: String(p._id), packageName: invoice?.packageName, invoiceTotalPaisa: invoice?.totalPaisa, invoicePaidPaisa: invoice?.paidPaisa, reviewerName: p.reviewedBy ? reviewerNames.get(String(p.reviewedBy)) : undefined, outstandingPaisa: invoice?.lifecycle === 'OPEN' ? invoice.totalPaisa - invoice.paidPaisa : 0 };
  });
  res.json({ proofs, total: await PaymentProof.countDocuments(filter), page: input.page });
});
financeRouter.get('/proofs/:id/image', async (req, res) => {
  const proof = await PaymentProof.findOne({ _id: id.parse(req.params.id), ...scope(req) }).select('+image').lean();
  if (!proof) throw new ApiError(404, 'Payment proof not found');
  res.json({ image: proof.image.toString('base64'), mime: 'image/jpeg' });
});
financeRouter.post('/proofs/:id/review', ...owner, async (req, res) => {
  const proofId = id.parse(req.params.id); const input = z.object({ action: z.enum(['UNDER_REVIEW', 'NEEDS_VERIFICATION', 'SUSPICIOUS', 'APPROVED', 'REJECTED']), reason, actualFundsConfirmed: z.boolean().default(false), allowCredit: z.boolean().default(false), verifiedAmountPaisa: positiveMoney.optional(), adjustmentReason: reason.optional(), reviewNotes: z.string().trim().max(1000).optional() }).strict().parse(req.body);
  if (input.action === 'APPROVED') { if (!input.actualFundsConfirmed) throw new ApiError(400, 'Verify actual received funds before approval'); res.json(await approveProof(actor(req), proofId, input.reason, input.allowCredit, input.verifiedAmountPaisa, input.adjustmentReason, input.reviewNotes)); return; }
  await financeTransaction(async session => {
    const proof = await PaymentProof.findOne({ _id: proofId, organizationId: req.auth!.organizationId }).session(session);
    if (!proof) throw new ApiError(404, 'Payment proof not found');
    if (['APPROVED', 'REJECTED', 'CANCELLED'].includes(proof.status)) throw new ApiError(409, 'Payment proof is closed');
    const previous = { status: proof.status, reviewReason: proof.reviewReason }; proof.status = input.action; proof.reviewReason = input.reason; proof.reviewNotes = input.reviewNotes; proof.reviewedAt = new Date(); proof.reviewedBy = new mongoose.Types.ObjectId(req.auth!.sub); await proof.save({ session });
    await financeAudit(session, actor(req), 'finance.proof_reviewed', proofId, previous, { status: proof.status, reviewReason: proof.reviewReason, reviewNotes: proof.reviewNotes }, input.reason);
    await notify(session, req.auth!.organizationId, String(proof.customerId), 'review:' + proofId + ':' + proof.status + ':' + proof.reviewedAt.toISOString(), 'PAYMENT_' + proof.status, 'Payment evidence ' + proof.status.toLowerCase() + ': ' + input.reason, proofId);
  }); res.status(204).end();
});
financeRouter.post('/proofs/:id/cancel', requireRole('CUSTOMER'), async (req, res) => {
  const input = z.object({ reason }).strict().parse(req.body); const proofId = id.parse(req.params.id);
  await financeTransaction(async session => {
    const proof = await PaymentProof.findOne({ _id: proofId, ...scope(req) }).session(session);
    if (!proof) throw new ApiError(404, 'Payment proof not found');
    if (!['SUBMITTED', 'NEEDS_VERIFICATION'].includes(proof.status)) throw new ApiError(409, 'This request cannot be cancelled');
    const previous = proof.status; proof.status = 'CANCELLED'; proof.reviewReason = input.reason; await proof.save({ session });
    await AuditCustomerCancellation(session, req, proofId, previous, input.reason);
  }); res.status(204).end();
});
async function AuditCustomerCancellation(session: mongoose.ClientSession, req: Request, proofId: string, previous: string, reason: string) {
  await AuditLog.create([{ organizationId: req.auth!.organizationId, actorId: req.auth!.sub, targetId: proofId, event: 'finance.proof_cancelled', previousData: { status: previous }, newData: { status: 'CANCELLED' }, reason }], { session });
}
financeRouter.post('/subscription-history/list', async (req, res) => {
  const input = z.object({ customerId: id.optional(), page: z.number().int().min(1).max(10000).default(1) }).strict().parse(req.body ?? {});
  const customerId = req.auth!.role === 'CUSTOMER' ? req.auth!.sub : input.customerId;
  if (!customerId || !await User.exists({ _id: customerId, organizationId: req.auth!.organizationId, role: 'CUSTOMER' })) throw new ApiError(404, 'Customer not found');
  const filter = { organizationId: req.auth!.organizationId, targetId: customerId, event: { $in: ['subscription.assigned', 'subscription.changed', 'subscription.renew', 'subscription.extend', 'subscription.correct', 'subscription.payment_renewed', 'subscription.payment_reconciled', 'subscription.zero_invoice_renewed'] } };
  const events = await AuditLog.find(filter).sort({ _id: -1 }).skip((input.page - 1) * 20).limit(20).lean();
  res.json({ events: events.map(e => ({ id: String(e._id), action: e.event, actorName: e.actorName, timestamp: e.createdAt, reason: e.reason, previous: e.previousData, next: e.newData })), total: await AuditLog.countDocuments(filter) });
});

financeRouter.post('/billing-plan', ...owner, async (req, res) => {
  const input = z.object({ customerId: id, enabled: z.boolean(), startAt: date, dueDays: z.number().int().min(0).max(90).default(7), acknowledgeCatchUp: z.literal(true), reason }).strict().parse(req.body);
  await financeTransaction(async session => {
    const sub = await Subscription.findOne({ organizationId: req.auth!.organizationId, customerId: input.customerId }).session(session);
    const customer = await User.findOneAndUpdate({ _id: input.customerId, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } }, { $inc: { subscriptionRevision: 1 } }, { session });
    if (!sub || !customer) throw new ApiError(404, 'Assigned subscription not found');
    const previous = await BillingPlan.findOne({ organizationId: req.auth!.organizationId, customerId: input.customerId }).session(session);
    const next = await BillingPlan.findOneAndUpdate({ organizationId: req.auth!.organizationId, customerId: input.customerId }, { $set: { subscriptionId: sub._id, enabled: input.enabled, nextCycleStart: new Date(input.startAt), dueDays: input.dueDays, snapshot: sub.toObject() }, $inc: { revision: 1 } }, { upsert: true, returnDocument: 'after', session });
    await financeAudit(session, actor(req), 'finance.billing_plan_updated', input.customerId, previous?.toObject(), next?.toObject(), input.reason);
  }); res.status(204).end();
});
financeRouter.post('/billing-plan/list', ...owner, async (req, res) => { const input = z.object({ customerId: id }).strict().parse(req.body); res.json({ plan: await BillingPlan.findOne({ organizationId: req.auth!.organizationId, customerId: input.customerId }).lean() }); });
financeRouter.post('/billing/run', ...owner, async (req, res) => { const input = z.object({ customerId: id }).strict().parse(req.body); let generated = 0; for (let i = 0; i < 12; i++) { const result = await runBillingCycle(req.auth!.organizationId, input.customerId); if (!result?.generated) break; generated += result.generated; } res.json({ generated, batchLimit: 12 }); });

const rangeInput = z.object({ start: date, end: date, customerId: id.optional() }).strict();
function range(body: unknown) { const input = rangeInput.parse(body); const start = new Date(input.start), end = new Date(input.end); if (end <= start || end.getTime() - start.getTime() > 3660 * 86400000) throw new ApiError(400, 'Choose a valid range of at most ten years'); return { ...input, start, end }; }
financeRouter.post('/reports', async (req, res) => { const input = range(req.body); res.json(await financialReport(req.auth!.organizationId, input.start, input.end, req.auth!.role === 'CUSTOMER' ? req.auth!.sub : input.customerId)); });
financeRouter.post('/documents/report', ...owner, async (req, res) => {
  const input = z.object({ kind: z.enum(['DAILY', 'MONTHLY', 'YEARLY', 'OUTSTANDING', 'STATEMENT', 'SUBSCRIPTION_HISTORY']), start: date, end: date, customerId: id.optional() }).strict().parse(req.body);
  const selected = range({ start: input.start, end: input.end, customerId: input.customerId });
  if (['STATEMENT', 'SUBSCRIPTION_HISTORY'].includes(input.kind) && !input.customerId) throw new ApiError(400, 'Select a customer');
  if (input.customerId && !await User.exists({ _id: input.customerId, organizationId: req.auth!.organizationId, role: 'CUSTOMER' })) throw new ApiError(404, 'Customer not found');
  const maxDays = input.kind === 'DAILY' ? 1 : input.kind === 'MONTHLY' ? 31 : input.kind === 'YEARLY' ? 366 : 3660;
  if (selected.end.getTime() - selected.start.getTime() > maxDays * 86400000) throw new ApiError(400, 'Date range is too long for this document');
  const profile = await BusinessProfile.findOne({ organizationId: req.auth!.organizationId }).select('+logo').lean();
  const org = await Organization.findById(req.auth!.organizationId).lean();
  const branding = profile ? { ...profile.details, logo: profile.logo?.toString('base64') } : { name: org!.name };
  const documentNumber = 'RPT-' + crypto.randomUUID().toUpperCase();
  const lines = [`Document: ${documentNumber}`, `Generated: ${new Date().toISOString()}`, `Period: ${input.start} to ${input.end} (end excluded)`, 'Timezone: Asia/Karachi; currency: PKR'];
  const pkr = (value: number) => (value / 100).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (input.kind === 'SUBSCRIPTION_HISTORY') {
    const events = await AuditLog.find({ organizationId: req.auth!.organizationId, targetId: input.customerId, event: /^subscription\./, createdAt: { $gte: selected.start, $lt: selected.end } }).sort({ createdAt: 1 }).limit(1001).lean();
    if (events.length > 1000) throw new ApiError(400, 'Choose a smaller date range');
    lines.push(`Customer: ${input.customerId}`, 'Subscription activity history', ...events.map(e => `${e.createdAt.toISOString()} | ${e.event} | ${e.actorName ?? 'Authorized account'} | ${e.reason ?? ''}`));
    if (!events.length) lines.push('No subscription changes in this period.');
  } else {
    const report = await financialReport(req.auth!.organizationId, selected.start, selected.end, input.customerId);
    if (input.kind === 'OUTSTANDING') {
      lines.push('Current outstanding balances (includes invoices from earlier periods)', 'INVOICE | CUSTOMER | DUE | OUTSTANDING PKR', ...report.outstanding.map(i => `${i.number} | ${i.customerName} | ${i.dueAt.toISOString().slice(0, 10)} | ${pkr(i.outstandingPaisa)}`));
    } else {
      lines.push(`Net verified collection: PKR ${pkr(report.collectedPaisa)}`, `Gross verified: PKR ${pkr(report.grossVerifiedPaisa)}`, `Reversed: PKR ${pkr(report.reversedPaisa)}`, `Current outstanding: PKR ${pkr(report.outstandingPaisa)}`, 'RECEIPT | CUSTOMER | METHOD | AMOUNT PKR', ...report.payments.map(p => `${p.receiptNumber} | ${p.customerName} | ${p.method} | ${pkr(p.amountPaisa)}`));
      if (input.kind === 'STATEMENT') lines.push('INVOICE | TOTAL PKR | PAID PKR | OUTSTANDING PKR', ...report.statement.map(i => `${i.number} | ${pkr(i.totalPaisa)} | ${pkr(i.paidPaisa)} | ${pkr(i.outstandingPaisa)}`));
    }
  }
  const pdf = await brandedPdf(input.kind.replaceAll('_', ' ') + ' REPORT', lines, branding);
  res.json({ filename: documentNumber + '.pdf', mime: 'application/pdf', base64: pdf.toString('base64') });
});
financeRouter.post('/reports/export', ...owner, async (req, res) => {
  const input = z.object({ start: date, end: date, customerId: id.optional(), format: z.enum(['PDF', 'CSV']) }).strict().parse(req.body); const { format, ...rest } = input; const selected = range(rest);
  const report = await financialReport(req.auth!.organizationId, selected.start, selected.end, selected.customerId);
  const pk = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', dateStyle: 'medium', timeStyle: 'medium' }).format(d) + ' PKT';
  const rows: (string | number)[][] = [['Wifi-App financial report (Asia/Karachi; end excluded)', pk(selected.start), pk(selected.end)], ['Net verified collections (paisa)', report.collectedPaisa], ['Gross verified payments (paisa)', report.grossVerifiedPaisa], ['Signed adjustments in period (paisa)', report.adjustmentNetPaisa], ['Reversals in period (paisa)', report.reversedPaisa], ['Current outstanding (paisa)', report.outstandingPaisa], ['Current overdue (paisa)', report.overduePaisa], ['Current credit (paisa)', report.creditPaisa], [], ['Invoice', 'Customer ID', 'Customer', 'Total paisa', 'Paid paisa', 'Outstanding paisa', 'Current status'], ...report.statement.map(i => [i.number, i.customerId, i.customerName, i.totalPaisa, i.paidPaisa, i.outstandingPaisa, i.status]), [], ['Receipt', 'Customer', 'Method', 'Amount paisa', 'Approval PKT', 'State'], ...report.payments.map(p => [p.receiptNumber, p.customerName, p.method, p.amountPaisa, pk(p.verifiedAt), p.state]), [], ['Adjustment', 'Kind', 'Payment', 'Amount paisa', 'Signed delta paisa', 'PKT date', 'Reason'], ...report.adjustments.map(a => [a.id, a.kind, a.paymentId, a.amountPaisa, a.signedDeltaPaisa, pk(a.createdAt), a.reason]), [], ['All currently outstanding invoices (including earlier periods)', 'Customer ID', 'Customer', 'Outstanding paisa', 'Due PKT', 'Overdue now'], ...report.outstanding.map(i => [i.number, i.customerId, i.customerName, i.outstandingPaisa, pk(i.dueAt), i.overdue ? 'YES' : 'NO'])];
  const buffer = format === 'CSV' ? Buffer.from(csv(rows)) : textPdf('Financial report', rows.map(r => r.join(' | ')));
  res.json({ filename: 'wifi-finance-' + input.start.slice(0, 10) + '.' + format.toLowerCase(), mime: format === 'CSV' ? 'text/csv' : 'application/pdf', base64: buffer.toString('base64') });
});
financeRouter.post('/closings', ...owner, async (req, res) => {
  const input = z.object({ period: z.enum(['DAY', 'MONTH']), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason }).strict().parse(req.body);
  const start = new Date(input.date + 'T00:00:00+05:00');
  if (Number.isNaN(start.getTime()) || new Date(input.date).toISOString().slice(0, 10) !== input.date || (input.period === 'MONTH' && !input.date.endsWith('-01'))) throw new ApiError(400, 'Use the first day for monthly closing');
  const end = input.period === 'DAY' ? new Date(start.getTime() + 86400000) : new Date(Date.UTC(Number(input.date.slice(0, 4)), Number(input.date.slice(5, 7)), 1) - 5 * 3600000);
  if (end > new Date()) throw new ApiError(400, 'Close only a completed Karachi day or month');
  const result = await financeTransaction(async session => {
    const closingKey = input.period + ':' + input.date;
    const previous = await FinancialClosing.findOne({ organizationId: req.auth!.organizationId, key: closingKey }).session(session); if (previous) return previous;
    const owner = await User.findById(req.auth!.sub).session(session);
    const snapshot = await financialReport(req.auth!.organizationId, start, end, undefined, session);
    const [closing] = await FinancialClosing.create([{ organizationId: req.auth!.organizationId, key: closingKey, period: input.period, start, end, actorId: req.auth!.sub, actorName: owner!.name, snapshot }], { session });
    await financeAudit(session, actor(req), 'finance.closing_created', String(closing._id), null, { key: closingKey, start, end }, input.reason); return closing;
  }); res.status(201).json({ id: String(result!._id) });
});
financeRouter.post('/closings/list', ...owner, async (req, res) => { const input = z.object({ page: z.number().int().min(1).default(1) }).strict().parse(req.body ?? {}); const rows = await FinancialClosing.find({ organizationId: req.auth!.organizationId }).sort({ _id: -1 }).skip((input.page - 1) * 20).limit(20).lean(); res.json({ closings: rows.map(r => ({ ...r, id: String(r._id) })), total: await FinancialClosing.countDocuments({ organizationId: req.auth!.organizationId }) }); });
financeRouter.post('/closings/:id/document', ...owner, async (req, res) => {
  const closing = await FinancialClosing.findOne({ _id: id.parse(req.params.id), organizationId: req.auth!.organizationId }).lean();
  if (!closing) throw new ApiError(404, 'Closing not found');
  const pk = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', dateStyle: 'medium', timeStyle: 'medium' }).format(d) + ' PKT';
  const lines = ['Immutable closing: ' + closing.key, 'Created by ' + closing.actorName, 'Created: ' + pk(closing.createdAt), 'Period (end excluded): ' + pk(closing.start) + ' to ' + pk(closing.end), ...Object.entries(closing.snapshot as Record<string, unknown>).filter(([, value]) => typeof value === 'number').map(([label, value]) => label + ': ' + value), 'Amounts ending Paisa are integer minor currency units. Later adjustments do not alter this snapshot.'];
  res.json({ filename: 'closing-' + closing.key.replaceAll(':', '-') + '.pdf', mime: 'application/pdf', base64: textPdf('FINANCIAL CLOSING', lines).toString('base64') });
});

financeRouter.post('/invoices/:id/document', async (req, res) => {
  const invoice = await Invoice.findOne({ _id: id.parse(req.params.id), ...scope(req) }).lean();
  if (!invoice) throw new ApiError(404, 'Invoice not found');
  const settings = await PaymentSettings.findOne({ organizationId: req.auth!.organizationId }).lean();
  const pk = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', dateStyle: 'medium', timeStyle: 'short' }).format(d) + ' PKT';
  const pdf = await brandedPdf('INVOICE ' + invoice.number, [invoice.organizationName, invoice.brandingSnapshot ? '' : settings?.businessContact ?? '', 'Customer: ' + invoice.customerName + ' (' + invoice.customerId + ')', 'Package: ' + (invoice.packageName ?? 'Additional charges'), 'Issued: ' + pk(invoice.issuedAt), 'Due: ' + pk(invoice.dueAt), ...(invoice.periodStart && invoice.periodEnd ? ['Period: ' + pk(invoice.periodStart) + ' - ' + pk(invoice.periodEnd)] : []), ...invoice.lines.map(l => l.description + ': PKR ' + (l.amountPaisa / 100).toFixed(2)), 'Discount: PKR ' + (invoice.discountPaisa / 100).toFixed(2), 'Total: PKR ' + (invoice.totalPaisa / 100).toFixed(2), 'Paid: PKR ' + (invoice.paidPaisa / 100).toFixed(2), 'Outstanding: PKR ' + ((invoice.lifecycle === 'OPEN' ? invoice.totalPaisa - invoice.paidPaisa : 0) / 100).toFixed(2), 'Other invoices outstanding at issue (information only, excluded from this invoice): PKR ' + ((invoice.previousOutstandingPaisa ?? 0) / 100).toFixed(2), 'Status: ' + invoiceStatus(invoice), invoice.notes ?? '', 'An invoice requests payment. It is not a payment receipt.'], invoice.brandingSnapshot);
  res.json({ filename: invoice.number + '.pdf', mime: 'application/pdf', base64: pdf.toString('base64') });
});
financeRouter.post('/payments/:id/document', async (req, res) => {
  const payment = await Payment.findOne({ _id: id.parse(req.params.id), ...scope(req) }).lean();
  if (!payment) throw new ApiError(404, 'Payment not found'); if (payment.state !== 'VERIFIED') throw new ApiError(409, 'Reversed payments cannot receive finalized receipts');
  const org = await Organization.findById(req.auth!.organizationId).lean(); const sub = await Subscription.findOne({ organizationId: req.auth!.organizationId, customerId: payment.customerId }).lean();
  const pk = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', dateStyle: 'medium', timeStyle: 'medium' }).format(d) + ' PKT';
  const settings = await PaymentSettings.findOne({ organizationId: req.auth!.organizationId }).lean();
  const lines: string[] = [payment.brandingSnapshot ? '' : settings?.businessContact ?? ''];
  for (const a of payment.allocations) {
    const invoice = await Invoice.findOne({ _id: a.invoiceId, organizationId: req.auth!.organizationId }).lean();
    if (!invoice) continue;
    lines.push(invoice.number + ' | ' + (invoice.packageName ?? 'Additional charges') + ' | Allocated PKR ' + (a.amountPaisa / 100).toFixed(2) + ' | Balance PKR ' + ((invoice.totalPaisa - invoice.paidPaisa) / 100).toFixed(2));
    if (invoice.periodStart && invoice.periodEnd) lines.push('Billing period: ' + pk(invoice.periodStart) + ' to ' + pk(invoice.periodEnd));
  }
  const pdf = await brandedPdf('VERIFIED PAYMENT RECEIPT ' + payment.receiptNumber, [payment.brandingSnapshot?.name ?? org!.name, 'Customer: ' + payment.customerName + ' (' + payment.customerId + ')', 'Amount: PKR ' + ((payment.effectiveAmountPaisa ?? payment.amountPaisa) / 100).toFixed(2), 'Originally recorded: PKR ' + (payment.amountPaisa / 100).toFixed(2), 'Method: ' + payment.method, 'Reference: ' + (payment.reference ?? 'Cash'), 'Payment date: ' + pk(payment.paidAt), 'Approval: ' + pk(payment.verifiedAt), 'Verification: ' + payment.source, ...lines, 'Unallocated credit: PKR ' + (payment.creditPaisa / 100).toFixed(2), 'Current subscription expiry: ' + (sub ? pk(sub.expiresAt) : 'Unassigned'), 'Recorded by authorized owner after checking actual received funds.', 'Payment provider APIs are not connected.'], payment.brandingSnapshot, 'receiptFooter');
  res.json({ filename: payment.receiptNumber + '.pdf', mime: 'application/pdf', base64: pdf.toString('base64') });
});
const currentNotificationType = { $not: /^SUPPORT_/ };
financeRouter.post('/notifications/list', async (req, res) => {
  const { page } = z.object({ page: z.number().int().min(1).default(1) }).strict().parse(req.body ?? {});
  const { organizationId, sub: userId, role } = req.auth!;
  const subscription = role === 'CUSTOMER'
    ? await Subscription.findOne({ organizationId, customerId: userId }).select('expiresAt').lean()
    : null;
  const filter = {
    organizationId, userId, type: currentNotificationType,
    ...(role === 'CUSTOMER' ? {
      $or: [
        { key: { $not: expiryReminderKeyPattern } },
        ...(subscription ? [{ targetId: String(subscription._id), key: { $in: currentExpiryReminderKeys(subscription.expiresAt) } }] : []),
      ],
    } : {}),
  };
  const [rows, unread, total] = await Promise.all([
    Notification.find(filter).sort({ _id: -1 }).skip((page - 1) * 20).limit(20).lean(),
    Notification.countDocuments({ ...filter, readAt: null }),
    Notification.countDocuments(filter),
  ]);
  res.json({ notifications: rows.map(n => ({ ...n, id: String(n._id) })), unread, total });
});
financeRouter.post('/notifications/:id/read', async (req, res) => { const input = z.object({ read: z.boolean() }).strict().parse(req.body); const result = await Notification.updateOne({ _id: id.parse(req.params.id), organizationId: req.auth!.organizationId, userId: req.auth!.sub, type: currentNotificationType }, input.read ? { $set: { readAt: new Date() } } : { $unset: { readAt: 1 } }); if (!result.matchedCount) throw new ApiError(404, 'Notification not found'); res.status(204).end(); });
