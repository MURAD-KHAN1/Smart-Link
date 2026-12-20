import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import { connectDatabase } from '../src/config/database.js';
import { assertProductionDelivery } from '../src/config/deliveryVerification.js';
import { provisionOwner, reissueOwnerActivation } from '../src/services/accountService.js';

async function main() {
  const action = process.argv[2];
  if (env.NODE_ENV !== 'production' || process.argv.length !== 3
    || (action !== 'create' && action !== 'reissue') || process.stdin.isTTY) throw new Error('Invalid provisioning invocation');
  assertProductionDelivery();
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 4096) throw new Error('Provisioning input is too large');
  }
  const data: unknown = JSON.parse(input.replace(/^\uFEFF/, ''));
  await connectDatabase();
  if (action === 'create') await provisionOwner(data);
  else await reissueOwnerActivation(data);
  console.info('Owner activation queued.');
}

main().catch(() => {
  console.error('Owner provisioning failed. Verify the production gate, organization identity and provisioning input.');
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
