import crypto from 'node:crypto';
import { requestOwnerOtp, verifyOwnerOtp } from '../services/ownerRecovery.js';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { env } from '../config/env.js';
import { Session } from '../models/Session.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { hashPassword } from '../services/authService.js';
import { enforceAccountLimit } from '../services/rateLimit.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { ApiError } from '../middleware/error.js';
import { requireAuth, requireFreshMfa, requireSensitiveRead, requireRole } from '../middleware/auth.js';
import { User } from '../models/User.js';
import { normalizePakistanPhone } from '../services/phone.js';
import { Invitation } from '../models/Invitation.js';
import {
  activateInvitation, emailSchema, issueInvitation, issuePhoneRecovery, opaqueTokenSchema,
  requestPasswordReset, resetPassword, revokeInvitation, slugSchema, registerCustomer, updateCustomer, confirmCustomerEmail, sendCustomerInvitation,
} from '../services/accountService.js';
import { createLoginChallenge, enrollMfa, recoverMfa, verifyMfa } from '../services/mfaService.js';
import { AuditLog } from '../models/AuditLog.js';
import { hostedMfaRequired } from '../services/security.js';
import { changeCustomerArchive, changeCustomerBlock } from '../services/customerArchive.js';

export const accountsRouter = Router();
accountsRouter.post('/owner-recovery/request', async (req, res) => {
  const input = z.object({ organizationSlug: slugSchema, email: emailSchema }).strict().parse(req.body);
  await requestOwnerOtp(input.organizationSlug, input.email);
  res.status(202).json({ message: 'If eligible, a code will be sent. Wait at least 60 seconds before requesting another.' });
});
accountsRouter.post('/owner-recovery/verify', async (req, res) => {
  const input = z.object({ organizationSlug: slugSchema, email: emailSchema, code: z.string().regex(/^\d{6}$/) }).strict().parse(req.body);
  res.json({ token: await verifyOwnerOtp(input.organizationSlug, input.email, input.code) });
});
function noQuery(req: Request) {
  if (Object.keys(req.query).length) throw new ApiError(400, 'Unexpected query parameters');
}
const passwordTokenSchema = z.object({ token: opaqueTokenSchema, password: z.string().min(8).max(128) }).strict();
const challengeSchema = z.object({ challengeToken: opaqueTokenSchema }).strict();

