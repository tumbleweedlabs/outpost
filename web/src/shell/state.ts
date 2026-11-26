import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

interface ShellState {
  railExpanded: boolean;
  sidebarOpen: boolean;
  overlay: 'palette' | 'shortcuts' | null;
  toggleRail: () => void;
  setSidebarOpen: (open: boolean) => void;
  setOverlay: (overlay: ShellState['overlay']) => void;
}

export const useShellState = create<ShellState>()(persist(
  (set) => ({
    railExpanded: true,
    sidebarOpen: true,
    overlay: null,
    toggleRail: () => set((state) => ({ railExpanded: !state.railExpanded })),
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setOverlay: (overlay) => set({ overlay }),
  }),
  {
    name: 'outpost.shell',
    storage: createJSONStorage(() => localStorage),
    partialize: ({ railExpanded, sidebarOpen }) => ({ railExpanded, sidebarOpen }),
  },
));
