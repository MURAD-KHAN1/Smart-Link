import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import { Session } from '../models/Session.js';
import { User } from '../models/User.js';
import { Organization } from '../models/Organization.js';
import { hostedMfaRequired, requiresLoginMfa } from '../services/security.js';

export type AuthIdentity = {
  sub: string;
  sid: string;
  organizationId: string;
  role: 'OWNER' | 'CUSTOMER';
  authVersion: number;
  mfaVerified: boolean;
  mfaVerifiedAt: Date | null;
  passwordVerifiedAt: Date | null;
};

declare module 'express-serve-static-core' {
  interface Request { auth?: AuthIdentity }
}

const objectId = z.string().regex(/^[a-f0-9]{24}$/i);
const claimsSchema = z.object({
  sub: objectId,
  sid: objectId,
  org: objectId,
  role: z.enum(['OWNER', 'CUSTOMER']),
  authVersion: z.number().int().nonnegative(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
  iss: z.literal('wifi-app'),
  aud: z.literal('wifi-app-mobile'),
});

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ') || header.length > 8192) return res.status(401).json({ error: 'Authentication required' });
  let claims: z.infer<typeof claimsSchema>;
  try {
    const verified = jwt.verify(header.slice(7), env.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'], issuer: 'wifi-app', audience: 'wifi-app-mobile',
    });
    claims = claimsSchema.parse(verified);
    if (claims.iat > Math.floor(Date.now() / 1000) + 5 || claims.iat >= claims.exp
      || claims.exp - claims.iat > env.JWT_ACCESS_TTL_SECONDS) throw new Error('Invalid token lifetime');
  } catch {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    const now = new Date();
    const family = await Session.findOne({
      _id: claims.sid, userId: claims.sub, organizationId: claims.org,
      authVersion: claims.authVersion, revokedAt: null, expiresAt: { $gt: now },
    }).lean();
    if (!family || claims.exp * 1000 > family.expiresAt.getTime()) return res.status(401).json({ error: 'Authentication required' });
    const user = await User.findOne({
      _id: claims.sub, organizationId: claims.org, status: 'ACTIVE',
      authVersion: claims.authVersion, role: claims.role,
    }).lean();
    const organization = await Organization.findOne({ _id: claims.org, status: 'ACTIVE' }).lean();
    if (!user || !organization
      || (requiresLoginMfa(user) && !family.mfaVerified)) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.auth = {
      sub: claims.sub, sid: claims.sid, organizationId: claims.org, role: claims.role,
      authVersion: claims.authVersion, mfaVerified: family.mfaVerified,
      mfaVerifiedAt: family.mfaVerifiedAt ?? null,
      passwordVerifiedAt: family.passwordVerifiedAt ?? null,
    };
    return next();
  } catch (error) { return next(error); }
}

export function requireRole(...roles: AuthIdentity['role'][]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || !roles.includes(req.auth.role)) return res.status(403).json({ error: 'Forbidden' });
    return next();
  };
}

export function requireSensitiveRead(req: Request, res: Response, next: NextFunction) {
  return hostedMfaRequired() ? requireFreshMfa(req, res, next) : next();
}

/** Sensitive routes require a recent verification stored on the live server-side session. */
export function requireFreshMfa(req: Request, res: Response, next: NextFunction) {
  if (!hostedMfaRequired()) {
    const verifiedAt = req.auth?.passwordVerifiedAt?.getTime();
    if (!verifiedAt || verifiedAt > Date.now() || verifiedAt < Date.now() - env.MFA_CHALLENGE_TTL_SECONDS * 1000) return res.status(403).json({ error: 'Fresh password verification required', code: 'PASSWORD_REAUTH_REQUIRED' });
    return next();
  }
  const verifiedAt = req.auth?.mfaVerifiedAt?.getTime();
  const oldestAccepted = Date.now() - env.MFA_CHALLENGE_TTL_SECONDS * 1000;
  if (!req.auth?.mfaVerified || !verifiedAt || verifiedAt > Date.now() || verifiedAt < oldestAccepted) {
    return res.status(403).json({ error: 'Fresh MFA verification required', code: 'MFA_REAUTH_REQUIRED' });
  }
  return next();
}


