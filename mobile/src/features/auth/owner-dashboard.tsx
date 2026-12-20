import { useCallback, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Circle } from 'react-native-svg';
import { useAuth } from './provider';
import type { MfaChallenge } from './types';
import { useTheme } from '../../theme';
import { ErrorText } from '../../components/ui';
import { DashboardAction, DashboardCard, DashboardEntry, DashboardGradient, DashboardHeading, DashboardMotion, DashboardNumber, DashboardSkeleton, dashboardColors, dashboardContent, useDashboardValue } from '../../components/dashboard-ui';
import { FinanceSummary } from '../finance/summary';
import { BusinessHeader } from './business-header';
import { timestamp } from '../subscriptions/ui';

type Icon = React.ComponentProps<typeof Ionicons>['name'];
type SubscriptionStats = {
  active: number; expiring: number; expired: number; unassigned: number; packages: number;
  upcoming?: { customerId: string; name: string; expiresAt: string }[];
  hasMoreUpcoming?: boolean;
};
const { blue, green, purple, amber } = dashboardColors;

function StatCard({ label, value, color, icon }: { label: string; value: number; color: string; icon: Icon }) {
  const t = useTheme();
  return <View style={[styles.stat, { backgroundColor: t.inset, borderColor: t.border }]}>
    <View style={[styles.statIcon, { backgroundColor: color + '20' }]}><Ionicons name={icon} size={19} color={t.isDark ? '#CADFFF' : color} /></View>
    <Text style={[styles.caption, { color: t.muted }]}>{label}</Text>
    <DashboardNumber value={value} style={[styles.statValue, { color: t.text }]} />
  </View>;
}

function AccountRing({ total, counts }: { total: number; counts: { label: string; value: number; color: string }[] }) {
  const t = useTheme();
  const progress = useDashboardValue(1, 1100);
  const size = 135, radius = 56, circumference = 2 * Math.PI * radius;
  let offset = 0;
  return <View style={styles.ringRow}>
    <View style={styles.ring}>
      <Svg width={size} height={size} style={StyleSheet.absoluteFill} aria-hidden>
        <Circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={t.inset} strokeWidth={10} />
        {counts.map(({ label, value, color }) => {
          const segment = total ? circumference * value / total * progress : 0;
          const start = offset;
          offset += segment;
          if (segment < 0.05) return null;
          const length = Math.max(segment - Math.min(segment * 0.2, 3), 0.01);
          return <Circle key={label} cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={color} strokeWidth={10}
            strokeDasharray={[length, circumference]} strokeDashoffset={-start} transform="rotate(-90 67.5 67.5)" />;
        })}
      </Svg>
      <DashboardNumber value={total} style={[styles.ringValue, { color: t.text }]} />
      <Text style={[styles.caption, { color: t.muted }]}>Customers</Text>
    </View>
    <View style={styles.legend}>
      {counts.map(({ label, value, color }) => <View key={label} style={styles.legendRow}>
        <View style={[styles.dot, { backgroundColor: color }]} />
        <Text style={[styles.caption, styles.legendLabel, { color: t.muted }]}>{label}</Text>
        <DashboardNumber value={value} style={{ color: t.text, fontWeight: '800' }} />
      </View>)}
    </View>
  </View>;
}

