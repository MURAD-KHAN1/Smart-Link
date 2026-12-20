import mongoose from 'mongoose';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectDatabase } from './config/database.js';
import { assertProductionDelivery } from './config/deliveryVerification.js';
import { startAccountDelivery } from './services/accountDelivery.js';
import { createEmailReset } from './services/accountService.js';
import { createOwnerRecoveryEmail } from './services/ownerRecovery.js';
import { startFinanceScheduler } from './services/financeScheduler.js';

async function start() {
  assertProductionDelivery();
  if (env.NODE_ENV === 'demo') throw new Error('Use the separate classroom startup command');
  await connectDatabase();
  const server = createServer(createApp());
  const listening = once(server, 'listening');
  server.listen(env.PORT, env.BIND_HOST);
  await listening;
  console.info(`Smart-Link API listening on port ${env.PORT}`);
  const stopFinance = startFinanceScheduler();
  const stopDelivery = env.DELIVERY_MODE === 'resend' ? startAccountDelivery(async (kind, slug, email, session) => {
    if (kind === 'request-password-reset') await createEmailReset(slug, email, session);
    else await createOwnerRecoveryEmail(slug, email, session);
  }) : async () => undefined;
  const shutdown = () => {
    server.close();
    void Promise.allSettled([stopDelivery(), stopFinance(), once(server, 'close')])
      .then(() => mongoose.disconnect()).finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
start().catch((error: NodeJS.ErrnoException) => {
  const safeMessage = env.NODE_ENV === 'demo' || error.message?.startsWith('Production release blocked:') ? error.message : undefined;
  console.error(error.code === 'EADDRINUSE' ? `Port ${env.PORT} is already in use.`
    : safeMessage ?? 'API startup failed. Check environment, MongoDB TLS, transactions and index permissions.');
  void mongoose.disconnect().finally(() => { process.exitCode = 1; });
});