// Search and cursor boundaries are always applied inside the authenticated tenant.
accountsRouter.post('/customers/list', requireAuth, requireRole('OWNER'), requireSensitiveRead, async (req, res) => {
  noQuery(req);
  const input = z.object({
    cursor: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
    search: z.string().trim().max(80).refine(value => Array.from(value).every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)).default(''),
    status: z.enum(['ALL', 'ACTIVE', 'INVITED', 'DISABLED', 'BLOCKED']).default('ALL'),
    sort: z.enum(['newest', 'oldest', 'alphabetical']).default('newest'),
  }).strict().parse(req.body ?? {});
  const filter: Record<string, unknown> = { organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } };
  if (input.status !== 'ALL') filter.status = input.status;
  if (input.search) {
    const safeSearch = input.search.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
    filter.$or = [
      { name: { $regex: safeSearch, $options: 'i' } },
      { email: { $regex: safeSearch, $options: 'i' } },
      { phone: { $regex: safeSearch, $options: 'i' } },
      { $expr: { $regexMatch: { input: { $toString: '$_id' }, regex: safeSearch, options: 'i' } } },
    ];
  }
  const collation = { locale: 'en', strength: 2 as const };
  let boundary: Record<string, unknown> = {};
  if (input.cursor) {
    const anchor = await User.findOne({ ...filter, _id: input.cursor }).select('_id name createdAt').collation(collation).lean();
    if (!anchor) throw new ApiError(400, 'Invalid customer cursor');
    if (input.sort === 'alphabetical') {
      boundary = { $or: [{ name: { $gt: anchor.name } }, { name: anchor.name, _id: { $gt: anchor._id } }] };
    } else {
      const op = input.sort === 'oldest' ? '$gt' : '$lt';
      boundary = { $or: [{ createdAt: { [op]: anchor.createdAt } }, { createdAt: anchor.createdAt, _id: { [op]: anchor._id } }] };
    }
  }
  const sort: Record<string, 1 | -1> = input.sort === 'alphabetical' ? { name: 1, _id: 1 }
    : input.sort === 'oldest' ? { createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 };
  const [customers, total] = await Promise.all([
    User.find({ $and: [filter, boundary] }).select('_id name email phone status').collation(collation).sort(sort).limit(21).lean(),
    User.countDocuments(filter).collation(collation),
  ]);
  const page = customers.slice(0, 20);
  const invitations = await Invitation.find({ organizationId: req.auth!.organizationId, customerId: { $in: page.filter((c) => c.status === 'INVITED').map((c) => c._id) } }).lean();
  const invitationByCustomer = new Map(invitations.map((invitation) => [String(invitation.customerId), invitation]));
  res.json({ customers: page.map((customer) => ({
    id: String(customer._id), name: customer.name, email: customer.email ?? null,
    phone: customer.phone ?? null, status: customer.status,
    invitation: (() => { const i = invitationByCustomer.get(String(customer._id)); return i ? { status: i.consumedAt ? 'consumed' : i.revokedAt ? 'revoked' : i.expiresAt <= new Date() ? 'expired' : 'active', createdAt: i.lastIssuedAt ?? i.createdAt, expiresAt: i.expiresAt, delivery: i.deliveryStatus ?? 'unknown' } : null; })(),
  })), total, nextCursor: customers.length > 20 ? String(page[page.length - 1]._id) : null });
});
const customerIdSchema = z.string().regex(/^[a-f0-9]{24}$/i);
const customerInputSchema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().max(20).refine((value) => normalizePakistanPhone(value) !== null, 'Enter a valid Pakistani phone number'),
  email: z.union([z.string().trim().pipe(emailSchema), z.literal('')]).optional().transform((v) => v || undefined),
  city: z.string().trim().max(100).optional(),
  installationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v).optional(),
  notes: z.string().trim().max(1000).optional(),
  initialPassword: z.string().min(8).max(128).optional(),
}).strict();
const reasonSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
accountsRouter.post('/customers/archived/list', requireAuth, requireRole('OWNER'), requireSensitiveRead, async (req, res) => {
  noQuery(req);
  const input = z.object({ cursor: customerIdSchema.optional(), search: z.string().trim().max(80).refine(value => Array.from(value).every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)).default('') }).strict().parse(req.body ?? {});
  const filter: Record<string, unknown> = { organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: 'ARCHIVED' };
  if (input.search) {
    const value = input.search.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
    filter.$or = [{ name: { $regex: value, $options: 'i' } }, { email: { $regex: value, $options: 'i' } }, { phone: { $regex: value, $options: 'i' } }, { $expr: { $regexMatch: { input: { $toString: '$_id' }, regex: value, options: 'i' } } }];
  }
  const [rows, total] = await Promise.all([
    User.find({ ...filter, ...(input.cursor ? { _id: { $lt: input.cursor } } : {}) }).select('_id name previousStatus archivedAt archivedByName archiveReason').sort({ _id: -1 }).limit(21).lean(),
    User.countDocuments(filter),
  ]);
  const page = rows.slice(0, 20);
  res.json({ customers: page.map((row) => ({ id: String(row._id), name: row.name, previousStatus: row.previousStatus, archivedAt: row.archivedAt, archivedByName: row.archivedByName, reason: row.archiveReason })), total, nextCursor: rows.length > 20 ? String(page[page.length - 1]._id) : null });
});
accountsRouter.post('/customers/:id/history', requireAuth, requireRole('OWNER'), requireSensitiveRead, async (req, res) => {
  noQuery(req);
  const id = customerIdSchema.parse(req.params.id);
  const { cursor } = z.object({ cursor: customerIdSchema.optional() }).strict().parse(req.body ?? {});
  if (!await User.exists({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER' })) throw new ApiError(404, 'Customer not found');
  const rows = await AuditLog.find({ organizationId: req.auth!.organizationId, targetId: id, event: { $in: ['customer.archived', 'customer.restored', 'customer.blocked', 'customer.unblocked', 'invitation.sent', 'invitation.resent', 'invitation.delivery_failed', 'customer.activated', 'customer.updated', 'customer.password_reset', 'customer.phone_recovery_identity_confirmed', 'invitation.phone_identity_confirmed', 'customer.password_changed', 'customer.photo_updated', 'customer.photo_removed', 'customer.created', 'customer.password_account_created'] }, ...(cursor ? { _id: { $lt: cursor } } : {}) }).sort({ _id: -1 }).limit(21).lean();
  const page = rows.slice(0, 20);
  res.json({ events: page.map((row) => ({ id: String(row._id), action: row.event, organizationId: String(row.organizationId), customerId: row.targetId, actorId: String(row.actorId), actorName: row.actorName, previousStatus: row.previousStatus, newStatus: row.newStatus, reason: row.reason, timestamp: row.createdAt, correlationId: row.correlationId })), nextCursor: rows.length > 20 ? String(page[page.length - 1]._id) : null });
});
accountsRouter.post('/customers/stats', requireAuth, requireRole('OWNER'), requireSensitiveRead, async (req, res) => {
  const groups = await User.aggregate([{ $match: { organizationId: new mongoose.Types.ObjectId(req.auth!.organizationId), role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } } }, { $group: { _id: '$status', count: { $sum: 1 } } }]);
  const counts: Record<string, number> = { ACTIVE: 0, INVITED: 0, BLOCKED: 0, DISABLED: 0 };
  for (const group of groups) if (group._id in counts) counts[group._id] = group.count;
  res.json({ ...counts, total: Object.values(counts).reduce((a, b) => a + b, 0) });
});
accountsRouter.get('/customers/:id/profile', requireAuth, requireRole('OWNER'), requireSensitiveRead, async (req, res) => {
  const id = customerIdSchema.parse(req.params.id);
  const c = await User.findOne({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER' }).select('+profileImage').lean();
  if (!c) throw new ApiError(404, 'Customer not found');
  res.json({ id: String(c._id), name: c.name, status: c.status, phone: c.phone ?? '', email: c.email ?? null, city: c.city ?? '', installationDate: c.installationDate ?? null, notes: c.notes ?? '', createdAt: c.createdAt, updatedAt: c.updatedAt, createdByName: c.createdByName ?? null, assistedAccess: env.NODE_ENV === 'production' && !c.email && !!c.phone, hasPhoto: !!c.profileImage, photo: c.profileImage?.toString('base64') ?? null });
});
accountsRouter.post('/customers/:id/phone-recovery', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req);
  if (env.NODE_ENV !== 'production') throw new ApiError(404, 'Not found');
  const id = customerIdSchema.parse(req.params.id);
  z.object({ identityConfirmed: z.literal(true) }).strict().parse(req.body);
  res.json(await issuePhoneRecovery(req.auth!.organizationId, req.auth!.sub, id));
});

accountsRouter.post('/customers/:id/reset-password', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  if (env.NODE_ENV === 'production') throw new ApiError(404, 'Not found');
  const id = customerIdSchema.parse(req.params.id); const { password, identityConfirmed } = z.object({ password: z.string().min(8).max(128), identityConfirmed: z.literal(true) }).strict().parse(req.body);
  await enforceAccountLimit('owner-customer-reset:' + req.auth!.organizationId + ':' + id, 5, 15 * 60000);
  const hash = await hashPassword(password); const session = await mongoose.startSession();
  try { await session.withTransaction(async () => {
    const actor = await User.findOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
    const c = await User.findOneAndUpdate({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: 'ACTIVE' }, { $set: { passwordHash: hash }, $inc: { authVersion: 1 } }, { session, returnDocument: 'after' });
    if (!actor || !c) throw new ApiError(404, 'Active customer not found');
    await Session.updateMany({ userId: c._id, organizationId: c.organizationId, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
    await PasswordReset.updateMany({ userId: c._id, organizationId: c.organizationId, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
    await AuditLog.create([{ event: 'customer.password_reset', organizationId: c.organizationId, actorId: actor._id, actorName: actor.name, targetId: id, reason: identityConfirmed ? 'Customer identity confirmed by owner' : undefined, correlationId: crypto.randomUUID() }], { session });
  }); } finally { await session.endSession(); } res.status(204).end();
});
accountsRouter.post('/customers/:id/photo', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  const id = customerIdSchema.parse(req.params.id); const { image } = z.object({ image: z.string().max(1400000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict().parse(req.body);
  const bytes = Buffer.from(image, 'base64'); if (bytes.length > 1000000 || bytes.length < 100) throw new ApiError(400, 'Invalid image');
  let clean: Buffer; try { const decoded = sharp(bytes, { limitInputPixels: 16000000, failOn: 'error' }); const meta = await decoded.metadata(); if (!['jpeg', 'png'].includes(meta.format ?? '') || (meta.pages ?? 1) !== 1) throw new Error(); clean = await decoded.rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer(); } catch { throw new ApiError(400, 'Invalid image'); }
  const session = await mongoose.startSession(); try { await session.withTransaction(async () => {
    const actor = await User.findOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
    const updated = await User.updateOne({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } }, { $set: { profileImage: clean } }, { session });
    if (!actor || updated.matchedCount !== 1) throw new ApiError(404, 'Customer not found');
    await AuditLog.create([{ event: 'customer.photo_updated', organizationId: req.auth!.organizationId, actorId: actor._id, actorName: actor.name, targetId: id, correlationId: crypto.randomUUID() }], { session });
  }); } finally { await session.endSession(); } res.status(204).end();
});
accountsRouter.delete('/customers/:id/photo', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  const id = customerIdSchema.parse(req.params.id); const session = await mongoose.startSession(); try { await session.withTransaction(async () => {
    const actor = await User.findOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
    const updated = await User.updateOne({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' }, profileImage: { $exists: true } }, { $unset: { profileImage: 1 } }, { session });
    if (!actor || updated.modifiedCount !== 1) throw new ApiError(404, 'Photo not found');
    await AuditLog.create([{ event: 'customer.photo_removed', organizationId: req.auth!.organizationId, actorId: actor._id, actorName: actor.name, targetId: id, correlationId: crypto.randomUUID() }], { session });
  }); } finally { await session.endSession(); } res.status(204).end();
});
accountsRouter.post('/customers/:id/invitation', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req);
  const id = customerIdSchema.parse(req.params.id);
  const { identityConfirmed } = z.object({ identityConfirmed: z.literal(true).optional() }).strict().parse(req.body ?? {});
  res.json(await sendCustomerInvitation(req.auth!.organizationId, req.auth!.sub, id, identityConfirmed));
});
accountsRouter.post('/customers/:id/block', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req); const id = customerIdSchema.parse(req.params.id); const { reason } = reasonSchema.parse(req.body);
  res.json(await changeCustomerBlock(req.auth!.organizationId, req.auth!.sub, id, 'block', reason));
});
accountsRouter.post('/customers/:id/unblock', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req); const id = customerIdSchema.parse(req.params.id); const { reason } = reasonSchema.parse(req.body);
  res.json(await changeCustomerBlock(req.auth!.organizationId, req.auth!.sub, id, 'unblock', reason));
});
accountsRouter.post('/customers/:id/archive', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req); const id = customerIdSchema.parse(req.params.id); const { reason } = reasonSchema.parse(req.body);
  res.json(await changeCustomerArchive(req.auth!.organizationId, req.auth!.sub, id, 'archive', reason));
});
accountsRouter.post('/customers/:id/restore', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req); const id = customerIdSchema.parse(req.params.id); const { reason } = reasonSchema.parse(req.body);
  res.json(await changeCustomerArchive(req.auth!.organizationId, req.auth!.sub, id, 'restore', reason));
});
accountsRouter.post('/customers/generate-password', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req); z.object({}).strict().parse(req.body ?? {});
  if (env.NODE_ENV === 'production') throw new ApiError(404, 'Not found');
  res.json({ password: crypto.randomBytes(18).toString('base64url') });
});
accountsRouter.post('/customers', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req);
  const input = customerInputSchema.extend({
    initialSubscription: z.object({ packageId: customerIdSchema, activationAt: z.iso.datetime({ offset: true }) }).strict().optional(),
  }).parse(req.body);
  const result = await registerCustomer(req.auth!.organizationId, req.auth!.sub, input);
  res.status(201).json(result);
});
accountsRouter.post('/customers/:id/update', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req);
  const id = z.string().regex(/^[a-f0-9]{24}$/i).parse(req.params.id);
  const input = customerInputSchema.parse(req.body);
  if (input.initialPassword !== undefined) throw new ApiError(400, 'Unexpected password');
  res.json(await updateCustomer(req.auth!.organizationId, req.auth!.sub, id, input));
});
accountsRouter.post('/verify-email', async (req, res) => {
  noQuery(req);
  const { token } = z.object({ token: opaqueTokenSchema }).strict().parse(req.body);
  await enforceAccountLimit('email-verification-ip:' + req.ip, 20);
  res.json(await confirmCustomerEmail(token));
});
accountsRouter.post('/invitations', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req);
  const input = z.object({ email: emailSchema, name: z.string().trim().min(2).max(120) }).strict().parse(req.body);
  const invitation = await issueInvitation(req.auth!.organizationId, req.auth!.sub, input);
  res.status(201).json({ invitation, message: 'Invitation prepared for delivery' });
});
accountsRouter.delete('/invitations/:id', requireAuth, requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  noQuery(req);
  const id = z.string().regex(/^[a-fA-F0-9]{24}$/).parse(req.params.id);
  await revokeInvitation(req.auth!.organizationId, req.auth!.sub, id);
  res.status(204).send();
});
accountsRouter.post('/activate', async (req, res) => {
  noQuery(req);
  const input = passwordTokenSchema.parse(req.body);
  await activateInvitation(input.token, input.password);
  res.json({ message: 'Account activated. Sign in to continue.' });
});
accountsRouter.post('/forgot-password', async (req, res) => {
  noQuery(req);
  const input = z.object({ organizationSlug: slugSchema, email: emailSchema }).strict().parse(req.body);
  await requestPasswordReset(input.organizationSlug, input.email);
  res.status(202).json({ message: 'If this account is eligible, password reset instructions will be delivered.' });
});
accountsRouter.post('/reset-password', async (req, res) => {
  noQuery(req);
  const input = passwordTokenSchema.parse(req.body);
  await resetPassword(input.token, input.password);
  res.json({ message: 'Password updated. Sign in again.' });
});
accountsRouter.post('/mfa/challenge', requireAuth, requireRole('OWNER'), async (req, res) => {
  noQuery(req);
  z.object({}).strict().parse(req.body ?? {});
  const user = await User.findOne({
    _id: req.auth!.sub, organizationId: req.auth!.organizationId, role: 'OWNER', status: 'ACTIVE', authVersion: req.auth!.authVersion,
  });
  if (!user) throw new ApiError(401, 'Authentication required');
  if (!hostedMfaRequired() && !user.mfaEnabled) {
    return res.json({ ...await createLoginChallenge(user), stepUp: true });
  }
  return res.json(await createLoginChallenge(user, req.auth!.sid));
});
accountsRouter.post('/mfa/step-up/verify', requireAuth, requireRole('OWNER'), async (req, res) => {
  noQuery(req);
  const { challengeToken, code } = challengeSchema.extend({ code: z.string().regex(/^[0-9]{6}$/) }).strict().parse(req.body);
  await verifyMfa(challengeToken, code, req.auth!);
  res.status(204).end();
});
accountsRouter.post('/mfa/enroll', async (req, res) => {
  noQuery(req);
  const { challengeToken } = challengeSchema.parse(req.body);
  res.json(await enrollMfa(challengeToken));
});
accountsRouter.post('/mfa/verify', async (req, res) => {
  noQuery(req);
  const { challengeToken, code } = challengeSchema.extend({ code: z.string().regex(/^[0-9]{6}$/) }).strict().parse(req.body);
  res.json(await verifyMfa(challengeToken, code));
});
accountsRouter.post('/mfa/recover', async (req, res) => {
  noQuery(req);
  const { challengeToken, recoveryCode } = challengeSchema.extend({
    recoveryCode: z.string().regex(/^(?:[a-fA-F0-9]{4}-){7}[a-fA-F0-9]{4}$|^[a-fA-F0-9]{32}$/),
  }).strict().parse(req.body);
  res.json(await recoverMfa(challengeToken, recoveryCode));
});
