import { Schema, model } from 'mongoose';
import { z } from 'zod';
const line = z.string().trim().max(300).default('');
export const businessInput = z.object({
  name: z.string().trim().min(2).max(120), description: z.string().trim().max(2000).default(''),
  contactNumber: line, whatsappNumber: line, email: z.union([z.email(), z.literal('')]).default(''),
  officeAddress: line, city: line, serviceAreas: line, openingHours: line, closingHours: line, weeklyHolidays: line,
  paymentInstructions: z.string().trim().max(2000).default(''),
  invoiceFooter: line, receiptFooter: line,
}).strict();
const schema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, required: true, unique: true },
  details: { type: Schema.Types.Mixed, required: true },
  logo: { type: Buffer, select: false }, cover: { type: Buffer, select: false },
  revision: { type: Number, default: 0 },
}, { timestamps: true });
export const BusinessProfile = model('BusinessProfile', schema);
