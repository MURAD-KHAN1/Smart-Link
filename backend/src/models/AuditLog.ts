import { Schema, model } from 'mongoose';

const schema = new Schema({
  event: { type: String, required: true, maxlength: 80 },
  organizationId: { type: Schema.Types.ObjectId, index: true },
  actorId: { type: Schema.Types.ObjectId },
  targetId: { type: String, maxlength: 120 },
  actorName: { type: String, maxlength: 120 },
  previousStatus: { type: String, maxlength: 20 },
  newStatus: { type: String, maxlength: 20 },
  reason: { type: String, maxlength: 500 },
  previousData: { type: Schema.Types.Mixed },
  newData: { type: Schema.Types.Mixed },
  correlationId: { type: String, maxlength: 64 },
}, { timestamps: { createdAt: true, updatedAt: false } });
schema.index({ organizationId: 1, createdAt: -1 });
export const AuditLog = model('AuditLog', schema);
