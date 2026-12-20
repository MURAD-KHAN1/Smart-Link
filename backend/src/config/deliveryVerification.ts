import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from './env.js';

function signature(label: string, value: string) {
  if (!env.DELIVERY_ENCRYPTION_KEY) throw new Error('Delivery encryption key is required');
  return createHmac('sha256', Buffer.from(env.DELIVERY_ENCRYPTION_KEY, 'hex')).update(JSON.stringify([
    'smart-link-delivery-v1', label, env.EMAIL_FROM, env.RESEND_API_KEY,
    env.APP_LINK_BASE_URL, env.DELIVERY_VERIFICATION_INBOX, value,
  ])).digest('hex');
}

export function verificationAnswer(batch: string, kind: string) {
  return signature('inbox-challenge', batch + ':' + kind);
}

export function makeDeliveryReceipt(batch: string) {
  return `v1.${batch}.${signature('verified-inbox', batch)}`;
}

export function matchesHex(input: string, expected: string) {
  return /^[a-f0-9]{64}$/.test(input) && timingSafeEqual(Buffer.from(input, 'hex'), Buffer.from(expected, 'hex'));
}

export function assertProductionDelivery() {
  if (env.NODE_ENV !== 'production') return;
  const receipt = /^v1\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(env.DELIVERY_VERIFICATION_RECEIPT ?? '');
  if (!receipt || !matchesHex(receipt[2], signature('verified-inbox', receipt[1]))) {
    throw new Error('Production release blocked: complete verified Resend inbox delivery and configure its receipt');
  }
  if (env.PRODUCTION_RELEASE_APPROVED !== 'true') throw new Error('Production release blocked: complete and approve the production checklist');
}
