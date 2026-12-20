import { Schema, model, models } from 'mongoose';

const invitationSchema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  invitedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  customerId: { type: Schema.Types.ObjectId, ref: 'User' },
  email: { type: String, lowercase: true, trim: true },
  phone: { type: String, trim: true, maxlength: 20 },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  tokenHash: { type: String, required: true, unique: true, select: false },
  purpose: { type: String, enum: ['email', 'phone', 'owner'] },
  expiresAt: { type: Date, required: true },
  lastIssuedAt: Date,
  deliveryStatus: { type: String, enum: ['pending', 'accepted', 'in_person', 'private_outbox', 'unavailable', 'unknown'], default: 'unknown' },
  consumedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
}, { timestamps: true });

invitationSchema.index({ organizationId: 1, email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } }, name: 'invitation_email_present_unique' });
invitationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Invitation = models.Invitation || model('Invitation', invitationSchema);
