import { Schema, model, models, type Model, type Types } from 'mongoose';

export interface RefreshTokenRecord {
  tokenHash: string;
  sessionId: Types.ObjectId;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const refreshTokenSchema = new Schema<RefreshTokenRecord>({
  tokenHash: { type: String, required: true, unique: true },
  sessionId: { type: Schema.Types.ObjectId, ref: 'Session', required: true, index: true },
  expiresAt: { type: Date, required: true },
  consumedAt: { type: Date, default: null },
}, { timestamps: true });

// Keep consumed hashes until the family's absolute expiry to detect replay.
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const RefreshToken = (models.RefreshToken as Model<RefreshTokenRecord> | undefined) ?? model<RefreshTokenRecord>('RefreshToken', refreshTokenSchema);
