import { useCallback, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Circle } from 'react-native-svg';
import { useFocusEffect, useIsFocused } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Notice } from '../../components/ui';
import { DashboardAction, DashboardBadge, DashboardCard, DashboardGradient, DashboardHeading, DashboardNumber, DashboardSkeleton, useDashboardValue } from '../../components/dashboard-ui';
import { useTheme } from '../../theme';
import { useAuth } from '../auth/provider';
import { money, timestamp } from './ui';
import { readSubscription, type InternetSubscription } from './validation';

const moneyValue = (value: number) => money(Math.round(value));

export function useCustomerSubscription() {
  const auth = useAuth();
  const focused = useIsFocused();
  const query = useQuery({
    queryKey: ['my-subscription', auth.user?.organizationId, auth.user?.id],
    queryFn: async () => readSubscription(await auth.session.authenticated('/auth/me/subscription'), auth.user!.id),
    enabled: auth.status === 'authenticated' && auth.user?.role === 'CUSTOMER',
    retry: false, refetchInterval: focused ? 60_000 : false,
  });
  const refetch = query.refetch;
  useFocusEffect(useCallback(() => { void refetch(); }, [refetch]));
  return query;
}

export function CustomerSubscription({ query }: { query: ReturnType<typeof useCustomerSubscription> }) {
  const t = useTheme();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try { await query.refetch(); }
    finally { setRefreshing(false); }
  };
  const item = query.data;
  return <DashboardCard>
    <DashboardHeading icon="wifi-outline" title="Your internet subscription" />
    {query.isPending && <DashboardSkeleton />}
    {query.isError && <Notice>{query.error.message}</Notice>}
    {item === null && <Text style={{ color: t.muted, lineHeight: 21 }}>No package is assigned. Contact your ISP to arrange a subscription.</Text>}
    {item && <>
      <DashboardGradient tone="purple">
        <View style={styles.packageHeading}>
          <Text style={styles.packageName}>{item.packageName}</Text>
          <DashboardBadge label={formatStatus(item.subscriptionStatus)} tone={item.subscriptionStatus === 'EXPIRED' ? 'negative' : item.subscriptionStatus === 'EXPIRING_SOON' ? 'warning' : item.subscriptionStatus === 'ACTIVE' ? 'positive' : 'neutral'} />
        </View>
        <View style={styles.speedRow}>
          <Speed label="Download" value={item.downloadMbps} />
          <Speed label="Upload" value={item.uploadMbps} />
        </View>
        <View style={styles.packageMetrics}>
          <RemainingDays item={item} />
          <View style={styles.fee}>
            <Text style={styles.caption}>Monthly fee</Text>
            <DashboardNumber value={item.monthlyPaisa - item.discountPaisa} format={moneyValue} style={styles.feeAmount} />
            {item.discountPaisa > 0 && <Text style={styles.caption}>{money(item.monthlyPaisa)} · {money(item.discountPaisa)} discount</Text>}
            <Text style={styles.caption}>{item.durationDays}-day validity</Text>
          </View>
        </View>
      </DashboardGradient>
      <View style={[styles.dates, { backgroundColor: t.inset, borderColor: t.border }]}>
        {[{ title: 'Activation', date: item.activationAt }, { title: 'Expiry', date: item.expiresAt }].map(({ title, date }) => <View key={title} style={styles.date}>
          <Ionicons name={title === 'Activation' ? 'calendar-outline' : 'hourglass-outline'} color={title === 'Expiry' && item.subscriptionStatus === 'EXPIRED' ? t.error : t.accent} size={17} />
          <View style={{ flex: 1 }}><Text style={{ color: t.muted, fontSize: 12 }}>{title}</Text><Text style={{ color: t.text, fontWeight: '700', lineHeight: 20 }}>{timestamp(date)}</Text></View>
        </View>)}
      </View>
      <Text style={{ color: t.muted, fontSize: 12 }}>Installation {money(item.installationPaisa ?? 0)}</Text>
    </>}
    <DashboardAction secondary icon="refresh-outline" loading={query.isPending || refreshing} onPress={() => { void refresh(); }}>Refresh subscription</DashboardAction>
  </DashboardCard>;
}

function formatStatus(status: InternetSubscription['subscriptionStatus']) {
  const label = status.toLowerCase().replaceAll('_', ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function Speed({ label, value }: { label: string; value: number }) {
  const formatSpeed = (next: number) => (next === value ? value : Math.round(next * 100) / 100) + ' Mbps';
  return <View style={styles.speed}>
    <Text style={styles.caption}>{label}</Text>
    <DashboardNumber value={value} format={formatSpeed} whole={false} style={styles.speedValue} />
  </View>;
}

function RemainingDays({ item }: { item: InternetSubscription }) {
  const progress = useDashboardValue(1, 1120);
  const fraction = progress * (item.remainingFraction ?? Math.min(1, item.remainingDays / item.durationDays));
  const color = item.subscriptionStatus === 'EXPIRED' ? '#FFADB7' : item.subscriptionStatus === 'EXPIRING_SOON' ? '#FCD181' : item.subscriptionStatus === 'SCHEDULED' ? '#9BC3FF' : '#60E6B1';
  const size = 130, radius = 53, circumference = 2 * Math.PI * radius;
  return <View accessible accessibilityLabel={item.remainingDays + ' days remaining'} style={styles.ring}>
    <Svg width={size} height={size} style={StyleSheet.absoluteFill} aria-hidden>
      <Circle cx={65} cy={65} r={radius} fill="#FFFFFF0B" stroke="#E2E7FF29" strokeWidth={9} />
      {fraction > 0.001 && <Circle cx={65} cy={65} r={radius} fill="none" stroke={color} strokeWidth={9} strokeLinecap="round"
        strokeDasharray={[circumference * fraction, circumference]} transform="rotate(-90 65 65)" />}
    </Svg>
    <DashboardNumber value={item.remainingDays} style={[styles.days, { color }]} />
    <Text style={styles.caption}>Days remaining</Text>
  </View>;
}

const styles = StyleSheet.create({
  packageHeading: { alignItems: 'flex-start', gap: 9 },
  packageName: { color: '#FFFFFF', fontSize: 27, fontWeight: '800', letterSpacing: -0.75 },
  speedRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  speed: { flexGrow: 1, flexBasis: '45%', backgroundColor: '#DCE4FF1A', padding: 11, borderRadius: 13, gap: 4 },
  speedValue: { color: '#FFFFFF', fontSize: 16, fontWeight: '800' },
  caption: { color: '#D3DEFF', fontSize: 12, lineHeight: 17 },
  packageMetrics: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 8 },
  ring: { width: 130, height: 130, justifyContent: 'center', alignItems: 'center' },
  days: { fontSize: 32, fontWeight: '800', letterSpacing: -0.8 },
  fee: { flexGrow: 1, flexBasis: 110, gap: 5 },
  feeAmount: { color: '#FFFFFF', fontWeight: '800', fontSize: 22, letterSpacing: -0.45 },
  dates: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 15, padding: 12, gap: 12 },
  date: { flexDirection: 'row', alignItems: 'flex-start', gap: 9 },
});
