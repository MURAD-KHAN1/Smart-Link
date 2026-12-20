import { DAY_MS } from './subscriptionService.js';
import { karachiBounds } from './financeMath.js';

const displayDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', dateStyle: 'medium' });

export function expiryCalendarDays(expiresAt: Date, now: Date) {
  return (karachiBounds(expiresAt).day.getTime() - karachiBounds(now).day.getTime()) / DAY_MS;
}

const reminderPrefixes = ['EXPIRING_SOON', 'EXPIRING_TOMORROW', 'EXPIRING_TODAY', 'EXPIRED'] as const;

export function currentExpiryReminderKeys(expiresAt: Date) {
  return reminderPrefixes.map(prefix => prefix + ':' + expiresAt.toISOString());
}

export const expiryReminderKeyPattern = new RegExp('^(?:' + reminderPrefixes.join('|') + '):');

export function subscriptionReminder(subscription: { activationAt: Date; expiresAt: Date }, now: Date) {
  if (subscription.activationAt > now) return;
  const { expiresAt } = subscription;
  const days = expiryCalendarDays(expiresAt, now);
  const date = displayDate.format(expiresAt) + ' (PKT)';
  const [soon, tomorrow, today, expired] = currentExpiryReminderKeys(expiresAt);
  if (days === 3) return { key: soon, type: 'SUBSCRIPTION_EXPIRING_SOON', message: `Your subscription expires in three days, on ${date}.` };
  if (days === 1) return { key: tomorrow, type: 'SUBSCRIPTION_EXPIRING_SOON', message: `Your subscription expires tomorrow, on ${date}.` };
  if (days === 0) return { key: today, legacyKey: expired, type: 'SUBSCRIPTION_EXPIRING_TODAY', message: expiresAt > now ? `Your subscription expires today, ${date}.` : `Your subscription expired today, ${date}.` };
  if (days < 0) return { key: expired, type: 'SUBSCRIPTION_EXPIRED', message: `Your subscription expired on ${date}.` };
}
