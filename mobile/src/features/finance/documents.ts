import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
export type FinancialDocument = { filename: string; mime: string; base64: string };
export async function shareFinancialDocument(document: FinancialDocument) {
  if (Platform.OS === 'web') {
    const data = Uint8Array.from(atob(document.base64), char => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([data], { type: document.mime }));
    const link = globalThis.document.createElement('a'); link.href = url; link.download = document.filename; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000); return;
  }
  if (!FileSystem.cacheDirectory || !await Sharing.isAvailableAsync()) throw Error('File sharing is unavailable on this device.');
  const path = FileSystem.cacheDirectory + document.filename.replace(/[^a-zA-Z0-9_.-]/g, '_');
  await FileSystem.writeAsStringAsync(path, document.base64, { encoding: FileSystem.EncodingType.Base64 });
  try { await Sharing.shareAsync(path, { mimeType: document.mime, UTI: document.mime === 'application/pdf' ? 'com.adobe.pdf' : 'public.comma-separated-values-text', dialogTitle: 'Save or share ' + document.filename }); }
  finally { await FileSystem.deleteAsync(path, { idempotent: true }); }
}
