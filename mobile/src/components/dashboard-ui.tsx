import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform, ActivityIndicator, Animated, Easing, Pressable, StyleSheet, Text, View, useWindowDimensions, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { brandGradient, useReducedMotion, useTheme } from '../theme';

type Icon = React.ComponentProps<typeof Ionicons>['name'];
const MotionContext = createContext<{ reduced: boolean | null; timeline: Animated.Value } | null>(null);
const numberFormat = new Intl.NumberFormat('en-PK');
const formatCount = (value: number) => numberFormat.format(Math.round(value));
export const dashboardColors = { blue: '#09766E', green: '#128052', purple: '#35627A', amber: '#A05D08' };
const gradients = {
  light: { blue: brandGradient, purple: ['#0A2A3A', '#0D4D4D', '#116448'] },
  dark: { blue: ['#071928', '#103741', '#0A514A'], purple: ['#0A202C', '#123E42', '#124F40'] },
} as const;

export function DashboardMotion({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion();
  const [timeline] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (reduced === null) return;
    if (reduced) { timeline.setValue(1); return; }
    const animation = Animated.timing(timeline, { toValue: 1, duration: 970, easing: Easing.linear, useNativeDriver: Platform.OS !== 'web', isInteraction: false });
    animation.start();
    return () => animation.stop();
  }, [reduced, timeline]);
  const motion = useMemo(() => ({ reduced, timeline }), [reduced, timeline]);
  return <MotionContext.Provider value={motion}>{children}</MotionContext.Provider>;
}

export function DashboardEntry({ index, children }: { index: number; children: ReactNode }) {
  const motion = useContext(MotionContext);
  if (!motion || motion.reduced === true) return <Animated.View>{children}</Animated.View>;
  const start = Math.min(index * 0.062, 0.47);
  const range = [start, start + 0.48];
  const interpolate = (outputRange: number[]) => motion.timeline.interpolate({ inputRange: range, outputRange, extrapolate: 'clamp', easing: Easing.out(Easing.cubic) });
  return <Animated.View style={{ opacity: interpolate([0, 1]), transform: [{ translateY: interpolate([18, 0]) }, { scale: interpolate([0.985, 1]) }] }}>{children}</Animated.View>;
}

/** Animate the first value. Live data updates render directly. */
export function useDashboardValue(target: number, duration = 900, whole = false) {
  const motion = useContext(MotionContext);
  const reduced = motion?.reduced ?? null;
  const [animation] = useState(() => new Animated.Value(0));
  const [value, setValue] = useState(0);
  const initialTarget = useRef<number | null>(null);
  const finished = useRef(false);
  useEffect(() => {
    if (reduced === null) return;
    initialTarget.current ??= target;
    if (reduced || finished.current || target === 0 || target !== initialTarget.current) {
      finished.current = true;
      setValue(target);
      return;
    }
    const listener = animation.addListener(({ value: next }) => setValue(whole ? Math.round(next) : next));
    const timing = Animated.timing(animation, { toValue: target, duration, easing: Easing.out(Easing.cubic), useNativeDriver: false, isInteraction: false });
    timing.start(result => { if (result.finished) finished.current = true; });
    return () => { timing.stop(); animation.removeListener(listener); };
  }, [animation, duration, reduced, target, whole]);
  return !motion || reduced ? target : value;
}

export const DashboardNumber = memo(function DashboardNumber({ value, style, format = formatCount, whole = true }: { value: number; style?: StyleProp<TextStyle>; format?: (value: number) => string; whole?: boolean }) {
  const displayed = useDashboardValue(value, 900, whole);
  return <Text accessibilityLabel={format(value)} style={[{ fontVariant: ['tabular-nums'] }, style]}>{format(displayed)}</Text>;
});