export function OwnerDashboard() {
  const auth = useAuth(); const router = useRouter(); const t = useTheme();
  const cache = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try {
      await cache.refetchQueries({ type: 'active', predicate: query => ['customer-stats', 'subscription-stats', 'finance-summary', 'business'].includes(String(query.queryKey[0])) });
    } finally {
      setRefreshing(false);
    }
  };
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const [upcomingPage, setUpcomingPage] = useState(1);
  const organizationId = auth.user?.organizationId;
  const statsQuery = useQuery({ queryKey: ['customer-stats', auth.user?.organizationId], queryFn: () => auth.session.authenticated<{ total: number; ACTIVE: number; INVITED: number; BLOCKED: number; DISABLED: number }>('/auth/customers/stats', { body: {} }), enabled: auth.status === 'authenticated', retry: false });
  const subscriptionsQuery = useQuery({
    queryKey: ['subscription-stats', organizationId, upcomingPage],
    queryFn: () => auth.session.authenticated<SubscriptionStats>('/auth/subscriptions/stats', { body: upcomingPage === 1 ? {} : { upcomingPage } }),
    placeholderData: (previous, query) => query?.queryKey[1] === organizationId ? previous : undefined,
    enabled: auth.status === 'authenticated', retry: false,
  });
  const refetchSubscriptions = subscriptionsQuery.refetch; useFocusEffect(useCallback(() => { void refetchSubscriptions(); const timer = setInterval(() => { void refetchSubscriptions(); }, 60000); return () => clearInterval(timer); }, [refetchSubscriptions]));
  const refetchStats = statsQuery.refetch; useFocusEffect(useCallback(() => { void refetchStats(); }, [refetchStats]));
  const verifyMfa = async () => { setBusy(true); setError(''); try { const challenge = await auth.session.authenticated<MfaChallenge>('/auth/mfa/challenge', { body: {} }); auth.setChallenge(challenge); router.push('/mfa'); } catch (e) { setError(ErrorText(e)); } finally { setBusy(false); } };
  if (!auth.user) return null;
  const stats = statsQuery.data;
  const subscriptions = subscriptionsQuery.data;
  return <SafeAreaView style={{ flex: 1, backgroundColor: t.background }} edges={['top', 'left', 'right']}>
    <DashboardMotion>
      <ScrollView showsVerticalScrollIndicator={false} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { void refresh(); }} tintColor={t.accent} colors={[t.accent]} />} contentContainerStyle={dashboardContent}>
        <DashboardEntry index={0}>
          <DashboardGradient glint>
            <View style={styles.hero}>
              <View style={styles.heroCopy}>
                <Text style={styles.organization}>{auth.user.organization.name}</Text>
                <Text accessibilityRole="header" style={styles.welcome}>Hello, {auth.user.name.split(' ')[0]}</Text>
                <Text style={styles.heroSubtitle}>Owner dashboard</Text>
              </View>
              <View style={styles.heroIcon}><Ionicons name="speedometer-outline" size={28} color="#DDEBFF" /></View>
            </View>
          </DashboardGradient>
        </DashboardEntry>
        <DashboardEntry index={1}>
          <DashboardCard>
            <DashboardHeading icon="people-outline" title="Customer accounts" subtitle="Current account status" />
            {stats ? <>
              <View style={styles.grid}>
                <StatCard label="Total customers" value={stats.total} color={blue} icon="people-outline" />
                <StatCard label="Active accounts" value={stats.ACTIVE} color={green} icon="checkmark-circle-outline" />
              </View>
              <AccountRing total={stats.total} counts={[
                { label: 'Active', value: stats.ACTIVE, color: green },
                { label: 'Invited', value: stats.INVITED, color: purple },
                { label: 'Blocked', value: stats.BLOCKED, color: amber },
                { label: 'Disabled', value: stats.DISABLED, color: blue },
              ]} />
            </> : statsQuery.isError ? <Text style={{ color: t.error }}>Customer counts are unavailable. Return to this screen to retry.</Text> : <DashboardSkeleton />}
          </DashboardCard>
        </DashboardEntry>
        <DashboardEntry index={2}>
          <DashboardCard>
            <DashboardHeading icon="radio-outline" title="Subscriptions" subtitle="Internet service status" color={purple} />
            {subscriptions ? <><View style={styles.grid}>
              <StatCard label="Active subscriptions" value={subscriptions.active} color={green} icon="checkmark-circle-outline" />
              <StatCard label="Expiring within 3 days" value={subscriptions.expiring} color={amber} icon="time-outline" />
              <StatCard label="Expired subscriptions" value={subscriptions.expired} color={t.error} icon="alert-circle-outline" />
              <StatCard label="Unassigned customers" value={subscriptions.unassigned} color={blue} icon="person-outline" />
              <StatCard label="Available packages" value={subscriptions.packages} color={purple} icon="layers-outline" />
            </View>
              {(!!subscriptions.upcoming?.length || upcomingPage > 1) && <View style={styles.upcoming}>
                <Text accessibilityRole="header" style={[styles.upcomingTitle, { color: t.text }]}>Upcoming expiries</Text>
                {subscriptions.upcoming?.map(item => <View key={item.customerId} style={[styles.upcomingRow, { borderTopColor: t.border }]}>
                  <DashboardAction secondary icon="calendar-outline" onPress={() => router.push({ pathname: '/owner/subscription', params: { id: item.customerId } })}>{item.name}</DashboardAction>
                  <Text style={[styles.caption, { color: t.muted }]}>{timestamp(item.expiresAt)}</Text>
                </View>)}
                {upcomingPage > 1 && <DashboardAction secondary disabled={subscriptionsQuery.isPlaceholderData} icon="chevron-back-outline" onPress={() => setUpcomingPage(page => page - 1)}>Earlier expiries</DashboardAction>}
                {subscriptions.hasMoreUpcoming && <DashboardAction secondary disabled={subscriptionsQuery.isPlaceholderData} icon="chevron-forward-outline" onPress={() => setUpcomingPage(page => page + 1)}>Later expiries</DashboardAction>}
              </View>}
              <DashboardAction secondary icon="radio-outline" onPress={() => router.push('/owner/subscription')}>Manage subscriptions</DashboardAction>
            </> : subscriptionsQuery.isError ? <>
              <Text style={{ color: t.error }}>Subscription information unavailable.</Text>
              <DashboardAction secondary onPress={() => { if (upcomingPage > 1) setUpcomingPage(1); else void refetchSubscriptions(); }}>Reload subscriptions</DashboardAction>
            </> : <DashboardSkeleton />}
          </DashboardCard>
        </DashboardEntry>
        <DashboardEntry index={3}><FinanceSummary owner /></DashboardEntry>
        <DashboardEntry index={4}><BusinessHeader /></DashboardEntry>
        {!__DEV__ && <DashboardEntry index={5}><DashboardCard>
          <DashboardHeading title="Security" subtitle="Verify MFA before protected actions." icon="shield-checkmark-outline" />
          <DashboardAction secondary icon="shield-checkmark-outline" loading={busy} onPress={() => { void verifyMfa(); }}>Verify MFA</DashboardAction>
          {!!error && <Text style={{ color: t.error }}>{error}</Text>}
        </DashboardCard></DashboardEntry>}
      </ScrollView>
    </DashboardMotion>
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  hero: { minHeight: 124, flexDirection: 'row', gap: 14, alignItems: 'center' },
  heroCopy: { flex: 1, gap: 6 },
  organization: { color: '#B9D1FB', fontWeight: '700', fontSize: 12, lineHeight: 17 },
  welcome: { color: '#FFFFFF', fontWeight: '800', letterSpacing: -0.9, fontSize: 30 },
  heroSubtitle: { color: '#C8DBFF', fontSize: 13, lineHeight: 18 },
  heroIcon: { width: 57, height: 57, borderRadius: 19, backgroundColor: '#C2DFFF22', borderWidth: 1, borderColor: '#CFDFFF42', alignItems: 'center', justifyContent: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  stat: { flexBasis: '46%', flexGrow: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 17, padding: 13, gap: 7 },
  statIcon: { height: 34, width: 34, borderRadius: 11, justifyContent: 'center', alignItems: 'center' },
  statValue: { fontSize: 24, fontWeight: '800', letterSpacing: -0.65 },
  caption: { fontSize: 12, fontWeight: '600', lineHeight: 17 },
  ringRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 16, paddingVertical: 4 },
  ring: { width: 135, height: 135, justifyContent: 'center', alignItems: 'center' },
  ringValue: { fontSize: 25, fontWeight: '800', letterSpacing: -0.6 },
  legend: { flexGrow: 1, flexBasis: 115, gap: 10 },
  legendRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  legendLabel: { flex: 1 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  upcoming: { gap: 9 },
  upcomingTitle: { fontSize: 15, fontWeight: '800' },
  upcomingRow: { gap: 5, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8 },
});
