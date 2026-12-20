import { create } from 'zustand';
type Appearance = 'system' | 'light' | 'dark';
// Non-sensitive display preferences only. Authentication never enters this store.
export const usePreferences = create<{ appearance: Appearance; setAppearance(value: Appearance): void }>((set) => ({
  appearance: 'system',
  setAppearance: (appearance) => set({ appearance }),
}));

