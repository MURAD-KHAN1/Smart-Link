import { useState } from 'react';
import { Linking, Text, View } from 'react-native';
import { Redirect, useRouter } from 'expo-router';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { AuthScreen, Button, ErrorText, Field, Notice } from '../src/components/ui';
import { accountRoute, useAuth } from '../src/features/auth/provider';
import { classroomBuild, request } from '../src/services/api';
import { useTheme } from '../src/theme';

export default function MfaScreen() {
  const auth = useAuth();
  const router = useRouter();
  const t = useTheme();
  const [recovery, setRecovery] = useState(false);
  const [enrollment, setEnrollment] = useState<{ secret: string; uri: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const schema = z.object({ value: recovery ? z.string().trim().min(1, 'Enter a recovery code.').max(128) : z.string().regex(/^\d{6}$/, 'Enter the six-digit authenticator code.') });
  const form = useForm({ resolver: zodResolver(schema), defaultValues: { value: '' } });
  if (!auth.challenge) return <Redirect href={auth.user ? accountRoute(auth.user.role) : '/login'} />;
  const challenge = auth.challenge;
  const enroll = async () => {
    setBusy(true); setError('');
    try { setEnrollment(await request('/auth/mfa/enroll', { body: { challengeToken: challenge.challengeToken } })); }
    catch (e) { setError(ErrorText(e)); }
    finally { setBusy(false); }
  };
  const submit = form.handleSubmit(async ({ value }) => {
    setError('');
    try {
      let codes: string[] = [];
      if (challenge.stepUp && !challenge.enrollmentRequired) {
        await auth.session.authenticated('/auth/mfa/step-up/verify', { body: { challengeToken: challenge.challengeToken, code: value } });
      } else {
        codes = await auth.session.completeMfa(challenge.challengeToken, value, recovery);
      }
      form.reset(); setEnrollment(null);
      auth.setRecoveryCodes(codes);
      if (!codes.length) {
        auth.setChallenge(null);
        const user = auth.session.getSnapshot().user;
        if (user) { if (challenge.stepUp && router.canGoBack()) router.back(); else router.replace(accountRoute(user.role)); }
      }
    } catch (e) { setError(ErrorText(e)); }
  });
  const finish = () => {
    auth.setRecoveryCodes([]); auth.setChallenge(null);
    if (auth.user) { if (challenge.stepUp && router.canGoBack()) router.back(); else router.replace(accountRoute(auth.user.role)); }
  };
  const cancel = async () => {
    auth.setChallenge(null); auth.setRecoveryCodes([]); setEnrollment(null);
    if (challenge.stepUp && auth.user) { if (router.canGoBack()) router.back(); else router.replace(accountRoute(auth.user.role)); return; }
    await auth.session.logout().catch(() => undefined);
    router.replace('/login');
  };
  return <AuthScreen title={auth.recoveryCodes.length ? 'Save your recovery codes' : challenge.enrollmentRequired ? 'Protect your account' : 'Verify it is you'} description={auth.recoveryCodes.length ? 'Store these codes in a secure password manager. Each works once if you lose access to your authenticator. They will not be shown again.' : challenge.enrollmentRequired ? 'Owner access requires an authenticator app. Add Wifi-App, then enter a six-digit code to finish setup.' : challenge.stepUp ? 'Enter a fresh code from your authenticator app.' : 'Enter the current code from your authenticator app to complete sign-in.'} back={false}><Notice>{error}</Notice>{auth.recoveryCodes.length ? <><View style={{ backgroundColor: t.inset, padding: 16, borderRadius: 12, gap: 9 }}>{auth.recoveryCodes.map((code) => <Text selectable key={code} style={{ color: t.text, fontFamily: 'monospace', fontSize: 16 }}>{code}</Text>)}</View><Button onPress={finish}>I saved my recovery codes</Button></> : <>{challenge.enrollmentRequired && !enrollment ? <Button onPress={() => { void enroll(); }} loading={busy}>Set up authenticator</Button> : <>{enrollment && <View style={{ gap: 12, padding: 14, borderRadius: 12, backgroundColor: t.inset }}><Text style={{ color: t.text, fontWeight: '600' }}>Manual setup key</Text><Text selectable style={{ color: t.text, fontFamily: 'monospace', lineHeight: 23 }}>{enrollment.secret}</Text><Text style={{ color: t.muted, lineHeight: 21 }}>Keep this key private. Use time-based, six-digit codes in your authenticator.</Text><Button secondary onPress={() => { void Linking.openURL(enrollment.uri).catch(() => setError('Install an authenticator app, or add the manual key above.')); }}>Open authenticator app</Button></View>}<Field control={form.control} name="value" label={recovery ? 'Recovery code' : 'Authenticator code'} placeholder={recovery ? 'Enter an unused recovery code' : '000000'} keyboardType={recovery ? 'default' : 'number-pad'} autoComplete="off" maxLength={recovery ? 128 : 6} editable={!form.formState.isSubmitting} /><Button loading={form.formState.isSubmitting} onPress={() => { void submit(); }}>Verify and continue</Button>{!classroomBuild && !challenge.enrollmentRequired && !challenge.stepUp && <Button secondary disabled={form.formState.isSubmitting} onPress={() => { setRecovery(!recovery); form.reset(); setError(''); }}>{recovery ? 'Use authenticator instead' : 'Use a recovery code'}</Button>}</>}<Button secondary disabled={busy || form.formState.isSubmitting} onPress={() => { void cancel(); }}>{challenge.stepUp ? 'Cancel verification' : 'Cancel sign-in'}</Button></>}</AuthScreen>;
}

