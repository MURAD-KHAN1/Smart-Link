import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Button, Field, Notice } from '../../src/components/ui';
import { useAuth } from '../../src/features/auth/provider';
import { ApiError } from '../../src/services/api';
import { brandGradient, useTheme } from '../../src/theme';
import { activationDate, karachiDate } from '../../src/features/subscriptions/validation';
import { useQueryClient } from '@tanstack/react-query';
import { registerCustomer, type CustomerResult } from '../../src/features/auth/customer-registration';

const schema = z.object({
  name: z.string().trim().min(2, 'Enter a full name.').max(120),
  phone: z.string().trim().regex(/^\+?[0-9][0-9 ()-]{6,18}[0-9]$/, 'Enter a valid phone number.'),
  email: z.union([z.string().trim().email('Enter a valid email address.').max(254), z.literal('')]),
  city: z.string().trim().max(100),
  installationDate: z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.').refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v, 'Enter a valid date.')]),
  notes: z.string().trim().max(1000),
  initialPassword: z.union([z.literal(''), z.string().min(8, 'Use at least 8 characters.').max(128)]),
  confirmPassword: z.string().max(128),
});
type FormValues = z.input<typeof schema>;
export default function AddCustomer() {
  const t = useTheme();
  const router = useRouter();
  const auth = useAuth();
  const cache = useQueryClient();
  const verifiedDelivery = auth.user?.verifiedAccountDelivery === true;
  const entrance = useRef(new Animated.Value(0)).current;
  const [error, setError] = useState(''); const [generating, setGenerating] = useState(false);
  const [packages, setPackages] = useState<{ id: string; name: string; monthlyPaisa: number; durationDays: number }[]>([]); const [packageId, setPackageId] = useState<string | null>(null); const [packageDate, setPackageDate] = useState(''); const [packageError, setPackageError] = useState('');
  const loadPackages = useCallback(() => { void auth.session.authenticated<{ packages: { id: string; name: string; monthlyPaisa: number; durationDays: number }[] }>('/auth/packages/list', { body: { status: 'ACTIVE' } }).then((value) => { setPackages(value.packages); setPackageError(''); }).catch(() => setPackageError('Packages could not be loaded. Retry before selecting a package.')); }, [auth.session]);
  useFocusEffect(loadPackages);
  const [photo, setPhoto] = useState<string | null>(null); const [photoError, setPhotoError] = useState('');
  const [assignmentNotice, setAssignmentNotice] = useState('');
  const submissionInProgress = useRef(false);
  const [existingCustomer, setExistingCustomer] = useState(false);
  const [result, setResult] = useState<CustomerResult | null>(null);
  const form = useForm<FormValues>({ resolver: zodResolver(schema), defaultValues: { name: '', phone: '', email: '', city: '', installationDate: '', notes: '', initialPassword: '', confirmPassword: '' } });

  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (!active) return;
      if (reduced) entrance.setValue(1);
      else Animated.timing(entrance, { toValue: 1, duration: 450, easing: Easing.out(Easing.cubic), useNativeDriver: Platform.OS !== 'web' }).start();
    }).catch(() => entrance.setValue(1));
    return () => { active = false; entrance.stopAnimation(); };
  }, [entrance]);

  const submit = form.handleSubmit(async (values) => {
    if (submissionInProgress.current) return;
    setError('');
    setExistingCustomer(false);
    const { initialPassword, confirmPassword, city, installationDate, ...fields } = values;
    if (!verifiedDelivery && !initialPassword) { form.setError('initialPassword', { message: 'Use at least 8 characters.' }); return; }
    const details = { ...fields, ...(verifiedDelivery ? {} : { initialPassword }), ...(city ? { city } : {}), ...(installationDate ? { installationDate } : {}) };
    if (!verifiedDelivery && initialPassword !== confirmPassword) { form.setError('confirmPassword', { message: 'Passwords must match.' }); return; }
    let activationAt: string | undefined;
    if (packageId) { try { activationAt = activationDate(packageDate); } catch { setError('Enter a valid package activation date in YYYY-MM-DD format.'); return; } }
    submissionInProgress.current = true;
    try {
      const saved = await registerCustomer(auth.session.authenticated, details, packageId && activationAt ? { packageId, activationAt } : undefined, photo);
      setPackageId(null); setPackageDate('');
      setPhotoError(saved.photoError); setPhoto(null); setResult(saved.customer);
      setAssignmentNotice(saved.assignmentNotice);
      void cache.invalidateQueries({ predicate: query => ['owner-customers', 'customer-stats', 'subscription-stats', 'subscription-customers', 'finance-customers'].includes(String(query.queryKey[0])) });
      form.reset();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'PASSWORD_REAUTH_REQUIRED') {
        setError('Owner password verification is required. Verify your password and retry.');
      } else if (e instanceof ApiError && e.status === 409) {
        setExistingCustomer(true);
        setError('This phone number or email already belongs to an account in your organization. Open the existing customer to check or assign their package.');
      } else if (e instanceof ApiError && e.code === 'NETWORK') {
        setExistingCustomer(true);
        setError('The app could not confirm whether the customer was saved. Check the customer list before retrying.');
      } else if (e instanceof ApiError && e.status === 400) {
        setError('Customer was not saved. Check the customer details and package activation date, then retry.');
      } else if (e instanceof ApiError && e.code === 'PACKAGE_UNAVAILABLE') {
        setError('Customer creation was rolled back. ' + e.message);
        loadPackages();
      } else {
        setError(e instanceof Error ? e.message : 'The customer could not be added. Please try again.');
      }
    } finally {
      submissionInProgress.current = false;
    }
  });

  const selectPhoto = async () => { try { const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, quality: 0.6, base64: true }); if (!picked.canceled) { const image = picked.assets[0].base64; if (!image || image.length > 1333336) { setError('Choose a JPEG or PNG under 1 MB.'); return; } setPhoto(image); setError(''); } } catch { setError('Could not open the photo library.'); } };
  const generatePassword = async () => { setGenerating(true); setError(''); try { const value = await auth.session.authenticated<{ password: string }>('/auth/customers/generate-password', { body: {} }); form.setValue('initialPassword', value.password, { shouldValidate: true }); form.setValue('confirmPassword', value.password, { shouldValidate: true }); } catch (e) { setError(e instanceof Error ? e.message : 'Could not generate a password.'); } finally { setGenerating(false); } };

  return <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={{ flex: 1, backgroundColor: t.background }}>
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets keyboardDismissMode="interactive" contentContainerStyle={{ padding: 22, paddingBottom: 36, maxWidth: 600, width: '100%', alignSelf: 'center' }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Go back" onPress={() => router.canGoBack() ? router.back() : router.replace('/owner/customers')} style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 10, marginBottom: 14 }}><Ionicons name="arrow-back" size={21} color={t.accent} /><Text style={{ color: t.accent, fontWeight: '700' }}>Back</Text></Pressable>
        <Animated.View style={{ opacity: entrance, transform: [{ translateY: entrance.interpolate({ inputRange: [0, 1], outputRange: [18, 0] }) }] }}>
          <LinearGradient colors={brandGradient} style={{ padding: 22, borderRadius: 22, marginBottom: 18 }}>
            <View style={{ width: 44, height: 44, borderRadius: 15, backgroundColor: '#FFFFFF25', alignItems: 'center', justifyContent: 'center', marginBottom: 15 }}><Ionicons name="person-add-outline" size={22} color="#fff" /></View>
            <Text accessibilityRole="header" style={{ color: '#fff', fontSize: 26, fontWeight: '800', letterSpacing: -0.5 }}>Add a customer</Text>
            <Text style={{ color: '#D3E4FF', lineHeight: 21, marginTop: 6 }}>Create a customer account and assign an internet package.</Text>
          </LinearGradient>
          <View style={{ backgroundColor: t.surface, borderColor: t.border, borderWidth: 1, borderRadius: 22, padding: 20, gap: 17 }}>
            {result ? <>
              <View style={{ alignItems: 'center', gap: 10, paddingVertical: 10 }}><Ionicons name="checkmark-circle" color="#10B981" size={48} /><Text accessibilityRole="header" style={{ color: t.text, fontWeight: '800', fontSize: 21 }}>Customer added</Text><Text style={{ color: t.muted, textAlign: 'center', lineHeight: 21 }}>{result.status === 'ACTIVE' ? 'The customer can sign in with their password.' : 'The customer record has been saved with activation pending.'}</Text></View>
              {!!assignmentNotice && <Notice>{assignmentNotice}</Notice>}
              {!assignmentNotice && result.subscription && <Notice success>{'Package assigned: ' + result.subscription.packageName}</Notice>}
              {!!photoError && <Notice>{photoError}</Notice>}<Notice success={result.status === 'ACTIVE' || (result.delivery === 'private_outbox' || result.delivery === 'pending')}>{result.status === 'ACTIVE' ? 'Share the password privately with the customer.' : result.delivery === 'private_outbox' ? 'The development invitation was saved to the private outbox. It was not emailed.' : result.delivery === 'pending' ? 'The activation email is queued.' : result.delivery === 'not_applicable' ? 'Open the customer profile to issue an in-person activation code.' : 'The customer was saved, but invitation delivery is unavailable.'}</Notice>
              <Button secondary onPress={() => router.replace({ pathname: '/owner/customer-profile', params: { id: result.customerId } })}>View customer and subscription</Button>
              <Button onPress={() => { if (router.canGoBack()) router.back(); else router.replace('/owner/dashboard'); }}>Done</Button>
              <Button secondary onPress={() => { setResult(null); setPhotoError(''); setAssignmentNotice(''); }}>Add another customer</Button>
            </> : <>
              <View><Text style={{ color: t.text, fontWeight: '800', fontSize: 18 }}>Customer details</Text><Text style={{ color: t.muted, lineHeight: 20, marginTop: 5 }}>Email and city are optional.</Text></View>
              <Field control={form.control} name="name" label="Full name" placeholder="Customer full name" autoCapitalize="words" autoComplete="name" editable={!form.formState.isSubmitting} />
              <Field control={form.control} name="phone" label="Phone number" placeholder="+92 300 1234567" keyboardType="phone-pad" autoComplete="tel" editable={!form.formState.isSubmitting} />
              <Field control={form.control} name="email" label="Email address (optional)" placeholder="customer@example.com" keyboardType="email-address" autoComplete="email" editable={!form.formState.isSubmitting} />
              <Field control={form.control} name="city" label="City (optional)" autoCapitalize="words" editable={!form.formState.isSubmitting} />
              <Field control={form.control} name="installationDate" label="Installation date (optional)" placeholder="YYYY-MM-DD" editable={!form.formState.isSubmitting} /><Field control={form.control} name="notes" label="Additional notes (optional)" multiline maxLength={1000} editable={!form.formState.isSubmitting} /><Button secondary onPress={() => { void selectPhoto(); }}>{photo ? 'Change profile picture' : 'Add profile picture (optional)'}</Button>{photo && <Button secondary onPress={() => setPhoto(null)}>Remove selected picture</Button>}
              <Text style={{ color: t.text, fontWeight: '800' }}>Internet package (optional)</Text>{!!packageError && <><Notice>{packageError}</Notice><Button secondary onPress={loadPackages}>Retry loading packages</Button></>}<Pressable onPress={() => setPackageId(null)} style={{ padding: 12, borderRadius: 12, backgroundColor: packageId ? t.inset : t.accent }}><Text style={{ color: packageId ? t.text : '#fff', fontWeight: '700' }}>No package</Text></Pressable>{packages.map((pkg) => <Pressable key={pkg.id} onPress={() => { setPackageId(pkg.id); if (!packageDate) setPackageDate(karachiDate()); }} style={{ padding: 12, borderRadius: 12, backgroundColor: packageId === pkg.id ? t.accent : t.inset }}><Text style={{ color: packageId === pkg.id ? '#fff' : t.text, fontWeight: '700' }}>{pkg.name} | PKR {(pkg.monthlyPaisa / 100).toFixed(2)} | {pkg.durationDays} days</Text></Pressable>)}{packageId && <TextInput accessibilityLabel="Package activation date" value={packageDate} onChangeText={setPackageDate} placeholder="Activation date YYYY-MM-DD" placeholderTextColor={t.muted} style={{ color: t.text, backgroundColor: t.background, borderWidth: 1, borderColor: t.border, borderRadius: 12, padding: 12 }} />}
              {!verifiedDelivery && <><Field control={form.control} name="initialPassword" label="Password" placeholder="At least 8 characters" password autoComplete="off" editable={!form.formState.isSubmitting} /><Field control={form.control} name="confirmPassword" label="Confirm password" placeholder="Enter it again" password autoComplete="off" editable={!form.formState.isSubmitting} /><Button secondary loading={generating} onPress={() => { void generatePassword(); }}>Generate secure password</Button><Text style={{ color: t.muted, fontSize: 12, lineHeight: 19 }}>Save and share this password privately before creating the customer. It will not be shown again.</Text></>}
              <Notice>{error}</Notice>
              {existingCustomer && <Button secondary onPress={() => router.replace('/owner/customers')}>Find existing customer</Button>}
              <Button icon="person-add-outline" loading={form.formState.isSubmitting} onPress={() => { void submit(); }}>Create customer</Button>
            </>}
          </View>
        </Animated.View>
      </ScrollView>
    </KeyboardAvoidingView>
  </SafeAreaView>;
}
