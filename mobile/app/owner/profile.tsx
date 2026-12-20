import { useEffect, useState } from 'react';
import { Image, Text, TextInput, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import * as ImagePicker from 'expo-image-picker';
import { router } from 'expo-router';
import { AuthScreen, Button, ErrorText, Notice } from '../../src/components/ui';
import { useAuth } from '../../src/features/auth/provider';
import { useTheme } from '../../src/theme';
import { usePreferences } from '../../src/state/preferences';
import { timestamp } from '../../src/features/subscriptions/ui';

export default function OwnerProfile() {
  const { session } = useAuth(); const t = useTheme(); const { appearance, setAppearance } = usePreferences();
  const profile = useQuery({ queryKey: ['owner-profile'], queryFn: () => session.authenticated<{ name: string; email: string; phone: string; createdAt: string; mfaEnabled: boolean; notificationPreferences: { billing: boolean }; image: string | null }>('/owner-profile') });
  const [name, setName] = useState(''); const [phone, setPhone] = useState(''); const [error, setError] = useState(''); const [success, setSuccess] = useState(''); const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState(''); const [password, setPassword] = useState(''); const [confirm, setConfirm] = useState('');
  const [sessions, setSessions] = useState<{ id: string; current: boolean; createdAt: string; expiresAt: string }[]>([]);
  useEffect(() => { if (profile.data) { setName(profile.data.name); setPhone(profile.data.phone); } }, [profile.data]);
  const run = async (action: () => Promise<unknown>, savedMessage = 'Saved successfully.') => { setBusy(true); setError(''); setSuccess(''); try { const saved = await action(); if (saved !== false) setSuccess(savedMessage); } catch (e) { setError(ErrorText(e)); } finally { setBusy(false); } };
  const photo = async () => { const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], base64: true, quality: 0.65 }); if (!result.canceled) { const image = result.assets[0].base64; if (!image || image.length > 1_400_000) throw new Error('Choose an image smaller than 1 MB.'); await session.authenticated('/owner-profile/photo', { body: { image } }); await profile.refetch(); return true; } return false; };
  const field = (label: string, value: string, set: (s: string) => void, secure = false) => <TextInput accessibilityLabel={label} placeholder={label} placeholderTextColor={t.muted} secureTextEntry={secure} value={value} onChangeText={set} maxLength={secure ? 128 : 120} style={{ color: t.text, backgroundColor: t.background, borderRadius: 12, padding: 14, minHeight: 52 }} />;
  return <AuthScreen title="Owner profile" description="Manage your identity and account security." back={false}>
    <Button secondary onPress={() => (router.canGoBack() ? router.back() : router.replace('/owner/dashboard'))}>Back</Button><Notice>{error || (profile.error ? ErrorText(profile.error) : '')}</Notice><Notice success>{success}</Notice>
    {profile.isError && <Button secondary onPress={() => { void profile.refetch(); }}>Retry profile</Button>}
    {profile.data && <><Text selectable style={{ color: t.text }}>{profile.data.email}</Text><Text style={{ color: t.muted }}>Created {timestamp(profile.data.createdAt)} · MFA {profile.data.mfaEnabled ? 'enrolled' : 'not enrolled'}</Text>{profile.data.image && <Image accessibilityLabel="Owner profile picture" source={{ uri: 'data:image/jpeg;base64,' + profile.data.image }} style={{ width: 100, height: 100, borderRadius: 50 }} />}</>}
    {field('Full name', name, setName)}{field('Contact number', phone, setPhone)}
    <Button loading={busy} disabled={name.trim().length < 2} onPress={() => { void run(async () => { await session.authenticated('/owner-profile', { body: { name, phone } }); await profile.refetch(); }); }}>Save profile</Button>
    <Button secondary disabled={busy} onPress={() => { void run(photo); }}>Upload or replace picture</Button><Button secondary disabled={busy || !profile.data?.image} onPress={() => { void run(async () => { await session.authenticated('/owner-profile/photo', { body: { image: null } }); await profile.refetch(); }); }}>Remove picture</Button>
    <Text style={{ color: t.text, fontWeight: '700' }}>Notifications</Text><Button secondary disabled={busy || !profile.data} onPress={() => {
      if (!profile.data) return;
      const billing = !profile.data.notificationPreferences.billing;
      void run(async () => {
        await session.authenticated('/owner-profile/notifications', { body: { billing } });
        await profile.refetch();
      });
    }}>{'Billing notifications: ' + (profile.data?.notificationPreferences.billing ? 'on' : 'off')}</Button><Text style={{ color: t.muted }}>Security notifications remain enabled.</Text><Text style={{ color: t.text, fontWeight: '700' }}>Appearance</Text><View style={{ gap: 8 }}>{(['system', 'light', 'dark'] as const).map(a => <Button key={a} secondary={a !== appearance} onPress={() => setAppearance(a)}>{a}</Button>)}</View>
    <Text style={{ color: t.text, fontWeight: '700' }}>Change password</Text>{field('Current password', current, setCurrent, true)}{field('New password (12+ characters)', password, setPassword, true)}{field('Confirm new password', confirm, setConfirm, true)}
    <Button disabled={busy || !current || password.length < 12 || password !== confirm} onPress={() => { void run(async () => { await session.authenticated('/owner-profile/password', { body: { currentPassword: current, newPassword: password } }); setCurrent(''); setPassword(''); setConfirm(''); await session.logout(false); }); }}>Change password and sign out</Button>
    <Button secondary disabled={busy} onPress={() => { void run(async () => setSessions((await session.authenticated<{ sessions: typeof sessions }>('/owner-profile/sessions')).sessions), 'Active sessions loaded.'); }}>Load active sessions</Button>
    {sessions.map(s => <View key={s.id} style={{ gap: 8 }}><Text style={{ color: t.text }}>{s.current ? 'This session' : 'Other session'} · {timestamp(s.createdAt)}</Text><Button secondary disabled={busy} onPress={() => { void run(async () => { await session.authenticated('/owner-profile/sessions/revoke', { body: { id: s.id } }); setSessions(sessions.filter(row => row.id !== s.id)); if (s.current) await session.logout(false); }); }}>Revoke session</Button></View>)}
    <Button secondary disabled={busy} onPress={() => { void run(() => session.logout(true)); }}>Sign out on all devices</Button>
  </AuthScreen>;
}
