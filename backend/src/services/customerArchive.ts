import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { ApiError } from '../middleware/error.js';
import { User } from '../models/User.js';
import { Session } from '../models/Session.js';
import { Invitation } from '../models/Invitation.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { AuditLog } from '../models/AuditLog.js';

/** State change, credential revocation and immutable audit insertion commit together. */
export async function changeCustomerArchive(organizationId: string, actorId: string, customerId: string, action: 'archive' | 'restore', reason: string) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const actor = await User.findOne({ _id: actorId, organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
      if (!actor) throw new ApiError(403, 'Forbidden');
      const customer = await User.findOne({ _id: customerId, organizationId, role: 'CUSTOMER' }).session(session);
      if (!customer) throw new ApiError(404, 'Customer not found');
      if (action === 'archive' && customer.status === 'ARCHIVED') throw new ApiError(409, 'Customer already archived');
      if (action === 'restore' && customer.status !== 'ARCHIVED') throw new ApiError(409, 'Customer is not archived');
      const previousStatus = customer.status;
      const nextStatus = action === 'archive' ? 'ARCHIVED' : customer.previousStatus;
      if (!nextStatus || (action === 'restore' && nextStatus === 'ARCHIVED')) throw new ApiError(409, 'Previous customer status unavailable');
      const now = new Date();
      const update = action === 'archive'
        ? { $set: { status: nextStatus, previousStatus, archivedAt: now, archivedBy: actor._id, archivedByName: actor.name, archiveReason: reason }, $inc: { authVersion: 1 }, $unset: { pendingEmail: 1, pendingEmailTokenHash: 1, pendingEmailExpiresAt: 1, pendingEmailRequestedBy: 1 } }
        : { $set: { status: nextStatus }, $inc: { authVersion: 1 }, $unset: { previousStatus: 1, archivedAt: 1, archivedBy: 1, archivedByName: 1, archiveReason: 1 } };
      const changed = await User.updateOne({ _id: customer._id, organizationId, status: previousStatus }, update, { session, runValidators: true });
      if (changed.modifiedCount !== 1) throw new ApiError(409, 'Customer status changed. Refresh and retry.');
      if (action === 'archive') {
        await Session.updateMany({ userId: customer._id, organizationId, revokedAt: null }, { $set: { revokedAt: now } }, { session });
        await Invitation.updateMany({ organizationId, $or: [{ customerId: customer._id }, { email: customer.email }], consumedAt: null, revokedAt: null }, { $set: { revokedAt: now } }, { session });
        await PasswordReset.updateMany({ userId: customer._id, organizationId, consumedAt: null }, { $set: { consumedAt: now } }, { session });
      }
      const [event] = await AuditLog.create([{ event: action === 'archive' ? 'customer.archived' : 'customer.restored', organizationId, actorId: actor._id, actorName: actor.name, targetId: customerId, previousStatus, newStatus: nextStatus, reason, correlationId: crypto.randomUUID(), createdAt: now }], { session });
      return { customerId, status: nextStatus, eventId: String(event._id) };
    });
  } finally { await session.endSession(); }
}

/** Blocking preserves the previous activation state and never restores old sessions. */
export async function changeCustomerBlock(organizationId: string, actorId: string, customerId: string, action: 'block' | 'unblock', reason: string) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const actor = await User.findOne({ _id: actorId, organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
      if (!actor) throw new ApiError(403, 'Forbidden');
      const customer = await User.findOne({ _id: customerId, organizationId, role: 'CUSTOMER' }).session(session);
      if (!customer) throw new ApiError(404, 'Customer not found');
      if (customer.status === 'ARCHIVED') throw new ApiError(409, 'Archived customers cannot be changed');
      if (action === 'block' && customer.status === 'BLOCKED') throw new ApiError(409, 'Customer is already blocked');
      if (action === 'unblock' && customer.status !== 'BLOCKED') throw new ApiError(409, 'Customer is not blocked');
      const previousStatus = customer.status;
      const nextStatus = action === 'block' ? 'BLOCKED' : customer.blockedPreviousStatus;
      if (!nextStatus || (action === 'unblock' && !['ACTIVE', 'INVITED', 'DISABLED'].includes(nextStatus))) throw new ApiError(409, 'Previous customer status unavailable');
      const now = new Date();
      const update = action === 'block'
        ? { $set: { status: nextStatus, blockedPreviousStatus: previousStatus }, $inc: { authVersion: 1 }, $unset: { pendingEmail: 1, pendingEmailTokenHash: 1, pendingEmailExpiresAt: 1, pendingEmailRequestedBy: 1 } }
        : { $set: { status: nextStatus }, $inc: { authVersion: 1 }, $unset: { blockedPreviousStatus: 1 } };
      const changed = await User.updateOne({ _id: customer._id, organizationId, status: previousStatus }, update, { session, runValidators: true });
      if (changed.modifiedCount !== 1) throw new ApiError(409, 'Customer status changed. Refresh and retry.');
      if (action === 'block') {
        await Invitation.updateMany({ organizationId, customerId: customer._id, consumedAt: null, revokedAt: null }, { $set: { revokedAt: now } }, { session });
        await Session.updateMany({ userId: customer._id, organizationId, revokedAt: null }, { $set: { revokedAt: now } }, { session });
        await PasswordReset.updateMany({ userId: customer._id, organizationId, consumedAt: null }, { $set: { consumedAt: now } }, { session });
      }
      const [event] = await AuditLog.create([{ event: action === 'block' ? 'customer.blocked' : 'customer.unblocked', organizationId, actorId: actor._id, actorName: actor.name, targetId: customerId, previousStatus, newStatus: nextStatus, reason, correlationId: crypto.randomUUID(), createdAt: now }], { session });
      return { customerId, status: nextStatus, eventId: String(event._id) };
    });
  } finally { await session.endSession(); }
}
