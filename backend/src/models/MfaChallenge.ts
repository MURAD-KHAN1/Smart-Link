import { Schema, model, models } from 'mongoose';

const mfaChallengeSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  tokenHash: { type: String, required: true, unique: true, select: false },
  stepUpSessionId: { type: Schema.Types.ObjectId, ref: 'Session' },
  authVersion: { type: Number, required: true },
  enrollmentRequired: { type: Boolean, required: true },
  pendingSecretEncrypted: { type: String, select: false },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  consumedAt: { type: Date, default: null },
}, { timestamps: true });

mfaChallengeSchema.index({ userId: 1 });
mfaChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const MfaChallenge = models.MfaChallenge || model('MfaChallenge', mfaChallengeSchema);
