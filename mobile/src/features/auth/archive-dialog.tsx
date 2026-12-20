import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, Animated, KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from './provider';
import { customerReference } from './customer-reference';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../services/api';
import { useTheme } from '../../theme';

type Customer = { id: string; name: string };
export function ArchiveDialog({ customer, action, onClose, onComplete }: { customer: Customer | null; action: 'archive' | 'restore' | 'block' | 'unblock'; onClose: () => void; onComplete: () => void }) {
  const t = useTheme(); const auth = useAuth(); const fade = useRef(new Animated.Value(0)).current;
  const cache = useQueryClient();
  const destructive = action === 'archive' || action === 'block';
  const labels = { archive: 'Archive', restore: 'Restore', block: 'Block', unblock: 'Unblock' } as const;
  const explanations = {
    archive: 'This blocks sign-in and revokes existing sessions and invitations. Customer records are kept.',
    restore: 'The previous account status will be restored. Old sessions and invitations remain revoked.',
    block: 'This blocks sign-in and revokes existing sessions. Customer records are kept.',
    unblock: 'The previous account status will be restored. Existing sessions remain revoked.',
  };
  const [reason, setReason] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { if (!customer) return; let active = true; setReason(''); setError(''); AccessibilityInfo.isReduceMotionEnabled().then((reduced) => { if (!active) return; if (reduced) fade.setValue(1); else Animated.timing(fade, { toValue: 1, duration: 240, useNativeDriver: Platform.OS !== 'web' }).start(); }).catch(() => fade.setValue(1)); return () => { active = false; fade.setValue(0); }; }, [customer, fade]);
  const submit = async () => {
    if (reason.trim().length < 3) { setError('Enter a reason of at least 3 characters.'); return; }
    setBusy(true); setError('');
    try { await auth.session.authenticated('/auth/customers/' + customer!.id + '/' + action, { body: { reason: reason.trim() } }); void cache.invalidateQueries({ predicate: q => ['owner-customers', 'archived-customers', 'customer-stats', 'subscription-stats', 'subscription-customers', 'customer-profile', 'finance-customers'].includes(String(q.queryKey[0])), refetchType: 'none' }); onComplete(); }
    catch (e) { setError(e instanceof ApiError && e.status === 403 ? 'Your account cannot perform this action.' : e instanceof ApiError && e.status === 409 ? 'The customer status changed. Refresh and try again.' : 'The request could not be completed. Please try again.'); }
    finally { setBusy(false); }
  };
  if (!customer) return null;
  return <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 10 }}><KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, justifyContent: 'center', padding: 22, backgroundColor: '#07162BC4' }}><Animated.View style={{ opacity: fade, transform: [{ scale: fade.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) }], backgroundColor: t.surface, borderRadius: 22, padding: 22, gap: 15, maxWidth: 520, width: '100%', alignSelf: 'center' }}><View style={{ width: 45, height: 45, borderRadius: 15, backgroundColor: destructive ? t.errorBg : t.successBg, justifyContent: 'center', alignItems: 'center' }}><Ionicons name={destructive ? 'lock-closed-outline' : 'refresh-outline'} size={22} color={destructive ? t.error : t.success} /></View><Text accessibilityRole="header" style={{ color: t.text, fontWeight: '800', fontSize: 21 }}>{labels[action]} customer?</Text><Text style={{ color: t.text, fontWeight: '700' }}>{customer?.name}</Text><Text selectable style={{ color: t.muted, fontSize: 12 }}>Reference {customerReference(customer.id)}</Text><Text style={{ color: t.muted, lineHeight: 20 }}>{explanations[action]}</Text><Text style={{ color: t.text, fontWeight: '700' }}>Reason</Text><TextInput accessibilityLabel={labels[action] + ' reason'} value={reason} onChangeText={setReason} editable={!busy} maxLength={500} multiline placeholder="Enter a reason" placeholderTextColor={t.muted} style={{ minHeight: 75, textAlignVertical: 'top', padding: 12, color: t.text, backgroundColor: t.background, borderWidth: 1, borderColor: t.border, borderRadius: 12 }} />{!!error && <Text accessibilityLiveRegion="polite" style={{ color: t.error }}>{error}</Text>}<View style={{ flexDirection: 'row', gap: 10 }}><Pressable accessibilityRole="button" disabled={busy} onPress={onClose} style={{ flex: 1, minHeight: 48, borderRadius: 12, backgroundColor: t.inset, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: t.text, fontWeight: '700' }}>Cancel</Text></Pressable><Pressable accessibilityRole="button" accessibilityState={{ disabled: busy, busy }} disabled={busy} onPress={() => { void submit(); }} style={{ flex: 1, minHeight: 48, borderRadius: 12, backgroundColor: destructive ? t.error : t.accent, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8 }}>{busy && <ActivityIndicator color="#fff" />}<Text style={{ color: '#fff', fontWeight: '700' }}>{labels[action]}</Text></Pressable></View></Animated.View></KeyboardAvoidingView></View>;
}
