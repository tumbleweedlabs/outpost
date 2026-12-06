import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSelectionState,
  createLongPressController,
  createSelectionState,
  deselectItem,
  enterTouchSelection,
  isBulkSelectionActive,
  isModKey,
  LONG_PRESS_MS,
  LONG_PRESS_SLOP_PX,
  resolveRowClickAction,
  resolveRowDoubleClickAction,
  resolveSelectedItems,
  selectAllItems,
  selectRange,
  selectReplace,
  selectToggle,
  syncResetKey,
} from './index';

interface DemoItem {
  id: string;
  name: string;
  etag: string;
}

const config = {
  getKey: (item: DemoItem) => item.id,
  getMeta: (item: DemoItem) => ({ etag: item.etag }),
};

const pageOne: DemoItem[] = [
  { id: 'a', name: 'Alpha', etag: 'v1' },
  { id: 'b', name: 'Beta', etag: 'v1' },
  { id: 'c', name: 'Gamma', etag: 'v1' },
  { id: 'd', name: 'Delta', etag: 'v1' },
];

describe('selection-state', () => {
  it('supports plain click replace, mod+click toggle, and Shift+click range selection', () => {
    let state = createSelectionState<{ etag: string }>('folder:root');

    // Plain click selects one item and sets anchor.
    state = selectReplace(state, 'b', pageOne, config);
    expect([...state.ids]).toEqual(['b']);
    expect(state.anchor).toBe('b');
    expect(isBulkSelectionActive(state)).toBe(false);

    // Shift+click selects forward range [b..d] and preserves anchor b.
    state = selectRange(state, 'd', pageOne, config);
    expect([...state.ids]).toEqual(['b', 'c', 'd']);
    expect(state.anchor).toBe('b');
    expect(isBulkSelectionActive(state)).toBe(true);

    // Subsequent Shift+click adjusts backward from the same anchor b to [a..b].
    state = selectRange(state, 'a', pageOne, config);
    expect([...state.ids]).toEqual(['a', 'b']);
    expect(state.anchor).toBe('b');

    // Ctrl/Cmd+click toggles items individually and moves the anchor to the clicked item.
    state = selectToggle(state, 'd', pageOne, config);
    expect([...state.ids]).toEqual(['a', 'b', 'd']);
    expect(state.anchor).toBe('d');

    state = selectToggle(state, 'b', pageOne, config);
    expect([...state.ids]).toEqual(['a', 'd']);
    expect(state.anchor).toBe('b');

    // Plain click collapses back to a single item.
    state = selectReplace(state, 'c', pageOne, config);
    expect([...state.ids]).toEqual(['c']);
    expect(state.anchor).toBe('c');
    expect(isBulkSelectionActive(state)).toBe(false);
  });

  it('falls back cleanly when Shift+click runs with no anchor or a missing anchor', () => {
    let state = createSelectionState<{ etag: string }>('folder:root');
    state = selectRange(state, 'c', pageOne, config);
    expect([...state.ids]).toEqual(['c']);
    expect(state.anchor).toBe('c');

    // Anchor no longer in list -> falls back to target item.
    const withoutC = pageOne.filter((item) => item.id !== 'c');
    state = selectRange(state, 'd', withoutC, config);
    expect([...state.ids]).toEqual(['d']);
    expect(state.anchor).toBe('d');

    // Target not in list -> no-op.
    const before = state;
    state = selectRange(state, 'missing', withoutC, config);
    expect(state).toBe(before);
  });

  it('preserves per-item metadata snapshots across refreshes and pagination (Contacts version tokens)', () => {
    let state = createSelectionState<{ etag: string }>('book:personal');
    state = selectReplace(state, 'a', pageOne, config);
    state = selectToggle(state, 'b', pageOne, config);
    expect(state.meta.get('a')).toEqual({ etag: 'v1' });
    expect(state.meta.get('b')).toEqual({ etag: 'v1' });

    // Item `b` updates on the server while selected, and page 2 loads into the same list.
    const refreshedAndPaged: DemoItem[] = [
      { id: 'a', name: 'Alpha', etag: 'v1' },
      { id: 'b', name: 'Beta', etag: 'v2-changed' },
      { id: 'c', name: 'Gamma', etag: 'v1' },
      { id: 'd', name: 'Delta', etag: 'v1' },
      { id: 'e', name: 'Epsilon', etag: 'v1' },
    ];

    // Same resetKey -> selection kept when more items load.
    state = syncResetKey(state, 'book:personal');
    expect([...state.ids]).toEqual(['a', 'b']);
    expect(state.meta.get('b')).toEqual({ etag: 'v1' });

    // Adding another item keeps existing version token snapshots untouched.
    state = selectToggle(state, 'e', refreshedAndPaged, config);
    expect([...state.ids]).toEqual(['a', 'b', 'e']);
    expect(state.meta.get('b')).toEqual({ etag: 'v1' });
    expect(state.meta.get('e')).toEqual({ etag: 'v1' });

    // Select all keeps already-snapshotted version tokens and snapshots newly added items.
    state = selectAllItems(state, refreshedAndPaged, config);
    expect(state.ids.size).toBe(5);
    expect(state.meta.get('b')).toEqual({ etag: 'v1' });
    expect(state.meta.get('c')).toEqual({ etag: 'v1' });
  });

  it('clears selection on folder, filter, or search change and keeps it when more items load', () => {
    let state = createSelectionState<{ etag: string }>('folder:reports|hidden:0');
    state = selectReplace(state, 'a', pageOne, config);
    state = selectToggle(state, 'c', pageOne, config);

    // Loading page 2 into the same folder keeps selection intact.
    const withPageTwo = [...pageOne, { id: 'e', name: 'Epsilon', etag: 'v1' }];
    state = syncResetKey(state, 'folder:reports|hidden:0');
    expect(resolveSelectedItems(state, withPageTwo, config.getKey).map((item) => item.id)).toEqual(['a', 'c']);

    // Changing folder clears selection.
    const afterFolderChange = syncResetKey(state, 'folder:photos|hidden:0');
    expect(afterFolderChange.ids.size).toBe(0);
    expect(afterFolderChange.anchor).toBeUndefined();
    expect(afterFolderChange.touchMode).toBe(false);
    expect(afterFolderChange.meta.size).toBe(0);

    // Changing filter clears selection.
    const afterFilterChange = syncResetKey(state, 'folder:reports|hidden:1');
    expect(afterFilterChange.ids.size).toBe(0);

    // Entering or changing search clears selection.
    const afterSearchChange = syncResetKey(state, 'search:q=budget');
    expect(afterSearchChange.ids.size).toBe(0);
  });

  it('enters and exits touch multi-select mode cleanly', () => {
    let state = createSelectionState<{ etag: string }>('folder:root');

    // Long-press enters touch mode and adds item idempotently.
    state = enterTouchSelection(state, 'b', pageOne, config);
    expect(state.touchMode).toBe(true);
    expect([...state.ids]).toEqual(['b']);
    expect(isBulkSelectionActive(state)).toBe(true);

    // Duplicate long-press on the same item never removes it.
    state = enterTouchSelection(state, 'b', pageOne, config);
    expect([...state.ids]).toEqual(['b']);

    // Subsequent taps toggle items while staying in touch mode.
    state = selectToggle(state, 'c', pageOne, config);
    expect(state.touchMode).toBe(true);
    expect([...state.ids]).toEqual(['b', 'c']);

    // Toggling off the last item exits touch mode so taps don't get stuck.
    state = selectToggle(state, 'b', pageOne, config);
    expect(state.touchMode).toBe(true);
    state = selectToggle(state, 'c', pageOne, config);
    expect(state.touchMode).toBe(false);
    expect(state.ids.size).toBe(0);

    // Done / clear exits touch mode immediately.
    state = enterTouchSelection(state, 'a', pageOne, config);
    state = clearSelectionState(state.resetKey);
    expect(state.touchMode).toBe(false);
    expect(state.ids.size).toBe(0);

    // Releasing a temporary row-menu selection clears touchMode if empty.
    state = selectReplace(state, 'a', pageOne, config);
    state = deselectItem(state, 'a');
    expect(state.ids.size).toBe(0);
    expect(state.anchor).toBeUndefined();
  });
});

