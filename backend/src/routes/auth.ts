import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Router } from 'express';
import { z } from 'zod';
import { User } from '../models/User.js';
import { Session } from '../models/Session.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { classroomLoginAllowed } from '../config/classroom.js';
import { Organization } from '../models/Organization.js';
import {
  buildSessionResponse, verifyLoginPassword, rotateRefreshToken,
  revokeRefreshToken, revokeAllForUser, serializeUser, hashPassword, verifyPassword,
} from '../services/authService.js';
import { createLoginChallenge } from '../services/mfaService.js';
import { audit, hostedMfaRequired, requiresLoginMfa } from '../services/security.js';
import { enforceAccountLimit } from '../services/rateLimit.js';
import { normalizePakistanPhone } from '../services/phone.js';
import { privateImage } from '../services/paymentEvidence.js';
import { requireAuth, requireSensitiveRead, requireRole } from '../middleware/auth.js';

export const authRouter = Router();
const loginSchema = z.object({
  organizationSlug: z.string().trim().toLowerCase().min(2).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  email: z.string().trim().email().max(254).toLowerCase().optional(),
  phone: z.string().trim().max(20).refine((value) => normalizePakistanPhone(value) !== null).optional(),
  password: z.string().min(8).max(1024),
}).strict().refine((value) => Boolean(value.email) !== Boolean(value.phone), 'Provide one login identifier');
const refreshSchema = z.object({ refreshToken: z.string().min(32).max(256).regex(/^[A-Za-z0-9_-]+$/) }).strict();

// Credentials are always resolved within the tenant named by the login form.
authRouter.post('/login', async (req, res, next) => {
  try {
    const input = loginSchema.parse(req.body);
    const normalizedPhone = input.phone ? normalizePakistanPhone(input.phone)! : undefined;
    const accountKey = crypto.createHash('sha256').update(`${input.organizationSlug}\0${input.email ?? normalizedPhone}`).digest('hex');
    await enforceAccountLimit(`login:${accountKey}`);
    const organization = classroomLoginAllowed(input.organizationSlug, input.email)
      ? await Organization.findOne({ slug: input.organizationSlug }) : null;
    let user = null;
    if (organization && input.email) user = await User.findOne({ organizationId: organization._id, email: input.email }).select('+passwordHash');
    if (organization && normalizedPhone) {
      // Check legacy records as well as canonical keys; ambiguous identities fail closed.
      const candidates = await User.find({ organizationId: organization._id, role: 'CUSTOMER', phone: { $exists: true } }).select('phone').lean();
      const matches = candidates.filter((candidate) => candidate.phone && normalizePakistanPhone(candidate.phone) === normalizedPhone);
      if (matches.length === 1) user = await User.findOne({ _id: matches[0]._id, organizationId: organization._id, role: 'CUSTOMER' }).select('+passwordHash');
    }
    if (user) await enforceAccountLimit('login-user:' + String(user._id));
    const valid = await verifyLoginPassword(user?.passwordHash, input.password);
    if (!valid || !user || user.status !== 'ACTIVE' || organization?.status !== 'ACTIVE') {
      await audit('auth.login_failed', organization ? String(organization._id) : undefined);
      return res.status(401).json({ error: 'Invalid organization, credentials or password' });
    }
    if (requiresLoginMfa(user)) {
      return res.json(await createLoginChallenge(user));
    }
    const result = await buildSessionResponse(user._id, user.organizationId, false, user.authVersion, !hostedMfaRequired());
    return res.json(result);
  } catch (error) { return next(error); }
});

authRouter.post('/change-password', requireAuth, requireRole('CUSTOMER'), async (req, res, next) => {
  try {
    const input = z.object({ currentPassword: z.string().min(1).max(1024), newPassword: z.string().min(8).max(128) }).strict().parse(req.body);
    await enforceAccountLimit('customer-password-change:' + req.auth!.sub, 5, 15 * 60000);
    const customer = await User.findOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: 'ACTIVE', authVersion: req.auth!.authVersion }).select('+passwordHash');
    if (!customer || !await verifyPassword(customer.passwordHash, input.currentPassword) || await verifyPassword(customer.passwordHash, input.newPassword)) return res.status(400).json({ error: 'Password change could not be completed' });
    const newHash = await hashPassword(input.newPassword);
    const transaction = await mongoose.startSession();
    try {
      const changed = await transaction.withTransaction(async () => {
        const updated = await User.updateOne({ _id: customer._id, organizationId: customer.organizationId, status: 'ACTIVE', authVersion: req.auth!.authVersion }, { $set: { passwordHash: newHash }, $inc: { authVersion: 1 } }, { session: transaction });
        if (updated.modifiedCount !== 1) return false;
        await Session.updateMany({ userId: customer._id, organizationId: customer.organizationId, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session: transaction });
        await PasswordReset.updateMany({ userId: customer._id, organizationId: customer.organizationId, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session: transaction });
        await audit('customer.password_changed', customer.organizationId, customer._id, customer._id, transaction);
        return true;
      });
      if (!changed) return res.status(409).json({ error: 'Password change could not be completed' });
    } finally { await transaction.endSession(); }
    return res.status(204).end();
  } catch (error) { return next(error); }
});

