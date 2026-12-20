import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { generateSecret, generateURI, verify } from 'otplib';
import { env } from '../config/env.js';
import type { AuthIdentity } from '../middleware/auth.js';
import { ApiError } from '../middleware/error.js';
import { User, type UserDocument } from '../models/User.js';
import { Organization } from '../models/Organization.js';
import { MfaChallenge } from '../models/MfaChallenge.js';
import { Session } from '../models/Session.js';
import { buildSessionResponse } from './authService.js';
import { hashOpaqueToken } from './accountService.js';
import { enforceAccountLimit } from './rateLimit.js';
import { audit, hostedMfaRequired } from './security.js';

const MAX_CHALLENGE_ATTEMPTS = 5;

export function encryptMfaSecret(secret: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(env.MFA_ENCRYPTION_KEY, 'hex'), iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}
function decryptMfaSecret(value: string) {
  const [version, iv, tag, encrypted] = value.split('.');
  if (version !== 'v1' || !iv || !tag || !encrypted) throw new Error('Invalid MFA secret envelope');
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(env.MFA_ENCRYPTION_KEY, 'hex'), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}

export async function createLoginChallenge(user: UserDocument, stepUpSessionId?: string) {
  await enforceAccountLimit(`mfa:create:${user._id}`, 10, env.MFA_CHALLENGE_TTL_SECONDS * 1000);
  const challengeToken = crypto.randomBytes(48).toString('base64url');
  const enrollmentRequired = !user.mfaEnabled;
  if (stepUpSessionId && enrollmentRequired) throw new ApiError(403, 'An enrolled authenticator is required');
  const expiresAt = new Date(Date.now() + env.MFA_CHALLENGE_TTL_SECONDS * 1000);
  await MfaChallenge.create({
    userId: user._id, organizationId: user.organizationId, authVersion: user.authVersion, stepUpSessionId,
    tokenHash: hashOpaqueToken(challengeToken), enrollmentRequired, expiresAt,
    pendingSecretEncrypted: enrollmentRequired ? encryptMfaSecret(generateSecret()) : undefined,
  });
  await audit('mfa.challenge_created', String(user.organizationId), String(user._id), String(user._id));
  return { mfaRequired: true as const, challengeToken, ...(stepUpSessionId ? { stepUp: true as const } : {}), enrollmentRequired, expiresAt: expiresAt.toISOString() };
}
async function getChallenge(challengeToken: string, attempt: boolean, stepUp?: AuthIdentity) {
  const tokenHash = hashOpaqueToken(challengeToken);
  await enforceAccountLimit(`mfa:challenge:${tokenHash}`, 10, env.MFA_CHALLENGE_TTL_SECONDS * 1000);
  const filter = { tokenHash,
    ...(stepUp ? { stepUpSessionId: stepUp.sid, userId: stepUp.sub, organizationId: stepUp.organizationId, authVersion: stepUp.authVersion } : { stepUpSessionId: { $exists: false } }),
    consumedAt: null, expiresAt: { $gt: new Date() }, attempts: { $lt: MAX_CHALLENGE_ATTEMPTS } };
  const query = attempt
    ? MfaChallenge.findOneAndUpdate(filter, { $inc: { attempts: 1 } }, { returnDocument: 'after' })
    : MfaChallenge.findOne(filter);
  const challenge = await query.select('+pendingSecretEncrypted');
  if (!challenge) throw new ApiError(stepUp ? 422 : 401, 'MFA challenge is invalid or expired');
  await enforceAccountLimit(`mfa:user:${challenge.userId}`, 10, 15 * 60 * 1000);
  const user = await User.findOne({
    _id: challenge.userId, organizationId: challenge.organizationId,
    status: 'ACTIVE', authVersion: challenge.authVersion,
  }).select('+mfaSecretEncrypted +mfaLastUsedStep +mfaRecoveryCodeHashes');
  const organization = await Organization.findOne({ _id: challenge.organizationId, status: 'ACTIVE' });
  if (!user || !organization || challenge.enrollmentRequired === user.mfaEnabled) {
    throw new ApiError(401, 'MFA challenge is invalid or expired');
  }
  return { challenge, user, organization };
}

export async function enrollMfa(challengeToken: string) {
  const { challenge, user, organization } = await getChallenge(challengeToken, false);
  if (!challenge.enrollmentRequired || !challenge.pendingSecretEncrypted) throw new ApiError(400, 'MFA enrollment is unavailable');
  const secret = decryptMfaSecret(challenge.pendingSecretEncrypted);
  return {
    secret,
    uri: generateURI({ issuer: 'Wifi-App', label: `${organization.slug}:${user.email}`, secret }),
  };
}

