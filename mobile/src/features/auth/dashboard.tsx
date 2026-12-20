import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Platform, AccessibilityInfo, Animated } from 'react-native';
import { Image, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ErrorText, Field, Notice } from '../../components/ui';
import { DashboardAction, DashboardCard, DashboardEntry, DashboardHeading, DashboardMotion, DashboardSkeleton, dashboardContent } from '../../components/dashboard-ui';
import { useAuth } from './provider';
import { useTheme } from '../../theme';
import { usePreferences } from '../../state/preferences';
import { CustomerSubscription, useCustomerSubscription } from '../subscriptions/customer-subscription';
import { FinanceSummary } from '../finance/summary';
import { useFocusEffect } from 'expo-router';
import { BusinessHeader } from './business-header';

type CustomerProfile = { name: string; email: string | null; phone: string; city: string; photo: string | null };

export function CustomerDashboard() {
  const auth = useAuth();
  const cache = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const t = useTheme();
  const appearance = usePreferences((s) => s.appearance);
  const setAppearance = usePreferences((s) => s.setAppearance);
  const [busy, setBusy] = useState(false);
  const subscription = useCustomerSubscription();
  const profile = useQuery({
    queryKey: ['account', auth.user?.organizationId, auth.user?.id],
    queryFn: () => auth.session.authenticated<CustomerProfile>('/auth/me/profile'),
    staleTime: 30_000,
    enabled: auth.status === 'authenticated',
  });
  const user = profile.data ?? auth.user;
  const refreshProfile = profile.refetch;
  useFocusEffect(useCallback(() => { void refreshProfile(); }, [refreshProfile]));

  const refresh = async () => {
    setRefreshing(true);
    try {
      await cache.refetchQueries({ type: 'active', predicate: query => ['account', 'business', 'my-subscription', 'finance-summary', 'finance-current-invoice', 'finance-latest-proof'].includes(String(query.queryKey[0])) });
    } finally { setRefreshing(false); }
  };

  const signOut = async (all: boolean) => {
    setBusy(true);
    auth.setChallenge(null);
    await auth.session.logout(all).catch(() => undefined);
    setBusy(false);
  };
  if (!user) return null;

  return <SafeAreaView style={{ flex: 1, backgroundColor: t.background }}>
    <DashboardMotion>
    <ScrollView automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { void refresh(); }} tintColor={t.accent} colors={[t.accent]} />} contentContainerStyle={dashboardContent}>
      <DashboardEntry index={0}><BusinessHeader welcome={user.name} /></DashboardEntry>
      <DashboardEntry index={1}><CustomerSubscription query={subscription} /></DashboardEntry>
      <DashboardEntry index={2}><FinanceSummary owner={false} subscription={subscription.data} /></DashboardEntry>
      <DashboardEntry index={3}><ProfileSettings>
        {profile.isPending && <DashboardSkeleton />}
        {profile.isError && <><Notice>{ErrorText(profile.error)}</Notice><DashboardAction secondary onPress={() => { void refreshProfile(); }}>Retry profile</DashboardAction></>}
        {profile.data && <ProfileDetails profile={profile.data} onSaved={refreshProfile} />}
      </ProfileSettings></DashboardEntry>
      <DashboardEntry index={4}><DashboardCard>
        <DashboardHeading title="Appearance" icon="contrast-outline" />
        <View accessibilityRole="radiogroup" style={{ flexDirection: 'row', gap: 9 }}>
          {(['system', 'light', 'dark'] as const).map((value) => <Pressable key={value} accessibilityRole="radio" accessibilityState={{ checked: appearance === value }} onPress={() => setAppearance(value)} style={{ flex: 1, minHeight: 47, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderRadius: 12, borderColor: appearance === value ? t.accent : t.border, backgroundColor: appearance === value ? t.inset : t.surface }}><Text style={{ color: appearance === value ? t.accent : t.muted, fontWeight: '600', textTransform: 'capitalize' }}>{value}</Text></Pressable>)}
        </View>
      </DashboardCard></DashboardEntry>
      <DashboardEntry index={5}><DashboardCard>
        <DashboardAction icon="log-out-outline" loading={busy} onPress={() => { void signOut(false); }}>Sign out</DashboardAction>
        <DashboardAction secondary disabled={busy} onPress={() => { void signOut(true); }}>Sign out on all devices</DashboardAction>
      </DashboardCard></DashboardEntry>
    </ScrollView>
    </DashboardMotion>
  </SafeAreaView>;
}