authRouter.post('/verify-password', requireAuth, requireRole('OWNER'), async (req, res, next) => {
  try {
    if (hostedMfaRequired()) return res.status(404).json({ error: 'Not found' });
    const { password } = z.object({ password: z.string().min(1).max(1024) }).strict().parse(req.body);
    await enforceAccountLimit('password-reauth:' + req.auth!.sub, 5, 15 * 60000);
    const user = await User.findOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId, role: 'OWNER', status: 'ACTIVE', authVersion: req.auth!.authVersion }).select('+passwordHash');
    const valid = await verifyLoginPassword(user?.passwordHash, password);
    if (!valid || !user) { await audit('password_verification.failed', req.auth!.organizationId, req.auth!.sub); return res.status(403).json({ error: 'Password verification failed' }); }
    const transaction = await mongoose.startSession();
    try {
      const verified = await transaction.withTransaction(async () => {
        const updated = await Session.updateOne({ _id: req.auth!.sid, userId: user._id, organizationId: user.organizationId, authVersion: user.authVersion, revokedAt: null, expiresAt: { $gt: new Date() } }, { $set: { passwordVerifiedAt: new Date() } }, { session: transaction });
        if (updated.modifiedCount !== 1) return false;
        await audit('password_verification.succeeded', req.auth!.organizationId, req.auth!.sub, req.auth!.sid, transaction);
        return true;
      });
      if (!verified) return res.status(401).json({ error: 'Authentication required' });
    } finally { await transaction.endSession(); }
    return res.status(204).end();
  } catch (error) { return next(error); }
});

authRouter.post('/refresh', async (req, res, next) => {
  try {
    const input = refreshSchema.parse(req.body);
    const rotated = await rotateRefreshToken(input.refreshToken);
    if (!rotated) return res.status(401).json({ error: 'Session is invalid or expired' });
    return res.json({
      accessToken: rotated.accessToken, refreshToken: rotated.refreshToken,
      user: serializeUser(rotated.user, rotated.organization),
    });
  } catch (error) { return next(error); }
});

authRouter.post('/logout', async (req, res, next) => {
  try {
    const input = refreshSchema.parse(req.body);
    await revokeRefreshToken(input.refreshToken);
    return res.status(204).end();
  } catch (error) { return next(error); }
});

authRouter.post('/logout-all', requireAuth, async (req, res, next) => {
  try {
    z.object({}).strict().parse(req.body ?? {});
    await revokeAllForUser(req.auth!.sub, req.auth!.organizationId);
    return res.status(204).end();
  } catch (error) { return next(error); }
});

authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    z.object({}).strict().parse(req.query);
    const user = await User.findOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId, status: 'ACTIVE' });
    const organization = await Organization.findOne({ _id: req.auth!.organizationId, status: 'ACTIVE' });
    if (!user || !organization) return res.status(401).json({ error: 'Authentication required' });
    return res.json(serializeUser(user, organization));
  } catch (error) { return next(error); }
});

const ownProfile = [requireAuth, requireRole('CUSTOMER')];
const activeCustomer = (identity: { sub: string; organizationId: string; authVersion: number }) => ({
  _id: identity.sub, organizationId: identity.organizationId, authVersion: identity.authVersion,
  role: 'CUSTOMER', status: 'ACTIVE',
} as const);
authRouter.get('/me/profile', ...ownProfile, async (req, res) => {
  const customer = await User.findOne(activeCustomer(req.auth!)).select('name email phone city +profileImage').lean();
  if (!customer) return res.status(404).json({ error: 'Customer profile unavailable' });
  return res.json({ name: customer.name, email: customer.email ?? null, phone: customer.phone ?? '', city: customer.city ?? '', photo: customer.profileImage?.toString('base64') ?? null });
});
authRouter.post('/me/profile', ...ownProfile, async (req, res) => {
  const { name, city } = z.object({ name: z.string().trim().min(2).max(120), city: z.string().trim().max(100) }).strict().parse(req.body);
  const actor = req.auth!;
  const updated = await mongoose.connection.transaction(async session => {
    const result = await User.updateOne(activeCustomer(actor), { $set: { name, city } }, { session, runValidators: true });
    if (result.matchedCount) await audit('customer.updated', actor.organizationId, actor.sub, actor.sub, session);
    return result.matchedCount;
  });
  return res.status(updated ? 204 : 404).end();
});
authRouter.post('/me/profile/photo', ...ownProfile, async (req, res) => {
  const { image } = z.object({ image: z.string().max(1_400_000).nullable() }).strict().parse(req.body);
  const actor = req.auth!;
  await enforceAccountLimit('customer-profile-photo:' + actor.sub, 10, 60000);
  const photo = image === null ? null : (await privateImage(image)).image;
  const updated = await mongoose.connection.transaction(async session => {
    const result = await User.updateOne(activeCustomer(actor), photo ? { $set: { profileImage: photo } } : { $unset: { profileImage: 1 } }, { session });
    if (result.matchedCount) await audit(photo ? 'customer.photo_updated' : 'customer.photo_removed', actor.organizationId, actor.sub, actor.sub, session);
    return result.matchedCount;
  });
  return res.status(updated ? 204 : 404).end();
});

// This resource check deliberately scopes the lookup before deciding existence.
authRouter.get('/customers/:id', requireAuth, requireRole('OWNER'), requireSensitiveRead, async (req, res, next) => {
  try {
    z.object({}).strict().parse(req.query);
    const customerId = z.string().regex(/^[a-f0-9]{24}$/i).parse(req.params.id);
    const user = await User.findOne({ _id: customerId, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } });
    if (!user) return res.status(404).json({ error: 'Customer not found' });
    return res.json({ id: String(user._id), name: user.name, email: user.email, phone: user.phone ?? '', city: user.city ?? '', installationDate: user.installationDate ?? '', notes: user.notes ?? '', role: user.role, organizationId: String(user.organizationId), status: user.status });
  } catch (error) { return next(error); }
});


