import { useCallback, useState } from 'react';
import { StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useFocusEffect, useIsFocused, useRouter } from 'expo-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../auth/provider';
import { useTheme } from '../../theme';
import { Notice } from '../../components/ui';
import { DashboardAction, DashboardBadge, DashboardCard, DashboardGradient, DashboardHeading, DashboardNumber, DashboardSkeleton, dashboardColors, useDashboardValue } from '../../components/dashboard-ui';
import { money, timestamp } from '../subscriptions/ui';
import { activationDate, karachiDate, type InternetSubscription } from '../subscriptions/validation';
import { canRequestRenewal, paymentStatusLabel, type Invoice, type Proof, type Report } from './types';

import { FinanceChart } from './charts';

const moneyValue = (value: number) => money(Math.round(value));

export function FinanceSummary({ owner, subscription }: { owner: boolean; subscription?: InternetSubscription | null }) {
  const auth = useAuth(); const t = useTheme(); const router = useRouter();
  const refreshInterval = useIsFocused() ? 60000 : false;
  const { width, fontScale } = useWindowDimensions();
  const stackFeatured = Math.min(width, 760) / fontScale < 430;
  const cache = useQueryClient();
  const [requesting, setRequesting] = useState(false);
  const [renewalError, setRenewalError] = useState('');
  const key = [auth.user?.organizationId, auth.user?.id];
  const query = useQuery({ queryKey: ['finance-summary', ...key], queryFn: () => auth.session.authenticated<Report>('/auth/finance/reports', { body: { start: activationDate(karachiDate(new Date(Date.now() - 30 * 86400000))), end: new Date().toISOString() } }), retry: false, refetchInterval: refreshInterval });
  const current = useQuery({ queryKey: ['finance-current-invoice', ...key], queryFn: () => auth.session.authenticated<{ invoices: Invoice[] }>('/auth/finance/invoices/list', { body: { status: 'OUTSTANDING', sort: 'due' } }), enabled: !owner, retry: false, refetchInterval: refreshInterval });
  const proofs = useQuery({ queryKey: ['finance-latest-proof', ...key], queryFn: () => auth.session.authenticated<{ proofs: Proof[] }>('/auth/finance/proofs/list', { body: {} }), enabled: !owner, refetchInterval: refreshInterval });
  const refresh = query.refetch; const refreshCurrent = current.refetch; const refreshProofs = proofs.refetch;
  useFocusEffect(useCallback(() => { void refresh(); if (!owner) { void refreshCurrent(); void refreshProofs(); } }, [refresh, refreshCurrent, refreshProofs, owner]));
  const due = current.data?.invoices[0];
  const latestProof = proofs.data?.proofs[0];
  const canRenew = canRequestRenewal(subscription?.subscriptionStatus, due);
  const expiryDays = subscription?.expiryCalendarDays ?? subscription?.remainingDays;
  const showReminder = subscription && subscription.subscriptionStatus !== 'SCHEDULED' && expiryDays !== undefined && expiryDays <= 3;
  const payBill = (invoiceId: string) => router.push({ pathname: '/customer/finance', params: { invoiceId, tab: 'Invoices' } });
  const renew = async () => {
    if (!subscription || requesting) return;
    setRequesting(true); setRenewalError('');
    try {
      const invoice = await auth.session.authenticated<{ id: string; outstandingPaisa: number }>('/auth/finance/invoices/renewal', { body: { expectedExpiresAt: subscription.expiresAt } });
      void refreshCurrent(); void refresh(); void cache.invalidateQueries({ queryKey: ['my-subscription', ...key] });
      void cache.invalidateQueries({ queryKey: ['finance-notifications', ...key] });
      if (invoice.outstandingPaisa > 0) payBill(invoice.id);
      else setRenewalError('This renewal bill is already settled. Refresh your subscription.');
    } catch (error) { setRenewalError(error instanceof Error ? error.message : 'Unable to request a renewal bill. Try again.'); }
    finally { setRequesting(false); }
  };
  const data = query.data;
  return <DashboardCard>
    <DashboardHeading icon={owner ? 'wallet-outline' : 'receipt-outline'} title={owner ? 'Finance overview' : 'Your invoices & payments'} color={dashboardColors.purple} />
    {query.isPending && <DashboardSkeleton />}
    {query.isError && <><Notice>Financial information could not be loaded.</Notice><DashboardAction secondary onPress={() => { void refresh(); }}>Retry financial overview</DashboardAction></>}
    {data && <DashboardGradient glint>
      <View style={stackFeatured ? styles.stackedMetrics : styles.metrics}>
        {owner ? <>
          <MoneyTile label="Collected today" value={data.todayPaisa} highlight glass stacked={stackFeatured} />
          <MoneyTile label="Collected this month" value={data.monthPaisa} glass stacked={stackFeatured} />
        </> : <>
          <MoneyTile label="Outstanding balance" value={data.outstandingPaisa} highlight glass stacked={stackFeatured} />
          <MoneyTile label="Customer credit" value={data.creditPaisa} glass stacked={stackFeatured} />
        </>}
      </View>
    </DashboardGradient>}
    {owner && data && <>
      <View style={styles.metrics}>
        <MoneyTile label="Outstanding invoices" value={data.outstandingPaisa} />
        <MoneyTile label="Overdue balances" value={data.overduePaisa} />
        <MoneyTile label="Verified collections (30 days)" value={data.collectedPaisa} />
        <MoneyTile label="Invoiced (30 days)" value={data.invoicedPaisa} />
      </View>
      <View style={styles.countRow}>
        <CountTile label="Paid invoices" value={data.paidInvoices} tone="positive" />
        <CountTile label="Unpaid" value={data.unpaidInvoices} />
        <CountTile label="Partial" value={data.partialInvoices} tone="warning" />
      </View>
      <View style={styles.countRow}>
        <CountTile label="Pending" value={data.pendingRequests} tone="warning" />
        <CountTile label="Approved" value={data.approvedRequests} tone="positive" />
        <CountTile label="Rejected" value={data.rejectedRequests} tone="negative" />
      </View>
      <DashboardAction secondary icon="checkmark-done-outline" onPress={() => router.push({ pathname: '/owner/finance', params: { tab: 'Requests' } })}>Payment Requests</DashboardAction>
      <FinanceChart compact title="Daily net collections" values={data.daily} kind="line" />
      <FinanceChart compact title="Monthly net collections" values={data.monthly} />
    </>}
    {!owner && showReminder && <ExpiryReminder key={subscription.expiresAt} subscription={subscription} days={expiryDays} />}
    {due && <View style={[styles.invoice, { backgroundColor: t.inset, borderColor: t.border }]}>
      <View style={styles.invoiceHeader}>
        <Text style={[styles.invoiceNumber, { color: t.text }]}>{due.number}</Text>
        <DashboardBadge label={paymentStatusLabel(due.status)} tone={due.overdue ? 'negative' : 'warning'} />
      </View>
      <Text style={{ color: t.muted, lineHeight: 20 }}>Paid {money(due.paidPaisa)} · {money(due.outstandingPaisa)} due {timestamp(due.dueAt)}</Text>
      <DashboardAction icon="card-outline" onPress={() => payBill(due.id)}>{(due.paidPaisa > 0 ? 'Pay Remaining Balance' : 'Pay Bill') + ' · ' + money(due.outstandingPaisa)}</DashboardAction>
    </View>}
    {!owner && current.isSuccess && subscription && canRenew && <>
      <Text style={{ color: t.muted, lineHeight: 20 }}>Request a bill for the next {subscription.durationDays} days of service.</Text>
      <DashboardAction icon="refresh-outline" loading={requesting} onPress={() => { void renew(); }}>Request Renewal Bill</DashboardAction>
      <Notice>{renewalError}</Notice>
    </>}
    {!owner && current.isSuccess && !due && !canRenew && <Text style={{ color: t.muted }}>No outstanding bills.</Text>}
    {latestProof && <View style={[styles.invoice, { backgroundColor: t.inset, borderColor: t.border }]}>
      <View style={styles.invoiceHeader}>
        <Text style={[styles.invoiceNumber, { color: t.text }]}>Latest payment request</Text>
        <DashboardBadge label={paymentStatusLabel(latestProof.status)} tone={latestProof.status === 'APPROVED' ? 'positive' : latestProof.status === 'REJECTED' ? 'negative' : 'warning'} />
      </View>
      <Text style={{ color: t.muted }}>{latestProof.invoiceNumber}</Text>
    </View>}
    {latestProof?.status === 'REJECTED' && <><Notice>{latestProof.reviewReason}</Notice><DashboardAction secondary onPress={() => payBill(latestProof.invoiceId)}>Resubmit Payment Proof</DashboardAction></>}
    {!owner && current.isError && <DashboardAction secondary onPress={() => { void refreshCurrent(); }}>Retry current invoice</DashboardAction>}
    <View style={styles.actions}>
      <DashboardAction secondary icon="receipt-outline" style={styles.action} onPress={() => router.push({ pathname: owner ? '/owner/finance' : '/customer/finance', params: { tab: 'Invoices' } })}>{owner ? 'Open billing' : 'My Bill'}</DashboardAction>
      {!owner && <DashboardAction secondary icon="time-outline" style={styles.action} onPress={() => router.push({ pathname: '/customer/finance', params: { tab: 'Payments' } })}>Payment History</DashboardAction>}
    </View>
  </DashboardCard>;
}