function ProfileDetails({ profile, onSaved }: { profile: CustomerProfile; onSaved(): Promise<unknown> }) {
  const { session } = useAuth();
  const t = useTheme();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(profile.name);
  const [city, setCity] = useState(profile.city);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async (action: () => Promise<boolean>) => {
    setBusy(true); setError('');
    try { if (await action()) { await onSaved(); setEditing(false); } }
    catch (e) { setError(ErrorText(e)); }
    finally { setBusy(false); }
  };
  const photo = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, quality: 0.65, base64: true });
    if (result.canceled) return false;
    const image = result.assets[0].base64;
    if (!image || image.length > 1_400_000) throw Error('Choose a JPEG or PNG under 1 MB.');
    await session.authenticated('/auth/me/profile/photo', { body: { image } });
    return true;
  };
  const input = { color: t.text, backgroundColor: t.inset, padding: 12, borderRadius: 10 };
  return <View style={{ gap: 10 }}>
    {profile.photo && <Image accessibilityLabel="Profile picture" source={{ uri: 'data:image/jpeg;base64,' + profile.photo }} style={{ width: 72, height: 72, borderRadius: 36 }} />}
    <Text selectable style={{ color: t.text }}>{profile.email || 'Email not provided'}</Text>
    <Text selectable style={{ color: t.text }}>{profile.phone || 'Phone not provided'}</Text>
    {!editing && profile.city && <Text style={{ color: t.muted }}>{profile.city}</Text>}
    <Notice>{error}</Notice>
    {editing ? <>
      <TextInput accessibilityLabel="Full name" placeholder="Full name" placeholderTextColor={t.muted} style={input} value={name} onChangeText={setName} maxLength={120} editable={!busy} />
      <TextInput accessibilityLabel="City (optional)" placeholder="City (optional)" placeholderTextColor={t.muted} style={input} value={city} onChangeText={setCity} maxLength={100} editable={!busy} />
      <DashboardAction loading={busy} disabled={name.trim().length < 2} onPress={() => { void save(async () => {
        await session.authenticated('/auth/me/profile', { body: { name: name.trim(), city: city.trim() } });
        return true;
      }); }}>Save profile</DashboardAction>
      <DashboardAction secondary disabled={busy} onPress={() => setEditing(false)}>Cancel</DashboardAction>
    </> : <>
      <DashboardAction secondary disabled={busy} onPress={() => { setName(profile.name); setCity(profile.city); setEditing(true); }}>Edit name and city</DashboardAction>
      <DashboardAction secondary loading={busy} onPress={() => { void save(photo); }}>{profile.photo ? 'Replace profile picture' : 'Add profile picture'}</DashboardAction>
      {profile.photo && <DashboardAction secondary disabled={busy} onPress={() => { void save(async () => {
        await session.authenticated('/auth/me/profile/photo', { body: { image: null } });
        return true;
      }); }}>Remove profile picture</DashboardAction>}
    </>}
  </View>;
}

const changeSchema = z.object({ currentPassword: z.string().min(1, 'Enter your current password.'), newPassword: z.string().min(8, 'Use at least 8 characters.').max(128), confirm: z.string() }).refine((v) => v.newPassword === v.confirm, { path: ['confirm'], message: 'Passwords must match.' }).refine((v) => v.currentPassword !== v.newPassword, { path: ['newPassword'], message: 'Choose a different password.' });
function ProfileSettings({ children }: { children: ReactNode }) {
  const auth = useAuth(); const t = useTheme(); const [expanded, setExpanded] = useState(false); const [error, setError] = useState(''); const entrance = useRef(new Animated.Value(0)).current;
  const form = useForm({ resolver: zodResolver(changeSchema), defaultValues: { currentPassword: '', newPassword: '', confirm: '' } });
  useEffect(() => { if (!expanded) return; let active = true; AccessibilityInfo.isReduceMotionEnabled().then((reduced) => { if (!active) return; if (reduced) entrance.setValue(1); else Animated.timing(entrance, { toValue: 1, duration: 250, useNativeDriver: Platform.OS !== 'web' }).start(); }).catch(() => entrance.setValue(1)); return () => { active = false; entrance.setValue(0); }; }, [expanded, entrance]);
  const submit = form.handleSubmit(async ({ currentPassword, newPassword }) => { setError(''); try { await auth.session.authenticated('/auth/change-password', { body: { currentPassword, newPassword } }); form.reset(); await auth.session.logout().catch(() => undefined); } catch { setError('Password change failed. Check your current password and try again.'); } });
  return <DashboardCard><DashboardHeading title="Profile Settings" icon="person-circle-outline" />{children}{expanded ? <Animated.View style={{ opacity: entrance, gap: 14 }}><Text style={{ color: t.muted, lineHeight: 20 }}>Choose a new password. You will sign in again after changing it.</Text><Notice>{error}</Notice><Field control={form.control} name="currentPassword" label="Current password" password autoComplete="current-password" editable={!form.formState.isSubmitting} /><Field control={form.control} name="newPassword" label="New password" password autoComplete="new-password" editable={!form.formState.isSubmitting} /><Field control={form.control} name="confirm" label="Confirm new password" password autoComplete="new-password" editable={!form.formState.isSubmitting} /><DashboardAction loading={form.formState.isSubmitting} onPress={() => { void submit(); }}>Save password</DashboardAction><DashboardAction secondary disabled={form.formState.isSubmitting} onPress={() => { form.reset(); setError(''); setExpanded(false); }}>Cancel</DashboardAction></Animated.View> : <DashboardAction secondary onPress={() => setExpanded(true)}>Change password</DashboardAction>}</DashboardCard>;
}
