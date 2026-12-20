import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';

const uri = 'mongodb://127.0.0.1:27182/wifi_app_dev?replicaSet=wifiPhase2';
const role = process.argv[2];
const credentialsSchema = z.object({ ownerPassword: z.string().min(12), customerPassword: z.string().min(12) });

async function loadCredentials() {
  const file = process.argv[3];
  if (!file || !isAbsolute(file) || !file.endsWith('.credentials.json')) {
    throw new Error('Supply an absolute path to an ignored local fixture credentials file.');
  }
  try {
    await writeFile(file, JSON.stringify({
      ownerPassword: 'aA9!' + randomBytes(24).toString('hex'),
      customerPassword: 'aA9!' + randomBytes(24).toString('hex'),
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.info('Generated synthetic login passwords in the local fixture credentials file.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const result = credentialsSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
  if (!result.success) throw new Error('The local fixture credentials file is invalid.');
  return result.data;
}

async function main() {
  if (role === 'db') {
    const dbPath = process.argv[3];
    if (!dbPath || !isAbsolute(dbPath)) throw new Error('An absolute MongoDB data path is required.');
    await mkdir(dbPath, { recursive: true });
    const replica = await MongoMemoryReplSet.create({
      replSet: { count: 1, name: 'wifiPhase2', storageEngine: 'wiredTiger', ip: '127.0.0.1' },
      instanceOpts: [{ port: 27182, dbPath }],
    });
    const stop = () => { void replica.stop({ doCleanup: false }).finally(() => process.exit(0)); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (!replica.getUri().includes(':27182/')) {
      await replica.stop({ doCleanup: false });
      throw new Error('The isolated MongoDB port is already occupied.');
    }
    console.log('Isolated MongoDB ready.');
    return;
  }

  if (role === 'ping') {
    const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 1500 });
    try {
      const options = await client.db('admin').command({ getCmdLineOpts: 1 });
      const activePath = options.parsed?.storage?.dbPath;
      if (!activePath || typeof activePath !== 'string') throw new Error('Could not verify the MongoDB data directory.');
      const expectedPath = process.argv[3];
      if (!expectedPath || resolve(activePath).toLowerCase() !== resolve(expectedPath).toLowerCase()) {
        throw new Error('Port 27182 is running MongoDB with a different data directory.');
      }
    }
    finally { await client.close(); }
    return;
  }

  if (role !== 'seed' || process.env.MONGODB_URI !== uri || process.env.NODE_ENV !== 'development') {
    throw new Error('Fixture creation requires the isolated loopback database.');
  }

  const { connectDatabase } = await import('../src/config/database.js');
  const { Organization } = await import('../src/models/Organization.js');
  const { User } = await import('../src/models/User.js');
  const { provisionOwner, registerCustomer } = await import('../src/services/accountService.js');
  const organizationSlug = 'phase2-synthetic';
  const ownerEmail = 'owner@phase2.example.test';
  const customerEmail = 'customer@phase2.example.test';
  try {
    await connectDatabase();
    let credentials: Awaited<ReturnType<typeof loadCredentials>> | undefined;
    if (!await Organization.exists({ slug: organizationSlug })) {
      credentials = await loadCredentials();
      await provisionOwner({ organizationSlug, organizationName: 'Synthetic ISP', email: ownerEmail,
        name: 'Synthetic Owner', password: credentials.ownerPassword });
    }
    const organization = await Organization.findOne({ slug: organizationSlug, status: 'ACTIVE' });
    if (!organization) throw new Error('The synthetic organization is unavailable.');
    const owner = await User.findOne({ organizationId: organization._id, role: 'OWNER', status: 'ACTIVE', email: ownerEmail });
    if (!owner) throw new Error('The existing synthetic owner is unavailable.');
    if (!await User.exists({ organizationId: organization._id, email: customerEmail })) {
      credentials ??= await loadCredentials();
      await registerCustomer(String(organization._id), String(owner._id), {
        name: 'Synthetic Customer', email: customerEmail, phone: '03000000981',
        initialPassword: credentials.customerPassword,
      });
    }
  } finally { await mongoose.disconnect(); }
}

main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
