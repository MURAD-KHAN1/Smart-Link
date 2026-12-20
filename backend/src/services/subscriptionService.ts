import crypto from 'node:crypto';
import type { ClientSession } from 'mongoose';
import { ApiError } from '../middleware/error.js';
import { InternetPackage } from '../models/InternetPackage.js';
import { Subscription } from '../models/Subscription.js';
import { AuditLog } from '../models/AuditLog.js';

export const DAY_MS = 86_400_000;

export type InitialSubscription = { packageId: string; activationAt: string };

/** Called inside customer creation's transaction; package archival must conflict with this write. */
export async function createInitialSubscription(session: ClientSession, organizationId: string, actorId: string, actorName: string, customerId: string, input: InitialSubscription) {
  const pkg = await InternetPackage.findOneAndUpdate(
    { _id: input.packageId, organizationId, status: 'ACTIVE' },
    { $inc: { revision: 1 } }, { session, returnDocument: 'after' },
  );
  if (!pkg) throw new ApiError(404, 'Active package not found', 'PACKAGE_UNAVAILABLE');
  const activationAt = new Date(input.activationAt);
  const [subscription] = await Subscription.create([{
    organizationId, customerId, packageId: pkg._id, packageName: pkg.name,
    downloadMbps: pkg.downloadMbps, uploadMbps: pkg.uploadMbps,
    monthlyPaisa: pkg.monthlyPaisa, installationPaisa: pkg.installationPaisa,
    discountPaisa: 0, durationDays: pkg.durationDays, activationAt,
    expiresAt: new Date(activationAt.getTime() + pkg.durationDays * DAY_MS),
  }], { session });
  await AuditLog.create([{
    event: 'subscription.assigned', organizationId, actorId, actorName, targetId: customerId,
    reason: 'Initial package assignment', previousData: null, newData: subscription.toObject(),
    correlationId: crypto.randomUUID(),
  }], { session });
  return { id: String(subscription._id), packageId: String(pkg._id), packageName: pkg.name };
}

export type SubscriptionDates = { activationAt: Date; expiresAt: Date; durationDays?: number };

/** All status decisions use the API server clock, never the device clock. */
export function subscriptionTiming(subscription: SubscriptionDates, now = new Date()) {
  const start = subscription.activationAt.getTime();
  const end = subscription.expiresAt.getTime();
  const time = now.getTime();
  const subscriptionStatus = end <= time ? 'EXPIRED'
    : start > time ? 'SCHEDULED'
      : end - time <= 3 * DAY_MS ? 'EXPIRING_SOON' : 'ACTIVE';
  return {
    subscriptionStatus,
    remainingDays: Math.max(0, Math.ceil((end - Math.max(time, start)) / DAY_MS)),
    remainingFraction: Math.max(0, Math.min(1, (end - Math.max(time, start)) / Math.max(1, subscription.durationDays ? subscription.durationDays * DAY_MS : end - start))),
    serverNow: now.toISOString(),
  };
}

export function packageNameKey(name: string) {
  return name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}
