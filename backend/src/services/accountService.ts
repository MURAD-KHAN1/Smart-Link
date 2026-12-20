import crypto from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { userInfo } from 'node:os';
import path from 'node:path';
import mongoose, { type ClientSession } from 'mongoose';
import { z } from 'zod';
import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.js';
import { Organization } from '../models/Organization.js';
import { User } from '../models/User.js';
import { Invitation } from '../models/Invitation.js';
import { AuditLog } from '../models/AuditLog.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { Session } from '../models/Session.js';
import { hashPassword } from './authService.js';
import { audit } from './security.js';
import { enforceAccountLimit } from './rateLimit.js';
import { normalizePakistanPhone } from './phone.js';
import { Notification } from '../models/Finance.js';
import { OwnerOtp } from '../models/OwnerOtp.js';
import { createInitialSubscription, type InitialSubscription } from './subscriptionService.js';

export const passwordSchema = z.string().min(12).max(128);
export const emailSchema = z.email().max(254).transform((email) => email.toLowerCase());
export const slugSchema = z.string().min(2).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const opaqueTokenSchema = z.string().min(40).max(256).regex(/^[A-Za-z0-9_-]+$/);
export const ownerProvisionSchema = z.object({
  organizationName: z.string().trim().min(2).max(120),
  organizationSlug: slugSchema,
  email: emailSchema,
  name: z.string().trim().min(2).max(120),
  password: passwordSchema,
}).strict();

export function hashOpaqueToken(token: string) {
  return crypto.createHash('sha256').update(token).digest('hex');
}
function createOpaqueToken() {
  return crypto.randomBytes(48).toString('base64url');
}
function duplicateKey(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}
async function transaction<T>(operation: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => operation(session));
  } finally {
    await session.endSession();
  }
}

