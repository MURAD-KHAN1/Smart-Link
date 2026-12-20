import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { useLocalSearchParams } from 'expo-router';

export function useAccountLinkToken() {
  const { token } = useLocalSearchParams<{ token?: string | string[] }>();
  const [fragmentToken] = useState(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return '';
    const candidate = new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
    return /^[A-Za-z0-9_-]{40,256}$/.test(candidate) ? candidate : '';
  });
  useEffect(() => {
    if (fragmentToken) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  }, [fragmentToken]);
  return fragmentToken || (typeof token === 'string' ? token : '');
}
