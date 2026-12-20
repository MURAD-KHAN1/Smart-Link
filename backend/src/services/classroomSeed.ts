import mongoose from 'mongoose';
import { checkClassroomDatabase, classroomAccounts, classroomSeedId, classroomSeedMarker } from '../config/classroom.js';
import { env } from '../config/env.js';
import { BusinessProfile, businessInput } from '../models/BusinessProfile.js';
import { PaymentSettings } from '../models/Finance.js';
import { InternetPackage } from '../models/InternetPackage.js';
import { Organization } from '../models/Organization.js';
import { User } from '../models/User.js';
import { hashPassword, verifyPassword } from './authService.js';
import { createInvoice } from './financeService.js';
import { createInitialSubscription, DAY_MS, packageNameKey } from './subscriptionService.js';

const instructions = 'Classroom simulation only. Do not send money or enter real banking or personal information.';

export async function seedClassroom() {
  const db = mongoose.connection.db;
  if (env.NODE_ENV !== 'demo' || db?.databaseName !== 'wifi_app_demo') throw new Error('Classroom fixtures require the isolated demo database');
  await checkClassroomDatabase(db);
  const marker = classroomSeedMarker(db);
  if (!await marker.findOne({ _id: classroomSeedId })) {
    const [ownerHash, customerHash] = await Promise.all([
      hashPassword(env.DEMO_OWNER_PASSWORD!), hashPassword(env.DEMO_CUSTOMER_PASSWORD!),
    ]);
    try {
      await mongoose.connection.transaction(async session => {
        if (await marker.findOne({ _id: classroomSeedId }, { session })) return;
        const organizationId = new mongoose.Types.ObjectId();
        await marker.insertOne({ _id: classroomSeedId, organizationId }, { session });
        const [organization] = await Organization.create([{ _id: organizationId, slug: classroomAccounts.slug, name: 'Smart-Link Classroom', status: 'ACTIVE' }], { session });
        const [owner, customer] = await User.create([
          { organizationId, role: 'OWNER', status: 'ACTIVE', name: 'Classroom Instructor', email: classroomAccounts.ownerEmail, passwordHash: ownerHash },
          { organizationId, role: 'CUSTOMER', status: 'ACTIVE', name: 'Sample Customer', email: classroomAccounts.customerEmail, passwordHash: customerHash },
        ], { session, ordered: true });
        await BusinessProfile.create([{ organizationId, details: businessInput.parse({
          name: organization.name, description: instructions, invoiceFooter: 'Training invoice. Do not pay.',
          receiptFooter: 'Training receipt. No funds were transferred.', paymentInstructions: instructions,
        }) }], { session });
        await PaymentSettings.create([{ organizationId, enabledMethods: ['OTHER', 'CASH'], instructions }], { session });
        const [packageRecord] = await InternetPackage.create([{ organizationId, name: 'Classroom 30 Mbps', nameKey: packageNameKey('Classroom 30 Mbps'),
          downloadMbps: 30, uploadMbps: 10, monthlyPaisa: 125000, installationPaisa: 0, durationDays: 30 }], { session });
        const actor = { organizationId: String(organizationId), sub: String(owner._id), name: owner.name };
        const customerId = String(customer._id);
        const activationAt = new Date().toISOString();
        await createInitialSubscription(session, actor.organizationId, actor.sub, owner.name, customerId, { packageId: String(packageRecord._id), activationAt });
        await createInvoice(session, actor, {
          customerId, key: 'classroom-seed-invoice', includeSubscription: true, includeInstallation: false,
          charges: [], fixedDiscountPaisa: 0, discountBps: 0, dueAt: new Date(Date.now() + 7 * DAY_MS).toISOString(),
          periodStart: activationAt, notes: 'Training invoice. Do not pay.', reason: 'Synthetic classroom setup',
        });
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000 || !await marker.findOne({ _id: classroomSeedId })) throw error;
    }
  }

  const seed = await marker.findOne({ _id: classroomSeedId });
  const [organizations, accounts] = await Promise.all([
    Organization.find().select('slug status').lean(), User.find().select('+passwordHash').lean(),
  ]);
  const owner = accounts.find(account => account.role === 'OWNER' && account.email === classroomAccounts.ownerEmail);
  const customer = accounts.find(account => account.role === 'CUSTOMER' && account.email === classroomAccounts.customerEmail);
  if (!seed || organizations.length !== 1 || !organizations[0]._id.equals(seed.organizationId)
    || organizations[0].slug !== classroomAccounts.slug || organizations[0].status !== 'ACTIVE'
    || accounts.length !== 2 || !owner || !customer || accounts.some(account => !account.organizationId.equals(seed.organizationId) || account.status !== 'ACTIVE')
    || !await verifyPassword(owner.passwordHash, env.DEMO_OWNER_PASSWORD!)
    || !await verifyPassword(customer.passwordHash, env.DEMO_CUSTOMER_PASSWORD!)) throw new Error('Classroom database does not match its synthetic seed and login configuration');
}