describe('selection-events', () => {
  it('detects Ctrl and Cmd modifiers uniformly', () => {
    expect(isModKey({ ctrlKey: true, metaKey: false })).toBe(true);
    expect(isModKey({ ctrlKey: false, metaKey: true })).toBe(true);
    expect(isModKey({ ctrlKey: false, metaKey: false })).toBe(false);
  });

  it('resolves click actions for desktop, modifiers, open links, controls, and touch mode', () => {
    const base = {
      detail: 1,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      pointerType: 'mouse',
      touchMode: false,
      isControl: false,
      isOpenLink: false,
    };

    expect(resolveRowClickAction(base)).toBe('replace');
    expect(resolveRowClickAction({ ...base, ctrlKey: true })).toBe('toggle');
    expect(resolveRowClickAction({ ...base, metaKey: true })).toBe('toggle');
    expect(resolveRowClickAction({ ...base, shiftKey: true })).toBe('range');

    // Open links follow on plain click, but select on Ctrl/Cmd/Shift or in touch mode.
    expect(resolveRowClickAction({ ...base, isOpenLink: true })).toBe('follow-link');
    expect(resolveRowClickAction({ ...base, isOpenLink: true, ctrlKey: true })).toBe('toggle');
    expect(resolveRowClickAction({ ...base, isOpenLink: true, metaKey: true })).toBe('toggle');
    expect(resolveRowClickAction({ ...base, isOpenLink: true, shiftKey: true })).toBe('range');
    expect(resolveRowClickAction({ ...base, isOpenLink: true, touchMode: true })).toBe('toggle');

    // Touch taps open outside touch mode and toggle inside touch mode.
    expect(resolveRowClickAction({ ...base, pointerType: 'touch' })).toBe('open');
    expect(resolveRowClickAction({ ...base, pointerType: 'touch', touchMode: true })).toBe('toggle');

    // Embedded controls and synthetic keyboard clicks are ignored.
    expect(resolveRowClickAction({ ...base, isControl: true })).toBe('ignore');
    expect(resolveRowClickAction({ ...base, detail: 0 })).toBe('ignore');
  });

  it('resolves double-click actions on desktop only', () => {
    const base = {
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      touchMode: false,
      isControl: false,
      isOpenLink: false,
    };
    expect(resolveRowDoubleClickAction(base)).toBe('open');
    expect(resolveRowDoubleClickAction({ ...base, isOpenLink: true })).toBe('ignore');
    expect(resolveRowDoubleClickAction({ ...base, isControl: true })).toBe('ignore');
    expect(resolveRowDoubleClickAction({ ...base, shiftKey: true })).toBe('ignore');
    expect(resolveRowDoubleClickAction({ ...base, ctrlKey: true })).toBe('ignore');
    expect(resolveRowDoubleClickAction({ ...base, touchMode: true })).toBe('ignore');
  });
});

