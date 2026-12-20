import { Schema, model, models } from 'mongoose';

const passwordResetSchema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  tokenHash: { type: String, required: true, unique: true, select: false },
  authVersion: { type: Number, required: true },
  purpose: { type: String, enum: ['email', 'phone', 'owner-recovery'] },
  phone: { type: String, select: false },
  expiresAt: { type: Date, required: true },
  consumedAt: { type: Date, default: null },
}, { timestamps: true });

passwordResetSchema.index({ userId: 1 });
passwordResetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const PasswordReset = models.PasswordReset || model('PasswordReset', passwordResetSchema);
