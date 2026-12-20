import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireFreshMfa, requireRole, requireSensitiveRead } from '../middleware/auth.js';
import { ApiError } from '../middleware/error.js';
import { InternetPackage } from '../models/InternetPackage.js';
import { Subscription } from '../models/Subscription.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import type { Request } from 'express';
import { DAY_MS, packageNameKey, subscriptionTiming } from '../services/subscriptionService.js';
import { expiryCalendarDays } from '../services/subscriptionReminders.js';
import { karachiBounds } from '../services/financeMath.js';
export const subscriptionsRouter = Router();
const idSchema = z.string().regex(/^[a-f0-9]{24}$/i);
const reasonSchema = z.string().trim().min(3).max(500);
const amount = z.number().int().min(0).max(100000000000);
const dataSchema = z.object({
    name: z.string().trim().min(2).max(120), downloadMbps: z.number().min(0.01).max(100000), uploadMbps: z.number().min(0.01).max(100000), monthlyPaisa: amount, installationPaisa: amount.default(0), durationDays: z.number().int().min(1).max(3650).default(30), description: z.string().trim().max(500).default('')
}).strict();
const owner = [requireAuth, requireRole('OWNER')];
const day = DAY_MS;
function info(s: mongoose.InferSchemaType<typeof Subscription.schema> & {
    _id: mongoose.Types.ObjectId;
}, now = new Date()) {
    return {
        id: String(s._id), customerId: String(s.customerId), packageId: String(s.packageId), packageName: s.packageName, downloadMbps: s.downloadMbps, uploadMbps: s.uploadMbps, monthlyPaisa: s.monthlyPaisa, installationPaisa: s.installationPaisa, discountPaisa: s.discountPaisa, netMonthlyPaisa: s.monthlyPaisa - s.discountPaisa, durationDays: s.durationDays, activationAt: s.activationAt, expiresAt: s.expiresAt, ...subscriptionTiming(s, now), expiryCalendarDays: expiryCalendarDays(s.expiresAt, now)
    };
}
async function tx<T>(callback: (session: mongoose.ClientSession) => Promise<T>) {
    const session = await mongoose.startSession();
    try {
        return await session.withTransaction(() => callback(session));
    }
    finally {
        await session.endSession();
    }
}
async function assertUniqueName(session: mongoose.ClientSession, organizationId: string, name: string, excludeId?: string) {
    // Match legacy names without rewriting existing IDs, prices or historical records.
    const escapedWords = name.trim().split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const existing = await InternetPackage.exists({
        organizationId,
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
        $or: [
            { nameKey: packageNameKey(name) },
            { name: { $regex: '^\\s*' + escapedWords.join('\\s+') + '\\s*$', $options: 'i' } },
        ],
    }).session(session);
    if (existing) throw new ApiError(409, 'Package name already exists');
}
async function event(session: mongoose.ClientSession, req: Request, type: string, target: string, previousData: unknown, newData: unknown, reason?: string) {
    const actor = await User.findOne({ _id: req.auth!.sub, organizationId: req.auth!.organizationId, role: 'OWNER', status: 'ACTIVE' }).session(session);
    if (!actor)
        throw new ApiError(403, 'Forbidden');
    await AuditLog.create([{
            event: type, organizationId: req.auth!.organizationId, actorId: actor._id, actorName: actor.name, targetId: target, reason, previousData, newData, correlationId: crypto.randomUUID()
        }], { session });
}
// No customer identifier is accepted: customers can only read their own record.
subscriptionsRouter.get('/me/subscription', requireAuth, requireRole('CUSTOMER'), async (req, res) => {
    const row = await Subscription.findOne({ organizationId: req.auth!.organizationId, customerId: req.auth!.sub }).lean();
    const now = new Date();
    res.json({ subscription: row ? info(row, now) : null, serverNow: now.toISOString() });
});
subscriptionsRouter.post('/packages/list', ...owner, requireSensitiveRead, async (req, res) => {
    const v = z.object({ search: z.string().trim().max(80).default(''), status: z.enum(['ACTIVE', 'ARCHIVED', 'ALL']).default('ACTIVE'), sort: z.enum(['newest', 'oldest', 'alphabetical', 'priceLow', 'priceHigh', 'speed']).default('newest') }).strict().parse(req.body ?? {});
    const safe = v.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rows = await InternetPackage.find({ organizationId: req.auth!.organizationId, ...(v.status === 'ALL' ? {} : { status: v.status }), ...(safe ? { name: { $regex: safe, $options: 'i' } } : {}) }).sort(v.sort === 'priceLow' ? { monthlyPaisa: 1, _id: 1 } : v.sort === 'priceHigh' ? { monthlyPaisa: -1, _id: 1 } : v.sort === 'speed' ? { downloadMbps: -1, _id: 1 } : v.sort === 'alphabetical' ? { nameKey: 1, _id: 1 } : { createdAt: v.sort === 'oldest' ? 1 : -1, _id: v.sort === 'oldest' ? 1 : -1 }).lean();
    res.json({ packages: rows.map((r) => ({ ...r, id: String(r._id) })) });
});
subscriptionsRouter.post('/packages', ...owner, requireFreshMfa, async (req, res) => {
    const input = dataSchema.parse(req.body);
    try {
        const item = await tx(async (session) => {
            await assertUniqueName(session, req.auth!.organizationId, input.name);
            const [row] = await InternetPackage.create([{ ...input, nameKey: packageNameKey(input.name), organizationId: req.auth!.organizationId }], { session });
            await event(session, req, 'package.created', String(row._id), null, row.toObject());
            return row;
        });
        res.status(201).json({ id: String(item!._id) });
    }
    catch (e) {
        if ((e as {
            code?: number;
        }).code === 11000)
            throw new ApiError(409, 'Package name already exists');
        throw e;
    }
});
subscriptionsRouter.post('/packages/:id/update', ...owner, requireFreshMfa, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const { reason, ...input } = dataSchema.extend({ reason: reasonSchema }).parse(req.body);
    try {
        await tx(async (session) => {
            const old = await InternetPackage.findOne({ _id: id, organizationId: req.auth!.organizationId, status: 'ACTIVE' }).session(session);
            if (!old)
                throw new ApiError(404, 'Package not found');
            await assertUniqueName(session, req.auth!.organizationId, input.name, id);
            const updated = await InternetPackage.findOneAndUpdate({ _id: id, organizationId: req.auth!.organizationId, status: 'ACTIVE' }, { $set: { ...input, nameKey: packageNameKey(input.name) } }, { returnDocument: 'after', runValidators: true, session });
            await event(session, req, 'package.updated', id, old.toObject(), updated?.toObject(), reason);
        });
        res.status(204).end();
    }
    catch (e) {
        if ((e as {
            code?: number;
        }).code === 11000)
            throw new ApiError(409, 'Package name already exists');
        throw e;
    }
});
subscriptionsRouter.post('/packages/:id/history', ...owner, requireSensitiveRead, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const input = z.object({ cursor: idSchema.optional() }).strict().parse(req.body ?? {});
    if (!await InternetPackage.exists({ _id: id, organizationId: req.auth!.organizationId }))
        throw new ApiError(404, 'Package not found');
    const rows = await AuditLog.find({ organizationId: req.auth!.organizationId, targetId: id, event: { $in: ['package.created', 'package.updated', 'package.archived', 'package.restored'] }, ...(input.cursor ? { _id: { $lt: input.cursor } } : {}) }).sort({ _id: -1 }).limit(21).lean();
    const page = rows.slice(0, 20);
    res.json({ events: page.map((x) => ({
            id: String(x._id), action: x.event, actorName: x.actorName, reason: x.reason, timestamp: x.createdAt, previous: x.previousData, next: x.newData
        })), nextCursor: rows.length > 20 ? String(page[page.length - 1]._id) : null });
});
subscriptionsRouter.post('/packages/:id/:action', ...owner, requireFreshMfa, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const action = z.enum(['archive', 'restore']).parse(req.params.action);
    const { reason } = z.object({ reason: reasonSchema }).strict().parse(req.body);
    await tx(async (session) => {
        const previous = action === 'archive' ? 'ACTIVE' : 'ARCHIVED';
        const next = action === 'archive' ? 'ARCHIVED' : 'ACTIVE';
        const item = await InternetPackage.findOneAndUpdate({ _id: id, organizationId: req.auth!.organizationId, status: previous }, { $set: { status: next } }, { session, returnDocument: 'after' });
        if (!item)
            throw new ApiError(409, 'Package unavailable or status changed');
        await event(session, req, 'package.' + (action === 'archive' ? 'archived' : 'restored'), id, { status: previous }, { status: next }, reason);
    });
    res.status(204).end();
});
subscriptionsRouter.get('/customers/:id/subscription', ...owner, requireSensitiveRead, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    if (!await User.exists({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER' }))
        throw new ApiError(404, 'Customer not found');
    const row = await Subscription.findOne({ organizationId: req.auth!.organizationId, customerId: id }).lean();
    res.json({ subscription: row ? info(row) : null });
});
subscriptionsRouter.post('/customers/:id/subscription', ...owner, requireFreshMfa, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const input = z.object({
        packageId: idSchema, activationAt: z.iso.datetime({ offset: true }), monthlyPaisa: amount.optional(), discountPaisa: amount.default(0), reason: reasonSchema
    }).strict().parse(req.body);
    await tx(async (session) => {
        const customer = await User.findOneAndUpdate({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } }, { $inc: { subscriptionRevision: 1 } }, { returnDocument: 'after', session });
        if (!customer)
            throw new ApiError(404, 'Customer not found');
        const pkg = await InternetPackage.findOneAndUpdate({ _id: input.packageId, organizationId: req.auth!.organizationId, status: 'ACTIVE' }, { $inc: { revision: 1 } }, { session, returnDocument: 'after' });
        if (!pkg)
            throw new ApiError(404, 'Active package not found', 'PACKAGE_UNAVAILABLE');
        const price = input.monthlyPaisa ?? pkg.monthlyPaisa;
        if (input.discountPaisa > price)
            throw new ApiError(400, 'Discount exceeds price');
        const previous = await Subscription.findOne({ organizationId: req.auth!.organizationId, customerId: id }).session(session);
        const start = new Date(input.activationAt);
        if (previous && previous.packageId.equals(pkg._id) && previous.monthlyPaisa === price && previous.discountPaisa === input.discountPaisa && (previous.activationAt.getTime() === start.getTime() || previous.expiresAt.getTime() > Date.now()))
            throw new ApiError(409, 'Subscription already assigned', 'SUBSCRIPTION_ALREADY_ASSIGNED');
        if (previous && (start < previous.activationAt || (previous.expiresAt.getTime() <= Date.now() && start < previous.expiresAt) || (start.getTime() > Date.now() && previous.expiresAt.getTime() > Date.now())))
            throw new ApiError(409, 'Scheduled change overlaps the current subscription', 'SUBSCRIPTION_OVERLAP');
        const end = new Date(start.getTime() + pkg.durationDays * day);
        const values = {
            packageId: pkg._id, packageName: pkg.name, downloadMbps: pkg.downloadMbps, uploadMbps: pkg.uploadMbps, durationDays: pkg.durationDays, monthlyPaisa: price, installationPaisa: pkg.installationPaisa, discountPaisa: input.discountPaisa, activationAt: start, expiresAt: end
        };
        const next = await Subscription.findOneAndUpdate({ organizationId: req.auth!.organizationId, customerId: id }, { $set: values }, { upsert: true, returnDocument: 'after', runValidators: true, session });
        await event(session, req, previous ? 'subscription.changed' : 'subscription.assigned', id, previous ? { ...previous.toObject(), effectiveUntil: new Date(Math.min(previous.expiresAt.getTime(), start.getTime())) } : null, next?.toObject(), input.reason);
    });
    res.status(204).end();
});
subscriptionsRouter.post('/customers/:id/subscription/history', ...owner, requireSensitiveRead, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const input = z.object({ cursor: idSchema.optional() }).strict().parse(req.body ?? {});
    if (!await User.exists({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER' }))
        throw new ApiError(404, 'Customer not found');
    const rows = await AuditLog.find({ organizationId: req.auth!.organizationId, targetId: id, event: { $in: ['subscription.assigned', 'subscription.changed', 'subscription.renew', 'subscription.extend', 'subscription.correct', 'subscription.payment_renewed', 'subscription.payment_reconciled', 'subscription.zero_invoice_renewed'] }, ...(input.cursor ? { _id: { $lt: input.cursor } } : {}) }).sort({ _id: -1 }).limit(21).lean();
    const page = rows.slice(0, 20);
    res.json({ events: page.map((v) => ({
            id: String(v._id), action: v.event, actorName: v.actorName, timestamp: v.createdAt, reason: v.reason, previous: v.previousData, next: v.newData
        })), nextCursor: rows.length > 20 ? String(page[page.length - 1]._id) : null });
});
subscriptionsRouter.post('/customers/:id/subscription/:action', ...owner, requireFreshMfa, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const action = z.enum(['renew', 'extend', 'correct']).parse(req.params.action);
    const v = z.object({ reason: reasonSchema, days: z.number().int().min(1).max(3650).optional(), expiresAt: z.iso.datetime({ offset: true }).optional(), expectedExpiresAt: z.iso.datetime({ offset: true }).optional() }).strict().parse(req.body);
    await tx(async (session) => {
        const customer = await User.findOneAndUpdate({ _id: id, organizationId: req.auth!.organizationId, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } }, { $inc: { subscriptionRevision: 1 } }, { session });
        if (!customer)
            throw new ApiError(404, 'Customer not found');
        const old = await Subscription.findOne({ organizationId: req.auth!.organizationId, customerId: id }).session(session);
        if (!old)
            throw new ApiError(404, 'Subscription not found');
        if (v.expectedExpiresAt && old.expiresAt.getTime() !== new Date(v.expectedExpiresAt).getTime())
            throw new ApiError(409, 'Subscription changed; refresh before retrying', 'SUBSCRIPTION_CHANGED');
        if (action === 'renew' && old.activationAt.getTime() > Date.now())
            throw new ApiError(409, 'Scheduled subscriptions cannot be renewed before activation');
        let expiry: Date;
        if (action === 'correct') {
            if (!v.expiresAt)
                throw new ApiError(400, 'Expiry required');
            expiry = new Date(v.expiresAt);
            if (expiry <= old.activationAt)
                throw new ApiError(400, 'Expiry must follow activation');
        }
        else {
            const days = action === 'renew' ? old.durationDays : v.days;
            if (!days)
                throw new ApiError(400, 'Extension days required');
            expiry = new Date(Math.max(old.expiresAt.getTime(), Date.now()) + days * day);
        }
        const updated = await Subscription.findOneAndUpdate({ _id: old._id, organizationId: req.auth!.organizationId }, { $set: { expiresAt: expiry } }, { session, returnDocument: 'after' });
        await event(session, req, 'subscription.' + action, id, old.toObject(), updated?.toObject(), v.reason);
    });
    res.status(204).end();
});
subscriptionsRouter.post('/subscriptions/stats', ...owner, requireSensitiveRead, async (req, res) => {
    const { upcomingPage } = z.object({ upcomingPage: z.number().int().min(1).max(10_000).default(1) }).strict().parse(req.body ?? {});
    const pageSize = 6;
    const org = new mongoose.Types.ObjectId(req.auth!.organizationId);
    const now = new Date();
    const soon = new Date(karachiBounds(now).day.getTime() + 4 * day);
    const [result] = await User.aggregate([
        { $match: { organizationId: org, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } } },
        { $lookup: { from: 'subscriptions', localField: '_id', foreignField: 'customerId', pipeline: [{ $match: { organizationId: org } }], as: 'subscription' } },
        { $unwind: { path: '$subscription', preserveNullAndEmptyArrays: true } },
        { $project: {
            name: 1, expiresAt: '$subscription.expiresAt',
            assigned: { $ne: [{ $ifNull: ['$subscription', null] }, null] },
            active: { $and: [{ $lte: ['$subscription.activationAt', now] }, { $gt: ['$subscription.expiresAt', now] }] },
        } },
        { $set: { expiring: { $and: ['$active', { $lt: ['$expiresAt', soon] }] } } },
        { $facet: {
            counts: [{ $group: {
                _id: null, total: { $sum: 1 },
                unassigned: { $sum: { $cond: ['$assigned', 0, 1] } },
                active: { $sum: { $cond: ['$active', 1, 0] } },
                expiring: { $sum: { $cond: ['$expiring', 1, 0] } },
                expired: { $sum: { $cond: [{ $and: ['$assigned', { $lte: ['$expiresAt', now] }] }, 1, 0] } },
            } }],
            upcoming: [
                { $match: { expiring: true } },
                { $sort: { expiresAt: 1, _id: 1 } },
                { $skip: (upcomingPage - 1) * pageSize },
                { $limit: pageSize + 1 },
                { $project: { _id: 0, customerId: { $toString: '$_id' }, name: 1, expiresAt: 1 } },
            ],
        } },
    ]);
    const counts = result?.counts[0] ?? {
        total: 0, unassigned: 0, active: 0, expiring: 0, expired: 0
    };
    const packages = await InternetPackage.countDocuments({ organizationId: org, status: 'ACTIVE' });
    const upcoming = result?.upcoming ?? [];
    res.json({
        total: counts.total, unassigned: counts.unassigned, active: counts.active, expiring: counts.expiring, expired: counts.expired, packages,
        upcoming: upcoming.slice(0, pageSize), hasMoreUpcoming: upcoming.length > pageSize,
    });
});
