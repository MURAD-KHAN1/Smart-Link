import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AuthProvider, useAuth } from '../src/features/auth/provider';
import { LoadingScreen } from '../src/components/ui';
import { useTheme } from '../src/theme';

function Navigation() {
  const auth = useAuth();
  const t = useTheme();
  if (auth.status === 'loading') return <LoadingScreen />;
  const signedIn = auth.status === 'authenticated';
  return <><StatusBar style={t.isDark ? 'light' : 'dark'} /><Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: t.background } }}><Stack.Screen name="index" /><Stack.Screen name="verify-email" /><Stack.Protected guard={!signedIn}><Stack.Screen name="login" /><Stack.Screen name="activate" /><Stack.Screen name="forgot-password" /><Stack.Screen name="owner-recovery" /><Stack.Screen name="reset-password" /></Stack.Protected><Stack.Screen name="mfa" /><Stack.Protected guard={signedIn && auth.user?.role === 'OWNER'}><Stack.Screen name="owner" /></Stack.Protected><Stack.Protected guard={signedIn && auth.user?.role === 'CUSTOMER'}><Stack.Screen name="customer" /></Stack.Protected></Stack></>;
}
export default function RootLayout() {
  return <SafeAreaProvider><AuthProvider><Navigation /></AuthProvider></SafeAreaProvider>;
}

