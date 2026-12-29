import { QueryClient, QueryClientContext, QueryClientProvider } from '@tanstack/react-query';
import React, {
  isValidElement,
  type Context,
  type DependencyList,
  type EffectCallback,
  type ReactElement,
  type ReactNode,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MailAccount } from '../mail/api';
import { getSearchArchiveView, MailSearchAll, patchAccountInCache } from './mail-search-all';

// Persistent Hook-order-enforcing mount runtime using React's hook dispatcher
// so MailSearchAll (and every real custom hook it calls, including TanStack
// Query and usePhoneNativeDialog) can be re-rendered across account protocol
// transitions (POP3 <-> IMAP) on the same mounted component instance in Node
// Vitest, failing immediately if Hook order or count ever diverges.
type EffectRecord = {
  deps?: DependencyList;
  cleanup?: void | (() => void);
  pending?: EffectCallback;
};

type HookMount = {
  queryClient: QueryClient;
  slots: unknown[];
  order: string[];
  hasRendered: boolean;
  cursor: number;
  effects: Map<number, EffectRecord>;
  layoutEffects: Map<number, EffectRecord>;
};

type ReactInternals = { H: Record<string, unknown> | null };

function getReactInternals(): ReactInternals {
  return (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: ReactInternals;
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
}

function depsChanged(prev?: DependencyList, next?: DependencyList): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function advanceHook(mount: HookMount, kind: string): number {
  const index = mount.cursor++;
  if (!mount.hasRendered) {
    mount.order.push(kind);
  } else if (mount.order[index] !== kind) {
    throw new Error(
      `Hook order violation at index ${index}: expected ${mount.order[index] ?? 'none'}, got ${kind}`,
    );
  }
  return index;
}

function createDispatcher(mount: HookMount): Record<string, unknown> {
  return {
    useContext<T>(context: Context<T>): T {
      advanceHook(mount, 'useContext');
      if ((context as unknown) === (QueryClientContext as unknown)) {
        return mount.queryClient as unknown as T;
      }
      return (context as unknown as { _currentValue: T })._currentValue;
    },
    useState<T>(initialState?: T | (() => T)) {
      const index = advanceHook(mount, 'useState');
      if (!(index in mount.slots)) {
        mount.slots[index] =
          typeof initialState === 'function' ? (initialState as () => T)() : initialState;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        mount.slots[index] =
          typeof next === 'function' ? (next as (prev: T) => T)(mount.slots[index] as T) : next;
      };
      return [mount.slots[index] as T, setState] as const;
    },
    useRef<T>(initialValue?: T) {
      const index = advanceHook(mount, 'useRef');
      if (!(index in mount.slots)) {
        mount.slots[index] = { current: initialValue };
      }
      return mount.slots[index] as { current: T };
    },
    useId() {
      const index = advanceHook(mount, 'useId');
      if (!(index in mount.slots)) {
        mount.slots[index] = `:r${index}:`;
      }
      return mount.slots[index] as string;
    },
    useCallback<T extends (...args: never[]) => unknown>(callback: T, deps: DependencyList): T {
      const index = advanceHook(mount, 'useCallback');
      const existing = mount.slots[index] as { value: T; deps: DependencyList } | undefined;
      if (!existing || depsChanged(existing.deps, deps)) {
        mount.slots[index] = { value: callback, deps };
      }
      return (mount.slots[index] as { value: T }).value;
    },
    useMemo<T>(factory: () => T, deps: DependencyList): T {
      const index = advanceHook(mount, 'useMemo');
      const existing = mount.slots[index] as { value: T; deps: DependencyList } | undefined;
      if (!existing || depsChanged(existing.deps, deps)) {
        mount.slots[index] = { value: factory(), deps };
      }
      return (mount.slots[index] as { value: T }).value;
    },
    useEffect(effect: EffectCallback, deps?: DependencyList) {
      const index = advanceHook(mount, 'useEffect');
      const record = mount.effects.get(index);
      if (!record || depsChanged(record.deps, deps)) {
        mount.effects.set(index, { deps, cleanup: record?.cleanup, pending: effect });
      }
    },
    useLayoutEffect(effect: EffectCallback, deps?: DependencyList) {
      const index = advanceHook(mount, 'useLayoutEffect');
      const record = mount.layoutEffects.get(index);
      if (!record || depsChanged(record.deps, deps)) {
        mount.layoutEffects.set(index, { deps, cleanup: record?.cleanup, pending: effect });
      }
    },
    useSyncExternalStore<T>(
      _subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ): T {
      advanceHook(mount, 'useSyncExternalStore');
      return (getServerSnapshot ?? getSnapshot)();
    },
    useDebugValue() {
      advanceHook(mount, 'useDebugValue');
    },
  };
}

type ElementProps = Record<string, unknown> & { children?: ReactNode };

function collectElements(
  node: ReactNode,
  out: ReactElement<ElementProps>[] = [],
): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
  } else if (isValidElement<ElementProps>(node)) {
    out.push(node);
    collectElements(node.props.children, out);
  }
  return out;
}

