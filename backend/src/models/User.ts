import { Schema, model, models, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface UserRecord {
  organizationId: Types.ObjectId;
  email?: string;
  emailVerifiedAt?: Date;
  passwordHash: string;
  name: string;
  phone?: string;
  phoneKey?: string;
  city?: string;
  area?: string;
  streetNumber?: string;
  houseNumber?: string;
  landmark?: string;
  installationAddress?: string;
  installationDate?: string;
  notes?: string;
  createdByName?: string;
  createdBy?: Types.ObjectId;
  profileImage?: Buffer;
  pendingEmail?: string;
  pendingEmailTokenHash?: string;
  pendingEmailProduction?: boolean;
  pendingEmailExpiresAt?: Date;
  pendingEmailRequestedBy?: Types.ObjectId;
  role: 'OWNER' | 'CUSTOMER';
  status: 'INVITED' | 'ACTIVE' | 'DISABLED' | 'BLOCKED' | 'ARCHIVED';
  blockedPreviousStatus?: 'INVITED' | 'ACTIVE' | 'DISABLED';
  previousStatus?: 'INVITED' | 'ACTIVE' | 'DISABLED' | 'BLOCKED';
  archivedAt?: Date;
  archivedBy?: Types.ObjectId;
  archivedByName?: string;
  archiveReason?: string;
  invitationRevision?: number;
  subscriptionRevision?: number;
  authVersion: number;
  mfaEnabled: boolean;
  mfaSecretEncrypted?: string;
  mfaLastUsedStep: number;
  mfaRecoveryCodeHashes: string[];
  createdAt: Date;
  updatedAt: Date;
  notificationPreferences?: { billing: boolean };
}

const userSchema = new Schema<UserRecord>({
  notificationPreferences: { billing: { type: Boolean, default: true } },
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
  email: { type: String, required: function(this: UserRecord) { return this.role === 'OWNER'; }, lowercase: true, trim: true, maxlength: 254 },
  emailVerifiedAt: { type: Date, select: false },
  passwordHash: { type: String, required: true, select: false },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, trim: true, maxlength: 20 },
  phoneKey: { type: String, select: false },
  city: { type: String, trim: true, maxlength: 100 },
  // Retain historical address fields for stored customers.
  area: { type: String, select: false },
  streetNumber: { type: String, select: false },
  houseNumber: { type: String, select: false },
  landmark: { type: String, select: false },
  installationAddress: { type: String, select: false },
  installationDate: { type: String, maxlength: 10 },
  notes: { type: String, maxlength: 1000 },
  createdByName: { type: String, maxlength: 120 },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  profileImage: { type: Buffer, select: false },
  pendingEmail: { type: String, select: false },
  pendingEmailProduction: { type: Boolean, select: false },
  pendingEmailTokenHash: { type: String, select: false },
  pendingEmailExpiresAt: { type: Date, select: false },
  pendingEmailRequestedBy: { type: Schema.Types.ObjectId, ref: 'User', select: false },
  role: { type: String, enum: ['OWNER', 'CUSTOMER'], required: true },
  status: { type: String, enum: ['INVITED', 'ACTIVE', 'DISABLED', 'BLOCKED', 'ARCHIVED'], default: 'INVITED', required: true },
  previousStatus: { type: String, enum: ['INVITED', 'ACTIVE', 'DISABLED', 'BLOCKED'] },
  blockedPreviousStatus: { type: String, enum: ['INVITED', 'ACTIVE', 'DISABLED'] },
  archivedAt: Date,
  archivedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  archivedByName: { type: String, maxlength: 120 },
  archiveReason: { type: String, maxlength: 500 },
  subscriptionRevision: { type: Number, default: 0, select: false },
  invitationRevision: { type: Number, default: 0, select: false },
  authVersion: { type: Number, default: 0, min: 0, required: true },
  mfaEnabled: { type: Boolean, default: false, required: true },
  mfaSecretEncrypted: { type: String, select: false },
  mfaLastUsedStep: { type: Number, default: -1, select: false },
  mfaRecoveryCodeHashes: { type: [String], default: [], select: false },
}, { timestamps: true });

userSchema.index({ pendingEmailTokenHash: 1 }, { unique: true, partialFilterExpression: { pendingEmailTokenHash: { $type: 'string' } } });
userSchema.index({ organizationId: 1, email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } }, name: 'organization_email_present_unique' });
userSchema.index({ organizationId: 1, phoneKey: 1 }, { unique: true, partialFilterExpression: { phoneKey: { $type: 'string' } }, name: 'organization_phone_unique' });
export type UserDocument = HydratedDocument<UserRecord>;
export const User = (models.User as Model<UserRecord> | undefined) ?? model<UserRecord>('User', userSchema);
