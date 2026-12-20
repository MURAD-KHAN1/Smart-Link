import { Schema, model } from 'mongoose';
const schema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true, unique: true },
  organizationId: { type: Schema.Types.ObjectId, required: true },
  codeHash: { type: String, required: true, select: false },
  authVersion: { type: Number, required: true },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  sentAt: { type: Date, required: true },
  consumedAt: { type: Date, default: null },
});
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const OwnerOtp = model('OwnerOtp', schema);
