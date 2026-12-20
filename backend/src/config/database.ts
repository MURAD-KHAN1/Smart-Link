import mongoose from 'mongoose';
import { checkClassroomDatabase } from './classroom.js';
import { env } from './env.js';

export async function connectDatabase() {
  await mongoose.connect(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000, autoIndex: false,
    ...(env.NODE_ENV === 'demo' ? { dbName: 'wifi_app_demo' } : {}),
  });
  const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
  if ((!hello.setName && hello.msg !== 'isdbgrid') || hello.logicalSessionTimeoutMinutes == null) {
    await mongoose.disconnect();
    throw new Error('MongoDB replica set is required for authentication transactions');
  }
  if (env.NODE_ENV === 'production' || env.NODE_ENV === 'demo') {
    const status = await mongoose.connection.db!.command({ connectionStatus: 1 }, { timeoutMS: 5000 });
    if (!status.authInfo?.authenticatedUsers?.length) {
      await mongoose.disconnect();
      throw new Error(env.NODE_ENV === 'demo' ? 'Classroom MongoDB requires an authenticated database principal' : 'Production MongoDB requires an authenticated database principal');
    }
    if (env.NODE_ENV === 'demo') await checkClassroomDatabase(mongoose.connection.db!);
    // Prove this credential can run a write transaction without committing any data.
    const probe = mongoose.connection.db!.collection('accountdeliveries');
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      await probe.updateOne({ _id: new mongoose.Types.ObjectId() }, { $set: { readinessProbe: true } },
        { upsert: true, session, timeoutMS: 5000 });
      await session.abortTransaction();
    } finally { await session.endSession(); }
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

export async function databaseReady() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) return false;
  try {
    const result = await mongoose.connection.db.command({ hello: 1 }, { timeoutMS: 1500, readPreference: 'primary' });
    return result.logicalSessionTimeoutMinutes != null && (result.msg === 'isdbgrid' || Boolean(result.setName && result.isWritablePrimary));
  } catch { return false; }
}
