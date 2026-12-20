import crypto from 'node:crypto';
import mongoose, { type ClientSession } from 'mongoose';
import { OwnerOtp } from '../models/OwnerOtp.js';
import { Organization } from '../models/Organization.js';
import { User } from '../models/User.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.js';
import { audit } from './security.js';
import { deliverDevelopmentLink, hashOpaqueToken } from './accountService.js';
import { enforceAccountLimit } from './rateLimit.js';

import { sendResendEmail } from './resend.js';
import { enqueueAccountEmail, enqueueRecoveryRequest } from './accountDelivery.js';

export interface RecoveryEmail { send(email: string, code: string): Promise<void> }
export const recoveryEmail: RecoveryEmail = {
  async send(email, code) {
    if (env.OWNER_EMAIL_PROVIDER !== 'resend' || !env.RESEND_API_KEY || !env.EMAIL_FROM) throw new Error('Email delivery unavailable');
    await sendResendEmail(email, 'Wifi-App owner password recovery', `Your one-time code is ${code}. It expires in five minutes. If you did not request this, ignore this message.`);
  },
};
export function otpHash(userId: string, code: string) {
  return crypto.createHmac('sha256', Buffer.from(env.MFA_ENCRYPTION_KEY, 'hex')).update(`owner-recovery-v1:${userId}:${code}`).digest('hex');
}
export async function requestOwnerOtp(slug: string, email: string) {
  try { await enforceAccountLimit(`owner-otp:${slug}:${email}`, 5, 15 * 60000); }
  catch (error) { if (error instanceof ApiError && error.status === 429) return; throw error; }
  if (env.DELIVERY_MODE === 'resend') {
    await enqueueRecoveryRequest('request-owner-recovery', slug, email);
    return;
  }
  const org = await Organization.findOne({ slug, status: 'ACTIVE' });
  const user = org && await User.findOne({ organizationId: org._id, email, role: 'OWNER', status: 'ACTIVE', ...(env.NODE_ENV === 'production' ? { emailVerifiedAt: { $type: 'date' } } : {}) });
  if (!user) return;
  const now = new Date(); const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  let issued;
  try {
    issued = await mongoose.connection.transaction(async session => {
      const codeHash = otpHash(String(user._id), code);
      const expiresAt = new Date(now.getTime() + 300000);
      const otp = await OwnerOtp.findOneAndUpdate({ userId: user._id, organizationId: user.organizationId,
        $or: [{ sentAt: { $lte: new Date(now.getTime() - 60000) } }, { sentAt: { $exists: false } }] },
        { $set: { authVersion: user.authVersion, codeHash, attempts: 0, sentAt: now, expiresAt, consumedAt: null } },
        { upsert: true, returnDocument: 'after', session });
      return otp;
    });
  } catch (error) { if ((error as { code?: number }).code === 11000) return; throw error; }
  try {
    if (env.OWNER_EMAIL_PROVIDER === 'file' && env.NODE_ENV !== 'production') await deliverDevelopmentLink('password-reset', email, String(org!._id), code);
    else await recoveryEmail.send(email, code);
    await audit('owner_otp.requested', user.organizationId, user._id, user._id);
  } catch {
    await OwnerOtp.updateOne({ _id: issued!._id, sentAt: now }, { $set: { consumedAt: new Date() } });
    await audit('owner_otp.delivery_failed', user.organizationId, user._id, user._id);
  }
}
export async function createOwnerRecoveryEmail(slug: string, email: string, session: ClientSession) {
  const organization = await Organization.findOne({ slug, status: 'ACTIVE' }).session(session);
  const user = organization && await User.findOne({ organizationId: organization._id, email, role: 'OWNER',
    status: 'ACTIVE', emailVerifiedAt: { $type: 'date' } }).session(session);
  if (!user) return;
  const now = new Date();
  const existing = await OwnerOtp.findOne({ userId: user._id, organizationId: user.organizationId }).session(session);
  if (existing && now.getTime() - existing.sentAt.getTime() < 60000) return;
  const code = crypto.randomInt(0, 1000000).toString().padStart(6, '0');
  const codeHash = otpHash(String(user._id), code);
  const expiresAt = new Date(now.getTime() + 300000);
  const otp = await OwnerOtp.findOneAndUpdate({ userId: user._id, organizationId: user.organizationId },
    { $set: { authVersion: user.authVersion, codeHash, attempts: 0, sentAt: now, expiresAt, consumedAt: null } },
    { upsert: true, returnDocument: 'after', session });
  await enqueueAccountEmail('owner-recovery', String(user.organizationId), String(otp._id), email, code, codeHash, expiresAt, session);
  await audit('owner_otp.requested', user.organizationId, user._id, user._id, session);
}

export async function verifyOwnerOtp(slug: string, email: string, code: string) {
  await enforceAccountLimit(`owner-otp-verify:${slug}:${email}`, 15, 15 * 60000);
  const org = await Organization.findOne({ slug, status: 'ACTIVE' });
  const user = org && await User.findOne({ organizationId: org._id, email, role: 'OWNER', status: 'ACTIVE', ...(env.NODE_ENV === 'production' ? { emailVerifiedAt: { $type: 'date' } } : {}) });
  const invalid = () => new ApiError(400, 'Code is invalid or expired');
  if (!user) throw invalid();
  // Increment before comparison so concurrent wrong attempts cannot exceed the budget.
  const attempt = await OwnerOtp.findOneAndUpdate({ userId: user._id, authVersion: user.authVersion, consumedAt: null, expiresAt: { $gt: new Date() }, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } }, { returnDocument: 'after' }).select('+codeHash');
  if (!attempt) throw invalid();
  if (!crypto.timingSafeEqual(Buffer.from(attempt.codeHash, 'hex'), Buffer.from(otpHash(String(user._id), code), 'hex'))) {
    await audit('owner_otp.failed', user.organizationId, user._id, user._id); throw invalid();
  }
  const token = crypto.randomBytes(48).toString('base64url');
  await mongoose.connection.transaction(async session => {
    const consumed = await OwnerOtp.updateOne({ _id: attempt._id, sentAt: attempt.sentAt, codeHash: attempt.codeHash, consumedAt: null, expiresAt: { $gt: new Date() }, attempts: { $lte: 5 } }, { $set: { consumedAt: new Date() } }, { session });
    if (!consumed.modifiedCount) throw invalid();
    await PasswordReset.create([{ organizationId: user.organizationId, userId: user._id, authVersion: user.authVersion, purpose: 'owner-recovery', tokenHash: hashOpaqueToken(token), expiresAt: new Date(Date.now() + 300000) }], { session });
    await audit('owner_otp.verified', user.organizationId, user._id, user._id, session);
  });
  return token;
}
