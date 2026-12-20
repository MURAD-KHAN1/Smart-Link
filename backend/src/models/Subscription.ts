import { Schema, model } from 'mongoose';
const money = { type: Number, required: true, min: 0, max: 100_000_000_000, validate: Number.isSafeInteger };
// The unique current assignment and immutable audit snapshots preserve every change.
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true },
  customerId: { type: Schema.Types.ObjectId, required: true },
  packageId: { type: Schema.Types.ObjectId, required: true },
  packageName: { type: String, required: true },
  downloadMbps: { type: Number, required: true, min: 0.01 },
  uploadMbps: { type: Number, required: true, min: 0.01 },
  monthlyPaisa: money,
  installationPaisa: { ...money, default: 0 },
  discountPaisa: { ...money, default: 0 },
  durationDays: { type: Number, required: true, min: 1, max: 3650, validate: Number.isInteger },
  activationAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });
schema.index({ organizationId: 1, customerId: 1 }, { unique: true });
export const Subscription = model('Subscription', schema);
