import argon2 from 'argon2';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.js';
import { User, type UserRecord } from '../models/User.js';
import { Organization, type OrganizationRecord } from '../models/Organization.js';
import { Session, type SessionDocument } from '../models/Session.js';
import { RefreshToken } from '../models/RefreshToken.js';
import { audit, requiresLoginMfa } from './security.js';

const argonOptions = { type: argon2.argon2id as 2, memoryCost: 19456, timeCost: 2, parallelism: 1 };
let dummyPasswordHash: Promise<string> | undefined;

export async function hashPassword(password: string) {
  return argon2.hash(password, argonOptions);
}

export async function verifyPassword(hash: string, password: string) {
  try { return await argon2.verify(hash, password); } catch { return false; }
}

// Unknown tenants and users still perform the expensive password verification.
export async function verifyLoginPassword(hash: string | undefined, password: string) {
  dummyPasswordHash ??= hashPassword(crypto.randomBytes(48).toString('base64url'));
  const candidate = hash ?? await dummyPasswordHash;
  return verifyPassword(candidate, password);
}

export function hashRefreshToken(token: string) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export type SafeUserSource = Pick<UserRecord, 'name' | 'email' | 'role' | 'organizationId'> & { _id: Types.ObjectId };
type SafeOrganizationSource = Pick<OrganizationRecord, 'name' | 'slug'> & { _id: Types.ObjectId };

export function serializeUser(user: SafeUserSource, organization: SafeOrganizationSource) {
  return {
    id: String(user._id), name: user.name, email: user.email ?? null, role: user.role,
    organizationId: String(user.organizationId),
    ...(env.NODE_ENV === 'production' ? { verifiedAccountDelivery: true } : {}),
    organization: { id: String(organization._id), name: organization.name, slug: organization.slug },
  };
}

export function createAccessToken(
  user: Pick<UserRecord, 'organizationId' | 'role' | 'authVersion'> & { _id: Types.ObjectId },
  session: Pick<SessionDocument, '_id' | 'authVersion' | 'expiresAt'>,
) {
  const remainingSeconds = Math.floor((session.expiresAt.getTime() - Date.now()) / 1000);
  if (remainingSeconds <= 0 || session.authVersion !== user.authVersion) throw new ApiError(401, 'Session is invalid or expired');
  return jwt.sign(
    { sub: String(user._id), sid: String(session._id), org: String(user.organizationId), role: user.role, authVersion: user.authVersion },
    env.JWT_ACCESS_SECRET,
    { algorithm: 'HS256', expiresIn: Math.min(env.JWT_ACCESS_TTL_SECONDS, remainingSeconds), issuer: 'wifi-app', audience: 'wifi-app-mobile' },
  );
}