function flushEffectMap(effects: Map<number, EffectRecord>) {
  for (const record of effects.values()) {
    if (!record.pending) continue;
    if (typeof record.cleanup === 'function') {
      record.cleanup();
    }
    const run = record.pending;
    record.pending = undefined;
    record.cleanup = run();
  }
}

function mountMailSearchAll(initialProps: { userID: string; account: MailAccount }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mount: HookMount = {
    queryClient,
    slots: [],
    order: [],
    hasRendered: false,
    cursor: 0,
    effects: new Map(),
    layoutEffects: new Map(),
  };
  const dispatcher = createDispatcher(mount);
  let props = initialProps;
  let tree: ReactNode = null;

  function render(nextProps = props) {
    props = nextProps;
    mount.cursor = 0;
    const internals = getReactInternals();
    const prevH = internals.H;
    internals.H = dispatcher;
    try {
      tree = MailSearchAll(props);
      if (!mount.hasRendered) {
        mount.hasRendered = true;
      } else if (mount.cursor !== mount.order.length) {
        throw new Error(
          `Rendered ${mount.cursor < mount.order.length ? 'fewer' : 'more'} hooks than during the previous render: expected ${mount.order.length}, got ${mount.cursor}`,
        );
      }
    } finally {
      internals.H = prevH;
    }
    flushEffectMap(mount.layoutEffects);
    flushEffectMap(mount.effects);
  }

  render(initialProps);

  return {
    rerender: (nextProps: { userID: string; account: MailAccount }) => render(nextProps),
    tree: () => tree,
    elements: () => collectElements(tree),
    markup: () =>
      tree === null
        ? ''
        : renderToStaticMarkup(
            <QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>,
          ),
    hookCount: () => mount.order.length,
    hookOrder: () => [...mount.order],
    unmount: () => {
      for (const record of mount.layoutEffects.values()) {
        if (typeof record.cleanup === 'function') record.cleanup();
      }
      for (const record of mount.effects.values()) {
        if (typeof record.cleanup === 'function') record.cleanup();
      }
      mount.layoutEffects.clear();
      mount.effects.clear();
    },
  };
}

