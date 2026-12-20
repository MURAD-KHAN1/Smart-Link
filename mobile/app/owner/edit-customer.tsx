import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, Alert, Animated, Easing, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useQueryClient } from '@tanstack/react-query';
import { useFocusEffect, useLocalSearchParams, usePreventRemove, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Button, Field, Notice } from '../../src/components/ui';
import { useAuth } from '../../src/features/auth/provider';
import { ApiError } from '../../src/services/api';
import { brandGradient, useTheme } from '../../src/theme';

const schema = z.object({
  name: z.string().trim().min(2, 'Enter a full name.').max(120),
  phone: z.string().trim().regex(/^\+?[0-9][0-9 ()-]{6,18}[0-9]$/, 'Enter a valid phone number.'),
  email: z.union([z.string().trim().email('Enter a valid email address.').max(254), z.literal('')]),
  city: z.string().trim().max(100),
  installationDate: z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.').refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v, 'Enter a valid date.')]),
  notes: z.string().trim().max(1000),
});
type Values = z.input<typeof schema>;
type Customer = Partial<Values> & { id: string; name: string; email?: string | null };
type Result = { emailChange: 'none' | 'pending' | 'delivery_unavailable' };

export default function EditCustomer() {
  const { id } = useLocalSearchParams<{ id: string }>(); const t = useTheme(); const auth = useAuth(); const cache = useQueryClient(); const router = useRouter();
  const loaded = useRef(false);
  const [loading, setLoading] = useState(true); const [error, setError] = useState(''); const [result, setResult] = useState<Result | null>(null);
  const [attempt, setAttempt] = useState(0); const [reduced, setReduced] = useState(true); const [allowDiscard, setAllowDiscard] = useState(false);
  const entrance = useRef(new Animated.Value(0)).current; const scale = useRef(new Animated.Value(1)).current; const success = useRef(new Animated.Value(0)).current;
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { name: '', phone: '', email: '', city: '', installationDate: '', notes: '' } });
  const { reset, formState: { dirtyFields, isDirty, isSubmitting } } = form;
  useEffect(() => { let active = true; AccessibilityInfo.isReduceMotionEnabled().then((value) => { if (active) { setReduced(value); if (value) entrance.setValue(1); else Animated.timing(entrance, { toValue: 1, duration: 450, easing: Easing.out(Easing.cubic), useNativeDriver: Platform.OS !== 'web' }).start(); } }).catch(() => entrance.setValue(1)); return () => { active = false; entrance.stopAnimation(); }; }, [entrance]);
  useEffect(() => { let active = true; setLoading(true); setError(''); if (!id || !/^[a-f0-9]{24}$/i.test(id)) { setError('Customer not found.'); setLoading(false); return; } auth.session.authenticated<Customer>('/auth/customers/' + id).then((customer) => { if (active) { loaded.current = true; reset({ name: customer.name, phone: customer.phone || '', email: customer.email || '', city: customer.city || '', installationDate: customer.installationDate || '', notes: customer.notes || '' }); } }).catch((e) => { if (active) { setError(e instanceof ApiError && e.status === 403 ? 'Your account cannot access this customer.' : 'Customer details could not be loaded.'); } }).finally(() => { if (active) setLoading(false); }); return () => { active = false; }; }, [id, attempt, auth.session, reset]);
  useFocusEffect(useCallback(() => { if (!loaded.current) setAttempt((n) => n + 1); }, []));
  useEffect(() => { if (!result) return; if (reduced) success.setValue(1); else Animated.timing(success, { toValue: 1, duration: 350, useNativeDriver: Platform.OS !== 'web' }).start(); return () => success.stopAnimation(); }, [result, reduced, success]);
  usePreventRemove(isDirty && !result && !allowDiscard, ({ repeat }) => { Alert.alert('Discard changes?', 'Your unsaved changes will be lost.', [{ text: 'Keep editing', style: 'cancel' }, { text: 'Discard', style: 'destructive', onPress: () => { setAllowDiscard(true); repeat(); } }]); });
  const save = form.handleSubmit(async (values) => { const { city, ...details } = values; setError(''); try { const saved = await auth.session.authenticated<Result>('/auth/customers/' + id + '/update', { body: { ...details, ...(dirtyFields.city ? { city } : {}), installationDate: details.installationDate || undefined } }); reset(values); setResult(saved); void cache.invalidateQueries({ predicate: q => ['owner-customers', 'customer-stats', 'subscription-customers', 'customer-profile', 'finance-customers'].includes(String(q.queryKey[0])), refetchType: 'none' }); } catch (e) { setError(e instanceof ApiError && e.status === 409 ? 'That phone number or email is already used in this organization.' : e instanceof ApiError && e.status === 403 ? 'Your account cannot save these changes.' : 'Changes could not be saved. Please try again.'); } });
  const back = () => { if (router.canGoBack()) router.back(); else router.replace('/owner/customers'); };
  const press = (toValue: number) => { if (!reduced) Animated.spring(scale, { toValue, useNativeDriver: Platform.OS !== 'web', speed: 40, bounciness: 2 }).start(); };
  return <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={{ flex: 1, backgroundColor: t.background }}><KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}><ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets keyboardDismissMode="interactive" contentContainerStyle={{ padding: 22, paddingBottom: 36, maxWidth: 600, width: '100%', alignSelf: 'center' }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Back to customers" onPress={back} style={{ alignSelf: 'flex-start', flexDirection: 'row', gap: 7, alignItems: 'center', paddingVertical: 10, marginBottom: 14 }}><Ionicons name="arrow-back" size={21} color={t.accent} /><Text style={{ color: t.accent, fontWeight: '700' }}>Customers</Text></Pressable>
    <Animated.View style={{ opacity: entrance, transform: [{ translateY: entrance.interpolate({ inputRange: [0, 1], outputRange: [18, 0] }) }] }}><LinearGradient colors={brandGradient} style={{ padding: 22, borderRadius: 22, marginBottom: 18 }}><Ionicons name="create-outline" color="#fff" size={25} /><Text accessibilityRole="header" style={{ color: '#fff', fontSize: 26, fontWeight: '800', marginTop: 12 }}>Edit customer</Text><Text style={{ color: '#D3E4FF', marginTop: 6, lineHeight: 21 }}>Keep customer contact details up to date.</Text></LinearGradient>
      <View style={{ backgroundColor: t.surface, borderColor: t.border, borderWidth: 1, borderRadius: 22, padding: 20, gap: 17 }}>
        {loading ? <View accessibilityLabel="Loading customer" style={{ padding: 35, gap: 12 }}><ActivityIndicator size="large" color={t.accent} /><Text style={{ color: t.muted, textAlign: 'center' }}>Loading customer details…</Text></View> : result ? <><Animated.View style={{ alignItems: 'center', gap: 10, paddingVertical: 12, opacity: success, transform: [{ scale: success.interpolate({ inputRange: [0, 1], outputRange: [0.95, 1] }) }] }}><Ionicons name="checkmark-circle" color="#10B981" size={48} /><Text accessibilityRole="header" style={{ color: t.text, fontSize: 21, fontWeight: '800' }}>Changes saved</Text></Animated.View><Notice success={result.emailChange !== 'delivery_unavailable'}>{result.emailChange === 'pending' ? (auth.user?.verifiedAccountDelivery ? 'Verification email queued. The current email stays in place until verification succeeds.' : 'The current email stays in place until the new address is verified. The development verification link is in the private outbox.') : result.emailChange === 'delivery_unavailable' ? 'Other changes were saved. Email verification delivery is unavailable, so the current email was retained.' : 'Customer details have been updated.'}</Notice><Button onPress={back}>Done</Button></> : <>
          <Text style={{ color: t.text, fontWeight: '800', fontSize: 18 }}>Customer details</Text><Notice>{error}</Notice>
          {error && !isDirty && <Button secondary onPress={() => setAttempt((n) => n + 1)}>Retry loading</Button>}
          {!error || isDirty ? <><Field control={form.control} name="name" label="Full name" autoCapitalize="words" editable={!isSubmitting} /><Field control={form.control} name="phone" label="Phone number" keyboardType="phone-pad" editable={!isSubmitting} /><Field control={form.control} name="email" label="Email address (optional)" keyboardType="email-address" editable={!isSubmitting} /><Text style={{ color: t.muted, fontSize: 12, lineHeight: 19 }}>A new email must be verified. Existing email addresses cannot be removed.</Text><Field control={form.control} name="city" label="City (optional)" autoCapitalize="words" editable={!isSubmitting} /><Field control={form.control} name="installationDate" label="Installation date" placeholder="YYYY-MM-DD" editable={!isSubmitting} /><Field control={form.control} name="notes" label="Additional notes (optional)" multiline maxLength={1000} editable={!isSubmitting} /><Animated.View style={{ transform: [{ scale }] }}><Pressable accessibilityRole="button" disabled={isSubmitting} onPressIn={() => press(0.97)} onPressOut={() => press(1)} onPress={() => { void save(); }} style={{ minHeight: 53, borderRadius: 12, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 10, backgroundColor: t.accent, opacity: isSubmitting ? 0.7 : 1 }}>{isSubmitting && <ActivityIndicator color="#fff" />}<Text style={{ color: '#fff', fontWeight: '700', fontSize: 16 }}>{isSubmitting ? 'Saving…' : 'Save changes'}</Text></Pressable></Animated.View><Button icon="close-outline" secondary disabled={isSubmitting} onPress={back}>Cancel</Button></> : null}
        </>}
      </View></Animated.View>
  </ScrollView></KeyboardAvoidingView></SafeAreaView>;
}
