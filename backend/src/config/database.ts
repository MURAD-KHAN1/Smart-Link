import mongoose from 'mongoose';
import { env } from './env.js';

export async function connectDatabase() {
  await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 10000, autoIndex: false });
  const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') {
    await mongoose.disconnect();
    throw new Error('MongoDB replica set is required for authentication transactions');
  }
  // Build the less restrictive email index before removing the legacy index.
  const users = mongoose.connection.db!.collection('users');
  const indexes = await users.indexes().catch((error: { codeName?: string }) => { if (error.codeName === 'NamespaceNotFound') return []; throw error; });
  const legacy = indexes.find((index) => index.name === 'organizationId_1_email_1' && index.unique && !index.partialFilterExpression);
  if (legacy) {
    await users.createIndex({ organizationId: 1, email: 1 }, { name: 'organization_email_present_unique', unique: true, partialFilterExpression: { email: { $type: 'string' } } });
    await users.dropIndex(legacy.name!);
  }
  // Keep the unique email constraint while allowing phone-only invitations.
  const invitations = mongoose.connection.db!.collection('invitations');
  const invitationIndexes = await invitations.indexes().catch((error: { codeName?: string }) => { if (error.codeName === 'NamespaceNotFound') return []; throw error; });
  const oldInvitationIndex = invitationIndexes.find((index) => index.name === 'organizationId_1_email_1' && index.unique && !index.partialFilterExpression);
  if (oldInvitationIndex) {
    await invitations.createIndex({ organizationId: 1, email: 1 }, { name: 'invitation_email_present_unique', unique: true, partialFilterExpression: { email: { $type: 'string' } } });
    await invitations.dropIndex(oldInvitationIndex.name!);
  }
  await Promise.all(Object.values(mongoose.models).map((model) => model.createIndexes()));
}
