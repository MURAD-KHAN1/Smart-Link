import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}
export function notFound(_req: Request, res: Response) { res.status(404).json({ error: 'Not found' }); }
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) return res.status(400).json({ error: 'Invalid request', fields: err.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })) });
  if (err instanceof ApiError) return res.status(err.status).json({ error: err.message, code: err.code });
  // Adapted from A2 server/middleware/errors.js: safe duplicate/validation/parser mapping.
  const error = err as { code?: number; name?: string; type?: string } | null;
  if (error?.code === 11000) return res.status(409).json({ error: 'A record already exists for these details' });
  if (['ValidationError', 'CastError'].includes(error?.name ?? '')) return res.status(400).json({ error: 'Invalid or missing data' });
  if (error?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  return res.status(500).json({ error: 'Internal server error' });
}
