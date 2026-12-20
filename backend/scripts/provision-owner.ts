import { readFile } from 'node:fs/promises';
import path from 'node:path';
import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import { Organization } from '../src/models/Organization.js';
import { User } from '../src/models/User.js';
import { privateDirectory, provisionOwner } from '../src/services/accountService.js';

async function main() {
  if (env.NODE_ENV !== 'development') throw new Error('Provisioning requires development configuration');
  if (process.argv.length > 2) throw new Error('Provisioning accepts no command-line values');
  const input = JSON.parse(await readFile(path.join(privateDirectory(), 'provision-owner.json'), 'utf8').then((value) => value.replace(/^\uFEFF/, '')));
  await mongoose.connect(env.MONGODB_URI);
  await Promise.all([Organization.init(), User.init()]);
  await provisionOwner(input);
  console.info('Development owner provisioned. Securely remove the local provisioning input after use.');
}

main().catch(() => {
  console.error('Owner provisioning failed. Check development configuration, replica-set availability, input fields, and unique organization identity.');
  process.exitCode = 1;
}).finally(async () => {
  await mongoose.disconnect();
});
