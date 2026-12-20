import { Redirect } from 'expo-router';
import { useAuth, accountRoute } from '../src/features/auth/provider';
import { LoadingScreen } from '../src/components/ui';
export default function Index() {
  const auth = useAuth();
  if (auth.status === 'loading') return <LoadingScreen />;
  if (auth.challenge) return <Redirect href="/mfa" />;
  return <Redirect href={auth.user && auth.status === 'authenticated' ? accountRoute(auth.user.role) : '/login'} />;
}