function ExpiryReminder({ subscription, days }: { subscription: InternetSubscription; days: number }) {
  const t = useTheme();
  const progress = useDashboardValue(1, 650);
  const expired = subscription.subscriptionStatus === 'EXPIRED';
  const today = subscription.expiryCalendarDays === 0;
  const title = expired
    ? (today ? 'Subscription expired today' : 'Subscription expired')
    : today ? 'Subscription expires today' : days === 1 ? 'Subscription expires tomorrow' : 'Subscription expiry approaching';
  const color = expired ? t.error : t.isDark ? '#FCD88A' : '#854605';
  const backgroundColor = expired ? t.errorBg : t.isDark ? '#3D2B16' : '#FFF2D8';
  return <View style={[styles.reminder, { backgroundColor, opacity: 0.72 + 0.28 * progress }]}>
    <Ionicons name="hourglass-outline" color={color} size={21} />
    <View style={styles.reminderCopy}>
      <Text accessibilityLiveRegion="polite" style={[styles.invoiceNumber, { color }]}>{title}</Text>
      <Text style={[styles.label, { color }]}>{timestamp(subscription.expiresAt)}</Text>
      {!expired && days > 0 && <DashboardNumber value={days} format={daysRemaining} style={[styles.label, { color }]} />}
    </View>
  </View>;
}

