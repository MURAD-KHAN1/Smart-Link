import crypto from 'node:crypto';
import mongoose, { Schema, model, type ClientSession } from 'mongoose';
import { env } from '../config/env.js';
import { Invitation } from '../models/Invitation.js';
import { Organization } from '../models/Organization.js';
import { OwnerOtp } from '../models/OwnerOtp.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { User } from '../models/User.js';
import { accountEmail, deliveryKinds, ResendError, sendResendEmail, type DeliveryKind } from './resend.js';
import { audit } from './security.js';

export type RecoveryRequestKind = 'request-password-reset' | 'request-owner-recovery';
type ResolveRecovery = (kind: RecoveryRequestKind, slug: string, email: string, session: ClientSession) => Promise<void>;

const schema = new Schema({
  organizationId: Schema.Types.ObjectId,
  targetId: Schema.Types.ObjectId,
  kind: { type: String, enum: [...deliveryKinds, 'request-password-reset', 'request-owner-recovery'], required: true },
  credentialHash: String,
  encryptedMessage: { type: String, select: false },
  state: { type: String, enum: ['pending', 'accepted', 'failed', 'cancelled'], default: 'pending' },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, required: true },
  sendUntil: { type: Date, required: true },
  purgeAt: { type: Date, required: true },
  leaseId: String,
}, { timestamps: true });
schema.index({ state: 1, nextAttemptAt: 1 });
schema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
export const AccountDelivery = model('AccountDelivery', schema);
type Job = InstanceType<typeof AccountDelivery>;
const maxAttempts = 7;
const leaseMs = 30_000;
const hour = 3_600_000;
function messageAad(job: Job) {
  return Buffer.from(JSON.stringify([String(job._id), String(job.organizationId), String(job.targetId), job.kind, job.credentialHash]));
}

export async function enqueueAccountEmail(kind: DeliveryKind, organizationId: string, targetId: string, email: string,
  token: string, credentialHash: string, expiresAt: Date, session: ClientSession) {
  const now = Date.now();
  const sendUntil = new Date(Math.min(expiresAt.getTime(), now + 23 * hour));
  const job = new AccountDelivery({ organizationId, targetId, kind, credentialHash, nextAttemptAt: new Date(now),
    sendUntil, purgeAt: new Date(sendUntil.getTime() + 60000) });
  writePayload(job, { email, ...accountEmail(kind, token) });
  await job.save({ session });
}

export async function enqueueRecoveryRequest(kind: RecoveryRequestKind, slug: string, email: string) {
  const now = Date.now();
  const expires = new Date(now + 5 * 60000);
  const job = new AccountDelivery({ kind, nextAttemptAt: new Date(now), sendUntil: expires, purgeAt: expires });
  writePayload(job, { slug, email });
  await job.save();
}

function writePayload(job: Job, payload: object) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(env.DELIVERY_ENCRYPTION_KEY!, 'hex'), iv);
  cipher.setAAD(messageAad(job));
  const message = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  job.encryptedMessage = [iv, cipher.getAuthTag(), message].map(part => part.toString('base64url')).join('.');
}

