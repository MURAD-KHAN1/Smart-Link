import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

// Every rotation and replay revocation writes this stable family document,
// causing concurrent refresh transactions to serialize.
export interface SessionRecord {
  userId: Types.ObjectId;
  organizationId: Types.ObjectId;
  authVersion: number;
  mfaVerified: boolean;
  mfaVerifiedAt: Date | null;
  passwordVerifiedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
  replayDetectedAt: Date | null;
  rotationCounter: number;
  createdAt: Date;
  updatedAt: Date;
}

const sessionSchema = new Schema<SessionRecord>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
  authVersion: { type: Number, required: true, min: 0 },
  mfaVerified: { type: Boolean, default: false, required: true },
  mfaVerifiedAt: { type: Date, default: null },
  passwordVerifiedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date, default: null },
  replayDetectedAt: { type: Date, default: null },
  rotationCounter: { type: Number, default: 0, required: true },
}, { timestamps: true });

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export type SessionDocument = HydratedDocument<SessionRecord>;
export const Session = (models.Session as Model<SessionRecord> | undefined) ?? model<SessionRecord>('Session', sessionSchema);
