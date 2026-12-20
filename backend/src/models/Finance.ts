import { Schema, model } from 'mongoose';

const money = { type: Number, required: true, min: 0, max: 100_000_000_000, validate: Number.isSafeInteger };
const tenant = { type: Schema.Types.ObjectId, required: true };
const line = new Schema({ kind: { type: String, enum: ['SUBSCRIPTION', 'INSTALLATION', 'ADDITIONAL'], required: true }, description: { type: String, required: true }, amountPaisa: money }, { _id: false });
const invoiceSchema = new Schema({
  brandingSnapshot: Schema.Types.Mixed,
  organizationId: tenant, customerId: tenant, number: { type: String, required: true }, key: { type: String, required: true }, requestHash: String,
  customerName: { type: String, required: true }, organizationName: { type: String, required: true }, customerPhone: String,
  packageId: Schema.Types.ObjectId, subscriptionId: Schema.Types.ObjectId, packageName: String, downloadMbps: Number, uploadMbps: Number,
  durationDays: Number, monthlyPaisa: Number, packageDiscountPaisa: Number,
  periodStart: Date, periodEnd: Date, issuedAt: { type: Date, required: true }, dueAt: { type: Date, required: true },
  lines: { type: [line], required: true }, subtotalPaisa: money, discountPaisa: money, totalPaisa: money,
  paidPaisa: { ...money, default: 0 }, previousOutstandingPaisa: { type: Number, min: 0, validate: Number.isSafeInteger, default: 0 }, fixedDiscountPaisa: { ...money, default: 0 }, discountBps: { type: Number, min: 0, max: 10000, validate: Number.isInteger, default: 0 },
  lifecycle: { type: String, enum: ['OPEN', 'CANCELLED', 'VOIDED'], default: 'OPEN' }, notes: String, createdBy: Schema.Types.ObjectId,
  renewalState: { type: String, enum: ['NONE', 'APPLIED', 'NEEDS_REVIEW', 'KEPT', 'ROLLED_BACK'], default: 'NONE' },
  renewalPreviousExpiry: Date, renewalNewExpiry: Date, renewedAt: Date,
}, { timestamps: true });
invoiceSchema.index({ organizationId: 1, number: 1 }, { unique: true });
invoiceSchema.index({ organizationId: 1, key: 1 }, { unique: true });
invoiceSchema.index({ organizationId: 1, customerId: 1, createdAt: -1 });
invoiceSchema.index({ organizationId: 1, lifecycle: 1, dueAt: 1 });
export const Invoice = model('Invoice', invoiceSchema);

const allocation = new Schema({ invoiceId: tenant, amountPaisa: money }, { _id: false });
const paymentSchema = new Schema({
  brandingSnapshot: Schema.Types.Mixed,
  organizationId: tenant, customerId: tenant, customerName: { type: String, required: true }, key: { type: String, required: true }, requestHash: String,
  receiptNumber: { type: String, required: true }, amountPaisa: money, effectiveAmountPaisa: { type: Number, min: 0, max: 100_000_000_000, validate: Number.isSafeInteger }, creditPaisa: { ...money, default: 0 },
  method: { type: String, enum: ['CASH', 'EASYPAISA', 'JAZZCASH', 'BANK', 'OTHER'], required: true },
  reference: String, referenceKey: String, imageHash: String, proofId: Schema.Types.ObjectId,
  paidAt: { type: Date, required: true }, verifiedAt: { type: Date, required: true }, verifiedBy: tenant,
  source: { type: String, enum: ['OWNER_RECORDED', 'SCREENSHOT_MANUALLY_VERIFIED'], required: true },
  state: { type: String, enum: ['VERIFIED', 'REVERSED'], default: 'VERIFIED' },
  allocations: { type: [allocation], default: [] }, notes: String,
}, { timestamps: true });
paymentSchema.index({ organizationId: 1, key: 1 }, { unique: true });
paymentSchema.index({ organizationId: 1, receiptNumber: 1 }, { unique: true });
paymentSchema.index({ organizationId: 1, method: 1, referenceKey: 1 }, { unique: true, partialFilterExpression: { referenceKey: { $type: 'string' } } });
paymentSchema.index({ organizationId: 1, imageHash: 1 }, { unique: true, partialFilterExpression: { imageHash: { $type: 'string' } } });
paymentSchema.index({ organizationId: 1, customerId: 1, verifiedAt: -1 });
export const Payment = model('Payment', paymentSchema);

