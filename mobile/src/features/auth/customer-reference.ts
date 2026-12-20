/** Lossless, stable display reference for existing records; never truncate IDs or rewrite primary keys. */
export function customerReference(id: string) {
  if (!/^[a-f\d]{24}$/i.test(id)) return 'Customer';
  const encoded = BigInt('0x' + id).toString(36).toUpperCase().padStart(19, '0');
  return 'CUS-' + encoded.match(/.{1,5}/g)!.join('-');
}

export function installationDateLabel(value: string | null | undefined) {
  if (!value) return 'Not assigned';
  const date = new Date(value + 'T00:00:00+05:00');
  if (Number.isNaN(date.getTime())) return 'Not assigned';
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', dateStyle: 'medium' }).format(date);
}
