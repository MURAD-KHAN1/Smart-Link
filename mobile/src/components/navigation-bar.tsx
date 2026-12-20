import type { ComponentProps } from 'react';
import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../theme';

type Item = {
  label: string;
  icon: ComponentProps<typeof Ionicons>['name'];
  selected: boolean;
  onPress(): void;
  accessibilityLabel?: string;
  expanded?: boolean;
};

export function NavigationBar({ label, items }: { label: string; items: Item[] }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  return <View accessibilityLabel={label} style={[styles.bar, { backgroundColor: t.surface, borderTopColor: t.border,
    paddingBottom: Math.max(insets.bottom, 8), paddingLeft: Math.max(insets.left, 12), paddingRight: Math.max(insets.right, 12) }]}>
    <View style={styles.content}>
      {items.map(item => <Pressable key={item.label} accessibilityRole="button" accessibilityLabel={item.accessibilityLabel ?? item.label}
        accessibilityState={{ selected: item.selected, expanded: item.expanded }} onPress={item.onPress}
        style={({ pressed }) => [styles.tab, { backgroundColor: item.selected || pressed ? t.inset : 'transparent' }]}>
        <Ionicons name={item.icon} size={21} color={item.selected ? t.accent : t.muted} />
        <Text style={[styles.label, { color: item.selected ? t.accent : t.muted }]}>{item.label}</Text>
      </Pressable>)}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  bar: { flexShrink: 0, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 7 },
  content: { flexDirection: 'row', width: '100%', maxWidth: 560, alignSelf: 'center', gap: 8 },
  tab: { flex: 1, minWidth: 0, minHeight: 48, paddingVertical: 4, borderRadius: 14, alignItems: 'center', justifyContent: 'center', gap: 3 },
  label: { fontSize: 12, fontWeight: '800', textAlign: 'center' },
});
