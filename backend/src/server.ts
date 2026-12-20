import mongoose from 'mongoose';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectDatabase } from './config/database.js';
import { startFinanceScheduler } from './services/financeScheduler.js';

async function start() {
  await connectDatabase();
  const server = createServer(createApp());
  const listening = once(server, 'listening');
  server.listen(env.PORT, env.BIND_HOST);
  await listening;
  console.info(`Wifi-App API listening on port ${env.PORT}`);
  const stopFinance = startFinanceScheduler();
  const shutdown = () => { server.close(() => { void stopFinance().finally(() => mongoose.disconnect()).finally(() => process.exit(0)); }); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
start().catch((error: NodeJS.ErrnoException) => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${env.PORT} is already in use. Stop the existing process or choose another port.`
    : 'API startup failed. Check local environment and replica-set availability.');
  process.exit(1);
});
