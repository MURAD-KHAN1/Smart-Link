export type Invoice = { id: string; number: string; customerId: string; customerName: string; packageName?: string; monthlyPaisa?: number; packageDiscountPaisa?: number; totalPaisa: number; paidPaisa: number; outstandingPaisa: number; overdue?: boolean; status: string; dueAt: string; issuedAt: string; periodStart?: string; periodEnd?: string; renewalState: string; notes?: string; lines: { kind: string; description: string; amountPaisa: number }[] };
export type Payment = { id: string; receiptNumber: string; customerId: string; customerName: string; amountPaisa: number; effectiveAmountPaisa?: number; creditPaisa: number; method: string; reference?: string; state: string; source: string; paidAt: string; verifiedAt: string; verifierName?: string; notes?: string; proofId?: string; allocations: { invoiceId: string; invoiceNumber?: string; amountPaisa: number }[] };
export type Proof = { id: string; customerId: string; customerName: string; invoiceId: string; invoiceNumber: string; packageName?: string; invoiceTotalPaisa?: number; invoicePaidPaisa?: number; method: string; amountPaisa: number; outstandingPaisa: number; reference: string; paidAt: string; createdAt: string; status: string; notes?: string; reviewReason?: string; reviewNotes?: string; reviewedAt?: string; reviewerName?: string; verifiedAmountPaisa?: number; adjustmentReason?: string; screening: { warnings: string[] } };
export type ReceivingSettings = { enabledMethods: string[]; easypaisaName: string; easypaisaNumber: string; jazzcashName: string; jazzcashNumber: string; bankName: string; accountTitle: string; accountNumber: string; instructions: string; businessContact: string; hasQr?: boolean };
export type Report = { todayPaisa: number; weekPaisa: number; monthPaisa: number; yearPaisa: number; collectedPaisa: number; grossVerifiedPaisa: number; reversedPaisa: number; previousNetPaisa: number; invoicedPaisa: number; outstandingPaisa: number; overduePaisa: number; creditPaisa: number; paidInvoices: number; unpaidInvoices: number; partialInvoices: number; verifiedPayments: number; pendingRequests: number; approvedRequests: number; rejectedRequests: number; underReviewRequests: number; suspiciousRequests: number; installationPaisa: number; discountsPaisa: number; daily: Record<string, number>; monthly: Record<string, number>; methods: Record<string, number> };
export const paymentMethods = ['CASH', 'EASYPAISA', 'JAZZCASH', 'BANK', 'OTHER'] as const;
export const emptySettings: ReceivingSettings = { enabledMethods: ['CASH'], easypaisaName: '', easypaisaNumber: '', jazzcashName: '', jazzcashNumber: '', bankName: '', accountTitle: '', accountNumber: '', instructions: '', businessContact: '' };

export function receivingAccounts(settings: ReceivingSettings) {
  const accounts = [
    { method: 'EASYPAISA', label: 'Easypaisa', name: settings.easypaisaName, number: settings.easypaisaNumber },
    { method: 'JAZZCASH', label: 'JazzCash', name: settings.jazzcashName, number: settings.jazzcashNumber },
    { method: 'BANK', label: 'Bank transfer', name: settings.bankName && settings.accountTitle ? [settings.bankName, settings.accountTitle].join(' · ') : '', number: settings.accountNumber },
  ];
  return accounts.filter(account => settings.enabledMethods.includes(account.method) && account.name && account.number);
}

export function paymentStatusLabel(status: string) {
  if (['SUBMITTED', 'NEEDS_VERIFICATION', 'UNDER_REVIEW', 'SUSPICIOUS'].includes(status)) return 'Pending verification';
  return status.charAt(0) + status.slice(1).toLowerCase().replaceAll('_', ' ');
}

export function canRequestRenewal(status: string | undefined, bill?: Pick<Invoice, 'lines'>) {
  return (status === 'EXPIRED' || status === 'EXPIRING_SOON') && !bill?.lines.some(line => line.kind === 'SUBSCRIPTION');
}