describe('long-press controller', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('triggers long-press on touch hold and swallows the trailing release click once', () => {
    vi.useFakeTimers();
    const pressed: string[] = [];
    const controller = createLongPressController({ onLongPress: (id) => pressed.push(id) });

    controller.pointerDown('row-1', {
      pointerId: 1,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 100,
      clientY: 200,
    });

    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(pressed).toEqual([]);
    expect(controller.isHeld()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(pressed).toEqual(['row-1']);
    expect(controller.isHeld()).toBe(true);

    expect(controller.pointerUp(1)).toBe(true);
    expect(controller.isHeld()).toBe(false);
    expect(controller.consumeSwallowClick()).toBe(true);
    expect(controller.consumeSwallowClick()).toBe(false);
  });

  it('cancels long-press on vertical scroll, horizontal swipe, pointercancel, early release, or second finger', () => {
    vi.useFakeTimers();
    const pressed: string[] = [];
    const controller = createLongPressController({ onLongPress: (id) => pressed.push(id) });

    // Vertical scroll beyond slop cancels.
    controller.pointerDown('row-1', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 100 });
    expect(controller.pointerMove({ pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 100 + LONG_PRESS_SLOP_PX + 2 })).toBe(true);
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    expect(pressed).toEqual([]);

    // Horizontal swipe (e.g. Mail swipe gesture) beyond slop cancels.
    controller.pointerDown('row-2', { pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: 200, clientY: 100 });
    expect(controller.pointerMove({ pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: 200 - LONG_PRESS_SLOP_PX - 5, clientY: 100 })).toBe(true);
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    expect(pressed).toEqual([]);

    // Small finger jitter within slop still fires long-press.
    controller.pointerDown('row-3', { pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: 80, clientY: 80 });
    expect(controller.pointerMove({ pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: 84, clientY: 83 })).toBe(false);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(pressed).toEqual(['row-3']);
    controller.pointerUp(3);

    // Early release cancels.
    controller.pointerDown('row-4', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 80, clientY: 80 });
    vi.advanceTimersByTime(LONG_PRESS_MS / 2);
    expect(controller.pointerUp(4)).toBe(false);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(pressed).toEqual(['row-3']);

    // pointercancel cancels.
    controller.pointerDown('row-5', { pointerId: 5, pointerType: 'touch', isPrimary: true, clientX: 80, clientY: 80 });
    controller.pointerCancel(5);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(pressed).toEqual(['row-3']);

    // Second finger cancels a pending primary press.
    controller.pointerDown('row-6', { pointerId: 6, pointerType: 'touch', isPrimary: true, clientX: 80, clientY: 80 });
    controller.pointerDown('row-6', { pointerId: 7, pointerType: 'touch', isPrimary: false, clientX: 120, clientY: 80 });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(pressed).toEqual(['row-3']);

    // Mouse pointers never start a long-press timer.
    controller.pointerDown('row-7', { pointerId: 8, pointerType: 'mouse', isPrimary: true, clientX: 80, clientY: 80 });
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    expect(pressed).toEqual(['row-3']);
  });
});

describe('selection.css full-width highlight contract', () => {
  it('defines full-width highlight rules for selected items and table cells', () => {
    const css = readFileSync(new URL('./selection.css', import.meta.url), 'utf8');
    expect(css).toContain('[data-selection-item][data-selected="true"]');
    expect(css).toContain('tr[data-selection-item][data-selected="true"] > :is(th, td)');
    expect(css).toContain('background: var(--selection-bg)');
    expect(css).not.toContain('touch-action: none');
  });
});
