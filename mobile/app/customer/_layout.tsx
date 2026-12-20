import { Redirect, Stack, usePathname, useRouter } from 'expo-router';
import { View } from 'react-native';
import { accountRoute, useAuth } from '../../src/features/auth/provider';
import { NavigationBar } from '../../src/components/navigation-bar';
import { useReducedMotion, useTheme } from '../../src/theme';
export default function CustomerLayout() {
  const auth = useAuth();
  const t = useTheme();
  const reduced = useReducedMotion();
  const router = useRouter();
  const pathname = usePathname();
  if (!auth.user || auth.status !== 'authenticated') return <Redirect href="/login" />;
  if (auth.user.role !== 'CUSTOMER') return <Redirect href={accountRoute(auth.user.role)} />;
  return <View style={{ flex: 1, backgroundColor: t.background }}>
    <View style={{ flex: 1, minHeight: 0 }}><Stack screenOptions={{ headerShown: false,
      animation: reduced === false ? 'fade' : 'none', contentStyle: { backgroundColor: t.background } }} /></View>
    <NavigationBar label="Customer navigation" items={[
      { label: 'Dashboard', icon: 'home-outline', selected: pathname === '/customer/dashboard', onPress: () => { if (pathname !== '/customer/dashboard') router.replace('/customer/dashboard'); } },
      { label: 'Billing', icon: 'card-outline', selected: pathname === '/customer/finance', onPress: () => { if (pathname !== '/customer/finance') router.push('/customer/finance'); } },
    ]} />
  </View>;
}

