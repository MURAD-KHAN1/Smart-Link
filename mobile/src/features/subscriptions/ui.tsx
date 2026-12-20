import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Animated, Easing, Modal, ScrollView, Text, View, type TextStyle } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { LinearGradient } from 'expo-linear-gradient';
import { Button } from '../../components/ui';
import { brandGradient, useTheme } from '../../theme';
import type { InternetSubscription } from './validation';
const pkr = new Intl.NumberFormat('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const karachiTimestamp = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Karachi' });
export function money(paisa: number) {
  return 'PKR ' + pkr.format(paisa / 100);
}
export function timestamp(value: string) {
  return karachiTimestamp.format(new Date(value)) + ' PKT';
}

/** One animation clock for counters, rings and entrances; honors live accessibility changes. */
export function useProgress(key: string | number) {
  const value = useRef(new Animated.Value(0)).current;
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    let alive = true;
    let generation = 0;
    const listener = value.addListener(({ value: next }) => setProgress(next));
    const run = (reduced: boolean) => {
      generation++;
      value.stopAnimation();
      if (reduced) value.setValue(1);
      else { value.setValue(0); Animated.timing(value, { toValue: 1, duration: 700, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start(); }
    };
    AccessibilityInfo.isReduceMotionEnabled().then((reduced) => { if (alive && generation === 0) run(reduced); }).catch(() => { if (alive) run(true); });
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', run);
    return () => { alive = false; subscription.remove(); value.stopAnimation(); value.removeListener(listener); };
  }, [key, value]);
  return progress;
}
export function AnimatedAmount({ paisa, style }: { paisa: number; style?: TextStyle }) {
  const progress = useProgress(paisa);
  return <Text style={style} accessibilityLabel={money(paisa)}>{money(Math.round(paisa * progress))}</Text>;
}
export function MotionCard({ children }: { children: ReactNode }) {
  const progress = useProgress('entrance');
  return <Animated.View style={{ opacity: progress, transform: [{ translateY: (1 - progress) * 14 }] }}>{children}</Animated.View>;
}
export function Skeleton() {
  const t = useTheme();
  return <View accessibilityLabel="Loading information" accessibilityRole="progressbar" style={{ borderRadius: 18, padding: 20, backgroundColor: t.surface, gap: 14 }}>{[75, 100, 60].map((width) => <View key={width} style={{ height: 16, width: `${width}%`, borderRadius: 8, backgroundColor: t.inset }} />)}</View>;
}
export function ExpiryRing({ item }: { item: InternetSubscription }) {
  const t = useTheme();
  const progress = useProgress(`${item.expiresAt}:${item.remainingDays}`);
  const ratio = item.remainingFraction ?? Math.min(1, item.remainingDays / item.durationDays);
  const color = item.subscriptionStatus === 'EXPIRED' ? t.error : item.subscriptionStatus === 'EXPIRING_SOON' ? '#F5B942' : '#10B981';
  const size = 126, radius = 54, circumference = 2 * Math.PI * radius;
  return <View accessibilityLabel={`${item.remainingDays} days remaining, ${item.subscriptionStatus.replaceAll('_', ' ')}`} style={{ width: size, height: size, justifyContent: 'center', alignItems: 'center', alignSelf: 'center', marginVertical: 8 }}>
    <Svg width={size} height={size} style={{ position: 'absolute' }}>
      <Circle cx="63" cy="63" r={radius} fill="none" stroke={t.inset} strokeWidth="9" />
      <Circle cx="63" cy="63" r={radius} fill="none" stroke={color} strokeWidth="9" strokeLinecap="round" strokeDasharray={`${circumference * ratio * progress} ${circumference}`} rotation="-90" origin="63, 63" />
    </Svg>
    <Text style={{ color, fontSize: 29, fontWeight: '800' }}>{Math.round(item.remainingDays * progress)}</Text>
    <Text style={{ color: t.muted, fontSize: 12 }}>days remaining</Text>
  </View>;
}
export function SubscriptionDetails({ item }: { item: InternetSubscription | null }) {
  const t = useTheme();
  if (!item) return <Text style={{ color: t.muted }}>No package is assigned. Contact your ISP to arrange a subscription.</Text>;
  return <View style={{ gap: 9 }}>
    <Text style={{ color: t.text, fontSize: 21, fontWeight: '800' }}>{item.packageName}</Text>
    <Text style={{ color: item.subscriptionStatus === 'EXPIRED' ? t.error : t.accent, fontWeight: '700' }}>Subscription: {item.subscriptionStatus.replaceAll('_', ' ')}</Text>
    <Text style={{ color: t.text }}>{item.downloadMbps} Mbps download / {item.uploadMbps} Mbps upload</Text>
    <ExpiryRing item={item} />
    <AnimatedAmount paisa={item.monthlyPaisa - item.discountPaisa} style={{ color: t.text, fontWeight: '800', fontSize: 25 }} />
    <Text style={{ color: t.muted }}>Monthly fee {money(item.monthlyPaisa)} · Discount {money(item.discountPaisa)}</Text>
    <Text style={{ color: t.muted }}>Installation {money(item.installationPaisa ?? 0)} · Package validity {item.durationDays} days</Text>
    <Text style={{ color: t.muted }}>Activation: {timestamp(item.activationAt)}</Text>
    <Text style={{ color: t.muted }}>Expiry: {timestamp(item.expiresAt)}</Text>
  </View>;
}
export function ConfirmationModal({ visible, title, children, busy, onConfirm, onCancel }: { visible: boolean; title: string; children: ReactNode; busy: boolean; onConfirm(): void; onCancel(): void }) {
  const t = useTheme();
  return <Modal visible={visible} transparent animationType="none" onRequestClose={() => { if (!busy) onCancel(); }}>
    <View style={{ flex: 1, backgroundColor: '#020A20B8', padding: 22, justifyContent: 'center' }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, justifyContent: 'center' }}>
        <MotionCard><View accessibilityViewIsModal style={{ width: '100%', maxWidth: 560, alignSelf: 'center', backgroundColor: t.surface, borderRadius: 24, padding: 22, gap: 16 }}>
          <LinearGradient colors={brandGradient} style={{ padding: 18, borderRadius: 16 }}><Text accessibilityRole="header" style={{ color: '#fff', fontSize: 21, fontWeight: '800' }}>{title}</Text></LinearGradient>
          {children}
          <Button icon="checkmark-circle-outline" loading={busy} onPress={onConfirm}>Confirm change</Button>
          <Button icon="close-outline" secondary disabled={busy} onPress={onCancel}>Cancel</Button>
        </View></MotionCard>
      </ScrollView>
    </View>
  </Modal>;
}
