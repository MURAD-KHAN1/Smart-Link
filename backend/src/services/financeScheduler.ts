import { BillingPlan, Invoice, Notification } from '../models/Finance.js';
import { Subscription } from '../models/Subscription.js';
import { User } from '../models/User.js';
import { financeTransaction, notify, notifyOwners, runBillingCycle } from './financeService.js';
import { DAY_MS } from './subscriptionService.js';
import { subscriptionReminder } from './subscriptionReminders.js';
import { karachiBounds } from './financeMath.js';
import type { InferSchemaType, Types } from 'mongoose';

export async function runFinanceJobs(reminderNow = new Date()) {
  const plans = await BillingPlan.find({ enabled: true, nextCycleStart: { $lte: new Date() } }).sort({ nextCycleStart: 1 }).limit(50).lean();
  for (const plan of plans) {
    try { for (let cycle = 0; cycle < 12; cycle++) { const result = await runBillingCycle(String(plan.organizationId), String(plan.customerId)); if (!result?.generated) break; } }
    catch { await financeTransaction(session => notifyOwners(session, String(plan.organizationId), 'billing-attention:' + plan._id + ':' + plan.revision, 'BILLING_REVIEW', 'Recurring billing needs owner review for customer ' + plan.customerId, String(plan.customerId))); }
  }
  // Stable cursor traversal prevents customers after the first page being starved.
  const through = new Date(karachiBounds(reminderNow).day.getTime() + 4 * DAY_MS);
  let cursor: string | undefined;
  for (;;) {
    const subs = await Subscription.find({ activationAt: { $lte: reminderNow }, expiresAt: { $lt: through }, ...(cursor ? { _id: { $gt: cursor } } : {}) })
      .select('organizationId customerId activationAt expiresAt').sort({ _id: 1 }).limit(100).lean();
    if (!subs.length) break;
    const candidates = subs.flatMap(sub => {
      const reminder = subscriptionReminder(sub, reminderNow);
      if (!reminder) return [];
      const scope = { organizationId: sub.organizationId, userId: sub.customerId };
      const keys = reminder.legacyKey ? [reminder.key, reminder.legacyKey] : [reminder.key];
      return [{ sub, reminder, scope, keys }];
    });
    if (candidates.length) {
      const keyFor = (scope: { organizationId: Types.ObjectId; userId: Types.ObjectId }, key: string) => [scope.organizationId, scope.userId, key].join(':');
      const existing = await Notification.find({ $or: candidates.map(({ scope, keys }) => ({ ...scope, key: { $in: keys } })) }).select('organizationId userId key').lean();
      const sent = new Set(existing.map(row => keyFor(row, row.key)));
      for (const { sub, reminder, scope, keys } of candidates) {
        if (keys.some(key => sent.has(keyFor(scope, key)))) continue;
        try {
          await financeTransaction(async session => {
            const current = await Subscription.exists({ _id: sub._id, expiresAt: sub.expiresAt, activationAt: { $lte: reminderNow } }).session(session);
            if (!current) return;
            const customer = await User.exists({ _id: sub.customerId, organizationId: sub.organizationId, role: 'CUSTOMER', status: { $ne: 'ARCHIVED' } }).session(session);
            if (customer) await notify(session, String(sub.organizationId), String(sub.customerId), reminder.key, reminder.type, reminder.message, String(sub._id));
          });
        } catch (error) {
          if ((error as { status?: number }).status !== 409 || !await Notification.exists({ ...scope, key: reminder.key })) throw error;
        }
      }
    }
    cursor = String(subs[subs.length - 1]._id);
  }
  cursor = undefined;
  for (;;) {
    const invoices: (InferSchemaType<typeof Invoice.schema> & { _id: Types.ObjectId })[] = await Invoice.find({ lifecycle: 'OPEN', dueAt: { $gte: new Date(), $lte: new Date(Date.now() + 3 * DAY_MS) }, ...(cursor ? { _id: { $gt: cursor } } : {}) }).sort({ _id: 1 }).limit(100).lean();
    if (!invoices.length) break;
    for (const invoice of invoices) if (invoice.paidPaisa < invoice.totalPaisa) await financeTransaction(session => notify(session, String(invoice.organizationId), String(invoice.customerId), 'due:' + invoice._id, 'PAYMENT_DUE', invoice.number + ' is due within three days.', String(invoice._id)));
    cursor = String(invoices[invoices.length - 1]._id);
  }
}
export function startFinanceScheduler() {
  let running: Promise<void> | undefined;
  const tick = () => { if (!running) running = runFinanceJobs().catch(() => { console.error('Finance scheduler requires review; it will retry safely.'); }).finally(() => { running = undefined; }); };
  const timer = setInterval(tick, 60000); timer.unref(); tick();
  return async () => { clearInterval(timer); await running; };
}
