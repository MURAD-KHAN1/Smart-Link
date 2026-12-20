import { env } from '../config/env.js';

export class ResendError extends Error {
  constructor(readonly retryable: boolean, readonly retryAfterMs = 0) { super('Email provider request failed'); }
}

export async function sendResendEmail(to: string, subject: string, body: string, idempotencyKey?: string) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) throw new ResendError(false);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'Smart-Link/1.0',
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let response: Response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error', headers,
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text: body }),
    });
  } catch { throw new ResendError(true); }
  if (!response.ok) {
    const retryAfter = response.headers.get('retry-after');
    const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
    throw new ResendError(response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500, seconds);
  }
}

export const deliveryKinds = ['invitation', 'verify-email', 'password-reset', 'owner-recovery', 'owner-activation'] as const;
export type DeliveryKind = typeof deliveryKinds[number];

export function accountEmail(kind: DeliveryKind, token: string) {
  if (kind === 'owner-recovery') return { subject: 'Smart-Link owner recovery code', text: `Your one-time code is ${token}. It expires in five minutes.` };
  const action = {
    invitation: ['Activate your Smart-Link account', 'activate'],
    'owner-activation': ['Activate your Smart-Link owner account', 'activate'],
    'verify-email': ['Verify your Smart-Link email address', 'verify-email'],
    'password-reset': ['Reset your Smart-Link password', 'reset-password'],
  }[kind];
  const link = new URL('/' + action[1], env.APP_LINK_BASE_URL);
  link.hash = new URLSearchParams({ token }).toString();
  return { subject: action[0], text: `Open this single-use link before it expires:\n\n${link.href}\n\nIf you did not expect this email, ignore it.` };
}
