import { useRef, useState } from 'react';
import { Platform, Animated, Easing, Pressable, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { z } from 'zod';
import { useReducedMotion, useTheme } from '../src/theme';
import { useRouter } from 'expo-router';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { AuthScreen, AppLink, Button, ErrorText, Field, Notice } from '../src/components/ui';
import { classroomBuild } from '../src/services/api';
import { accountRoute, useAuth } from '../src/features/auth/provider';
import { organizationSlug, email } from '../src/features/auth/validation';

const schema = z.object({ organizationSlug, identifier: z.string().trim().min(1, 'Enter your email or phone number.'), password: z.string().min(1, 'Enter your password.').max(1024) });

export default function LoginScreen() {
  const router = useRouter();
  const auth = useAuth();
  const [error, setError] = useState(''); const [method, setMethod] = useState<'email' | 'phone'>('email'); const reduced = useReducedMotion() !== false; const transition = useRef(new Animated.Value(1)).current; const t = useTheme();
  const selectMethod = (next: 'email' | 'phone') => { if (next === method) return; setMethod(next); setError(''); form.clearErrors('identifier'); form.setValue('identifier', ''); transition.setValue(reduced ? 1 : 0); if (!reduced) Animated.timing(transition, { toValue: 1, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: Platform.OS !== 'web' }).start(); };
  const form = useForm({ resolver: zodResolver(schema), defaultValues: { organizationSlug: classroomBuild ? 'smart-link-classroom' : '', identifier: '', password: '' } });
  const submit = form.handleSubmit(async (values) => {
    setError('');
    try {
      if (method === 'email' && !email.safeParse(values.identifier).success) { form.setError('identifier', { message: 'Enter a valid email address.' }); return; }
      if (method === 'phone' && !/^(?:\+92|92|0)[1-9][0-9]{8,9}$/.test(values.identifier.replace(/[ ()-]/g, ''))) { form.setError('identifier', { message: 'Enter a valid Pakistani phone number.' }); return; }
      const result = await auth.session.login(values.organizationSlug, method === 'email' ? values.identifier.toLowerCase() : values.identifier, values.password, method);
      form.resetField('password');
      if ('mfaRequired' in result) { auth.setChallenge(result); router.replace('/mfa'); }
      else router.replace(accountRoute(result.user.role));
    } catch (e) { setError(ErrorText(e)); }
  });
  return <AuthScreen title="Welcome back" description={classroomBuild ? 'Use the classroom account provided by your instructor.' : 'Sign in to manage your internet account.'} brandName="Smart Link" back={false}><Notice>{error || auth.message}</Notice>{auth.status === 'offline' && <Button secondary loading={form.formState.isSubmitting} onPress={() => { void auth.session.restore(); }}>Retry saved session</Button>}{auth.status === 'storage-error' ? <Button onPress={() => { void auth.session.logout().catch((e) => setError(ErrorText(e))); }}>Retry local sign-out</Button> : <><Field control={form.control} name="organizationSlug" label="Organization code" placeholder="e.g. smart-link" textContentType="organizationName" editable={!form.formState.isSubmitting} />{!classroomBuild && <View accessibilityRole="radiogroup" style={{ flexDirection: 'row', backgroundColor: t.inset, borderRadius: 14, padding: 4, gap: 4 }}>{(['email', 'phone'] as const).map((item) => <Pressable key={item} accessibilityRole="radio" accessibilityState={{ checked: method === item, disabled: form.formState.isSubmitting }} disabled={form.formState.isSubmitting} onPress={() => selectMethod(item)} style={{ flex: 1, borderRadius: 11, overflow: 'hidden' }}><LinearGradient colors={method === item ? ['#115759', '#0B6355'] : [t.inset, t.inset]} style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 7 }}><Ionicons name={item === 'email' ? 'mail-outline' : 'call-outline'} size={17} color={method === item ? '#fff' : t.muted} /><Text style={{ color: method === item ? '#fff' : t.text, fontWeight: '700' }}>{item === 'email' ? 'Email' : 'Phone'}</Text></LinearGradient></Pressable>)}</View>}<Animated.View style={{ opacity: transition, transform: [{ translateY: transition.interpolate({ inputRange: [0, 1], outputRange: [5, 0] }) }] }}><Field control={form.control} name="identifier" label={method === 'email' ? 'Email address' : 'Phone number'} placeholder={method === 'email' ? 'you@example.com' : '+92 300 1234567'} keyboardType={method === 'email' ? 'email-address' : 'phone-pad'} textContentType="username" editable={!form.formState.isSubmitting} /></Animated.View><Field control={form.control} name="password" label="Password" placeholder="Enter your password" password textContentType="password" autoComplete="current-password" editable={!form.formState.isSubmitting} onSubmitEditing={() => { void submit(); }} returnKeyType="go" /><Button icon="log-in-outline" onPress={() => { void submit(); }} loading={form.formState.isSubmitting}>Sign in securely</Button>{!classroomBuild && <View style={{ gap: 3 }}><AppLink href="/forgot-password">Forgot your password?</AppLink><AppLink href="/activate">Activate an invited account</AppLink></View>}</>}</AuthScreen>;
}

