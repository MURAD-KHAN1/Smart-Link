import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import pinoHttp from 'pino-http';
import { corsOrigins, env } from './config/env.js';
import { classroomOpen } from './config/classroom.js';
import { restrictClassroomApi } from './middleware/classroom.js';
import { databaseReady } from './config/database.js';
import { authRouter } from './routes/auth.js';
import { accountsRouter } from './routes/accounts.js';
import { subscriptionsRouter } from './routes/subscriptions.js';
import { financeRouter } from './routes/finance.js';
import { ownerProfileRouter } from './routes/ownerProfile.js';
import { businessRouter } from './routes/business.js';
import { errorHandler, notFound, ApiError } from './middleware/error.js';
import { enforceAccountLimit } from './services/rateLimit.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.use(helmet());
  app.use(cors({ origin(origin, callback) { callback(null, !origin || corsOrigins.includes(origin)); } }));
  app.use(pinoHttp({
    enabled: env.NODE_ENV !== 'test',
    serializers: {
      req(req) { return { id: req.id, method: req.method, path: String(req.url ?? '').split('?')[0] }; },
      res(res) { return { statusCode: res.statusCode }; },
      err() { return { type: 'RequestError' }; },
    },
    redact: { paths: ['req.headers', 'req.body', 'res.headers', 'err.message', 'err.stack'], remove: true },
  }));
  // Render's internal probe may use HTTP. This endpoint exposes only readiness.
  app.get('/ready', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return classroomOpen() && await databaseReady() ? res.json({ status: 'ready' }) : res.status(503).json({ status: 'unavailable' });
  });
  app.use((req, _res, next) => {
    if (env.HTTPS_ENFORCED === 'true' && !req.secure) return next(new ApiError(400, 'HTTPS required'));
    next();
  });
  if (env.NODE_ENV === 'demo') {
    app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); }, restrictClassroomApi);
  }
  // Per-process burst protection plus a persistent shared limiter below.
  app.use('/api', rateLimit({ windowMs: 60000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many requests. Try again later.' } }));
  app.use('/api', async (req, _res, next) => {
    try { await enforceAccountLimit(`api-ip:${req.ip}`, 300, 60000); next(); } catch (error) { next(error); }
  });
  app.use('/api/auth', async (req, _res, next) => {
    // Finance has an authenticated per-user budget; public authentication limits stay unchanged.
    if (req.path === '/finance' || req.path.startsWith('/finance/')) return next();
    try { await enforceAccountLimit(`auth-ip:${req.ip}`, 100, 15 * 60000); next(); } catch (error) { next(error); }
  });
  app.use('/api/auth/customers/:id/photo', express.json({ limit: '1500kb', strict: true }));
  app.use('/api/auth/me/profile/photo', express.json({ limit: '1500kb', strict: true }));
  app.use('/api/auth/finance/proofs', express.json({ limit: '1500kb', strict: true }));
  app.use('/api/auth/finance/settings', express.json({ limit: '1500kb', strict: true }));
  app.use('/api/owner-profile/photo', express.json({ limit: '1500kb', strict: true }));
  app.use('/api/business/image', express.json({ limit: '1500kb', strict: true }));
  app.use(express.json({ limit: '16kb', strict: true }));
  app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); if (Object.keys(req.query).length) return next(new ApiError(400, 'Unexpected query parameters')); next(); });
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.use('/api/auth/finance', financeRouter);
  app.use('/api/owner-profile', ownerProfileRouter);
  app.use('/api/business', businessRouter);
  app.use('/api/auth', authRouter, subscriptionsRouter, accountsRouter);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
