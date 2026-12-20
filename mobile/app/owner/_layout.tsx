import { Ionicons } from '@expo/vector-icons';
import { Redirect, Stack, usePathname, useRouter } from 'expo-router';
import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { accountRoute, useAuth } from '../../src/features/auth/provider';
import { useReducedMotion, useTheme } from '../../src/theme';
import { NavigationBar } from '../../src/components/navigation-bar';
import { showAdvancedFinance } from '../../src/presentation';

type IconName = React.ComponentProps<typeof Ionicons>['name'];

export default function OwnerLayout() {
  const auth = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const reduced = useReducedMotion();
  const theme = useTheme();
  const [moreOpen, setMoreOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const menuItems: { label: string; icon: IconName; onPress: () => void }[] = [
    { label: 'Internet Packages', icon: 'layers-outline', onPress: () => router.push('/owner/packages') },
    { label: 'Subscriptions', icon: 'time-outline', onPress: () => router.push('/owner/subscription') },
    { label: 'Billing', icon: 'card-outline', onPress: () => router.push({ pathname: '/owner/finance', params: { tab: 'Invoices' } }) },
    { label: 'Payment Requests', icon: 'receipt-outline', onPress: () => router.push({ pathname: '/owner/finance', params: { tab: 'Requests' } }) },
    { label: 'Payment History', icon: 'list-outline', onPress: () => router.push({ pathname: '/owner/finance', params: { tab: 'Payments' } }) },
    { label: 'Financial Reports', icon: 'bar-chart-outline', onPress: () => router.push({ pathname: '/owner/finance', params: { tab: 'Reports' } }) },
    { label: 'Business Settings', icon: 'business-outline', onPress: () => router.push('/owner/business') },
    { label: 'Payment Settings', icon: 'card-outline', onPress: () => router.push({ pathname: '/owner/finance', params: { tab: 'Settings' } }) },
    { label: 'Profile Settings', icon: 'person-circle-outline', onPress: () => router.push('/owner/profile') },
  ];
  if (showAdvancedFinance) menuItems.push({ label: 'Financial Documents', icon: 'document-text-outline', onPress: () => router.push('/owner/reports') });
  const signOut = async () => {
    setLogoutBusy(true);
    setLogoutError('');
    try {
      await auth.session.logout(false);
      setMoreOpen(false);
    } catch (error) {
      setLogoutError(error instanceof Error ? error.message : 'Sign out could not be completed.');
    } finally {
      setLogoutBusy(false);
    }
  };
  if (!auth.user || auth.status !== 'authenticated') return <Redirect href="/login" />;
  if (auth.user.role !== 'OWNER') return <Redirect href={accountRoute(auth.user.role)} />;
  const selectedCustomers = ['/owner/customers', '/owner/add-customer', '/owner/edit-customer', '/owner/customer-profile', '/owner/archived-customers'].includes(pathname);
  const selectedDashboard = !moreOpen && pathname === '/owner/dashboard';
  const selectedMore = moreOpen || (pathname !== '/owner/dashboard' && !selectedCustomers);
  return <View style={{ flex: 1, backgroundColor: theme.background }}>
    <View style={styles.screen}>
      <Stack screenOptions={{ headerShown: false, animation: reduced === false ? 'fade' : 'none', contentStyle: { backgroundColor: theme.background } }}>
        <Stack.Protected guard={showAdvancedFinance}><Stack.Screen name="reports" /></Stack.Protected>
      </Stack>
    </View>
    <NavigationBar label="Owner navigation" items={[
      { label: 'Dashboard', icon: 'home-outline', selected: selectedDashboard, onPress: () => { if (!selectedDashboard) router.replace('/owner/dashboard'); } },
      { label: 'Customers', icon: 'people-outline', selected: !moreOpen && selectedCustomers, onPress: () => { if (pathname !== '/owner/customers') router.replace('/owner/customers'); } },
      { label: 'More', accessibilityLabel: 'More owner modules', icon: 'ellipsis-horizontal-circle-outline', selected: selectedMore, expanded: moreOpen, onPress: () => { setLogoutError(''); setMoreOpen(true); } },
    ]} />
    <Modal visible={moreOpen} transparent animationType={reduced === false ? "slide" : "none"} onRequestClose={() => setMoreOpen(false)}>
      <View style={styles.backdrop}>
        <Pressable accessibilityRole="button" accessibilityLabel="Close menu" onPress={() => setMoreOpen(false)} style={StyleSheet.absoluteFill} />
        <SafeAreaView edges={['bottom', 'left', 'right']} style={[styles.sheet, { backgroundColor: theme.surface, borderColor: theme.border }]}>
          <View style={styles.sheetHeader}>
            <View>
              <Text style={{ color: theme.text, fontSize: 20, fontWeight: '800' }}>More</Text>
              <Text style={{ color: theme.muted, marginTop: 3 }}>Owner tools and settings</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Close menu" onPress={() => setMoreOpen(false)} hitSlop={10}>
              <Ionicons name="close-circle-outline" size={26} color={theme.muted} />
            </Pressable>
          </View>
          <ScrollView style={styles.menuScroll} contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 12 }}>
            {menuItems.map((item) => <Pressable key={item.label} accessibilityRole="button" accessibilityLabel={item.label} onPress={() => { setMoreOpen(false); item.onPress(); }} style={[styles.menuItem, { borderBottomColor: theme.border }]}>
              <Ionicons name={item.icon} size={20} color={theme.accent} />
              <Text style={{ flex: 1, color: theme.text, fontWeight: '600' }}>{item.label}</Text>
              <Ionicons name="chevron-forward" size={17} color={theme.muted} />
            </Pressable>)}
            {!!logoutError && <Text accessibilityLiveRegion="polite" style={{ color: theme.error, paddingVertical: 10 }}>{logoutError}</Text>}
            <Pressable accessibilityRole="button" disabled={logoutBusy} onPress={() => { void signOut(); }} style={[styles.menuItem, { borderBottomColor: theme.border, opacity: logoutBusy ? 0.6 : 1 }]}>
              <Ionicons name="log-out-outline" size={20} color={theme.error} />
              <Text style={{ flex: 1, color: theme.error, fontWeight: '700' }}>{logoutBusy ? 'Signing out…' : 'Logout'}</Text>
            </Pressable>
          </ScrollView>
        </SafeAreaView>
      </View>
    </Modal>
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, minHeight: 0 },
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: '#07162B88' },
  sheet: { height: '85%', width: '100%', maxWidth: 640, alignSelf: 'center', borderTopLeftRadius: 22, borderTopRightRadius: 22, borderTopWidth: StyleSheet.hairlineWidth },
  sheetHeader: { flexDirection: 'row', flexShrink: 0, alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingTop: 22, paddingBottom: 12 },
  menuScroll: { flex: 1, minHeight: 0 },
  menuItem: { minHeight: 50, flexDirection: 'row', alignItems: 'center', gap: 13, borderBottomWidth: StyleSheet.hairlineWidth },
});

