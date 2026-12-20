import mongoose from 'mongoose';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole, requireFreshMfa } from '../middleware/auth.js';
import { BusinessProfile, businessInput } from '../models/BusinessProfile.js';
import { Organization } from '../models/Organization.js';
import { privateImage } from '../services/paymentEvidence.js';
import { audit } from '../services/security.js';
import { ApiError } from '../middleware/error.js';
export const businessRouter = Router();
businessRouter.use(requireAuth);
businessRouter.get('/', async (req, res) => {
  const profile = await BusinessProfile.findOne({ organizationId: req.auth!.organizationId }).select('+logo +cover').lean();
  const org = await Organization.findById(req.auth!.organizationId).select('name').lean();
  const details = businessInput.strip().parse({ name: org!.name, ...profile?.details });
  res.json({ details, revision: profile?.revision ?? 0, logo: profile?.logo?.toString('base64') ?? null, cover: profile?.cover?.toString('base64') ?? null });
});
businessRouter.post('/', requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  const { details, revision } = z.object({ details: businessInput, revision: z.number().int().min(0) }).strict().parse(req.body);
  await mongoose.connection.transaction(async session => {
    const current = await BusinessProfile.findOne({ organizationId: req.auth!.organizationId }).session(session);
    if ((current?.revision ?? 0) !== revision) throw new ApiError(409, 'Business profile changed. Refresh first.');
    if (current) { current.details = { ...current.details, ...details }; current.revision = revision + 1; await current.save({ session }); }
    else await BusinessProfile.create([{ organizationId: req.auth!.organizationId, details, revision: 1 }], { session });
    await Organization.updateOne({ _id: req.auth!.organizationId }, { $set: { name: details.name } }, { session });
    await audit('business.updated', req.auth!.organizationId, req.auth!.sub, req.auth!.organizationId, session);
  });
  res.status(204).end();
});
businessRouter.post('/image', requireRole('OWNER'), requireFreshMfa, async (req, res) => {
  const { kind, image } = z.object({ kind: z.enum(['logo', 'cover']), image: z.string().max(1_400_000).nullable() }).strict().parse(req.body);
  const buffer = image ? (await privateImage(image)).image : undefined;
  await mongoose.connection.transaction(async session => {
    const org = await Organization.findById(req.auth!.organizationId).session(session);
    await BusinessProfile.updateOne({ organizationId: req.auth!.organizationId }, { $setOnInsert: { details: businessInput.parse({ name: org!.name }) }, ...(buffer ? { $set: { [kind]: buffer } } : { $unset: { [kind]: 1 } }), $inc: { revision: 1 } }, { upsert: true, session });
    await audit('business.image_updated', req.auth!.organizationId, req.auth!.sub, kind, session);
  });
  res.status(204).end();
});
