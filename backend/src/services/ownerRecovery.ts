import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { OwnerOtp } from '../models/OwnerOtp.js';
import { Organization } from '../models/Organization.js';
import { User } from '../models/User.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.js';
import { audit } from './security.js';
import { deliverDevelopmentLink, hashOpaqueToken } from './accountService.js';
import { enforceAccountLimit } from './rateLimit.js';

export interface RecoveryEmail { send(email: string, code: string): Promise<void> }
export const recoveryEmail: RecoveryEmail = {
  async send(email, code) {
    if (env.OWNER_EMAIL_PROVIDER !== 'resend' || !env.RESEND_API_KEY || !env.EMAIL_FROM) throw new Error('Email delivery unavailable');
    const response = await fetch('https://api.resend.com/emails', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'Wifi-App/1.0' }, body: JSON.stringify({ from: env.EMAIL_FROM, to: [email], subject: 'Wifi-App owner password recovery', text: `Your one-time code is ${code}. It expires in five minutes. If you did not request this, ignore this message.` }) });
    if (!response.ok) throw new Error('Email delivery unavailable');
  },
};
export function otpHash(userId: string, code: string) {
  return crypto.createHmac('sha256', Buffer.from(env.MFA_ENCRYPTION_KEY, 'hex')).update(`owner-recovery-v1:${userId}:${code}`).digest('hex');
}
export async function requestOwnerOtp(slug: string, email: string) {
  await enforceAccountLimit(`owner-otp:${slug}:${email}`, 5, 15 * 60000);
  const org = await Organization.findOne({ slug, status: 'ACTIVE' });
  const user = org && await User.findOne({ organizationId: org._id, email, role: 'OWNER', status: 'ACTIVE' });
  if (!user) return;
  const now = new Date(); const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  let issued;
  try {
    issued = await OwnerOtp.findOneAndUpdate({ userId: user._id, $or: [{ sentAt: { $lte: new Date(Date.now() - 60000) } }, { sentAt: { $exists: false } }] }, { $set: { organizationId: org!._id, authVersion: user.authVersion, codeHash: otpHash(String(user._id), code), attempts: 0, sentAt: now, expiresAt: new Date(Date.now() + 300000), consumedAt: null } }, { upsert: true, returnDocument: 'after' });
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
export async function verifyOwnerOtp(slug: string, email: string, code: string) {
  await enforceAccountLimit(`owner-otp-verify:${slug}:${email}`, 15, 15 * 60000);
  const org = await Organization.findOne({ slug, status: 'ACTIVE' });
  const user = org && await User.findOne({ organizationId: org._id, email, role: 'OWNER', status: 'ACTIVE' });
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
    await PasswordReset.create([{ organizationId: user.organizationId, userId: user._id, authVersion: user.authVersion, tokenHash: hashOpaqueToken(token), expiresAt: new Date(Date.now() + 300000) }], { session });
    await audit('owner_otp.verified', user.organizationId, user._id, user._id, session);
  });
  return token;
}