export async function issueSession(
  userId: Types.ObjectId | string,
  organizationId: Types.ObjectId | string,
  mfaVerified = false,
  expectedAuthVersion?: number,
  passwordVerified = false,
) {
  const dbSession = await mongoose.startSession();
  try {
    const result = await dbSession.withTransaction(async () => {
      const user = await User.findOne({ _id: userId, organizationId, status: 'ACTIVE' }).session(dbSession);
      const organization = await Organization.findOne({ _id: organizationId, status: 'ACTIVE' }).session(dbSession);
      if (!user || !organization || (expectedAuthVersion !== undefined && user.authVersion !== expectedAuthVersion)
        || (requiresLoginMfa(user) && !mfaVerified)) {
        throw new ApiError(401, 'Authentication required');
      }
      const refreshToken = crypto.randomBytes(48).toString('base64url');
      const expiresAt = new Date(Date.now() + env.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
      const [session] = await Session.create([{
        userId: user._id, organizationId: user.organizationId, authVersion: user.authVersion,
        mfaVerified, mfaVerifiedAt: mfaVerified ? new Date() : null, passwordVerifiedAt: passwordVerified && user.role === 'OWNER' ? new Date() : null, expiresAt,
      }], { session: dbSession });
      await RefreshToken.create([{
        tokenHash: hashRefreshToken(refreshToken), sessionId: session._id, expiresAt,
      }], { session: dbSession });
      await audit('session.created', String(user.organizationId), String(user._id), String(session._id), dbSession);
      return { refreshToken, sessionId: String(session._id), session, user, organization };
    });
    if (!result) throw new ApiError(401, 'Authentication required');
    return result;
  } finally { await dbSession.endSession(); }
}

export async function buildSessionResponse(
  userId: Types.ObjectId | string,
  organizationId: Types.ObjectId | string,
  mfaVerified = false,
  expectedAuthVersion?: number,
  passwordVerified = false,
) {
  const result = await issueSession(userId, organizationId, mfaVerified, expectedAuthVersion, passwordVerified);
  return {
    accessToken: createAccessToken(result.user, result.session),
    refreshToken: result.refreshToken,
    user: serializeUser(result.user, result.organization),
  };
}

export async function rotateRefreshToken(refreshToken: string) {
  const tokenHash = hashRefreshToken(refreshToken);
  const dbSession = await mongoose.startSession();
  try {
    return await dbSession.withTransaction(async () => {
      const now = new Date();
      const token = await RefreshToken.findOne({ tokenHash }).session(dbSession);
      if (!token) return null;
      const family = await Session.findById(token.sessionId).session(dbSession);
      if (!family) return null;

      if (token.consumedAt) {
        // This write conflicts with every concurrent rotation in this family.
        // A retry sees the latest committed descendant before revoking it.
        await Session.updateOne({ _id: family._id }, { $set: {
          revokedAt: family.revokedAt ?? now, replayDetectedAt: now,
        } }, { session: dbSession });
        await audit('session.refresh_replay', String(family.organizationId), String(family.userId), String(family._id), dbSession);
        return null;
      }
      if (family.revokedAt || family.expiresAt <= now || token.expiresAt <= now) return null;
      const user = await User.findOne({ _id: family.userId, organizationId: family.organizationId, status: 'ACTIVE' }).session(dbSession);
      const organization = await Organization.findOne({ _id: family.organizationId, status: 'ACTIVE' }).session(dbSession);
      if (!user || !organization || user.authVersion !== family.authVersion
        || (requiresLoginMfa(user) && !family.mfaVerified)) {
        await Session.updateOne({ _id: family._id }, { $set: { revokedAt: now } }, { session: dbSession });
        return null;
      }

      const liveFamily = await Session.findOneAndUpdate(
        { _id: family._id, revokedAt: null, expiresAt: { $gt: now }, authVersion: user.authVersion },
        { $inc: { rotationCounter: 1 } }, { returnDocument: 'after', session: dbSession },
      );
      if (!liveFamily) return null;
      const consumed = await RefreshToken.updateOne(
        { _id: token._id, consumedAt: null }, { $set: { consumedAt: now } }, { session: dbSession },
      );
      if (consumed.modifiedCount !== 1) throw new Error('Refresh token could not be consumed atomically');
      const nextToken = crypto.randomBytes(48).toString('base64url');
      await RefreshToken.create([{
        tokenHash: hashRefreshToken(nextToken), sessionId: family._id, expiresAt: family.expiresAt,
      }], { session: dbSession });
      await audit('session.refreshed', String(user.organizationId), String(user._id), String(family._id), dbSession);
      return { accessToken: createAccessToken(user, liveFamily), refreshToken: nextToken, user, organization, session: liveFamily };
    });
  } finally { await dbSession.endSession(); }
}

export async function revokeRefreshToken(refreshToken: string) {
  const token = await RefreshToken.findOne({ tokenHash: hashRefreshToken(refreshToken) });
  if (!token) return;
  const family = await Session.findOneAndUpdate({ _id: token.sessionId, revokedAt: null }, { $set: { revokedAt: new Date() } }, { returnDocument: 'after' });
  if (family) await audit('session.logout', String(family.organizationId), String(family.userId), String(family._id));
}

export async function revokeAllForUser(userId: Types.ObjectId | string, organizationId?: Types.ObjectId | string) {
  const dbSession = await mongoose.startSession();
  try {
    await dbSession.withTransaction(async () => {
      const filter = { _id: userId, ...(organizationId ? { organizationId } : {}) };
      const user = await User.findOneAndUpdate(filter, { $inc: { authVersion: 1 } }, { returnDocument: 'after', session: dbSession });
      if (!user) return;
      await Session.updateMany({ userId: user._id, organizationId: user.organizationId, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session: dbSession });
      await audit('session.logout_all', String(user.organizationId), String(user._id), String(user._id), dbSession);
    });
  } finally { await dbSession.endSession(); }
}

