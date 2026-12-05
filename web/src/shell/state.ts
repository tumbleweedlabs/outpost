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
  overlay: 'palette' | 'shortcuts' | null;
  toggleRail: () => void;
  setSidebarOpen: (open: boolean) => void;
  setOverlay: (overlay: ShellState['overlay']) => void;
}

export const useShellState = create<ShellState>()(persist(
  (set) => ({
    railPinned: false,
    sidebarOpen: true,
    overlay: null,
    toggleRail: () => set((state) => ({ railPinned: !state.railPinned })),
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setOverlay: (overlay) => set({ overlay }),
  }),
  {
    name: 'outpost.shell',
    storage: createJSONStorage(() => localStorage),
    partialize: ({ railPinned, sidebarOpen }) => ({ railPinned, sidebarOpen }),
  },
));