export async function verifyMfa(challengeToken: string, code: string, stepUp?: AuthIdentity) {
  const { challenge, user } = await getChallenge(challengeToken, true, stepUp);
  const invalid = () => new ApiError(stepUp ? 422 : 401, 'MFA verification failed. Use a fresh code or request another challenge.');
  const encryptedSecret = challenge.enrollmentRequired ? challenge.pendingSecretEncrypted : user.mfaSecretEncrypted;
  if (!encryptedSecret) throw new ApiError(401, 'MFA verification failed');
  const verified = await verify({
    secret: decryptMfaSecret(encryptedSecret), token: code,
    epochTolerance: 30, afterTimeStep: !challenge.enrollmentRequired && user.mfaLastUsedStep >= 0 ? user.mfaLastUsedStep : undefined,
  });
  if (!verified.valid || !('timeStep' in verified) || typeof verified.timeStep !== 'number') {
    await audit('mfa.verification_failed', String(user.organizationId), String(user._id), String(user._id));
    throw invalid();
  }
  const step = verified.timeStep;
  const recoveryCodes = challenge.enrollmentRequired && env.NODE_ENV !== 'demo'
    ? Array.from({ length: 10 }, () => crypto.randomBytes(16).toString('hex').match(/.{4}/g)!.join('-'))
    : undefined;
  const session = await mongoose.startSession();
  let authVersion = user.authVersion;
  try {
    await session.withTransaction(async () => {
      const consumed = await MfaChallenge.findOneAndUpdate(
        { _id: challenge._id, consumedAt: null, expiresAt: { $gt: new Date() } },
        { $set: { consumedAt: new Date() } }, { returnDocument: 'after', session },
      );
      if (!consumed) throw new ApiError(401, 'MFA challenge is invalid or expired');
      const updated = challenge.enrollmentRequired
        ? await User.findOneAndUpdate(
          { _id: user._id, organizationId: user.organizationId, authVersion: user.authVersion, status: 'ACTIVE', mfaEnabled: false },
          {
            $set: { mfaEnabled: true, mfaSecretEncrypted: encryptedSecret, mfaLastUsedStep: step, mfaRecoveryCodeHashes: recoveryCodes?.map(hashRecoveryCode) ?? [] },
            $inc: { authVersion: 1 },
          }, { returnDocument: 'after', session },
        )
        : await User.findOneAndUpdate(
          { _id: user._id, organizationId: user.organizationId, authVersion: user.authVersion, status: 'ACTIVE', mfaEnabled: true, mfaLastUsedStep: { $lt: step } },
          { $set: { mfaLastUsedStep: step } }, { returnDocument: 'after', session },
        );
      if (!updated) throw invalid();
      if (stepUp) {
        const verifiedAt = new Date();
        const live = await Session.updateOne({ _id: stepUp.sid, userId: user._id, organizationId: user.organizationId,
          authVersion: user.authVersion, revokedAt: null, expiresAt: { $gt: verifiedAt },
          ...(hostedMfaRequired() ? { mfaVerified: true } : {}) },
          { $set: { mfaVerified: true, mfaVerifiedAt: verifiedAt } }, { session });
        if (!live.matchedCount) throw new ApiError(401, 'Authentication required');
        await audit('mfa.reverified', user.organizationId, user._id, stepUp.sid, session);
        return;
      }
      authVersion = updated.authVersion;
      if (challenge.enrollmentRequired) {
        await Session.updateMany({ userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
      }
      await audit(challenge.enrollmentRequired ? 'mfa.enrolled' : 'mfa.verified', String(user.organizationId), String(user._id), String(user._id), session);
    });
  } finally {
    await session.endSession();
  }
  if (stepUp) return;
  const response = await buildSessionResponse(user._id, user.organizationId, true, authVersion);
  return recoveryCodes ? { ...response, recoveryCodes } : response;
}

function hashRecoveryCode(code: string) {
  return hashOpaqueToken(code.replaceAll('-', '').toLowerCase());
}

export async function recoverMfa(challengeToken: string, recoveryCode: string) {
  const { challenge, user } = await getChallenge(challengeToken, true);
  if (challenge.enrollmentRequired || !user.mfaEnabled) throw new ApiError(401, 'MFA recovery failed');
  const codeHash = hashRecoveryCode(recoveryCode);
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const consumed = await MfaChallenge.findOneAndUpdate(
        { _id: challenge._id, consumedAt: null, expiresAt: { $gt: new Date() } },
        { $set: { consumedAt: new Date() } }, { returnDocument: 'after', session },
      );
      if (!consumed) throw new ApiError(401, 'MFA challenge is invalid or expired');
      const updated = await User.findOneAndUpdate(
        {
          _id: user._id, organizationId: user.organizationId, status: 'ACTIVE',
          authVersion: user.authVersion, mfaEnabled: true, mfaRecoveryCodeHashes: codeHash,
        },
        { $pull: { mfaRecoveryCodeHashes: codeHash } }, { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError(401, 'MFA recovery failed');
      await audit('mfa.recovery_used', String(user.organizationId), String(user._id), String(user._id), session);
    });
  } finally {
    await session.endSession();
  }
  return buildSessionResponse(user._id, user.organizationId, true, user.authVersion);
}

