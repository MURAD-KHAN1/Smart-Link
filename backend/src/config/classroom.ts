import type { mongo } from 'mongoose';
import { env } from './env.js';

export const classroomAccounts = {
  slug: 'smart-link-classroom',
  ownerEmail: 'owner@classroom.example.test',
  customerEmail: 'customer@classroom.example.test',
};

export function classroomOpen() {
  return env.NODE_ENV !== 'demo' || Date.parse(env.DEMO_EXPIRES_AT ?? '') > Date.now();
}

export function classroomLoginAllowed(slug: string, email?: string) {
  return env.NODE_ENV !== 'demo' || (slug === classroomAccounts.slug
    && (email === classroomAccounts.ownerEmail || email === classroomAccounts.customerEmail));
}

export const classroomSeedId = 'smart-link-classroom-v1';

export function classroomSeedMarker(db: mongo.Db) {
  return db.collection<{ _id: string; organizationId: mongo.ObjectId }>('classroom_seeds');
}

export async function checkClassroomDatabase(db: mongo.Db) {
  if (db.databaseName !== 'wifi_app_demo') throw new Error('Classroom fixtures require the isolated demo database');
  const marker = classroomSeedMarker(db);
  if (await marker.findOne({ _id: classroomSeedId })) return;
  for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
    if (!name.startsWith('system.') && await db.collection(name).findOne({}, { projection: { _id: 1 } })) {
      // A competing classroom process may have completed the seed transaction.
      if (await marker.findOne({ _id: classroomSeedId })) return;
      throw new Error('Refusing to seed a nonempty unmarked demo database');
    }
  }
}
