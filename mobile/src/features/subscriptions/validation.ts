import { z } from 'zod';

const subscriptionSchema = z.object({
  id: z.string().min(1),
  customerId: z.string().min(1),
  packageId: z.string().min(1),
  packageName: z.string().min(1),
  downloadMbps: z.number().positive(),
  uploadMbps: z.number().positive(),
  monthlyPaisa: z.number().int().nonnegative(),
  installationPaisa: z.number().int().nonnegative().default(0),
  discountPaisa: z.number().int().nonnegative().default(0),
  durationDays: z.number().int().positive(),
  activationAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
  remainingDays: z.number().int().nonnegative(),
  remainingFraction: z.number().min(0).max(1).optional(),
  expiryCalendarDays: z.number().int().optional(),
  subscriptionStatus: z.enum(['ACTIVE', 'EXPIRING_SOON', 'EXPIRED', 'SCHEDULED']),
});
const subscriptionResponseSchema = z.object({ subscription: subscriptionSchema.nullable() });
export type InternetSubscription = z.infer<typeof subscriptionSchema>;

export function readSubscription(response: unknown, customerId: string) {
  const result = subscriptionResponseSchema.safeParse(response);
  if (!result.success || (result.data.subscription && result.data.subscription.customerId !== customerId)) {
    throw Error('The API returned invalid subscription details. Refresh and try again.');
  }
  return result.data.subscription;
}

/** Parse PKR without floating point multiplication or silent rounding. */
export function parsePaisa(value: string) {
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(value)) return NaN;
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
}

const karachiCalendar = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Karachi', calendar: 'gregory', numberingSystem: 'latn',
  year: 'numeric', month: '2-digit', day: '2-digit',
});

export function karachiDate(date = new Date()) {
  const parts = karachiCalendar.formatToParts(date);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value).join('-');
}

/** Owner-entered dates are midnight in Karachi, independent of device timezone. */
export function activationDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw Error('Use YYYY-MM-DD.');
  const date = new Date(value + 'T00:00:00+05:00');
  if (Number.isNaN(date.getTime()) || new Date(value).toISOString().slice(0, 10) !== value) throw Error('Enter a valid date.');
  return date.toISOString();
}

export function expiryPreview(value: string, days: number) {
  try { return new Date(Date.parse(activationDate(value)) + days * 86_400_000).toISOString(); }
  catch { return null; }
}
export function percentageBasisPoints(value: string) {
  const basisPoints = parsePaisa(value);
  if (!Number.isFinite(basisPoints) || basisPoints > 10000) throw Error('Use a percentage between 0 and 100 with at most two decimal places.');
  return basisPoints;
}
export function allocationForInvoice(amountPaisa: number, outstandingPaisa: number, allowCredit: boolean) {
  if (!Number.isSafeInteger(amountPaisa) || amountPaisa <= 0 || !Number.isSafeInteger(outstandingPaisa) || outstandingPaisa < 0) throw Error('Enter a valid payment amount.');
  if (amountPaisa > outstandingPaisa && !allowCredit) throw Error('Explicitly authorize the excess as customer credit.');
  return { allocatedPaisa: Math.min(amountPaisa, outstandingPaisa), creditPaisa: Math.max(0, amountPaisa - outstandingPaisa) };
}
