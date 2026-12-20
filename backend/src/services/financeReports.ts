import mongoose from 'mongoose';
import sharp from 'sharp';
import { FinancialAdjustment, Invoice, Payment, PaymentProof } from '../models/Finance.js';
import { invoiceStatus, karachiBounds } from './financeMath.js';

export async function financialReport(org: string, start: Date, end: Date, customerId?: string, session?: mongoose.ClientSession) {
  const scope = { organizationId: org, ...(customerId ? { customerId } : {}) };
  // Closing reads use the same transaction snapshot. Historical payments are never deleted.
  const invoices = await Invoice.find(scope).session(session ?? null).lean();
  const payments = await Payment.find(scope).session(session ?? null).lean();
  const adjustments = await FinancialAdjustment.find(scope).session(session ?? null).lean();
  const reversals = adjustments.filter(a => a.kind === 'REVERSAL');
  const corrections = adjustments.filter(a => a.kind === 'AMOUNT_CORRECTION');
  const requests = await PaymentProof.find(scope).session(session ?? null).select('-screening').lean();
  const inside = (date: Date) => date >= start && date < end;
  const issued = invoices.filter(i => inside(i.issuedAt));
  const received = payments.filter(p => inside(p.verifiedAt));
  const reversed = reversals.filter(r => inside(r.createdAt));
  const grossVerifiedPaisa = received.reduce((sum, p) => sum + p.amountPaisa, 0);
  const adjustmentNetPaisa = corrections.filter(c => inside(c.createdAt)).reduce((sum, c) => sum + (c.signedDeltaPaisa ?? 0), 0);
  const verifiedInRange = grossVerifiedPaisa + adjustmentNetPaisa;
  const reversedInRange = reversed.reduce((sum, p) => sum + p.amountPaisa, 0);
  const open = invoices.filter(i => i.lifecycle === 'OPEN');
  const bounds = karachiBounds();
  const collection = (since: Date) => payments.filter(p => p.verifiedAt >= since).reduce((sum, p) => sum + p.amountPaisa, 0) + corrections.filter(c => c.createdAt >= since).reduce((sum, c) => sum + (c.signedDeltaPaisa ?? 0), 0) - reversals.filter(r => r.createdAt >= since).reduce((sum, r) => sum + r.amountPaisa, 0);
  const daily: Record<string, number> = {}, monthly: Record<string, number> = {}, methods: Record<string, number> = {};
  const add = (date: Date, value: number, method: string) => {
    const key = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Karachi' }).format(date);
    daily[key] = (daily[key] ?? 0) + value; monthly[key.slice(0, 7)] = (monthly[key.slice(0, 7)] ?? 0) + value; methods[method] = (methods[method] ?? 0) + value;
  };
  received.forEach(p => add(p.verifiedAt, p.amountPaisa, p.method));
  corrections.filter(c => inside(c.createdAt)).forEach(c => add(c.createdAt, c.signedDeltaPaisa ?? 0, payments.find(p => String(p._id) === String(c.paymentId))?.method ?? 'OTHER'));
  reversed.forEach(r => add(r.createdAt, -r.amountPaisa, payments.find(p => String(p._id) === String(r.paymentId))?.method ?? 'OTHER'));
  const previousStart = new Date(start.getTime() - (end.getTime() - start.getTime()));
  const previousNetPaisa = payments.filter(p => p.verifiedAt >= previousStart && p.verifiedAt < start).reduce((sum, p) => sum + p.amountPaisa, 0) + corrections.filter(c => c.createdAt >= previousStart && c.createdAt < start).reduce((sum, c) => sum + (c.signedDeltaPaisa ?? 0), 0) - reversals.filter(r => r.createdAt >= previousStart && r.createdAt < start).reduce((sum, r) => sum + r.amountPaisa, 0);
  return {
    start, end, generatedAt: new Date(), timezone: 'Asia/Karachi', todayPaisa: collection(bounds.day), weekPaisa: collection(bounds.week), monthPaisa: collection(bounds.month), yearPaisa: collection(bounds.year),
    collectedPaisa: verifiedInRange - reversedInRange, grossVerifiedPaisa, adjustmentNetPaisa, reversedPaisa: reversedInRange, previousNetPaisa,
    invoicedPaisa: issued.filter(i => i.lifecycle === 'OPEN').reduce((sum, i) => sum + i.totalPaisa, 0),
    outstandingPaisa: open.reduce((sum, i) => sum + i.totalPaisa - i.paidPaisa, 0),
    overduePaisa: open.filter(i => i.dueAt < new Date()).reduce((sum, i) => sum + i.totalPaisa - i.paidPaisa, 0),
    creditPaisa: payments.filter(p => p.state === 'VERIFIED').reduce((sum, p) => sum + p.creditPaisa, 0),
    paidInvoices: open.filter(i => invoiceStatus(i) === 'PAID').length,
    unpaidInvoices: open.filter(i => ['UNPAID', 'OVERDUE'].includes(invoiceStatus(i))).length,
    partialInvoices: open.filter(i => invoiceStatus(i) === 'PARTIALLY_PAID').length,
    verifiedPayments: payments.filter(p => p.state === 'VERIFIED').length,
    pendingRequests: requests.filter(p => !['APPROVED', 'REJECTED', 'CANCELLED'].includes(p.status)).length,
    approvedRequests: requests.filter(p => p.status === 'APPROVED').length, rejectedRequests: requests.filter(p => p.status === 'REJECTED').length,
    underReviewRequests: requests.filter(p => p.status === 'UNDER_REVIEW').length, suspiciousRequests: requests.filter(p => p.status === 'SUSPICIOUS').length,
    installationPaisa: issued.filter(i => i.lifecycle === 'OPEN').reduce((sum, i) => sum + i.lines.filter(l => l.kind === 'INSTALLATION').reduce((s, l) => s + l.amountPaisa, 0), 0),
    discountsPaisa: issued.filter(i => i.lifecycle === 'OPEN').reduce((sum, i) => sum + i.discountPaisa + (i.lines.some(l => l.kind === 'SUBSCRIPTION') ? i.packageDiscountPaisa ?? 0 : 0), 0),
    daily, monthly, methods,
    statement: issued.map(i => ({ id: String(i._id), number: i.number, customerId: String(i.customerId), customerName: i.customerName, issuedAt: i.issuedAt, dueAt: i.dueAt, totalPaisa: i.totalPaisa, paidPaisa: i.paidPaisa, outstandingPaisa: i.lifecycle === 'OPEN' ? i.totalPaisa - i.paidPaisa : 0, status: invoiceStatus(i) })),
    outstanding: open.filter(i => i.paidPaisa < i.totalPaisa).map(i => ({ number: i.number, customerId: String(i.customerId), customerName: i.customerName, dueAt: i.dueAt, outstandingPaisa: i.totalPaisa - i.paidPaisa, overdue: i.dueAt < new Date() })),
    payments: received.map(p => ({ id: String(p._id), receiptNumber: p.receiptNumber, customerName: p.customerName, method: p.method, amountPaisa: p.amountPaisa, paidAt: p.paidAt, verifiedAt: p.verifiedAt, state: p.state })),
    adjustments: adjustments.filter(r => inside(r.createdAt)).map(r => ({ id: String(r._id), paymentId: String(r.paymentId), kind: r.kind, amountPaisa: r.amountPaisa, signedDeltaPaisa: r.signedDeltaPaisa ?? 0, reason: r.reason, createdAt: r.createdAt })),
  };
}
export function csv(rows: (string | number)[][]) {
  return '\uFEFF' + rows.map(row => row.map(cell => { const value = String(cell); const safe = typeof cell === 'string' && /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value; return '"' + safe.replaceAll('"', '""') + '"'; }).join(',')).join('\r\n');
}
/** A4 PDF with fixed header/footer and automatic pagination. ASCII fallback only. */
export function textPdf(title: string, lines: string[], options: { businessName?: string; footer?: string; logo?: Buffer } = {}) {
  const escape = (s: string) => s.replace(/[^\x20-\x7e]/g, '?').replace(/([\\()])/g, '\\$1');
  const chunks: string[][] = [];
  const wrapped = lines.flatMap(line => line.match(/.{1,94}/g) ?? ['']);
  for (let i = 0; i < Math.max(1, wrapped.length); i += 45) chunks.push(wrapped.slice(i, i + 45));
  const objects: string[] = ['', '<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const bodyFont = objects.length;
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');
  const logoId = options.logo ? objects.length : undefined;
  if (options.logo) {
    const encoded = options.logo.toString('hex') + '>';
    objects.push(`<< /Type /XObject /Subtype /Image /Width 128 /Height 128 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /Length ${encoded.length} >>\nstream\n${encoded}\nendstream`);
  }
  const pages: number[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const page = objects.length, content = page + 1; pages.push(page);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 ${bodyFont} 0 R >> ${logoId ? `/XObject << /Logo ${logoId} 0 R >>` : ''} >> /Contents ${content} 0 R >>`);
    const header = 'q 0.043 0.071 0.141 rg 0 760 595 82 re f Q';
    const rule = 'q 0.145 0.388 0.922 RG 1.5 w 40 750 m 555 750 l S Q';
    const rows = chunk.map((line, i) => {
      const y = 724 - i * 14;
      const stripe = i % 2 === 0 ? `q 0.95 0.96 0.98 rg 36 ${y - 4} 523 14 re f Q ` : '';
      return stripe + `BT /F2 9 Tf 0.043 0.071 0.141 rg 42 ${y} Td (${escape(line)}) Tj ET`;
    }).join('\n');
    const stream = header + rule + (logoId ? ' q 48 0 0 48 504 776 cm /Logo Do Q ' : '')
      + ` BT /F1 10 Tf 1 1 1 rg 40 815 Td (${escape((options.businessName ?? '').slice(0, 65))}) Tj ET BT /F1 14 Tf 1 1 1 rg 40 790 Td (${escape(title.slice(0, 55))}) Tj ET\n` + rows
      + `\nq 0.8 0.83 0.88 RG 0.5 w 40 68 m 555 68 l S Q BT /F1 8 Tf 0.3 0.35 0.4 rg 40 48 Td (${escape((options.footer || 'Confidential financial document').slice(0, 75))}) Tj ET BT /F1 9 Tf 0.3 0.35 0.4 rg 460 48 Td (Page ${index + 1} of ${chunks.length}) Tj ET`;
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  objects[2] = `<< /Type /Pages /Kids [${pages.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  let output = '%PDF-1.4\n'; const offsets = [0];
  for (let id = 1; id < objects.length; id++) { offsets[id] = Buffer.byteLength(output); output += `${id} 0 obj\n${objects[id]}\nendobj\n`; }
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length}\n0000000000 65535 f \n` + offsets.slice(1).map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(output);
}
export async function brandedPdf(title: string, lines: string[], snapshot: unknown, footer: 'invoiceFooter' | 'receiptFooter' = 'invoiceFooter') {
  const branding = snapshot && typeof snapshot === 'object' ? snapshot as Record<string, unknown> : {};
  let logo: Buffer | undefined;
  if (typeof branding.logo === 'string') logo = await sharp(Buffer.from(branding.logo, 'base64'), { limitInputPixels: 20_000_000 }).resize(128, 128, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).toColourspace('srgb').jpeg().toBuffer();
  const details = ['contactNumber', 'email', 'officeAddress', 'city'].flatMap(key => typeof branding[key] === 'string' && branding[key] ? [String(branding[key])] : []);
  return textPdf(title, [...details, ...lines], { businessName: typeof branding.name === 'string' ? branding.name : undefined, footer: typeof branding[footer] === 'string' ? branding[footer] as string : undefined, logo });
}
