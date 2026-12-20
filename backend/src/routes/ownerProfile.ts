import mongoose from 'mongoose';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireFreshMfa, requireRole } from '../middleware/auth.js';
import { User } from '../models/User.js';
import { Session } from '../models/Session.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { OwnerOtp } from '../models/OwnerOtp.js';
import { ApiError } from '../middleware/error.js';
import { hashPassword, verifyPassword } from '../services/authService.js';
import { privateImage } from '../services/paymentEvidence.js';
import { audit } from '../services/security.js';
import { enforceAccountLimit } from '../services/rateLimit.js';

export const ownerProfileRouter = Router();
ownerProfileRouter.use(requireAuth, requireRole('OWNER'));
ownerProfileRouter.get('/', async (req, res) => {
  const user = await User.findOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId }).select('+profileImage').lean();
  if (!user) throw new ApiError(404, 'Account not found');
  res.json({ name: user.name, email: user.email, phone: user.phone ?? '', createdAt: user.createdAt, mfaEnabled: user.mfaEnabled, notificationPreferences: { billing: user.notificationPreferences?.billing ?? true }, image: user.profileImage?.toString('base64') ?? null });
});
ownerProfileRouter.post('/notifications', async (req, res) => {
  const { billing } = z.object({ billing: z.boolean() }).strict().parse(req.body);
  await User.updateOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId }, { $set: { 'notificationPreferences.billing': billing } });
  res.status(204).end();
});
ownerProfileRouter.post('/', requireFreshMfa, async (req, res) => {
  const input = z.object({ name: z.string().trim().min(2).max(120), phone: z.string().trim().max(20).regex(/^[+\d ()-]*$/) }).strict().parse(req.body);
  await mongoose.connection.transaction(async session => {
    await User.updateOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId }, { $set: input }, { session });
    await audit('owner.profile_updated', req.auth!.organizationId, req.auth!.sub, req.auth!.sub, session);
  });
  res.status(204).end();
});
ownerProfileRouter.post('/photo', requireFreshMfa, async (req, res) => {
  const { image } = z.object({ image: z.string().max(1_400_000).nullable() }).strict().parse(req.body);
  const photo = image ? (await privateImage(image)).image : undefined;
  await mongoose.connection.transaction(async session => {
    await User.updateOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId }, photo ? { $set: { profileImage: photo } } : { $unset: { profileImage: 1 } }, { session });
    await audit('owner.photo_updated', req.auth!.organizationId, req.auth!.sub, req.auth!.sub, session);
  });
  res.status(204).end();
});
ownerProfileRouter.get('/sessions', requireFreshMfa, async (req, res) => {
  const rows = await Session.find({ userId: req.auth!.sub, organizationId: req.auth!.organizationId, revokedAt: null, expiresAt: { $gt: new Date() } }).select('_id createdAt expiresAt').sort({ createdAt: -1 }).limit(100).lean();
  res.json({ sessions: rows.map(s => ({ id: String(s._id), current: String(s._id) === req.auth!.sid, createdAt: s.createdAt, expiresAt: s.expiresAt })) });
});
ownerProfileRouter.post('/sessions/revoke', requireFreshMfa, async (req, res) => {
  const { id } = z.object({ id: z.string().regex(/^[a-f\d]{24}$/i) }).strict().parse(req.body);
  await mongoose.connection.transaction(async session => {
    const changed = await Session.updateOne({ _id: id, userId: req.auth!.sub, organizationId: req.auth!.organizationId, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
    if (!changed.modifiedCount) throw new ApiError(404, 'Session not found');
    await audit('owner.session_revoked', req.auth!.organizationId, req.auth!.sub, id, session);
  });
  res.status(204).end();
});
ownerProfileRouter.post('/password', requireFreshMfa, async (req, res) => {
  const input = z.object({ currentPassword: z.string().min(1).max(1024), newPassword: z.string().min(12).max(128) }).strict().parse(req.body);
  await enforceAccountLimit('owner-password-change:' + req.auth!.sub, 5, 15 * 60000);
  const actor = req.auth!;
  const user = await User.findOne({ _id: actor.sub, organizationId: actor.organizationId, authVersion: actor.authVersion }).select('+passwordHash');
  if (!user || !await verifyPassword(user.passwordHash, input.currentPassword) || await verifyPassword(user.passwordHash, input.newPassword)) throw new ApiError(400, 'Password change could not be completed');
  const passwordHash = await hashPassword(input.newPassword);
  await mongoose.connection.transaction(async session => {
    const changed = await User.updateOne({ _id: actor.sub, organizationId: actor.organizationId, authVersion: actor.authVersion }, { $set: { passwordHash }, $inc: { authVersion: 1 } }, { session });
    if (!changed.modifiedCount) throw new ApiError(409, 'Account changed');
    await Session.updateMany({ userId: actor.sub, organizationId: actor.organizationId, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
    await PasswordReset.updateMany({ userId: actor.sub, organizationId: actor.organizationId, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
    await OwnerOtp.updateMany({ userId: actor.sub, organizationId: actor.organizationId, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
    await audit('owner.password_changed', actor.organizationId, actor.sub, actor.sub, session);
  });
  res.status(204).end();
});
