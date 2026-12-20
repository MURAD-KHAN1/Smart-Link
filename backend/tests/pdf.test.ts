import sharp from 'sharp';
import { expect, it } from 'vitest';
import { brandedPdf } from '../src/services/financeReports.js';
it('embeds a synthetic business logo and paginates branded financial documents', async () => {
  const logo = (await sharp({ create: { width: 40, height: 40, channels: 3, background: '#2563EB' } }).jpeg().toBuffer()).toString('base64');
  const pdf = await brandedPdf('Synthetic invoice', Array.from({ length: 90 }, (_, i) => `Line ${i}: PKR 100.00`), { name: 'Synthetic ISP', logo, invoiceFooter: 'Synthetic footer', contactNumber: '+920000000000' });
  const text = pdf.toString();
  expect(text).toContain('/Subtype /Image'); expect(text).toContain('/Count 3');
  expect(text).toContain('Synthetic ISP'); expect(text).toContain('Synthetic footer');
  const offset = Number(text.match(/startxref\n(\d+)/)![1]);
  expect(pdf.subarray(offset, offset + 4).toString()).toBe('xref');
});
