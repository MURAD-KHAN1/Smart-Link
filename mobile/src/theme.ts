import { useEffect, useState } from 'react';
import { AccessibilityInfo, useColorScheme } from 'react-native';
import { usePreferences } from './state/preferences';
const light = {
  background: '#F2F6F6', surface: '#FFFFFF', inset: '#EAF3F1', text: '#102238',
  muted: '#47616B', border: '#CADBD9', accent: '#09645E', accentText: '#FFFFFF',
  error: '#B42337', errorBg: '#FFF0F1', success: '#146443', successBg: '#E6F6EE', navy: '#0B2035',
};
const dark = {
  background: '#091827', surface: '#10283B', inset: '#163448', text: '#EEF8F7',
  muted: '#B3CACA', border: '#355162', accent: '#70DFCB', accentText: '#092A30',
  error: '#FFB0B8', errorBg: '#3E1D2D', success: '#87E0B7', successBg: '#13362E', navy: '#0B2035',
};
export const brandGradient = ['#0B2035', '#104151', '#0C625A'] as const;

export function useReducedMotion() {
  const [reduced, setReduced] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    let changed = false;
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      changed = true;
      setReduced(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(value => {
      if (active && !changed) setReduced(value);
    }).catch(() => { if (active && !changed) setReduced(true); });
    return () => { active = false; subscription.remove(); };
  }, []);
  return reduced;
}
export function useTheme() {
  const system = useColorScheme();
  const appearance = usePreferences((s) => s.appearance);
  const isDark = appearance === 'dark' || (appearance === 'system' && system === 'dark');
  return { ...isDark ? dark : light, isDark };
}

