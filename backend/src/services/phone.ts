/** Canonical Pakistan number; accepts local and international notation. */
export function normalizePakistanPhone(value: string): string | null {
  if (!/^[+0-9 ()-]+$/.test(value.trim())) return null;
  const compact = value.trim().replace(/[ ()-]/g, '');
  const digits = compact.startsWith('+92') ? compact.slice(3) : compact.startsWith('92') ? compact.slice(2) : compact.startsWith('0') ? compact.slice(1) : '';
  return /^[1-9][0-9]{8,9}$/.test(digits) ? '+92' + digits : null;
}
