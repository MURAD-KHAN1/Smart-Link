import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { ActivityIndicator, Animated, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions, type TextInputProps } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Link, type Href } from 'expo-router';
import { Controller, type Control, type FieldValues, type Path } from 'react-hook-form';
import { brandGradient, useReducedMotion, useTheme } from '../theme';

export function Brand({ name = 'Wifi-App', onGradient = false }: { name?: string; onGradient?: boolean }) {
  const t = useTheme();
  return <View style={styles.brand}>
    <View style={[styles.mark, { backgroundColor: onGradient ? '#D4F2E9' : t.inset }]} accessibilityElementsHidden>
      <Ionicons name="wifi" size={25} color={onGradient ? '#0B6258' : t.accent} />
    </View>
    <Text style={[styles.brandName, { color: onGradient ? '#FFFFFF' : t.text }]}>{name}</Text>
  </View>;
}
export function AuthScreen({ title, description, children, back = true, brandName }: { title: string; description: string; children: ReactNode; back?: boolean; brandName?: string }) {
  const t = useTheme();
  const { width } = useWindowDimensions();
  const wide = !!brandName && width >= 850;
  return <SafeAreaView style={{ flex: 1, backgroundColor: t.background }}>
    <ScrollView contentContainerStyle={[styles.page, width < 400 && styles.compactPage]} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
      <View style={[styles.authWidth, wide && styles.wideAuth]}>
        <LinearGradient colors={brandGradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={[styles.authBrand, wide && styles.wideBrand]}>
          <Brand name={brandName} onGradient />
          {wide && <Text style={styles.heroCopy}>Manage your internet service and billing in one place.</Text>}
        </LinearGradient>
        <View style={[styles.card, { backgroundColor: t.surface, borderColor: t.border }, wide && styles.wideCard]}>
          <Text accessibilityRole="header" style={[styles.title, { color: t.text }]}>{title}</Text>
          <Text style={[styles.description, { color: t.muted }]}>{description}</Text>
          <View style={{ gap: 16 }}>{children}</View>
          {back && <AppLink href="/login">Back to sign in</AppLink>}
        </View>
      </View>
    </ScrollView>
  </SafeAreaView>;
}
export function Field<T extends FieldValues>({ control, name, label, password, ...props }: TextInputProps & { control: Control<T>; name: Path<T>; label: string; password?: boolean }) {
  const t = useTheme();
  const [visible, setVisible] = useState(false);
  const [focused, setFocused] = useState(false);
  return <Controller control={control} name={name} render={({ field: { onChange, onBlur, value }, fieldState: { error } }) => <View style={{ gap: 7 }}><Text style={[styles.label, { color: t.text }]}>{label}</Text><View style={[styles.inputRow, { borderColor: error ? t.error : focused ? t.accent : t.border, backgroundColor: focused ? t.surface : t.background }]}><TextInput {...props} accessibilityLabel={label} accessibilityHint={error?.message} autoCapitalize={props.autoCapitalize ?? 'none'} autoCorrect={false} value={value} onFocus={event => { setFocused(true); props.onFocus?.(event); }} onBlur={event => { setFocused(false); onBlur(); props.onBlur?.(event); }} onChangeText={onChange} secureTextEntry={password && !visible} placeholderTextColor={t.muted} style={[styles.input, { color: t.text }, props.style]} />{password && <Pressable accessibilityRole="button" accessibilityLabel={visible ? 'Hide password' : 'Show password'} accessibilityState={{ expanded: visible }} onPress={() => setVisible(!visible)} hitSlop={6} style={styles.visibility}><Ionicons name={visible ? 'eye-off-outline' : 'eye-outline'} size={20} color={t.accent} /></Pressable>}</View>{error && <Text accessibilityLiveRegion="polite" style={{ color: t.error, fontSize: 13 }}>{error.message}</Text>}</View>} />;
}
export function Button({ children, onPress, loading, disabled, secondary = false, icon }: { children: string; onPress(): void; loading?: boolean; disabled?: boolean; secondary?: boolean; icon?: ComponentProps<typeof Ionicons>['name'] }) {
  const t = useTheme();
  const reduced = useReducedMotion();
  const [scale] = useState(() => new Animated.Value(1));
  const unavailable = !!disabled || !!loading;
  const color = secondary ? t.accent : t.accentText;
  useEffect(() => {
    if (reduced !== false || unavailable) { scale.stopAnimation(); scale.setValue(1); }
    return () => scale.stopAnimation();
  }, [reduced, scale, unavailable]);
  const animatePress = (toValue: number) => {
    if (reduced === false) Animated.timing(scale, { toValue, duration: 120, useNativeDriver: Platform.OS !== 'web', isInteraction: false }).start();
  };
  return <Animated.View style={{ transform: [{ scale }] }}>
    <Pressable accessibilityRole="button" accessibilityLabel={children} accessibilityState={{ disabled: unavailable, busy: !!loading }} disabled={unavailable} onPress={onPress}
      onPressIn={() => animatePress(0.98)} onPressOut={() => animatePress(1)}
      style={({ pressed }) => [styles.button, { backgroundColor: secondary ? t.inset : t.accent, opacity: unavailable ? 0.65 : pressed ? 0.85 : 1, borderColor: secondary ? t.border : t.accent }]}>
      {loading ? <ActivityIndicator color={color} /> : icon && <Ionicons name={icon} size={19} color={color} />}
      <Text style={[styles.buttonLabel, { color }]}>{children}</Text>
    </Pressable>
  </Animated.View>;
}
export function Notice({ children, success = false }: { children?: string; success?: boolean }) {
  const t = useTheme();
  if (!children) return null;
  return <View style={[styles.notice, { backgroundColor: success ? t.successBg : t.errorBg }]}><Text accessibilityLiveRegion="polite" style={{ color: success ? t.success : t.error, lineHeight: 21 }}>{children}</Text></View>;
}
export function AppLink({ href, children }: { href: Href; children: string }) {
  const t = useTheme();
  return <Link href={href} style={[styles.link, { color: t.accent }]}>{children}</Link>;
}
export function LoadingScreen({ message = 'Restoring your secure session...' }: { message?: string }) {
  const t = useTheme();
  return <SafeAreaView style={[styles.loading, { backgroundColor: t.background }]}><Brand /><ActivityIndicator size="large" color={t.accent} /><Text style={{ color: t.muted, textAlign: 'center' }}>{message}</Text></SafeAreaView>;
}
export function ErrorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}
export const styles = StyleSheet.create({
  page: { flexGrow: 1, justifyContent: 'center', padding: 24, paddingVertical: 32 },
  compactPage: { padding: 14, paddingVertical: 22 },
  authWidth: { width: '100%', maxWidth: 490, alignSelf: 'center', gap: 14 },
  authBrand: { borderRadius: 24, padding: 18, gap: 20, justifyContent: 'center' },
  wideAuth: { maxWidth: 920, flexDirection: 'row', alignItems: 'stretch', gap: 18 },
  wideBrand: { flex: 4, padding: 32 },
  wideCard: { flex: 5, minWidth: 0 },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  mark: { width: 47, height: 47, borderRadius: 14, justifyContent: 'center', alignItems: 'center' },
  brandName: { fontSize: 24, fontWeight: '800', letterSpacing: -0.6, flexShrink: 1 },
  heroCopy: { color: '#E0F4EF', fontSize: 18, lineHeight: 27 },
  card: { borderWidth: 1, borderRadius: 24, padding: 22, shadowColor: '#0B2035', shadowOpacity: 0.09,
    shadowOffset: { width: 0, height: 8 }, shadowRadius: 20, elevation: 2 },
  title: { fontSize: 29, fontWeight: '800', letterSpacing: -0.8, marginBottom: 10 },
  description: { fontSize: 15, lineHeight: 23, marginBottom: 26 },
  label: { fontSize: 14, fontWeight: '600' },
  inputRow: { borderWidth: 1, borderRadius: 12, minHeight: 53, flexDirection: 'row', alignItems: 'center' },
  input: { flex: 1, paddingHorizontal: 14, paddingVertical: 15, fontSize: 16, minWidth: 0 },
  visibility: { padding: 12, minHeight: 48, justifyContent: 'center' },
  button: { minHeight: 53, borderRadius: 12, borderWidth: 1, padding: 14, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 10 },
  buttonLabel: { fontSize: 15, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  notice: { padding: 14, borderRadius: 12 },
  link: { fontSize: 14, fontWeight: '600', paddingVertical: 8, textAlign: 'center', minHeight: 40 },
  loading: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 28, padding: 24 },
});

