import crypto from 'node:crypto';
import { Schema, model } from 'mongoose';
import { ApiError } from '../middleware/error.js';

const schema = new Schema({
  _id: { type: String, required: true }, count: { type: Number, required: true }, expiresAt: { type: Date, required: true },
});
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const RateLimitBucket = model('RateLimitBucket', schema);

// Shared atomic Mongo windows work across API processes and fail closed on DB errors.
export async function enforceAccountLimit(key: string, limit = 10, windowMs = 15 * 60 * 1000) {
  const window = Math.floor(Date.now() / windowMs);
  const digest = crypto.createHash('sha256').update(key).digest('hex');
  const id = `${digest}:${window}`;
  let bucket;
  try {
    bucket = await RateLimitBucket.findOneAndUpdate({ _id: id }, { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((window + 1) * windowMs) } }, { upsert: true, returnDocument: 'after' });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    bucket = await RateLimitBucket.findOneAndUpdate({ _id: id }, { $inc: { count: 1 } }, { returnDocument: 'after' });
  }
  if (!bucket || bucket.count > limit) throw new ApiError(429, 'Too many attempts. Try again later.');
}
