import type { RequestHandler } from 'express';
import { classroomOpen } from '../config/classroom.js';
import { ApiError } from './error.js';

// This list contains the existing classroom workflows. Identity and receiving
// account writes, uploads, activation and all recovery endpoints stay closed.
const allowed = {
  GET: [
    /^\/auth\/me(?:\/profile|\/subscription)?$/,
    /^\/auth\/customers\/[a-f\d]{24}(?:\/profile|\/subscription)?$/,
    /^\/auth\/finance\/(?:settings|ocr\/status|invoices\/[a-f\d]{24}|proofs\/[a-f\d]{24}\/image)$/,
    /^\/owner-profile(?:\/sessions)?$/,
    /^\/business$/,
  ],
  POST: [
    /^\/auth\/(?:login|refresh|logout|logout-all|mfa\/(?:enroll|verify|challenge|step-up\/verify))$/,
    /^\/auth\/customers\/(?:list|archived\/list|stats|[a-f\d]{24}\/(?:history|subscription(?:\/(?:history|renew|extend|correct))?))$/,
    /^\/auth\/(?:packages(?:\/list|\/[a-f\d]{24}\/(?:update|history|archive|restore))?|subscriptions\/stats)$/,
    /^\/auth\/finance\/(?:invoices(?:\/(?:list|renewal|[a-f\d]{24}\/(?:status|reconcile|document)))?|customers\/[a-f\d]{24}\/renewal-invoice|renewal-candidates)$/,
    /^\/auth\/finance\/(?:payments(?:\/(?:list|[a-f\d]{24}\/(?:reverse|allocate|correct|adjust-note|document)))?|proofs(?:\/(?:list|[a-f\d]{24}\/(?:review|cancel)))?)$/,
    /^\/auth\/finance\/(?:billing-plan(?:\/list)?|billing\/run|subscription-history\/list|reports(?:\/export)?|documents\/report|closings(?:\/list|\/[a-f\d]{24}\/document)?|notifications\/(?:list|[a-f\d]{24}\/read))$/,
    /^\/owner-profile\/(?:notifications|sessions\/revoke)$/,
  ],
};

export const restrictClassroomApi: RequestHandler = (req, _res, next) => {
  if (!classroomOpen()) return next(new ApiError(410, 'Classroom demo has ended'));
  const paths = allowed[req.method as keyof typeof allowed];
  if (!paths?.some(pattern => pattern.test(req.path))) return next(new ApiError(404, 'Not available in the classroom demo'));
  next();
};
