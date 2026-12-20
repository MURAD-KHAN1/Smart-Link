import type { ClientSession, Types } from 'mongoose';
import { env } from '../config/env.js';
import { AuditLog } from '../models/AuditLog.js';

export function requiresLoginMfa(user: { role: string; mfaEnabled?: boolean }) {
  return env.NODE_ENV === 'production' && (user.role === 'OWNER' || user.mfaEnabled === true);
}

export async function audit(event: string, organizationId?: string | Types.ObjectId, actorId?: string | Types.ObjectId, targetId?: string | Types.ObjectId, session?: ClientSession) {
  await AuditLog.create([{ event, organizationId, actorId, targetId: targetId === undefined ? undefined : String(targetId) }], { session });
}
