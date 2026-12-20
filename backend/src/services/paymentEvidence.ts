import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.js';
import { Payment, PaymentProof, PaymentSettings } from '../models/Finance.js';
import { referenceKey } from './financeMath.js';

export interface OcrResult { available: boolean; text?: string; failure?: string }
export interface VerificationProvider { name: string; extract(image: Buffer): Promise<OcrResult> }
const classroomOcr: VerificationProvider = {
  name: 'classroom-simulation',
  async extract() { return { available: false, failure: 'Synthetic proof for classroom review. No funds were transferred.' }; },
};

export async function classroomProofImage(reference: string, amountPaisa: number) {
  // Both values are generated or validated by the server. No user-supplied image is involved.
  const image = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="260">
    <rect width="640" height="260" fill="#f1f5f9"/>
    <rect x="20" y="20" width="600" height="220" rx="16" fill="#fff" stroke="#29456b"/>
    <g fill="#142844" font-size="22" font-family="sans-serif">
      <text x="50" y="72" font-weight="bold">SMART-LINK CLASSROOM</text>
      <text x="50" y="120">Simulated payment proof</text>
      <text x="50" y="164">${reference} | PKR ${(amountPaisa / 100).toFixed(2)}</text>
      <text x="50" y="207">TRAINING ONLY. NO FUNDS TRANSFERRED.</text>
    </g>
  </svg>`;
  return (await sharp(Buffer.from(image)).png().toBuffer()).toString('base64');
}

export function localOcrStatus(): Promise<{ available: boolean; provider: string }> {
  if (env.NODE_ENV === 'demo') return Promise.resolve({ available: false, provider: classroomOcr.name });
  return new Promise(resolve => {
    const child = spawn(process.env.TESSERACT_PATH || 'tesseract', ['--version'], { windowsHide: true, stdio: 'ignore' });
    let done = false;
    const finish = (available: boolean) => { if (!done) { done = true; clearTimeout(timer); resolve({ available, provider: 'local-tesseract' }); } };
    const timer = setTimeout(() => { child.kill(); finish(false); }, 3000);
    child.on('error', () => finish(false)); child.on('close', code => finish(code === 0));
  });
}
/** Optional local engine. No image or banking data is sent to an external service. */
export class LocalTesseractProvider implements VerificationProvider {
  name = 'local-tesseract';
  private static active = 0;
  extract(image: Buffer): Promise<OcrResult> {
    if (LocalTesseractProvider.active >= 2) return Promise.resolve({ available: false, failure: 'Local OCR is busy; manual review required' });
    LocalTesseractProvider.active++;
    return new Promise(resolve => {
      const process = spawn(globalThis.process.env.TESSERACT_PATH || 'tesseract', ['stdin', 'stdout', '-l', 'eng'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...globalThis.process.env, OMP_THREAD_LIMIT: '1' },
      });
      let text = '', done = false;
      const finish = (result: OcrResult) => { if (!done) { done = true; clearTimeout(timer); LocalTesseractProvider.active--; resolve(result); } };
      const timer = setTimeout(() => { process.kill(); finish({ available: false, failure: 'Local OCR timed out; manual review required' }); }, 8000);
      process.on('error', () => finish({ available: false, failure: 'Local OCR is unavailable; manual review required' }));
      process.stdout.on('data', chunk => { text += String(chunk); if (text.length > 12000) { process.kill(); finish({ available: false, failure: 'OCR output exceeded limit' }); } });
      process.stdin.on('error', () => undefined);
      process.on('close', code => finish(code === 0 && text.trim() ? { available: true, text: text.trim().slice(0, 12000) } : { available: false, failure: 'OCR extraction failed; manual review required' }));
      process.stdin.end(image);
    });
  }
}
export async function privateImage(encoded: string) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length > 1_400_000 || encoded.length % 4 !== 0) throw new ApiError(400, 'Use a JPEG or PNG image under 1 MB');
  const original = Buffer.from(encoded, 'base64');
  if (original.length > 1_048_576) throw new ApiError(413, 'Image exceeds 1 MB');
  const jpeg = original[0] === 0xff && original[1] === 0xd8 && original[2] === 0xff;
  const png = original.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!jpeg && !png) throw new ApiError(400, 'Only actual JPEG and PNG files are accepted');
  try {
    const pipeline = sharp(original, { limitInputPixels: 20_000_000, failOn: 'error' });
    const meta = await pipeline.metadata();
    if (!meta.width || !meta.height || meta.width < 32 || meta.height < 32 || (meta.pages ?? 1) > 1) throw Error('Invalid image');
    const image = await pipeline.rotate().resize({ width: 1600, height: 2400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    const pixels = await sharp(image).resize(9, 8, { fit: 'fill' }).greyscale().raw().toBuffer();
    let bits = 0n;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | BigInt(pixels[y * 9 + x] > pixels[y * 9 + x + 1] ? 1 : 0);
    return { image, imageHash: crypto.createHash('sha256').update(image).digest('hex'), originalHash: crypto.createHash('sha256').update(original).digest('hex'), similarityHash: bits.toString(16).padStart(16, '0') };
  } catch { throw new ApiError(400, 'Image is corrupt, animated or exceeds processing limits'); }
}
export function imageDistance(first: string, second: string) {
  let value = BigInt('0x' + first) ^ BigInt('0x' + second), count = 0;
  while (value) { count += Number(value & 1n); value >>= 1n; }
  return count;
}
export async function screenEvidence(org: string, input: { reference: string; method: 'EASYPAISA' | 'JAZZCASH' | 'BANK' | 'OTHER'; amountPaisa: number; paidAt: string }, image: Awaited<ReturnType<typeof privateImage>>, provider: VerificationProvider = env.NODE_ENV === 'demo' ? classroomOcr : new LocalTesseractProvider()) {
  const warnings: string[] = [];
  const reference = referenceKey(input.method, input.reference);
  if (await Payment.exists({ organizationId: org, method: input.method, referenceKey: reference }) || await PaymentProof.exists({ organizationId: org, method: input.method, referenceKey: reference, status: { $ne: 'CANCELLED' } })) warnings.push('Reference already exists in this organization; investigate before crediting');
  if (await PaymentProof.exists({ organizationId: org, $or: [{ imageHash: image.imageHash }, { originalHash: image.originalHash }] })) warnings.push('Identical image was submitted previously');
  // Bounded similarity scan, advisory only: screenshots can share identical app layouts.
  const recent = await PaymentProof.find({ organizationId: org }).select('similarityHash').sort({ _id: -1 }).limit(200).lean();
  if (recent.some(p => imageDistance(p.similarityHash, image.similarityHash) <= 5)) warnings.push('Similar image found among the last 200 submissions; this is not proof of fraud');
  let ocr: OcrResult;
  try { ocr = await provider.extract(image.image); } catch { ocr = { available: false, failure: 'OCR provider failed; manual review required' }; }
  const text = ocr.text ?? '';
  const normalizedText = text.toUpperCase().replace(/[\s-]/g, '');
  const extracted = {
    reference: text.match(/(?:transaction\s*(?:id|ref(?:erence)?)|tid|reference)\s*[:#-]?\s*([A-Z0-9-]{5,80})/i)?.[1],
    amount: text.match(/(?:PKR|RS\.?|AMOUNT)\s*[:.]?\s*([\d,]+(?:\.\d{1,2})?)/i)?.[1],
    date: text.match(/\b\d{4}[-/]\d{2}[-/]\d{2}\b/)?.[0],
    time: text.match(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\b/i)?.[0],
    service: /easypaisa/i.test(text) ? 'EASYPAISA' : /jazzcash/i.test(text) ? 'JAZZCASH' : undefined,
    statusText: text.match(/\b(successful|completed|failed|pending|declined|processing)\b/i)?.[0],
    receiverInformation: text.match(/(?:receiver|recipient|account title|sent to)\s*[:#-]?\s*([^\r\n]{3,120})/i)?.[1],
  };
  if (!ocr.available) warnings.push(ocr.failure ?? 'OCR unavailable; manual review required');
  else {
    if (!extracted.reference) warnings.push('OCR could not identify a transaction reference');
    if (extracted.reference && referenceKey(input.method, extracted.reference) !== reference) warnings.push('OCR reference differs from entered reference');
    if (extracted.amount && Math.round(Number(extracted.amount.replaceAll(',', '')) * 100) !== input.amountPaisa) warnings.push('OCR amount differs from submitted amount');
    if (!extracted.amount) warnings.push('OCR could not identify an amount');
    if (!extracted.date) warnings.push('OCR could not identify a transaction date');
    if (!extracted.statusText) warnings.push('OCR could not identify a final transaction status');
    if (extracted.date && extracted.date.replaceAll('/', '-') !== new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Karachi' }).format(new Date(input.paidAt))) warnings.push('OCR date differs from submitted payment date');
    if (extracted.service && extracted.service !== input.method) warnings.push('OCR payment service differs from selected method');
    if (/failed|pending|declined|processing/i.test(text)) warnings.push('Image contains failed or incomplete transaction status text');
    const settings = await PaymentSettings.findOne({ organizationId: org }).lean();
    const receiver = input.method === 'EASYPAISA' ? settings?.easypaisaNumber : input.method === 'JAZZCASH' ? settings?.jazzcashNumber : settings?.accountNumber;
    if (receiver && !normalizedText.includes(receiver.toUpperCase().replace(/[\s-]/g, ''))) warnings.push('Configured receiver could not be confirmed in OCR text');
    if (!receiver) warnings.push('No receiving account configured for this method');
  }
  return { provider: provider.name, ocrAvailable: ocr.available, extracted, text, warnings, advisoryOnly: true, fundsVerified: false, similarityScope: 'Last 200 tenant submissions' };
}
