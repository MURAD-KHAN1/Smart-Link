import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams } from 'expo-router';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { AuthScreen, AppLink, Button, ErrorText, Field, Notice } from '../../components/ui';
import { setupSchema } from './validation';
import { request } from '../../services/api';

export function PasswordSetup({ activation }: { activation: boolean }) {
  const params = useLocalSearchParams<{ token?: string | string[] }>();
  const [error, setError] = useState('');
  const entrance = useRef(new Animated.Value(0)).current;
  useEffect(() => { let active = true; AccessibilityInfo.isReduceMotionEnabled().then((reduced) => { if (!active) return; if (reduced) entrance.setValue(1); else Animated.timing(entrance, { toValue: 1, duration: 400, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start(); }).catch(() => entrance.setValue(1)); return () => { active = false; entrance.stopAnimation(); }; }, [entrance]);
  const [done, setDone] = useState(false);
  const token = typeof params.token === 'string' ? params.token : '';
  const form = useForm({ resolver: zodResolver(setupSchema), defaultValues: { token, password: '', confirm: '' } });
  const submit = form.handleSubmit(async ({ token: inputToken, password }) => {
    setError('');
    try {
      await request(activation ? '/auth/activate' : '/auth/reset-password', { body: { token: inputToken, password } });
      form.reset({ token: '', password: '', confirm: '' });
      setDone(true);
    } catch (e) { setError(ErrorText(e)); }
  });
  return <AuthScreen title={activation ? 'Set up your account' : 'Choose a new password'} description={activation ? 'Use your invitation to activate your ISP account. Your ISP assigns your organization and access.' : 'Use your reset link. Customer passwords need at least 8 characters; owner passwords need at least 12. Existing sessions will be signed out.'}><Animated.View style={{ opacity: entrance, transform: [{ translateY: entrance.interpolate({ inputRange: [0, 1], outputRange: [12, 0] }) }] }}><LinearGradient colors={['#112A5E', '#19549C', '#6B52BC']} style={{ borderRadius: 18, padding: 18, flexDirection: 'row', alignItems: 'center', gap: 12 }}><View style={{ backgroundColor: '#FFFFFF25', borderRadius: 12, padding: 10 }}><Ionicons name="shield-checkmark-outline" color="#fff" size={24} /></View><Text style={{ color: '#fff', flex: 1, lineHeight: 20, fontWeight: '600' }}>{activation ? 'Create your private password using your one-time invitation.' : 'Choose a strong, private password.'}</Text></LinearGradient></Animated.View><Notice>{error}</Notice>{done ? <><Notice success>{activation ? 'Your account is active. You can now sign in.' : 'Your password has been updated. Sign in with your new password.'}</Notice><AppLink href="/login">Continue to sign in</AppLink></> : <><Field control={form.control} name="token" label={activation ? 'Invitation token' : 'Reset token'} placeholder="Paste the token from your link" password autoComplete="off" editable={!form.formState.isSubmitting} /><Field control={form.control} name="password" label="New password" placeholder="At least 8 characters" password textContentType="newPassword" autoComplete="new-password" editable={!form.formState.isSubmitting} /><Field control={form.control} name="confirm" label="Confirm new password" placeholder="Enter it again" password textContentType="newPassword" autoComplete="new-password" editable={!form.formState.isSubmitting} /><Button loading={form.formState.isSubmitting} onPress={() => { void submit(); }}>{activation ? 'Activate account' : 'Update password'}</Button></>}</AuthScreen>;
}

