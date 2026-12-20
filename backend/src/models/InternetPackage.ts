import { Schema, model } from 'mongoose';
const money = { type: Number, required: true, min: 0, max: 100_000_000_000, validate: Number.isSafeInteger };
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true },
  name: { type: String, required: true, maxlength: 120 },
  nameKey: { type: String, required: true, maxlength: 120 },
  downloadMbps: { type: Number, required: true, min: 0.01, max: 100000 },
  uploadMbps: { type: Number, required: true, min: 0.01, max: 100000 },
  monthlyPaisa: money,
  installationPaisa: { ...money, default: 0 },
  durationDays: { type: Number, required: true, default: 30, min: 1, max: 3650, validate: Number.isInteger },
  description: { type: String, maxlength: 500 },
  revision: { type: Number, default: 0 },
  status: { type: String, enum: ['ACTIVE', 'ARCHIVED'], default: 'ACTIVE' },
}, { timestamps: true });
schema.index({ organizationId: 1, nameKey: 1 }, { unique: true });
schema.index({ organizationId: 1, status: 1, createdAt: -1 });
export const InternetPackage = model('InternetPackage', schema);