const daysRemaining = (days: number) => days + (days === 1 ? ' day remaining' : ' days remaining');

function MoneyTile({ label, value, highlight, glass, stacked }: { label: string; value: number; highlight?: boolean; glass?: boolean; stacked?: boolean }) {
  const t = useTheme();
  return <View style={[styles.moneyTile, stacked && styles.stackedTile, { backgroundColor: glass ? '#DAE8FF16' : t.inset }]}>
    <Text style={[styles.label, { color: glass ? '#D6E6FF' : t.muted }]}>{label}</Text>
    <DashboardNumber value={value} format={moneyValue} style={[styles.amount, { color: glass ? '#FFFFFF' : t.text, fontSize: highlight ? 24 : 18 }]} />
  </View>;
}

function CountTile({ label, value, tone }: { label: string; value: number; tone?: 'positive' | 'warning' | 'negative' }) {
  const t = useTheme();
  const color = tone === 'positive' ? t.success : tone === 'negative' ? t.error : tone === 'warning' ? (t.isDark ? '#FCD88A' : '#854605') : t.text;
  return <View style={[styles.countTile, { borderColor: t.border }]}>
    <DashboardNumber value={value} style={[styles.count, { color }]} />
    <Text style={[styles.label, { color: t.muted }]}>{label}</Text>
  </View>;
}

const styles = StyleSheet.create({
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 9 },
  stackedMetrics: { gap: 9 },
  stackedTile: { flexBasis: 'auto', flexGrow: 0 },
  moneyTile: { flexBasis: '46%', flexGrow: 1, borderRadius: 15, padding: 11, gap: 6 },
  amount: { fontSize: 18, fontWeight: '800', letterSpacing: -0.45 },
  label: { fontSize: 12, fontWeight: '600', lineHeight: 17 },
  countRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  countTile: { flexBasis: 75, flexGrow: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 13, padding: 9, gap: 4 },
  count: { fontSize: 19, fontWeight: '800' },
  invoice: { gap: 9, padding: 13, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
  invoiceHeader: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  invoiceNumber: { flexShrink: 1, fontSize: 14, fontWeight: '800' },
  reminder: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, padding: 13, borderRadius: 16 },
  reminderCopy: { flex: 1, gap: 4 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 9 },
  action: { flexGrow: 1, flexBasis: 125 },
});