function renderWithQuery(node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function makeAccount(overrides: Partial<MailAccount> = {}): MailAccount {
  return {
    id: 'mac_1',
    name: 'Personal',
    email: 'alex@example.test',
    color: '#3b82f6',
    provider: 'generic',
    protocol: 'imap',
    auth_kind: 'password',
    state: 'ready',
    imap_host: '127.0.0.1',
    imap_port: 1143,
    imap_security: 'local_bridge',
    imap_username: 'alex@example.test',
    has_pinned_cert: false,
    has_smtp: false,
    saves_sent_mail: false,
    local_copy_window: '90d',
    search_all_mail: false,
    include_in_all_inboxes: true,
    plain_text_default: false,
    smtp_max_message_bytes: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    etag: 'W/"mac_1:1"',
    search_archive: { status: 'idle', indexed_count: 0, total_count: 0 },
    ...overrides,
  };
}

describe('getSearchArchiveView', () => {
  it('hides progress when search_all_mail is off and status is idle', () => {
    const view = getSearchArchiveView(false, { status: 'idle', indexed_count: 0, total_count: 0 });
    expect(view.visible).toBe(false);
    expect(view.announcement).toBe('');
    expect(view.bar).toEqual({ kind: 'none' });
  });

  it('shows indeterminate progress when enabled and running without a total yet', () => {
    const view = getSearchArchiveView(true, {
      status: 'running',
      indexed_count: 0,
      total_count: 0,
    });
    expect(view.visible).toBe(true);
    expect(view.tone).toBe('active');
    expect(view.label).toBe('Indexing older mail…');
    expect(view.announcement).toBe('Indexing older mail.');
    expect(view.bar).toEqual({ kind: 'indeterminate' });
  });

  it('shows determinate progress, clamps indexed_count, and keeps polite announcements stable across count ticks', () => {
    const tickA = getSearchArchiveView(true, {
      status: 'running',
      indexed_count: 42,
      total_count: 120,
    });
    const tickB = getSearchArchiveView(true, {
      status: 'running',
      indexed_count: 43,
      total_count: 120,
    });
    expect(tickA.visible).toBe(true);
    expect(tickA.tone).toBe('active');
    expect(tickA.label).toBe('Indexing older mail (42 of 120 messages)');
    expect(tickA.bar).toEqual({ kind: 'determinate', value: 42, max: 120 });
    expect(tickA.announcement).toBe('Indexing older mail.');
    expect(tickB.announcement).toBe(tickA.announcement);

    const clamped = getSearchArchiveView(true, {
      status: 'running',
      indexed_count: 150,
      total_count: 120,
    });
    expect(clamped.bar).toEqual({ kind: 'determinate', value: 120, max: 120 });
  });

  it('shows paused daily-budget state with warning tone and determinate bar when total is known', () => {
    const paused = getSearchArchiveView(true, {
      status: 'paused',
      indexed_count: 30,
      total_count: 100,
    });
    expect(paused.visible).toBe(true);
    expect(paused.tone).toBe('warn');
    expect(paused.label).toContain('Paused for today');
    expect(paused.label).toContain('30 of 100 messages');
    expect(paused.detail).toContain('Daily download limit reached');
    expect(paused.announcement).toBe('Indexing older mail paused for today.');
    expect(paused.bar).toEqual({ kind: 'determinate', value: 30, max: 100 });

    const pausedZero = getSearchArchiveView(true, {
      status: 'paused',
      indexed_count: 0,
      total_count: 0,
    });
    expect(pausedZero.tone).toBe('warn');
    expect(pausedZero.bar).toEqual({ kind: 'none' });
  });

  it('shows completed state cleanly without an active progress bar', () => {
    const done = getSearchArchiveView(true, {
      status: 'completed',
      indexed_count: 12,
      total_count: 12,
    });
    expect(done.visible).toBe(true);
    expect(done.tone).toBe('ok');
    expect(done.label).toBe('All older mail indexed (12 messages)');
    expect(done.announcement).toBe('All older mail is searchable.');
    expect(done.bar).toEqual({ kind: 'none' });

    const emptyDone = getSearchArchiveView(true, {
      status: 'completed',
      indexed_count: 0,
      total_count: 0,
    });
    expect(emptyDone.visible).toBe(true);
    expect(emptyDone.tone).toBe('ok');
    expect(emptyDone.label).toBe('All older mail is searchable');
  });

  it('distinguishes purging after turn-off from purging with pending re-backfill', () => {
    const purgingOff = getSearchArchiveView(false, {
      status: 'purging',
      indexed_count: 0,
      total_count: 0,
    });
    expect(purgingOff.visible).toBe(true);
    expect(purgingOff.label).toBe('Removing archived search text…');
    expect(purgingOff.announcement).toBe('Removing archived search text.');
    expect(purgingOff.bar).toEqual({ kind: 'indeterminate' });

    const purgingReenable = getSearchArchiveView(true, {
      status: 'purging',
      indexed_count: 0,
      total_count: 0,
    });
    expect(purgingReenable.visible).toBe(true);
    expect(purgingReenable.label).toBe('Finishing cleanup before indexing starts…');
    expect(purgingReenable.announcement).toBe('Finishing cleanup before indexing starts.');
    expect(purgingReenable.bar).toEqual({ kind: 'indeterminate' });
  });
});

describe('patchAccountInCache', () => {
  it('replaces the matching account ETag and search_archive without altering sibling accounts', () => {
    const first = makeAccount({ id: 'mac_1', etag: 'W/"mac_1:1"' });
    const second = makeAccount({ id: 'mac_2', name: 'Work', etag: 'W/"mac_2:3"' });
    const updated = makeAccount({
      id: 'mac_1',
      etag: 'W/"mac_1:2"',
      search_all_mail: true,
      search_archive: { status: 'running', indexed_count: 5, total_count: 20 },
    });

    const next = patchAccountInCache([first, second], updated);
    expect(next).toEqual([updated, second]);
    expect(patchAccountInCache(undefined, updated)).toBeUndefined();
  });
});

describe('MailSearchAll markup', () => {
  it('renders nothing for POP3 accounts', () => {
    const pop3 = makeAccount({ protocol: 'pop3', provider: 'pop3', search_archive: undefined });
    expect(renderWithQuery(<MailSearchAll userID="usr_1" account={pop3} />)).toBe('');
  });

  it('renders the switch, plain-English copy, state-only live region, and native turn-off confirmation dialog for IMAP accounts', () => {
    const html = renderWithQuery(<MailSearchAll userID="usr_1" account={makeAccount()} />);

    expect(html).toContain('Make all mail searchable');
    expect(html).toContain('role="switch"');
    expect(html).toContain(
      'indexes plain text for older messages so full-text and semantic search find them without storing full messages on disk',
    );
    expect(html).toContain(
      'class="sr-only" role="status" aria-live="polite" data-testid="mail-search-all-live-mac_1"',
    );
    expect(html).not.toContain('data-testid="mail-search-all-progress-mac_1"');

    // Native modal <dialog> without redundant role="dialog" or aria-modal.
    expect(html).toContain('<dialog class="mail-search-all-dialog"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal');
    expect(html).toContain('Turn off Make all mail searchable?');
    expect(html).toContain(
      'remove archived plain text and semantic search entries for older messages',
    );
    expect(html).toContain('Message headers, folders, and recent local copies stay intact');
    expect(html).toContain('class="primary-button" data-tone="danger">Turn off</button>');
    expect(html).toContain('>Cancel</button>');
  });

  it('renders a determinate native <progress> bar outside the live region while running with counts', () => {
    const account = makeAccount({
      search_all_mail: true,
      search_archive: { status: 'running', indexed_count: 14, total_count: 50 },
    });
    const html = renderWithQuery(<MailSearchAll userID="usr_1" account={account} />);

    expect(html).toContain('data-testid="mail-search-all-live-mac_1">Indexing older mail.</p>');
    expect(html).toContain(
      '<div class="mail-search-all-progress" data-testid="mail-search-all-progress-mac_1" data-status="running" data-tone="active">',
    );
    expect(html).toContain('Indexing older mail (14 of 50 messages)');
    expect(html).toContain('<progress class="mail-search-all-bar" value="14" max="50"');
  });

  it('renders an indeterminate native <progress> bar (no value attribute) while purging', () => {
    const account = makeAccount({
      search_all_mail: false,
      search_archive: { status: 'purging', indexed_count: 0, total_count: 0 },
    });
    const html = renderWithQuery(<MailSearchAll userID="usr_1" account={account} />);

    expect(html).toContain(
      'data-testid="mail-search-all-live-mac_1">Removing archived search text.</p>',
    );
    expect(html).toContain('data-status="purging"');
    expect(html).toContain('Removing archived search text…');
    expect(html).toMatch(
      /<progress class="mail-search-all-bar" aria-labelledby="[^"]+"><\/progress>/,
    );
  });
});

