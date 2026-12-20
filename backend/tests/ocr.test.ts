import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { LocalTesseractProvider, privateImage, localOcrStatus } from '../src/services/paymentEvidence.js';
describe('local OCR fallback', () => {
  it('checks capability and fails safely for an unavailable executable', async () => {
    const previous = process.env.TESSERACT_PATH;
    process.env.TESSERACT_PATH = 'wifi-app-missing-synthetic-ocr-engine';
    try {
      const image = await sharp(Buffer.from('<svg width="600" height="160"><rect width="600" height="160" fill="white"/><text x="20" y="70" font-size="28">SYNTHETIC PKR 100.00</text></svg>')).png().toBuffer();
      const normalized = await privateImage(image.toString('base64'));
      expect(await localOcrStatus()).toEqual({ available: false, provider: 'local-tesseract' });
      const result = await new LocalTesseractProvider().extract(normalized.image);
      expect(result.available).toBe(false); expect(result.text).toBeUndefined(); expect(result.failure).toContain('manual review');
    } finally { if (previous === undefined) delete process.env.TESSERACT_PATH; else process.env.TESSERACT_PATH = previous; }
  });
});