const adjustmentSchema = new Schema({ organizationId: tenant, customerId: tenant, paymentId: tenant, kind: { type: String, enum: ['REVERSAL', 'NOTE_CORRECTION', 'CREDIT_ALLOCATION', 'AMOUNT_CORRECTION'], required: true }, amountPaisa: money, signedDeltaPaisa: { type: Number, min: -100_000_000_000, max: 100_000_000_000, validate: Number.isSafeInteger }, reason: { type: String, required: true }, actorId: tenant, previous: Schema.Types.Mixed, next: Schema.Types.Mixed, requestHash: String, key: { type: String, required: true } }, { timestamps: { createdAt: true, updatedAt: false } });
adjustmentSchema.index({ organizationId: 1, key: 1 }, { unique: true });
export const FinancialAdjustment = model('FinancialAdjustment', adjustmentSchema);

const proofSchema = new Schema({
  organizationId: tenant, customerId: tenant, customerName: { type: String, required: true }, invoiceId: tenant, invoiceNumber: { type: String, required: true },
  key: { type: String, required: true }, method: { type: String, enum: ['EASYPAISA', 'JAZZCASH', 'BANK', 'OTHER'], required: true },
  amountPaisa: money, reference: { type: String, required: true }, referenceKey: { type: String, required: true }, paidAt: { type: Date, required: true },
  image: { type: Buffer, required: true, select: false }, imageHash: { type: String, required: true }, originalHash: { type: String, required: true }, similarityHash: { type: String, required: true },
  status: { type: String, enum: ['SUBMITTED', 'UNDER_REVIEW', 'NEEDS_VERIFICATION', 'SUSPICIOUS', 'APPROVED', 'REJECTED', 'CANCELLED'], default: 'SUBMITTED' },
  screening: { type: Schema.Types.Mixed, required: true }, notes: String, reviewReason: String, reviewNotes: String,
  verifiedAmountPaisa: { ...money, required: false }, adjustmentReason: String,
  reviewedBy: Schema.Types.ObjectId, reviewedAt: Date, paymentId: Schema.Types.ObjectId,
}, { timestamps: true });
proofSchema.index({ organizationId: 1, customerId: 1, key: 1 }, { unique: true });
proofSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
proofSchema.index({ organizationId: 1, method: 1, referenceKey: 1 });
proofSchema.index({ organizationId: 1, imageHash: 1 });
export const PaymentProof = model('PaymentProof', proofSchema);

const receivingSchema = new Schema({ organizationId: tenant, enabledMethods: { type: [String], default: ['CASH'] }, easypaisaName: String, easypaisaNumber: String, jazzcashName: String, jazzcashNumber: String, bankName: String, accountTitle: String, accountNumber: String, instructions: String, qrImage: { type: Buffer, select: false }, businessContact: String }, { timestamps: true });
receivingSchema.index({ organizationId: 1 }, { unique: true });
export const PaymentSettings = model('PaymentSettings', receivingSchema);

const planSchema = new Schema({
  organizationId: tenant, customerId: tenant, subscriptionId: tenant, enabled: { type: Boolean, default: true },
  nextCycleStart: { type: Date, required: true }, dueDays: { type: Number, default: 7 },
  snapshot: { type: Schema.Types.Mixed, required: true }, revision: { type: Number, default: 1 },
}, { timestamps: true });
planSchema.index({ organizationId: 1, customerId: 1 }, { unique: true });
planSchema.index({ enabled: 1, nextCycleStart: 1 });
export const BillingPlan = model('BillingPlan', planSchema);

const notificationSchema = new Schema({ organizationId: tenant, userId: tenant, key: { type: String, required: true }, type: { type: String, required: true }, message: { type: String, required: true }, targetId: String, readAt: Date }, { timestamps: { createdAt: true, updatedAt: false } });
notificationSchema.index({ organizationId: 1, userId: 1, key: 1 }, { unique: true });
notificationSchema.index({ organizationId: 1, userId: 1, createdAt: -1 });
export const Notification = model('Notification', notificationSchema);

const closingSchema = new Schema({ organizationId: tenant, key: { type: String, required: true }, period: { type: String, enum: ['DAY', 'MONTH'], required: true }, start: { type: Date, required: true }, end: { type: Date, required: true }, actorId: tenant, actorName: { type: String, required: true }, snapshot: { type: Schema.Types.Mixed, required: true } }, { timestamps: { createdAt: true, updatedAt: false } });
closingSchema.index({ organizationId: 1, key: 1 }, { unique: true });
export const FinancialClosing = model('FinancialClosing', closingSchema);
