import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function makeMemoryStorage() {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => {
      store.clear();
    },
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

describe('shell state persistence', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', makeMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ignores stale railPinned in outpost.shell localStorage while preserving sidebarOpen', async () => {
    localStorage.setItem(
      'outpost.shell',
      JSON.stringify({ state: { railPinned: true, sidebarOpen: false }, version: 0 }),
    );

    const { useShellState } = await import('./state');
    const state = useShellState.getState() as unknown as Record<string, unknown>;

    expect(state.sidebarOpen).toBe(false);
    expect('railPinned' in state).toBe(false);
    expect('toggleRail' in state).toBe(false);

    // Updating sidebarOpen rewrites persisted storage with only sidebarOpen.
    useShellState.getState().setSidebarOpen(true);
    const saved = JSON.parse(localStorage.getItem('outpost.shell') ?? '{}') as {
      state?: Record<string, unknown>;
    };
    expect(saved.state).toEqual({ sidebarOpen: true });
  });

  it('falls back safely when outpost.shell holds only retired or malformed keys', async () => {
    localStorage.setItem(
      'outpost.shell',
      JSON.stringify({ state: { railPinned: true, sidebarOpen: 'invalid' }, version: 0 }),
    );

    const { useShellState } = await import('./state');
    const state = useShellState.getState() as unknown as Record<string, unknown>;

    expect(state.sidebarOpen).toBe(true);
    expect('railPinned' in state).toBe(false);
  });

  it('skips reading and writing outpost.shell when persistent browser storage is disallowed', async () => {
    const { resetForTesting, workspaceSessionHost } = await import('../session/host');
    const session = workspaceSessionHost.openSession({
      userID: 'usr_shared',
      isSharedDevice: true,
      transport: { queryClient: new QueryClient() },
    });
    try {
      const preExisting = JSON.stringify({ state: { sidebarOpen: false }, version: 0 });
      localStorage.setItem('outpost.shell', preExisting);

      const { useShellState } = await import('./state');
      // Skips reading persisted outpost.shell while persistent storage is disallowed.
      expect(useShellState.getState().sidebarOpen).toBe(true);

      // Skips writing updates back to localStorage.
      useShellState.getState().setSidebarOpen(false);
      expect(useShellState.getState().sidebarOpen).toBe(false);
      expect(localStorage.getItem('outpost.shell')).toBe(preExisting);

      localStorage.removeItem('outpost.shell');
      useShellState.getState().setSidebarOpen(true);
      expect(localStorage.getItem('outpost.shell')).toBeNull();
    } finally {
      session.dispose();
      resetForTesting();
    }
  });
});
