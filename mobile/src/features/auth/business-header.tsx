import { useCallback } from 'react';
import { useFocusEffect } from 'expo-router';
import { Image, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from './provider';
import { useTheme } from '../../theme';
import { DashboardCard, DashboardGradient } from '../../components/dashboard-ui';
export function BusinessHeader({ welcome }: { welcome?: string }) {
  const { session, user } = useAuth(); const t = useTheme();
  const query = useQuery({ queryKey: ['business', user?.organizationId], queryFn: () => session.authenticated<{ details: { name: string; description: string; contactNumber: string }; logo: string | null; cover: string | null }>('/business'), staleTime: 60000 });
  const p = query.data;
  const refetch = query.refetch;
  useFocusEffect(useCallback(() => { void refetch(); }, [refetch]));
  const businessName = p?.details.name ?? user?.organization.name;
  const mark = p?.logo
    ? <Image accessibilityLabel="Business logo" source={{ uri: 'data:image/jpeg;base64,' + p.logo }} style={styles.logo} />
    : <Ionicons name="business-outline" size={25} color={welcome ? '#DCEBFF' : t.accent} />;
  const cover = p?.cover && <Image accessibilityLabel="Business cover" source={{ uri: 'data:image/jpeg;base64,' + p.cover }} style={styles.cover} />;
  if (welcome) return <View style={styles.shell}>
    {cover}
    <DashboardGradient glint>
      <View style={styles.header}>
        <View style={[styles.mark, styles.glass]}>{mark}</View>
        <Text style={styles.business}>{businessName}</Text>
      </View>
      <Text accessibilityRole="header" style={styles.welcome}>Hello, {welcome}.</Text>
      {!!p?.details.description && <Text style={styles.heroCopy}>{p.details.description}</Text>}
      {!!p?.details.contactNumber && <Text selectable style={styles.business}>{p.details.contactNumber}</Text>}
    </DashboardGradient>
  </View>;
  return <DashboardCard>
    {cover}
    <View style={styles.header}>
      <View style={[styles.mark, { backgroundColor: t.inset, borderColor: t.border }]}>{mark}</View>
      <View style={styles.copy}>
        <Text style={[styles.name, { color: t.text }]}>{businessName}</Text>
        {!!p?.details.description && <Text style={{ color: t.muted, lineHeight: 19 }}>{p.details.description}</Text>}
        {!!p?.details.contactNumber && <Text selectable style={{ color: t.accent }}>{p.details.contactNumber}</Text>}
      </View>
    </View>
  </DashboardCard>;
}

const styles = StyleSheet.create({
  shell: { gap: 6 },
  cover: { width: '100%', height: 120, borderRadius: 18 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  mark: { width: 49, height: 49, justifyContent: 'center', alignItems: 'center', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden', borderRadius: 16 },
  logo: { width: '100%', height: '100%' },
  glass: { backgroundColor: '#D3E5FF22', borderColor: '#DAEAFF46' },
  copy: { flex: 1, gap: 5 },
  name: { fontSize: 18, fontWeight: '800' },
  business: { flexShrink: 1, color: '#D1E4FF', fontSize: 13, fontWeight: '700' },
  welcome: { color: '#FFFFFF', fontWeight: '800', fontSize: 31, letterSpacing: -0.9 },
  heroCopy: { color: '#CAE0FF', lineHeight: 19, fontSize: 13 },
});