describe('MailSearchAll Hook-order and protocol transitions', () => {
  it('executes the exact same Hook sequence across POP3 -> IMAP -> POP3 -> IMAP transitions without Hook-order errors or UI regressions', () => {
    const pop3 = makeAccount({
      id: 'mac_pop',
      name: 'Legacy POP3',
      protocol: 'pop3',
      provider: 'pop3',
      search_archive: undefined,
    });
    const imapIdle = makeAccount({
      id: 'mac_imap',
      name: 'Personal IMAP',
      protocol: 'imap',
      provider: 'generic',
      search_all_mail: false,
      search_archive: { status: 'idle', indexed_count: 0, total_count: 0 },
    });
    const imapRunning = makeAccount({
      id: 'mac_imap',
      name: 'Personal IMAP',
      protocol: 'imap',
      provider: 'generic',
      search_all_mail: true,
      search_archive: { status: 'running', indexed_count: 25, total_count: 100 },
    });
    const gmailCompleted = makeAccount({
      id: 'mac_gmail',
      name: 'Work Gmail',
      protocol: 'imap',
      provider: 'gmail',
      search_all_mail: true,
      search_archive: { status: 'completed', indexed_count: 80, total_count: 80 },
    });

    const mounted = mountMailSearchAll({ userID: 'usr_1', account: pop3 });
    const baselineOrder = mounted.hookOrder();
    expect(baselineOrder.length).toBeGreaterThan(0);
    // POP3 early-return path still runs usePhoneNativeDialog hooks (including useSyncExternalStore/useLayoutEffect).
    expect(baselineOrder).toContain('useSyncExternalStore');
    expect(baselineOrder).toContain('useLayoutEffect');
    expect(mounted.tree()).toBeNull();
    expect(mounted.markup()).toBe('');

    // Transition POP3 -> IMAP (idle): must execute identical Hook count/order and render the switch + native dialog.
    mounted.rerender({ userID: 'usr_1', account: imapIdle });
    expect(mounted.hookOrder()).toEqual(baselineOrder);
    const idleMarkup = mounted.markup();
    expect(idleMarkup).toContain('data-testid="mail-search-all-mac_imap"');
    expect(idleMarkup).toContain('Make all mail searchable');
    expect(idleMarkup).toContain('role="switch"');
    expect(idleMarkup).not.toContain('checked=""');
    expect(idleMarkup).toContain('Personal IMAP');
    expect(idleMarkup).not.toContain('data-testid="mail-search-all-progress-mac_imap"');

    // Transition IMAP (idle) -> IMAP (running): progress bar and polite announcement appear cleanly.
    mounted.rerender({ userID: 'usr_1', account: imapRunning });
    expect(mounted.hookOrder()).toEqual(baselineOrder);
    const runningMarkup = mounted.markup();
    expect(runningMarkup).toContain('checked=""');
    expect(runningMarkup).toContain('Indexing older mail (25 of 100 messages)');
    expect(runningMarkup).toContain('<progress class="mail-search-all-bar" value="25" max="100"');

    // Transition IMAP -> POP3: early-return path renders null with identical Hook sequence.
    mounted.rerender({ userID: 'usr_1', account: pop3 });
    expect(mounted.hookOrder()).toEqual(baselineOrder);
    expect(mounted.tree()).toBeNull();
    expect(mounted.markup()).toBe('');

    // Transition POP3 -> Gmail IMAP (completed): renders completed status with identical Hook sequence.
    mounted.rerender({ userID: 'usr_1', account: gmailCompleted });
    expect(mounted.hookOrder()).toEqual(baselineOrder);
    const completedMarkup = mounted.markup();
    expect(completedMarkup).toContain('data-testid="mail-search-all-mac_gmail"');
    expect(completedMarkup).toContain('All older mail indexed (80 messages)');
    expect(completedMarkup).toContain('Work Gmail');

    mounted.unmount();
  });

  it('transitions cleanly from an IMAP account with turn-off confirmation open to POP3 and back without Hook-order errors', () => {
    const imapEnabled = makeAccount({
      id: 'mac_imap_1',
      name: 'Fastmail',
      protocol: 'imap',
      provider: 'fastmail',
      search_all_mail: true,
      search_archive: { status: 'completed', indexed_count: 10, total_count: 10 },
    });
    const pop3 = makeAccount({
      id: 'mac_pop_2',
      name: 'POP3 Archive',
      protocol: 'pop3',
      provider: 'pop3',
      search_archive: undefined,
    });

    const mounted = mountMailSearchAll({ userID: 'usr_1', account: imapEnabled });
    const baselineOrder = mounted.hookOrder();
    expect(mounted.markup()).toContain('data-testid="mail-search-all-confirm-mac_imap_1"');

    // Trigger turning off the switch so confirmOpen becomes true.
    const switchEl = mounted
      .elements()
      .find(
        (el) =>
          typeof el.props.onChange === 'function' && el.props.label === 'Make all mail searchable',
      );
    expect(switchEl).toBeDefined();
    (switchEl!.props.onChange as (next: boolean) => void)(false);
    mounted.rerender({ userID: 'usr_1', account: imapEnabled });
    expect(mounted.hookOrder()).toEqual(baselineOrder);

    // Transitioning to POP3 while confirmOpen is set must not violate Hook order and must render null.
    mounted.rerender({ userID: 'usr_1', account: pop3 });
    expect(mounted.hookOrder()).toEqual(baselineOrder);
    expect(mounted.tree()).toBeNull();
    expect(mounted.markup()).toBe('');

    // Transitioning back to IMAP keeps Hooks aligned and renders the confirmation dialog cleanly.
    mounted.rerender({ userID: 'usr_1', account: imapEnabled });
    expect(mounted.hookOrder()).toEqual(baselineOrder);
    expect(mounted.markup()).toContain('Turn off Make all mail searchable?');
    expect(mounted.markup()).toContain('Fastmail');

    mounted.unmount();
  });
});
