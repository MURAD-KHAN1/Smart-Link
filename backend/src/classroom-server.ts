import { once } from 'node:events';
import { createServer } from 'node:http';
import mongoose from 'mongoose';
import { createApp } from './app.js';
import { classroomOpen } from './config/classroom.js';
import { connectDatabase } from './config/database.js';
import { env } from './config/env.js';
import { seedClassroom } from './services/classroomSeed.js';

async function startClassroom() {
  if (env.NODE_ENV !== 'demo') throw new Error('Classroom startup requires NODE_ENV=demo');
  await connectDatabase();
  await seedClassroom();
  if (!classroomOpen()) throw new Error('Classroom demo has ended');
  const server = createServer(createApp());
  const listening = once(server, 'listening');
  server.listen(env.PORT, env.BIND_HOST);
  await listening;
  console.info(`Smart-Link classroom API listening on port ${env.PORT}`);
  const shutdown = () => server.close(() => { void mongoose.disconnect().finally(() => process.exit(0)); });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

startClassroom().catch(() => {
  console.error('Classroom startup blocked. Check demo mode, expiry, MongoDB TLS and authentication, and synthetic seed configuration.');
  void mongoose.disconnect().finally(() => { process.exitCode = 1; });
});
