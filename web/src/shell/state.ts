import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/*
 * Mail, Notes and Drive need the width, so there the navigation rail shows
 * icons only unless the user pins it open. Elsewhere it shows labels unless
 * the user collapses it. Both choices are remembered.
 */
export const compactRailPaths = ['/mail', '/notes', '/drive'] as const;

export function isCompactRailPath(path: string) {
  return compactRailPaths.some((prefix) => path === prefix || path.startsWith(prefix + '/'));
}

interface ShellState {
  railExpanded: boolean;
  /** Whether the rail is pinned open in Mail, Notes and Drive. */
  railPinned: boolean;
  sidebarOpen: boolean;
  overlay: 'palette' | 'shortcuts' | null;
  /** Toggles the choice that applies on `path`. */
  toggleRail: (path: string) => void;
  setSidebarOpen: (open: boolean) => void;
  setOverlay: (overlay: ShellState['overlay']) => void;
}

export const useShellState = create<ShellState>()(persist(
  (set) => ({
    railExpanded: true,
    railPinned: false,
    sidebarOpen: true,
    overlay: null,
    toggleRail: (path) => set((state) => isCompactRailPath(path)
      ? { railPinned: !state.railPinned }
      : { railExpanded: !state.railExpanded }),
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setOverlay: (overlay) => set({ overlay }),
  }),
  {
    name: 'outpost.shell',
    storage: createJSONStorage(() => localStorage),
    partialize: ({ railExpanded, railPinned, sidebarOpen }) => ({ railExpanded, railPinned, sidebarOpen }),
  },
));

/** Whether the rail shows labels on `path`. */
export function useRailExpanded(path: string) {
  return useShellState((state) => isCompactRailPath(path) ? state.railPinned : state.railExpanded);
}