export function DashboardCard({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const t = useTheme();
  return <View style={[styles.card, { backgroundColor: t.surface, borderColor: t.border, shadowOpacity: t.isDark ? 0.18 : 0.08 }, style]}>{children}</View>;
}

export function DashboardHeading({ icon, title, subtitle, color = dashboardColors.blue }: { icon: Icon; title: string; subtitle?: string; color?: string }) {
  const t = useTheme();
  return <View style={styles.heading}>
    <View style={[styles.icon, { backgroundColor: color + (t.isDark ? '32' : '17') }]}><Ionicons name={icon} size={20} color={t.isDark ? '#CADFFF' : color} /></View>
    <View style={styles.headingText}>
      <Text accessibilityRole="header" style={[styles.title, { color: t.text }]}>{title}</Text>
      {!!subtitle && <Text style={[styles.subtitle, { color: t.muted }]}>{subtitle}</Text>}
    </View>
  </View>;
}

export function DashboardGradient({ children, tone = 'blue', glint = false }: { children: ReactNode; tone?: 'blue' | 'purple'; glint?: boolean }) {
  const t = useTheme();
  const motion = useContext(MotionContext);
  const travel = motion?.timeline.interpolate({ inputRange: [0, 1], outputRange: [-150, 320] });
  const opacity = motion?.timeline.interpolate({ inputRange: [0, 0.32, 1], outputRange: [0, 0.6, 0] });
  return <LinearGradient colors={gradients[t.isDark ? 'dark' : 'light'][tone]} locations={[0, 0.55, 1]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.gradient}>
    <View pointerEvents="none" importantForAccessibility="no-hide-descendants" style={styles.orbit} />
    <View pointerEvents="none" importantForAccessibility="no-hide-descendants" style={[styles.orbit, styles.innerOrbit]} />
    {glint && motion?.reduced === false && <Animated.View pointerEvents="none" importantForAccessibility="no-hide-descendants" style={[styles.glint, { opacity, transform: [{ translateX: travel! }, { rotate: '24deg' }] }]} />}
    {children}
  </LinearGradient>;
}

export function DashboardAction({ children, icon, onPress, loading, disabled, secondary, style }: { children: string; icon?: Icon; onPress(): void; loading?: boolean; disabled?: boolean; secondary?: boolean; style?: StyleProp<ViewStyle> }) {
  const t = useTheme();
  const motion = useContext(MotionContext);
  const [scale] = useState(() => new Animated.Value(1));
  const unavailable = !!loading || !!disabled;
  useEffect(() => { if (unavailable || motion?.reduced !== false) { scale.stopAnimation(); scale.setValue(1); } }, [motion?.reduced, scale, unavailable]);
  const spring = (toValue: number) => {
    if (motion?.reduced !== false) return;
    Animated.spring(scale, { toValue, speed: 38, bounciness: 5, useNativeDriver: Platform.OS !== 'web', isInteraction: false }).start();
  };
  const color = secondary ? t.text : '#FFFFFF';
  return <Animated.View style={[style, { opacity: unavailable ? 0.62 : 1, transform: [{ scale }] }]}>
    <Pressable accessibilityRole="button" accessibilityState={{ busy: !!loading, disabled: unavailable }} disabled={unavailable} onPress={onPress} onPressIn={() => spring(0.97)} onPressOut={() => spring(1)}
      style={[styles.actionFrame, { borderColor: secondary ? t.border : '#FFFFFF30', backgroundColor: secondary ? t.inset : dashboardColors.blue }]}>
      {!secondary && <LinearGradient colors={['#12665E', '#095549']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />}
      <View style={styles.actionContent}>
        {loading ? <ActivityIndicator color={color} /> : icon && <Ionicons name={icon} color={secondary ? t.accent : color} size={19} />}
        <Text style={[styles.actionText, { color }]}>{children}</Text>
      </View>
    </Pressable>
  </Animated.View>;
}

export function DashboardSkeleton() {
  const t = useTheme();
  const motion = useContext(MotionContext);
  const { width } = useWindowDimensions();
  const [sweep] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (motion?.reduced !== false) return;
    const animation = Animated.loop(Animated.timing(sweep, { toValue: 1, duration: 1050, useNativeDriver: Platform.OS !== 'web', isInteraction: false }), { iterations: 2 });
    animation.start();
    return () => animation.stop();
  }, [motion?.reduced, sweep]);
  return <View accessibilityLabel="Loading information" accessibilityRole="progressbar" style={styles.skeleton}>
    {(['54%', '90%', '70%'] as const).map((line, index) => <View key={line} style={{ width: line, height: index === 0 ? 12 : 17, borderRadius: 9, backgroundColor: t.inset }} />)}
    {motion?.reduced === false && <Animated.View pointerEvents="none" style={[styles.skeletonSweep, { opacity: sweep.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0, 0.42, 0] }), transform: [{ translateX: sweep.interpolate({ inputRange: [0, 1], outputRange: [-140, width] }) }] }]}>
      <LinearGradient colors={['#FFFFFF00', t.isDark ? '#7D9CC1' : '#FFFFFF', '#FFFFFF00']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={StyleSheet.absoluteFill} />
    </Animated.View>}
  </View>;
}

