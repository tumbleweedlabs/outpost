import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { SearchPillar } from './search-entries';

interface ShellState {
  /**
   * Whether the Navigation Rail is pinned open, showing each Pillar's name
   * beside its icon. Unpinned, it shows icons only. One choice for every
   * page, remembered on this device.
   */
  railPinned: boolean;
  sidebarOpen: boolean;
  /**
   * Whether the non-modal contextual `?` shortcut card is open. Pillar
   * shortcuts remain live while the card is visible.
   */
  shortcutCardOpen: boolean;
  /**
   * Monotonic counter incremented whenever a keyboard shortcut (Cmd/Ctrl+K or
   * `/`) asks the persistent Workspace Header search combobox to focus & open.
   */
  searchFocusRequest: number;
  /**
   * Optional Pillar scope requested by `focusHeaderSearch` (null = unscoped
   * Cmd/Ctrl+K; a SearchPillar pre-scopes the bar for `/`).
   */
  searchRequestedScope: SearchPillar | null;
  toggleRail: () => void;
  setSidebarOpen: (open: boolean) => void;
  setShortcutCardOpen: (open: boolean) => void;
  toggleShortcutCard: () => void;
  focusHeaderSearch: (scope?: SearchPillar | null) => void;
}

export const useShellState = create<ShellState>()(persist(
  (set) => ({
    railPinned: false,
    sidebarOpen: true,
    shortcutCardOpen: false,
    searchFocusRequest: 0,
    searchRequestedScope: null,
    toggleRail: () => set((state) => ({ railPinned: !state.railPinned })),
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setShortcutCardOpen: (shortcutCardOpen) => set({ shortcutCardOpen }),
    toggleShortcutCard: () => set((state) => ({ shortcutCardOpen: !state.shortcutCardOpen })),
    focusHeaderSearch: (scope = null) => set((state) => ({
      searchFocusRequest: state.searchFocusRequest + 1,
      searchRequestedScope: scope,
      shortcutCardOpen: false,
    })),
  }),
  {
    name: 'outpost.shell',
    storage: createJSONStorage(() => localStorage),
    partialize: ({ railPinned, sidebarOpen }) => ({ railPinned, sidebarOpen }),
  },
));
