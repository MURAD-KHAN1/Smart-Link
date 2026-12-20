import { useEffect, useState } from 'react';
import { Image, TextInput } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as ImagePicker from 'expo-image-picker';
import { router } from 'expo-router';
import { AuthScreen, Button, ErrorText, Notice } from '../../src/components/ui';
import { useAuth } from '../../src/features/auth/provider';
import { useTheme } from '../../src/theme';
import { showAdvancedFinance } from '../../src/presentation';
const fields = ['name', 'description', 'contactNumber', 'whatsappNumber', 'email', 'officeAddress', 'city', 'serviceAreas', 'openingHours', 'closingHours', 'weeklyHolidays', 'paymentInstructions', 'invoiceFooter', 'receiptFooter'];
type Profile = { details: Record<string, string>; revision: number; logo: string | null; cover: string | null };
export default function BusinessSettings() {
  const { session, user } = useAuth(); const cache = useQueryClient(); const t = useTheme();
  const query = useQuery({ queryKey: ['business-settings', user?.organizationId], queryFn: () => session.authenticated<Profile>('/business') });
  const [details, setDetails] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [success, setSuccess] = useState('');
  useEffect(() => { if (query.data) setDetails(query.data.details); }, [query.data]);
  const run = async (action: () => Promise<unknown>) => { setBusy(true); setError(''); setSuccess(''); try { if (await action() === false) return; await Promise.all([query.refetch(), cache.invalidateQueries({ queryKey: ['business', user?.organizationId] }), cache.invalidateQueries({ queryKey: ['account', user?.organizationId] })]); setSuccess('Business settings saved.'); } catch (e) { setError(ErrorText(e)); } finally { setBusy(false); } };
  const photo = async (kind: 'logo' | 'cover') => { const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], base64: true, quality: 0.65 }); if (result.canceled) return false; const image = result.assets[0].base64; if (!image || image.length > 1_400_000) throw new Error('Choose an image smaller than 1 MB.'); await session.authenticated('/business/image', { body: { kind, image } }); return true; };
  return <AuthScreen title="Business settings" description="Manage your branding and customer contact information." back={false}><Button secondary onPress={() => (router.canGoBack() ? router.back() : router.replace('/owner/dashboard'))}>Back</Button><Notice>{error || (query.error ? ErrorText(query.error) : '')}</Notice><Notice success>{success}</Notice>{query.isError && <Button icon="refresh-outline" secondary onPress={() => { void query.refetch(); }}>Retry</Button>}{fields.filter(key => showAdvancedFinance || !['invoiceFooter', 'receiptFooter'].includes(key)).map(key => <TextInput key={key} accessibilityLabel={key.replace(/([A-Z])/g, ' $1')} placeholder={key.replace(/([A-Z])/g, ' $1')} placeholderTextColor={t.muted} editable={!busy} value={details[key] ?? ''} onChangeText={value => setDetails({ ...details, [key]: value })} multiline maxLength={['description', 'paymentInstructions'].includes(key) ? 2000 : key === 'name' ? 120 : 300} style={{ color: t.text, backgroundColor: t.background, padding: 14, minHeight: 52, borderRadius: 12 }} />)}<Button loading={busy} disabled={!query.data || !details.name?.trim()} onPress={() => { void run(() => session.authenticated('/business', { body: { details, revision: query.data!.revision } })); }}>Save business details</Button>{(['logo', 'cover'] as const).map(kind => <ImageControls key={kind} kind={kind} image={query.data?.[kind]} busy={busy} pick={() => { void run(() => photo(kind)); }} remove={() => { void run(() => session.authenticated('/business/image', { body: { kind, image: null } })); }} />)}</AuthScreen>;
}
function ImageControls({ kind, image, busy, pick, remove }: { kind: string; image?: string | null; busy: boolean; pick(): void; remove(): void }) {
  return <>{image && <Image accessibilityLabel={kind} source={{ uri: 'data:image/jpeg;base64,' + image }} style={{ width: '100%', height: 140 }} resizeMode="contain" />}<Button secondary disabled={busy} onPress={pick}>{`Upload ${kind}`}</Button><Button secondary disabled={busy || !image} onPress={remove}>{`Remove ${kind}`}</Button></>;
}