export function DashboardBadge({ label, tone }: { label: string; tone: 'positive' | 'warning' | 'negative' | 'neutral' }) {
  const t = useTheme();
  const progress = useDashboardValue(1, 650);
  const color = tone === 'positive' ? t.success : tone === 'negative' ? t.error : tone === 'warning' ? (t.isDark ? '#FCD88A' : '#854605') : t.accent;
  const backgroundColor = tone === 'positive' ? t.successBg : tone === 'negative' ? t.errorBg : tone === 'warning' ? (t.isDark ? '#3D2B16' : '#FFF2D8') : t.inset;
  return <View style={[styles.badge, { backgroundColor, opacity: 0.68 + 0.32 * progress }]}><View style={[styles.dot, { backgroundColor: color }]} /><Text style={{ color, fontSize: 12, fontWeight: '800', flexShrink: 1 }}>{label}</Text></View>;
}

export const dashboardContent = { width: '100%', maxWidth: 760, alignSelf: 'center', paddingHorizontal: 18, paddingTop: 12, paddingBottom: 28, gap: 16 } as const;

const styles = StyleSheet.create({
  card: { borderRadius: 24, borderWidth: StyleSheet.hairlineWidth, padding: 18, gap: 14, shadowColor: '#0B1224', shadowOffset: { width: 0, height: 5 }, shadowRadius: 12, elevation: 2 },
  heading: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  headingText: { flex: 1, gap: 3 },
  icon: { width: 42, height: 42, borderRadius: 15, justifyContent: 'center', alignItems: 'center' },
  title: { fontSize: 19, fontWeight: '800', letterSpacing: -0.42 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  gradient: { borderRadius: 23, padding: 19, gap: 13, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: '#B7D6FF40' },
  orbit: { position: 'absolute', width: 200, height: 200, borderRadius: 100, borderWidth: 1, borderColor: '#9FCAFF38', top: -98, right: -51, backgroundColor: '#9FCAFF0A' },
  innerOrbit: { width: 150, height: 150, borderRadius: 75, top: -68, right: -27 },
  glint: { position: 'absolute', top: -60, bottom: -60, width: 75, backgroundColor: '#9FCAFF28' },
  actionFrame: { borderWidth: 1, borderRadius: 16, overflow: 'hidden' },
  actionContent: { minHeight: 51, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 13, paddingVertical: 11 },
  actionText: { fontSize: 14, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  skeleton: { gap: 12, paddingVertical: 10, overflow: 'hidden' },
  skeletonSweep: { position: 'absolute', width: 140, top: 0, bottom: 0 },
  badge: { flexDirection: 'row', alignSelf: 'flex-start', alignItems: 'center', gap: 6, borderRadius: 30, paddingVertical: 6, paddingHorizontal: 10, maxWidth: '100%' },
  dot: { width: 6, height: 6, borderRadius: 3 },
});
