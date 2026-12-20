import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import * as SecureStore from 'expo-secure-store';
import { ActivityIndicator, AppState, KeyboardAvoidingView, Modal, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { useTheme } from '../../theme';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SessionManager } from './session';
import type { MfaChallenge } from './types';
import { request } from '../../services/api';

const REFRESH_KEY = 'wifi-app.refresh-token';
const nativeStorage = {
  get: () => SecureStore.getItemAsync(REFRESH_KEY),
  set: (token: string) => SecureStore.setItemAsync(REFRESH_KEY, token, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }),
  remove: () => SecureStore.deleteItemAsync(REFRESH_KEY),
};
// SecureStore is native-only. Keep the browser's refresh token in memory for this page.
let webRefreshToken: string | null = null;
const webStorage = {
  get: async () => webRefreshToken,
  set: async (token: string) => { webRefreshToken = token; },
  remove: async () => { webRefreshToken = null; },
};
export const session = new SessionManager(request, Platform.OS === 'web' ? webStorage : nativeStorage);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const Context = createContext<{
  challenge: MfaChallenge | null;
  setChallenge(value: MfaChallenge | null): void;
  recoveryCodes: string[];
  setRecoveryCodes(value: string[]): void;
} | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const theme = useTheme();
  const pending = useRef<{ promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | null>(null);
  const [showPassword, setShowPassword] = useState(false); const [password, setPassword] = useState(''); const [passwordBusy, setPasswordBusy] = useState(false); const [passwordError, setPasswordError] = useState('');
  const [challenge, setChallenge] = useState<MfaChallenge | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  useEffect(() => {
    session.requestPasswordVerification = () => {
      if (pending.current) return pending.current.promise;
      let resolve!: () => void; let reject!: (error: Error) => void;
      const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail; });
      pending.current = { promise, resolve, reject }; setPassword(''); setPasswordError(''); setShowPassword(true); return promise;
    };
    return () => { session.requestPasswordVerification = null; pending.current?.reject(new Error('Password verification cancelled.')); pending.current = null; };
  }, []);
  const cancelPassword = () => { if (passwordBusy) return; const waiting = pending.current; pending.current = null; setPassword(''); setShowPassword(false); waiting?.reject(new Error('Password verification cancelled.')); };
  const verifyPassword = async () => { if (!password || passwordBusy) return; setPasswordBusy(true); setPasswordError(''); try { await session.authenticated('/auth/verify-password', { body: { password } }); const waiting = pending.current; pending.current = null; setPassword(''); setShowPassword(false); waiting?.resolve(); } catch { setPasswordError('Password verification failed. Check your password or try again later.'); } finally { setPasswordBusy(false); } };
  useEffect(() => {
    void session.restore();
    let previousUser: string | undefined;
    const unsubscribe = session.subscribe(() => {
      const state = session.getSnapshot();
      const userKey = state.user ? state.user.organizationId + ':' + state.user.id : undefined;
      if (userKey !== previousUser) queryClient.clear();
      previousUser = userKey;
      if (state.status !== 'authenticated') { setRecoveryCodes([]); if (pending.current) { pending.current.reject(new Error('Session ended.')); pending.current = null; setPassword(''); setShowPassword(false); } }
    });
    // Re-check server-side revocation whenever the app returns to the foreground.
    const appState = AppState.addEventListener('change', (state) => {
      if (Platform.OS !== 'web') focusManager.setFocused(state === 'active');
      if (state === 'active' && session.getSnapshot().status === 'authenticated') {
        void session.authenticated('/auth/me').catch(() => undefined);
      }
    });
    return () => { unsubscribe(); appState.remove(); };
  }, []);
  return <QueryClientProvider client={queryClient}><Context.Provider value={{ challenge, setChallenge, recoveryCodes, setRecoveryCodes }}>{children}<Modal visible={showPassword} transparent animationType="fade" onRequestClose={cancelPassword}><KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#07162BCC' }}><View style={{ padding: 22, borderRadius: 20, backgroundColor: theme.surface, gap: 14 }}><Text accessibilityRole="header" style={{ color: theme.text, fontSize: 20, fontWeight: '800' }}>Confirm your password</Text><Text style={{ color: theme.muted, lineHeight: 20 }}>Verify your identity to complete this sensitive action.</Text><TextInput accessibilityLabel="Owner password" secureTextEntry autoComplete="current-password" value={password} onChangeText={setPassword} editable={!passwordBusy} placeholder="Your password" placeholderTextColor={theme.muted} style={{ color: theme.text, backgroundColor: theme.background, borderColor: theme.border, borderWidth: 1, borderRadius: 12, minHeight: 50, paddingHorizontal: 14 }} />{!!passwordError && <Text accessibilityLiveRegion="polite" style={{ color: theme.error }}>{passwordError}</Text>}<View style={{ flexDirection: 'row', gap: 10 }}><Pressable accessibilityRole="button" disabled={passwordBusy} onPress={cancelPassword} style={{ flex: 1, padding: 14, alignItems: 'center', borderRadius: 12, backgroundColor: theme.inset }}><Text style={{ color: theme.text, fontWeight: '700' }}>Cancel</Text></Pressable><Pressable accessibilityRole="button" disabled={passwordBusy || !password} onPress={() => { void verifyPassword(); }} style={{ flex: 1, padding: 14, alignItems: 'center', borderRadius: 12, backgroundColor: theme.accent, opacity: passwordBusy || !password ? 0.6 : 1 }}>{passwordBusy ? <ActivityIndicator color="#fff" /> : <Text style={{ color: '#fff', fontWeight: '700' }}>Verify</Text>}</Pressable></View></View></KeyboardAvoidingView></Modal></Context.Provider></QueryClientProvider>;
}
export function useAuth() {
  const context = useContext(Context);
  if (!context) throw new Error('AuthProvider is required');
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  return { ...state, ...context, session };
}
export function accountRoute(role: 'OWNER' | 'CUSTOMER') {
  return role === 'OWNER' ? '/owner/dashboard' as const : '/customer/dashboard' as const;
}

