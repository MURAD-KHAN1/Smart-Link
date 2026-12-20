import { useState } from 'react';
import { Text, TextInput } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { AuthScreen, Button, ErrorText, Notice } from '../../src/components/ui';
import { useAuth } from '../../src/features/auth/provider';
import { useTheme } from '../../src/theme';
import { shareFinancialDocument, type FinancialDocument } from '../../src/features/finance/documents';
import { activationDate, karachiDate } from '../../src/features/subscriptions/validation';
const kinds = ['DAILY', 'MONTHLY', 'YEARLY', 'OUTSTANDING', 'STATEMENT', 'SUBSCRIPTION_HISTORY'];
export default function Reports() {
  const { session } = useAuth(); const t = useTheme(); const [kind, setKind] = useState(kinds[0]); const [start, setStart] = useState(karachiDate); const [end, setEnd] = useState(karachiDate);
  const [search, setSearch] = useState(''); const [customerId, setCustomerId] = useState<string>(); const [customerName, setCustomerName] = useState('All customers'); const [cursor, setCursor] = useState<string>(); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const customers = useQuery({ queryKey: ['report-customers', search, cursor], queryFn: () => session.authenticated<{ customers: { id: string; name: string }[]; nextCursor: string | null }>('/auth/customers/list', { body: { search, cursor } }) });
  const field = (label: string, value: string, set: (s: string) => void) => <TextInput accessibilityLabel={label} placeholder={label} placeholderTextColor={t.muted} value={value} onChangeText={set} maxLength={80} style={{ color: t.text, backgroundColor: t.background, padding: 14, minHeight: 52, borderRadius: 12 }} />;
  const generate = async () => {
    setBusy(true); setError('');
    try {
      const until = new Date(activationDate(end)); until.setUTCDate(until.getUTCDate() + 1);
      const document = await session.authenticated<FinancialDocument>('/auth/finance/documents/report', { body: { kind, start: activationDate(start), end: until.toISOString(), customerId } });
      await shareFinancialDocument(document);
    } catch (e) { setError(ErrorText(e)); } finally { setBusy(false); }
  };
  return <AuthScreen title="Financial documents" description="Generate private branded reports. Dates include the selected final day; balances are current." back={false}><Button secondary onPress={() => router.back()}>Back</Button><Notice>{error || (customers.error ? ErrorText(customers.error) : '')}</Notice>{kinds.map(k => <Button key={k} secondary={kind !== k} onPress={() => setKind(k)}>{k.toLowerCase().replaceAll('_', ' ')}</Button>)}{field('Start date YYYY-MM-DD', start, setStart)}{field('Final date YYYY-MM-DD', end, setEnd)}<Text style={{ color: t.text }}>Selected: {customerName}</Text><Button secondary onPress={() => { setCustomerId(undefined); setCustomerName('All customers'); }}>All customers</Button>{field('Find customer', search, value => { setSearch(value); setCursor(undefined); })}{customers.data?.customers.map(c => <Button key={c.id} secondary={customerId !== c.id} onPress={() => { setCustomerId(c.id); setCustomerName(c.name); }}>{c.name}</Button>)}{customers.isError && <Button secondary onPress={() => { void customers.refetch(); }}>Retry customer list</Button>}{!!cursor && <Button secondary onPress={() => setCursor(undefined)}>First customer page</Button>}{!!customers.data?.nextCursor && <Button secondary onPress={() => setCursor(customers.data!.nextCursor!)}>More customers</Button>}<Button loading={busy} disabled={['STATEMENT', 'SUBSCRIPTION_HISTORY'].includes(kind) && !customerId} onPress={() => { void generate(); }}>Download or share PDF</Button><Text style={{ color: t.muted }}>For printing, save or share to your device's PDF reader and use its Print action where supported.</Text></AuthScreen>;
}