function readPayload<T>(job: Job): T {
  const [iv, tag, data] = job.encryptedMessage!.split('.').map(value => Buffer.from(value, 'base64url'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(env.DELIVERY_ENCRYPTION_KEY!, 'hex'), iv);
  decipher.setAAD(messageAad(job));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')) as T;
}

async function isCurrent(job: Job) {
  const now = new Date();
  const organizationId = job.organizationId;
  if (!await Organization.exists({ _id: organizationId, status: 'ACTIVE' })) return false;
  if (job.kind === 'invitation' || job.kind === 'owner-activation') {
    return Boolean(await Invitation.exists({ _id: job.targetId, organizationId, tokenHash: job.credentialHash, revokedAt: null, consumedAt: null, expiresAt: { $gt: now } }));
  }
  if (job.kind === 'verify-email') {
    return Boolean(await User.exists({ _id: job.targetId, organizationId, role: 'CUSTOMER', status: { $in: ['INVITED', 'ACTIVE'] }, pendingEmailTokenHash: job.credentialHash, pendingEmailExpiresAt: { $gt: now } }));
  }
  const proof = await (job.kind === 'owner-recovery'
    ? OwnerOtp.findOne({ _id: job.targetId, organizationId, codeHash: job.credentialHash, consumedAt: null, expiresAt: { $gt: now } })
    : PasswordReset.findOne({ _id: job.targetId, organizationId, tokenHash: job.credentialHash, consumedAt: null, expiresAt: { $gt: now } }));
  return Boolean(proof && await User.exists({ _id: proof.userId, organizationId, status: 'ACTIVE', authVersion: proof.authVersion }));
}

async function finish(job: Job, state: 'accepted' | 'failed' | 'cancelled') {
  await mongoose.connection.transaction(async session => {
    const result = await AccountDelivery.updateOne({ _id: job._id, state: 'pending', leaseId: job.leaseId },
      { $set: { state, purgeAt: new Date(Date.now() + 7 * 24 * hour) }, $unset: { encryptedMessage: 1, leaseId: 1 } }, { session });
    if (!result.modifiedCount) return;
    const accepted = state === 'accepted';
    if (job.kind === 'invitation' || job.kind === 'owner-activation') {
      await Invitation.updateOne({ _id: job.targetId, organizationId: job.organizationId, tokenHash: job.credentialHash, revokedAt: null, consumedAt: null },
        { $set: { deliveryStatus: accepted ? 'accepted' : 'unavailable' } }, { session });
    }
    if (job.organizationId && state !== 'cancelled') {
      await audit(`account_delivery.${job.kind}.${state}`, job.organizationId, undefined, job.targetId ?? undefined, session);
    }
  });
}

async function resolveRecovery(job: Job, kind: RecoveryRequestKind, resolve: ResolveRecovery) {
  const { slug, email } = readPayload<{ slug: string; email: string }>(job);
  await mongoose.connection.transaction(async session => {
    const owned = await AccountDelivery.updateOne({ _id: job._id, leaseId: job.leaseId, state: 'pending', sendUntil: { $gt: new Date() } },
      { $set: { state: 'accepted' }, $unset: { encryptedMessage: 1, leaseId: 1 } }, { session });
    if (owned.modifiedCount) await resolve(kind, slug, email, session);
  });
}

export async function processAccountDelivery(resolve: ResolveRecovery) {
  const now = new Date();
  const job = await AccountDelivery.findOneAndUpdate({ state: 'pending', nextAttemptAt: { $lte: now } },
    { $inc: { attempts: 1 }, $set: { nextAttemptAt: new Date(now.getTime() + leaseMs), leaseId: crypto.randomUUID() } },
    { returnDocument: 'after', sort: { nextAttemptAt: 1 } }).select('+encryptedMessage');
  if (!job) return;
  if (job.attempts > maxAttempts || job.sendUntil.getTime() <= Date.now() + 8000) return finish(job, 'failed');
  if (job.kind === 'request-password-reset' || job.kind === 'request-owner-recovery') {
    return resolveRecovery(job, job.kind, resolve);
  }
  if (!await isCurrent(job)) return finish(job, 'cancelled');
  if (job.sendUntil.getTime() <= Date.now() + 8000) return finish(job, 'failed');
  try {
    const message = readPayload<{ email: string; subject: string; text: string }>(job);
    await sendResendEmail(message.email, message.subject, message.text, `smart-link-account/${job._id}`);
  } catch (error) {
    const backoff = Math.min(300_000, 5000 * 2 ** (job.attempts - 1)) + crypto.randomInt(1000);
    const delay = Math.max(backoff, error instanceof ResendError ? error.retryAfterMs : 0);
    if (!(error instanceof ResendError) || !error.retryable || job.attempts >= maxAttempts
      || Date.now() + delay + 8000 >= job.sendUntil.getTime()) return finish(job, 'failed');
    await AccountDelivery.updateOne({ _id: job._id, state: 'pending', leaseId: job.leaseId },
      { $set: { nextAttemptAt: new Date(Date.now() + delay) }, $unset: { leaseId: 1 } });
    return;
  }
  await finish(job, 'accepted');
}

export function startAccountDelivery(resolve: ResolveRecovery) {
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!running) running = processAccountDelivery(resolve)
      .catch(() => console.error('Account delivery worker failed'))
      .finally(() => { running = undefined; });
  }, 1100);
  timer.unref();
  return async () => { clearInterval(timer); await running; };
}
