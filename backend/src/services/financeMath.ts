export const MAX_PAISA = 100_000_000_000;
export function validMoney(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_PAISA) throw Error('Invalid paisa amount');
  return value;
}
export function invoiceAmounts(lines: number[], fixed = 0, bps = 0) {
  const subtotalPaisa = validMoney(lines.reduce((sum, value) => sum + validMoney(value), 0));
  validMoney(fixed);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10000 || fixed > subtotalPaisa) throw Error('Invalid discount');
  // Fixed discount first, then percentage; round half up to the nearest paisa.
  const percentage = Number((BigInt(subtotalPaisa - fixed) * BigInt(bps) + 5000n) / 10000n);
  return { subtotalPaisa, discountPaisa: fixed + percentage, totalPaisa: subtotalPaisa - fixed - percentage };
}
export function referenceKey(method: string, reference: string) {
  // Wallet IDs ignore whitespace/hyphens; bank references retain punctuation.
  const text = reference.normalize('NFKC').trim().toUpperCase();
  return ['EASYPAISA', 'JAZZCASH'].includes(method) ? text.replace(/[\s-]/g, '') : text.replace(/\s+/g, ' ');
}
export function invoiceStatus(invoice: { lifecycle: string; totalPaisa: number; paidPaisa: number; dueAt: Date }, now = new Date()) {
  if (invoice.lifecycle !== 'OPEN') return invoice.lifecycle;
  if (invoice.paidPaisa >= invoice.totalPaisa) return 'PAID';
  if (invoice.paidPaisa > 0) return 'PARTIALLY_PAID';
  return invoice.dueAt < now ? 'OVERDUE' : 'UNPAID';
}
export function karachiBounds(now = new Date()) {
  const shifted = new Date(now.getTime() + 5 * 3600000);
  const year = shifted.getUTCFullYear(), month = shifted.getUTCMonth(), date = shifted.getUTCDate();
  const day = new Date(Date.UTC(year, month, date) - 5 * 3600000);
  const weekday = (shifted.getUTCDay() + 6) % 7;
  return { day, week: new Date(day.getTime() - weekday * 86400000), month: new Date(Date.UTC(year, month, 1) - 5 * 3600000), year: new Date(Date.UTC(year, 0, 1) - 5 * 3600000) };
}
