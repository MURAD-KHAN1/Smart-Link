import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import type { Request, Response } from 'express';
import { hashPassword, verifyPassword, createAccessToken, hashRefreshToken } from '../src/services/authService.js';
import { requireAuth, requireFreshMfa, requireRole } from '../src/middleware/auth.js';
import { env, parseEnvironment } from '../src/config/env.js';

function response() {
  const mock = { statusCode: 200, status(code: number) { mock.statusCode = code; return mock; }, json() { return mock; } }; return mock as unknown as Response;
}
describe('authentication units', () => {
  it('uses salted Argon2id and verifies long passphrases without truncation', async () => {
    const password = 'correct-'.repeat(16);
    const hash = await hashPassword(password);
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(hash, password)).toBe(true);
    expect(await verifyPassword(hash, password + 'x')).toBe(false);
    expect(await hashPassword(password)).not.toBe(hash);
  });
  it('returns generic failure for corrupt password hashes', async () => {
    expect(await verifyPassword('bad-hash', 'a long passphrase')).toBe(false);
  });
  it('hashes refresh tokens deterministically without retaining plaintext', () => {
    expect(hashRefreshToken('synthetic')).toHaveLength(64);
    expect(hashRefreshToken('synthetic')).not.toContain('synthetic');
  });
  it('signs required session and tenant claims with a limited lifetime', () => {
    const user = { _id: new Types.ObjectId(), organizationId: new Types.ObjectId(), role: 'OWNER' as const, authVersion: 2 };
    const session = { _id: new Types.ObjectId(), authVersion: 2, expiresAt: new Date(Date.now() + 3600000) };
    const claims = jwt.verify(createAccessToken(user, session as never), env.JWT_ACCESS_SECRET, { algorithms: ['HS256'], issuer: 'wifi-app', audience: 'wifi-app-mobile' }) as jwt.JwtPayload;
    expect(claims.sub).toBe(String(user._id)); expect(claims.sid).toBe(String(session._id));
    expect(claims.org).toBe(String(user.organizationId)); expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(900);
  });
  it('rejects expired JWT before contacting persistence', async () => {
    const token = jwt.sign({ sub: String(new Types.ObjectId()) }, env.JWT_ACCESS_SECRET, { expiresIn: -1, issuer: 'wifi-app', audience: 'wifi-app-mobile' });
    const res = response();
    await requireAuth({ headers: { authorization: `Bearer ${token}` } } as Request, res, () => { throw new Error('Must not authorize'); });
    expect(res.statusCode).toBe(401);
  });
  it('rejects missing authentication and customer owner-role access', async () => {
    const res = response();
    await requireAuth({ headers: {} } as Request, res, () => { throw new Error('Must not authorize'); });
    expect(res.statusCode).toBe(401);
    const req = { auth: { sub: 'c', sid: 's', organizationId: 'o', role: 'CUSTOMER', authVersion: 0 } } as Request;
    requireRole('OWNER')(req, res, () => { throw new Error('Must not authorize'); });
    expect(res.statusCode).toBe(403);
  });
  it('requires a fresh server-side MFA timestamp for sensitive operations', () => {
    const previousEnvironment = env.NODE_ENV;
    env.NODE_ENV = 'production';
    try {
    const fresh = { auth: { mfaVerified: true, mfaVerifiedAt: new Date() } } as Request;
    let allowed = false;
    requireFreshMfa(fresh, response(), () => { allowed = true; });
    expect(allowed).toBe(true);

    const stale = { auth: { mfaVerified: true, mfaVerifiedAt: new Date(Date.now() - (env.MFA_CHALLENGE_TTL_SECONDS + 1) * 1000) } } as Request;
    const res = response();
    requireFreshMfa(stale, res, () => { throw new Error('Must not authorize'); });
    expect(res.statusCode).toBe(403);
    } finally { env.NODE_ENV = previousEnvironment; }
  });
  it('requires fresh password verification in development even with fresh MFA', () => {
    const req = { auth: { mfaVerified: true, mfaVerifiedAt: new Date() } } as Request;
    const res = response();
    requireFreshMfa(req, res, () => { throw new Error('Password verification is required'); });
    expect(res.statusCode).toBe(403);
    req.auth!.passwordVerifiedAt = new Date();
    let allowed = false;
    requireFreshMfa(req, response(), () => { allowed = true; });
    expect(allowed).toBe(true);
  });
  it('requires explicit secrets and environment-specific database names', () => {
    expect(() => parseEnvironment({ ...process.env, JWT_ACCESS_SECRET: undefined })).toThrow('JWT_ACCESS_SECRET');
    expect(() => parseEnvironment({ ...process.env, MONGODB_URI: 'mongodb://127.0.0.1/restaurant' })).toThrow('database name');
    expect(() => parseEnvironment({ ...process.env, JWT_ACCESS_SECRET: '0'.repeat(64) })).toThrow('cryptographically');
    expect(() => parseEnvironment({ ...process.env, MFA_ENCRYPTION_KEY: env.JWT_ACCESS_SECRET })).toThrow('distinct');
  });
  it('fails closed in production pending real delivery infrastructure', () => {
    expect(() => parseEnvironment({ ...process.env, NODE_ENV: 'production', MONGODB_URI: 'mongodb+srv://synthetic.invalid/wifi_app_prod', HTTPS_ENFORCED: 'true', TRUST_PROXY_HOPS: '1', CORS_ORIGINS: 'https://app.example.test' })).toThrow('Production release blocked');
  });
});