export function privateDirectory() {
  if (env.NODE_ENV === 'test') {
    if (!env.TEST_PRIVATE_DIRECTORY || !path.isAbsolute(env.TEST_PRIVATE_DIRECTORY)) {
      throw new Error('Test file delivery requires an explicit absolute private directory');
    }
    return path.resolve(env.TEST_PRIVATE_DIRECTORY);
  }
  return path.resolve(process.cwd(), path.basename(process.cwd()).toLowerCase() === 'backend' ? 'private' : 'backend/private');
}
async function restrictPermissions(target: string, directory: boolean) {
  if (process.platform === 'win32') {
    const username = userInfo().username;
    const identity = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${username}` : username;
    await promisify(execFile)('icacls.exe', [target, '/inheritance:r', '/grant:r', `${identity}:${directory ? '(OI)(CI)F' : 'F'}`], { windowsHide: true });
  } else {
    await chmod(target, directory ? 0o700 : 0o600);
  }
}

/** Explicit development transport: no delivery is claimed outside this local outbox. */
export async function deliverDevelopmentLink(kind: 'invitation' | 'password-reset' | 'verify-email', email: string | undefined, organizationId: string, token: string, phone?: string) {
  if (env.NODE_ENV === 'production' || env.DELIVERY_MODE !== 'file') {
    throw new ApiError(503, 'Account delivery is unavailable');
  }
  const directory = path.join(privateDirectory(), 'outbox');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await restrictPermissions(privateDirectory(), true);
  await restrictPermissions(directory, true);
  const filename = path.join(directory, `${Date.now()}-${crypto.randomBytes(12).toString('hex')}.json`);
  const route = kind === 'invitation' ? 'activate' : kind === 'verify-email' ? 'verify-email' : 'reset-password';
  const link = `${env.APP_LINK_BASE_URL}/${route}?token=${encodeURIComponent(token)}`;
  await writeFile(filename, JSON.stringify({ developmentOnly: true, kind, ...(email ? { email } : { phone }), organizationId, link, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600, flag: 'wx' });
  await restrictPermissions(filename, false);
}

export async function provisionOwner(input: unknown) {
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') throw new ApiError(403, 'Owner provisioning is development-only');
  const data = ownerProvisionSchema.parse(input);
  const passwordHash = await hashPassword(data.password);
  try {
    return await transaction(async (session) => {
      const [organization] = await Organization.create([{ name: data.organizationName, slug: data.organizationSlug, status: 'ACTIVE' }], { session });
      const [owner] = await User.create([{
        organizationId: organization._id, email: data.email, name: data.name,
        passwordHash, role: 'OWNER', status: 'ACTIVE', authVersion: 0,
      }], { session });
      await audit('owner.provisioned', String(organization._id), String(owner._id), String(owner._id), session);
      return { organizationId: String(organization._id), organizationSlug: organization.slug, userId: String(owner._id) };
    });
  } catch (error) {
    if (duplicateKey(error)) throw new ApiError(409, 'Organization or account already exists');
    throw error;
  }
}

export async function issueInvitation(organizationId: string, actorId: string, input: { email: string; name: string }) {
  const token = createOpaqueToken();
  const expiresAt = new Date(Date.now() + env.INVITATION_TTL_HOURS * 60 * 60 * 1000);
  let result;
  try {
    result = await transaction(async (session) => {
      const organization = await Organization.findOne({ _id: organizationId, status: 'ACTIVE' }).session(session);
      const owner = await User.findOne({ _id: actorId, organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
      if (!organization || !owner) throw new ApiError(403, 'Forbidden');
      if (await User.exists({ organizationId, email: input.email }).session(session)) throw new ApiError(409, 'Account already exists');
      const invitation = await Invitation.findOneAndUpdate(
        { organizationId, email: input.email },
        { $set: { name: input.name, invitedBy: actorId, tokenHash: hashOpaqueToken(token), expiresAt, consumedAt: null, revokedAt: null } },
        { upsert: true, returnDocument: 'after', runValidators: true, session },
      );
      await audit('invitation.issued', organizationId, actorId, String(invitation._id), session);
      return { id: String(invitation._id), email: invitation.email, name: invitation.name, expiresAt };
    });
  } catch (error) {
    if (duplicateKey(error)) throw new ApiError(409, 'Invitation could not be issued');
    throw error;
  }
  try {
    await deliverDevelopmentLink('invitation', input.email, organizationId, token);
  } catch (error) {
    await Invitation.updateOne({ _id: result.id, tokenHash: hashOpaqueToken(token) }, { $set: { revokedAt: new Date() } });
    await audit('invitation.delivery_failed', organizationId, actorId, result.id);
    throw error;
  }
  return result;
}

type CustomerInput = { name: string; email?: string; phone: string; city?: string; installationDate?: string; notes?: string; initialPassword?: string };
function phoneKey(phone: string) { const normalized = normalizePakistanPhone(phone); if (!normalized) throw new ApiError(400, 'Enter a valid Pakistani phone number'); return normalized; }
async function ensureUniquePhone(organizationId: string, phone: string, customerId: string | undefined, session: ClientSession) {
  const customers = await User.find({ organizationId, role: 'CUSTOMER', ...(customerId ? { _id: { $ne: customerId } } : {}), phone: { $exists: true } }).select('phone').session(session).lean();
  if (customers.some((customer) => customer.phone && normalizePakistanPhone(customer.phone) === phoneKey(phone))) throw new ApiError(409, 'Phone already in use');
}
/** Saves the customer, initial subscription, and any invitation in one tenant transaction. */
export async function registerCustomer(organizationId: string, actorId: string, input: CustomerInput & { initialSubscription?: InitialSubscription }) {
  const token = createOpaqueToken();
  const tokenHash = hashOpaqueToken(token);
  const expiresAt = new Date(Date.now() + env.INVITATION_TTL_HOURS * 60 * 60 * 1000);
  const { initialPassword, initialSubscription, ...details } = input;
  // Invitation accounts get an unusable random password until activation.
  const passwordHash = await hashPassword(initialPassword ?? createOpaqueToken());
  let result;
  try {
    result = await transaction(async (session) => {
      const organization = await Organization.findOne({ _id: organizationId, status: 'ACTIVE' }).session(session);
      const owner = await User.findOne({ _id: actorId, organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
      if (!organization || !owner) throw new ApiError(403, 'Forbidden');
      if (input.email && await User.exists({ organizationId, email: input.email }).session(session)) throw new ApiError(409, 'Account already exists');
      await ensureUniquePhone(organizationId, input.phone, undefined, session);
      const [customer] = await User.create([{ organizationId, ...details, phone: phoneKey(input.phone), phoneKey: phoneKey(input.phone), passwordHash, createdBy: owner._id, createdByName: owner.name, role: 'CUSTOMER', status: initialPassword ? 'ACTIVE' : 'INVITED', authVersion: 0 }], { session });
      const customerId = String(customer._id);
      const subscription = initialSubscription
        ? await createInitialSubscription(session, organizationId, actorId, owner.name, customerId, initialSubscription)
        : null;
      const saved = { customerId, subscription };
      if (initialPassword) {
        if (input.email) await Invitation.updateMany({ organizationId, email: input.email, consumedAt: null, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
        await audit('customer.password_account_created', organizationId, actorId, String(customer._id), session);
        return { ...saved, invitationId: undefined };
      }
      if (!input.email) { await audit('customer.created', organizationId, actorId, customerId, session); return { ...saved, invitationId: undefined }; }
      const invitation = await Invitation.findOneAndUpdate(
        { organizationId, email: input.email },
        { $set: { customerId: customer._id, name: input.name, invitedBy: actorId, tokenHash, expiresAt, lastIssuedAt: new Date(), deliveryStatus: 'pending', consumedAt: null, revokedAt: null } },
        { upsert: true, returnDocument: 'after', runValidators: true, session },
      );
      await audit('invitation.issued', organizationId, actorId, String(invitation._id), session);
      await AuditLog.create([{ event: 'invitation.sent', organizationId, actorId, actorName: owner.name, targetId: String(customer._id), correlationId: crypto.randomUUID() }], { session });
      return { ...saved, invitationId: String(invitation._id) };
    });
  } catch (error) {
    if (duplicateKey(error)) throw new ApiError(409, 'Account already exists');
    throw error;
  }
  if (!result) throw new ApiError(500, 'Customer could not be created');
  const saved = { customerId: result.customerId, subscription: result.subscription };
  if (initialPassword) return { ...saved, status: 'ACTIVE', delivery: 'not_applicable' };
  if (!input.email || !result.invitationId) return { ...saved, status: 'INVITED', delivery: 'not_applicable' };
  try {
    await deliverDevelopmentLink('invitation', input.email, organizationId, token);
    await Invitation.updateOne({ _id: result.invitationId, tokenHash }, { $set: { deliveryStatus: 'private_outbox' } });
    return { ...saved, status: 'INVITED', delivery: 'private_outbox' };
  } catch {
    await Invitation.updateOne({ _id: result.invitationId, tokenHash }, { $set: { revokedAt: new Date(), deliveryStatus: 'unavailable' } });
    await audit('invitation.delivery_failed', organizationId, actorId, result.invitationId);
    return { ...saved, status: 'INVITED', delivery: 'unavailable' };
  }
}

/** Replace the current invitation without creating another customer account. */
export async function sendCustomerInvitation(organizationId: string, actorId: string, customerId: string) {
  await enforceAccountLimit(`customer-invitation:${organizationId}:${customerId}`, 5, 60 * 60 * 1000);
  const token = createOpaqueToken();
  const tokenHash = hashOpaqueToken(token);
  let result;
  try {
    result = await transaction(async (session) => {
      const actor = await User.findOne({ _id: actorId, organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
      if (!actor) throw new ApiError(403, 'Forbidden');
      const customer = await User.findOne({ _id: customerId, organizationId, role: 'CUSTOMER' }).session(session);
      if (!customer) throw new ApiError(404, 'Customer not found');
      if (customer.status !== 'INVITED') throw new ApiError(409, 'Only invited customers can receive invitations');
      if (!customer.email && !customer.phone) throw new ApiError(409, 'Customer contact is unavailable');
      const current = await Invitation.findOne({ organizationId, $or: [{ customerId: customer._id }, ...(customer.email ? [{ email: customer.email }] : [])] }).session(session);
      if (current?.customerId && String(current.customerId) !== customerId) throw new ApiError(409, 'Invitation belongs to another customer');
      const now = new Date();
      if (current?.lastIssuedAt && now.getTime() - current.lastIssuedAt.getTime() < 30000) throw new ApiError(429, 'Please wait before requesting another invitation');
      // A customer write serializes this transaction with activation, archive and block.
      const changed = await User.updateOne({ _id: customerId, organizationId, status: 'INVITED' }, { $inc: { invitationRevision: 1 } }, { session });
      if (changed.modifiedCount !== 1) throw new ApiError(409, 'Customer status changed');
      const expiresAt = new Date(now.getTime() + env.INVITATION_TTL_HOURS * 3600000);
      const invitation = await Invitation.findOneAndUpdate(current ? { _id: current._id, organizationId } : { organizationId, customerId }, { $set: { customerId, name: customer.name, invitedBy: actorId, tokenHash, expiresAt, lastIssuedAt: now, deliveryStatus: 'pending', consumedAt: null, revokedAt: null, ...(customer.email ? { email: customer.email } : { phone: customer.phone }) }, $unset: customer.email ? { phone: 1 } : { email: 1 } }, { upsert: true, returnDocument: 'after', runValidators: true, session });
      await AuditLog.create([{ event: current ? 'invitation.resent' : 'invitation.sent', organizationId, actorId, actorName: actor.name, targetId: customerId, correlationId: crypto.randomUUID() }], { session });
      return { id: String(invitation._id), email: customer.email, phone: customer.email ? undefined : customer.phone, actorName: actor.name };
    });
  } catch (error) {
    if (duplicateKey(error)) throw new ApiError(409, 'Invitation changed. Refresh and retry.');
    throw error;
  }
  try {
    await deliverDevelopmentLink('invitation', result.email, organizationId, token, result.phone);
    await Invitation.updateOne({ _id: result.id, tokenHash }, { $set: { deliveryStatus: 'private_outbox' } });
    return { delivery: 'private_outbox' };
  } catch {
    await Invitation.updateOne({ _id: result.id, tokenHash }, { $set: { revokedAt: new Date(), deliveryStatus: 'unavailable' } });
    await AuditLog.create({ event: 'invitation.delivery_failed', organizationId, actorId, actorName: result.actorName, targetId: customerId, correlationId: crypto.randomUUID() });
    return { delivery: 'unavailable' };
  }
}

export async function updateCustomer(organizationId: string, actorId: string, customerId: string, input: CustomerInput) {
  const token = createOpaqueToken();
  const tokenHash = hashOpaqueToken(token);
  let result;
  try { result = await transaction(async (session) => {
    const customer = await User.findOne({ _id: customerId, organizationId, role: 'CUSTOMER', status: { $nin: ['ARCHIVED', 'BLOCKED'] } }).session(session);
    if (!customer) throw new ApiError(404, 'Customer not found');
    await ensureUniquePhone(organizationId, input.phone, customerId, session);
    if (customer.email && !input.email) throw new ApiError(400, 'Existing email cannot be removed');
    const emailChanged = customer.email !== input.email;
    const details = { name: input.name, phone: phoneKey(input.phone), phoneKey: phoneKey(input.phone), ...(input.city === undefined ? {} : { city: input.city }), installationDate: input.installationDate, notes: input.notes };
    if (emailChanged && await User.exists({ organizationId, email: input.email }).session(session)) throw new ApiError(409, 'Email already in use');
    const update = emailChanged
      ? { $set: { ...details, pendingEmail: input.email, pendingEmailTokenHash: tokenHash, pendingEmailExpiresAt: new Date(Date.now() + env.INVITATION_TTL_HOURS * 3600000), pendingEmailRequestedBy: actorId } }
      : { $set: { ...details }, $unset: { pendingEmail: 1, pendingEmailTokenHash: 1, pendingEmailExpiresAt: 1, pendingEmailRequestedBy: 1 } };
    await User.updateOne({ _id: customer._id, organizationId }, update, { session, runValidators: true });
    if (!customer.email && customer.phone && normalizePakistanPhone(customer.phone) !== phoneKey(input.phone)) {
      await Invitation.updateMany({ organizationId, customerId: customer._id, consumedAt: null, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
    }
    await audit('customer.updated', organizationId, actorId, customerId, session);
    return { emailChanged };
  }); } catch (error) { if (duplicateKey(error)) throw new ApiError(409, 'Phone or email already in use'); throw error; }
  if (!result) throw new ApiError(500, 'Customer could not be updated');
  if (!result.emailChanged || !input.email) return { emailChange: 'none' };
  try {
    await deliverDevelopmentLink('verify-email', input.email, organizationId, token);
    return { emailChange: 'pending', delivery: 'private_outbox' };
  } catch {
    await User.updateOne({ _id: customerId, organizationId, pendingEmailTokenHash: tokenHash }, { $unset: { pendingEmail: 1, pendingEmailTokenHash: 1, pendingEmailExpiresAt: 1, pendingEmailRequestedBy: 1 } });
    await audit('customer.email_delivery_failed', organizationId, actorId, customerId);
    return { emailChange: 'delivery_unavailable' };
  }
}

/** A new email takes effect only after its single-use token is presented. */
export async function confirmCustomerEmail(token: string) {
  const tokenHash = hashOpaqueToken(token);
  const invitationToken = createOpaqueToken();
  let invite: { email: string; organizationId: string; invitationId: string } | undefined;
  try {
    invite = await transaction(async (session) => {
      const customer = await User.findOne({ role: 'CUSTOMER', status: { $nin: ['ARCHIVED', 'BLOCKED'] }, pendingEmailTokenHash: tokenHash, pendingEmailExpiresAt: { $gt: new Date() } }).select('+pendingEmail +pendingEmailTokenHash +pendingEmailExpiresAt +pendingEmailRequestedBy').session(session);
      if (!customer?.pendingEmail || !await Organization.exists({ _id: customer.organizationId, status: 'ACTIVE' }).session(session)) throw new ApiError(400, 'Verification link is invalid or expired');
      if (await User.exists({ organizationId: customer.organizationId, email: customer.pendingEmail, _id: { $ne: customer._id } }).session(session)) throw new ApiError(409, 'Email already in use');
      const email = customer.pendingEmail;
      const updated = await User.updateOne({ _id: customer._id, pendingEmailTokenHash: tokenHash, pendingEmailExpiresAt: { $gt: new Date() } }, { $set: { email }, $unset: { pendingEmail: 1, pendingEmailTokenHash: 1, pendingEmailExpiresAt: 1, pendingEmailRequestedBy: 1 }, $inc: { authVersion: 1 } }, { session });
      if (updated.modifiedCount !== 1) throw new ApiError(400, 'Verification link is invalid or expired');
      await Session.updateMany({ userId: customer._id, organizationId: customer.organizationId, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
      await PasswordReset.updateMany({ userId: customer._id, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
      let pendingInvite;
      if (customer.status === 'INVITED') {
        if (!customer.pendingEmailRequestedBy) throw new ApiError(400, 'Verification link is invalid or expired');
        pendingInvite = await Invitation.findOneAndUpdate({ customerId: customer._id, organizationId: customer.organizationId }, { $set: { email, name: customer.name, invitedBy: customer.pendingEmailRequestedBy, tokenHash: hashOpaqueToken(invitationToken), expiresAt: new Date(Date.now() + env.INVITATION_TTL_HOURS * 3600000), lastIssuedAt: new Date(), deliveryStatus: 'pending', consumedAt: null, revokedAt: null } }, { upsert: true, returnDocument: 'after', session, runValidators: true });
      }
      await audit('customer.email_verified', String(customer.organizationId), undefined, String(customer._id), session);
      return pendingInvite ? { email, organizationId: String(customer.organizationId), invitationId: String(pendingInvite._id) } : undefined;
    });
  } catch (error) {
    if (duplicateKey(error)) throw new ApiError(409, 'Email already in use');
    throw error;
  }
  if (invite) {
    try { await deliverDevelopmentLink('invitation', invite.email, invite.organizationId, invitationToken); await Invitation.updateOne({ _id: invite.invitationId, tokenHash: hashOpaqueToken(invitationToken) }, { $set: { deliveryStatus: 'private_outbox' } }); }
    catch { await Invitation.updateOne({ _id: invite.invitationId, tokenHash: hashOpaqueToken(invitationToken) }, { $set: { revokedAt: new Date(), deliveryStatus: 'unavailable' } }); return { invitationDelivery: 'unavailable' }; }
    return { invitationDelivery: 'private_outbox' };
  }
  return { invitationDelivery: 'not_required' };
}

export async function revokeInvitation(organizationId: string, actorId: string, invitationId: string) {
  const invitation = await Invitation.findOneAndUpdate(
    { _id: invitationId, organizationId, consumedAt: null, revokedAt: null },
    { $set: { revokedAt: new Date() } }, { returnDocument: 'after' },
  );
  if (!invitation) throw new ApiError(404, 'Invitation not found');
  await audit('invitation.revoked', organizationId, actorId, invitationId);
}

export async function activateInvitation(token: string, password: string) {
  const passwordHash = await hashPassword(password);
  try {
    await transaction(async (session) => {
      const invitation = await Invitation.findOneAndUpdate(
        { tokenHash: hashOpaqueToken(token), consumedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } },
        { $set: { consumedAt: new Date() } }, { returnDocument: 'after', session },
      );
      if (!invitation) throw new ApiError(400, 'Invitation is invalid or expired');
      if (!await Organization.exists({ _id: invitation.organizationId, status: 'ACTIVE' }).session(session)) {
        throw new ApiError(400, 'Invitation is invalid or expired');
      }
      let customer;
      if (invitation.customerId) {
        if (!invitation.email && !invitation.phone) throw new ApiError(400, 'Invitation is invalid or expired');
        customer = await User.findOneAndUpdate(
          { _id: invitation.customerId, organizationId: invitation.organizationId, ...(invitation.email ? { email: invitation.email } : { email: { $exists: false }, phone: invitation.phone }), role: 'CUSTOMER', status: 'INVITED' },
          { $set: { passwordHash, status: 'ACTIVE' } }, { returnDocument: 'after', session },
        );
        if (!customer) throw new ApiError(400, 'Invitation is invalid or expired');
      } else {
        if (!invitation.email) throw new ApiError(400, 'Invitation is invalid or expired');
        [customer] = await User.create([{
          organizationId: invitation.organizationId, email: invitation.email, name: invitation.name,
          passwordHash, role: 'CUSTOMER', status: 'ACTIVE', authVersion: 0,
        }], { session });
      }
      await audit('invitation.activated', String(invitation.organizationId), String(customer._id), String(invitation._id), session);
      await AuditLog.create([{ event: 'customer.activated', organizationId: invitation.organizationId, actorId: customer._id, actorName: customer.name, targetId: String(customer._id), correlationId: crypto.randomUUID() }], { session });
    });
  } catch (error) {
    if (duplicateKey(error)) throw new ApiError(400, 'Invitation is invalid or expired');
    throw error;
  }
}

export async function requestPasswordReset(organizationSlug: string, email: string) {
  await enforceAccountLimit(`reset:${organizationSlug}:${email}`, 5);
  const token = createOpaqueToken();
  const organization = await Organization.findOne({ slug: organizationSlug, status: 'ACTIVE' });
  const user = organization && await User.findOne({ organizationId: organization._id, email, status: 'ACTIVE' });
  if (!organization || !user || env.DELIVERY_MODE !== 'file') return;
  const reset = await PasswordReset.create({
    organizationId: organization._id, userId: user._id, tokenHash: hashOpaqueToken(token),
    authVersion: user.authVersion,
    expiresAt: new Date(Date.now() + env.PASSWORD_RESET_TTL_MINUTES * 60 * 1000),
  });
  try {
    await deliverDevelopmentLink('password-reset', email, String(organization._id), token);
    await audit('password_reset.requested', String(organization._id), undefined, String(user._id));
  } catch {
    await PasswordReset.deleteOne({ _id: reset._id });
    await audit('password_reset.delivery_failed', String(organization._id), undefined, String(user._id));
  }
}

export async function resetPassword(token: string, password: string) {
  const passwordHash = await hashPassword(password);
  await transaction(async (session) => {
    const reset = await PasswordReset.findOneAndUpdate(
      { tokenHash: hashOpaqueToken(token), consumedAt: null, expiresAt: { $gt: new Date() } },
      { $set: { consumedAt: new Date() } }, { returnDocument: 'after', session },
    );
    if (!reset || !await Organization.exists({ _id: reset.organizationId, status: 'ACTIVE' }).session(session)) {
      throw new ApiError(400, 'Reset link is invalid or expired');
    }
    const resettingUser = await User.findOne({ _id: reset.userId, organizationId: reset.organizationId, status: 'ACTIVE', authVersion: reset.authVersion }).session(session);
    if (!resettingUser || (resettingUser.role === 'OWNER' && password.length < 12)) throw new ApiError(400, 'Reset link or password is invalid');
    const user = await User.findOneAndUpdate(
      { _id: reset.userId, organizationId: reset.organizationId, status: 'ACTIVE', authVersion: reset.authVersion },
      { $set: { passwordHash }, $inc: { authVersion: 1 } }, { returnDocument: 'after', session },
    );
    if (!user) throw new ApiError(400, 'Reset link is invalid or expired');
    await Session.updateMany({ userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
    await PasswordReset.updateMany({ userId: user._id, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
    await audit('password_reset.completed', String(user.organizationId), String(user._id), String(user._id), session);
      await OwnerOtp.updateMany({ userId: user._id, consumedAt: null }, { $set: { consumedAt: new Date() } }, { session });
      await Notification.create([{ organizationId: user.organizationId, userId: user._id, key: 'password-reset:' + reset._id, type: 'SECURITY', message: 'Your password was reset. All previous sessions were revoked.' }], { session });
  });
}
