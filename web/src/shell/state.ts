import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

interface ShellState {
  /**
   * Whether the Navigation Rail is pinned open, showing each Pillar's name
   * beside its icon. Unpinned, it shows icons only. One choice for every
   * page, remembered on this device.
   */
  railPinned: boolean;
  sidebarOpen: boolean;
  overlay: 'palette' | null;
  /**
   * Whether the non-modal contextual `?` shortcut card is open. Kept separate
   * from `overlay` so Pillar shortcuts remain live while the card is visible.
   */
  shortcutCardOpen: boolean;
  toggleRail: () => void;
  setSidebarOpen: (open: boolean) => void;
  setOverlay: (overlay: ShellState['overlay']) => void;
  setShortcutCardOpen: (open: boolean) => void;
  toggleShortcutCard: () => void;
}

export const useShellState = create<ShellState>()(persist(
  (set) => ({
    railPinned: false,
    sidebarOpen: true,
    overlay: null,
    shortcutCardOpen: false,
    toggleRail: () => set((state) => ({ railPinned: !state.railPinned })),
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setOverlay: (overlay) => set((state) => ({
      overlay,
      shortcutCardOpen: overlay !== null ? false : state.shortcutCardOpen,
    })),
    setShortcutCardOpen: (shortcutCardOpen) => set({ shortcutCardOpen }),
    toggleShortcutCard: () => set((state) => ({ shortcutCardOpen: !state.shortcutCardOpen })),
  }),
  {
    name: 'outpost.shell',
    storage: createJSONStorage(() => localStorage),
    partialize: ({ railPinned, sidebarOpen }) => ({ railPinned, sidebarOpen }),
  },
));
