import { describe, expect, it, vi } from 'vitest';
import { createShortcutMatcher, keyboardStrokes, shortcuts } from '../shortcuts/registry';
import {
  createPillarSwitcherController,
  DEFAULT_PILLAR_ORDER,
  initialSwitcherIndex,
  matchPillarSwitcherTrigger,
  normalizePillarOrder,
  pillarPathForPathname,
  promotePillar,
  stepSwitcherIndex,
  type PillarPath,
  type SwitcherKeyEvent,
} from './pillar-switcher';

function keyEvent(
  key: string,
  code: string,
  held: {
    ctrl?: boolean;
    shift?: boolean;
    alt?: boolean;
    meta?: boolean;
    altGraph?: boolean;
    repeat?: boolean;
    defaultPrevented?: boolean;
    isComposing?: boolean;
  } = {},
): SwitcherKeyEvent {
  return {
    key,
    code,
    ctrlKey: Boolean(held.ctrl),
    shiftKey: Boolean(held.shift),
    altKey: Boolean(held.alt),
    metaKey: Boolean(held.meta),
    repeat: Boolean(held.repeat),
    defaultPrevented: Boolean(held.defaultPrevented),
    isComposing: Boolean(held.isComposing),
    getModifierState: (name: string) => name === 'AltGraph' && Boolean(held.altGraph),
  };
}

function createHarness(
  options: {
    pathname?: string;
    binding?: string;
    initialOrder?: readonly string[];
    blockingDialog?: boolean;
    recordingShortcut?: boolean;
    hasOtherShortcutMatch?: (event: SwitcherKeyEvent) => boolean;
    layout?: Record<string, string>;
  } = {},
) {
  let blockingDialog = options.blockingDialog ?? false;
  let recordingShortcut = options.recordingShortcut ?? false;
  const navigated: PillarPath[] = [];
  const persisted: (readonly PillarPath[])[] = [];
  const onOpen = vi.fn();

  const controller = createPillarSwitcherController(
    {
      pathname: options.pathname ?? '/mail',
      binding: options.binding ?? 'ctrl+`',
      initialOrder: options.initialOrder,
    },
    {
      navigate: (path) => navigated.push(path),
      onOpen,
      hasBlockingDialog: () => blockingDialog,
      isRecordingShortcut: () => recordingShortcut,
      hasOtherShortcutMatch: options.hasOtherShortcutMatch,
      getLayout: options.layout
        ? () => ({ get: (code: string) => options.layout![code] })
        : undefined,
      persistOrder: (order) => persisted.push([...order]),
    },
  );

  return {
    controller,
    navigated,
    persisted,
    onOpen,
    setBlockingDialog: (value: boolean) => {
      blockingDialog = value;
    },
    setRecordingShortcut: (value: boolean) => {
      recordingShortcut = value;
    },
  };
}

describe('Pillar switcher MRU ordering', () => {
  it('lists only the 6 Pillars, seeds active Pillar first, and promotes visits to index 0', () => {
    expect(DEFAULT_PILLAR_ORDER).toEqual([
      '/mail',
      '/calendar',
      '/contacts',
      '/tasks',
      '/drive',
      '/notes',
    ]);

    expect(pillarPathForPathname('/mail')).toBe('/mail');
    expect(pillarPathForPathname('/drive/shared')).toBe('/drive');
    expect(pillarPathForPathname('/notes/itm_1')).toBe('/notes');
    expect(pillarPathForPathname('/settings')).toBeNull();
    expect(pillarPathForPathname('/settings/shortcuts')).toBeNull();
    expect(pillarPathForPathname('/admin')).toBeNull();
    expect(pillarPathForPathname('/mailbox')).toBeNull();

    // Seeding inside Drive puts Drive at index 0 followed by remaining Pillars in rail order.
    expect(normalizePillarOrder(null, '/drive')).toEqual([
      '/drive',
      '/mail',
      '/calendar',
      '/contacts',
      '/tasks',
      '/notes',
    ]);

    // Unknown or non-Pillar paths (e.g. /settings, /admin) are stripped and never appear.
    expect(
      normalizePillarOrder(['/settings', '/notes', '/admin', '/notes', '/tasks'], null),
    ).toEqual(['/notes', '/tasks', '/mail', '/calendar', '/contacts', '/drive']);

    // Promoting visits keeps relative MRU order of all other Pillars.
    const afterNotes = promotePillar(DEFAULT_PILLAR_ORDER, '/notes');
    expect(afterNotes).toEqual(['/notes', '/mail', '/calendar', '/contacts', '/tasks', '/drive']);
    const afterDrive = promotePillar(afterNotes, '/drive');
    expect(afterDrive).toEqual(['/drive', '/notes', '/mail', '/calendar', '/contacts', '/tasks']);
  });

  it('computes forward/reverse initial indices inside and outside a Pillar and wraps cleanly', () => {
    expect(initialSwitcherIndex('/mail', 'forward')).toBe(1);
    expect(initialSwitcherIndex('/mail', 'backward')).toBe(5);
    expect(initialSwitcherIndex(null, 'forward')).toBe(0);
    expect(initialSwitcherIndex(null, 'backward')).toBe(5);

    expect(stepSwitcherIndex(5, 1)).toBe(0);
    expect(stepSwitcherIndex(0, -1)).toBe(5);
    expect(stepSwitcherIndex(2, 1)).toBe(3);
    expect(stepSwitcherIndex(2, -1)).toBe(1);
  });
});

describe('Pillar switcher controller', () => {
  it('cycles forward with Ctrl+`, reverses with Ctrl+Shift+` (wrapping), and commits on modifier release', () => {
    const h = createHarness({ pathname: '/mail' });

    // Visit Notes then Drive -> MRU: [Drive, Notes, Mail, Calendar, Contacts, Tasks]
    h.controller.syncPathname('/notes');
    h.controller.syncPathname('/drive');
    expect(h.controller.getOrder()).toEqual([
      '/drive',
      '/notes',
      '/mail',
      '/calendar',
      '/contacts',
      '/tasks',
    ]);

    // Forward open inside Drive pre-selects index 1 (Notes).
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(true);
    expect(h.controller.getState().open).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(1);
    expect(h.controller.getState().order[1]).toBe('/notes');

    // Repeat tap while holding Ctrl advances to Mail (index 2).
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(2);

    // Adding Shift (`~` on US Backquote) steps backward to Notes (index 1).
    expect(
      h.controller.handleKeyDown(keyEvent('~', 'Backquote', { ctrl: true, shift: true }), 'none')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(1);

    // Releasing Shift or Backquote while Ctrl is still held keeps the switcher open.
    expect(
      h.controller.handleKeyUp({ key: 'Shift', ctrlKey: true, altKey: false, metaKey: false }),
    ).toBe(false);
    expect(
      h.controller.handleKeyUp({ key: '`', ctrlKey: true, altKey: false, metaKey: false }),
    ).toBe(false);
    expect(h.controller.getState().open).toBe(true);

    // Stepping backward twice wraps around from 1 -> 0 -> 5 (Tasks).
    expect(
      h.controller.handleKeyDown(keyEvent('ArrowLeft', 'ArrowLeft', { ctrl: true }), 'none')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(0);
    expect(
      h.controller.handleKeyDown(keyEvent('ArrowLeft', 'ArrowLeft', { ctrl: true }), 'none')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(5);
    expect(h.controller.getState().order[5]).toBe('/tasks');

    // ArrowRight wraps back to 0 (Drive), then 1 (Notes).
    expect(
      h.controller.handleKeyDown(keyEvent('ArrowRight', 'ArrowRight', { ctrl: true }), 'none')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(0);
    expect(
      h.controller.handleKeyDown(keyEvent('ArrowRight', 'ArrowRight', { ctrl: true }), 'none')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(1);

    // Releasing Control commits Notes immediately.
    expect(
      h.controller.handleKeyUp({ key: 'Control', ctrlKey: false, altKey: false, metaKey: false }),
    ).toBe(true);
    expect(h.controller.getState().open).toBe(false);
    expect(h.navigated).toEqual(['/notes']);

    // Once router updates to /notes, a quick Ctrl+` tap-and-release bounces straight back to Drive.
    h.controller.syncPathname('/notes');
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(true);
    expect(h.controller.getState().order[1]).toBe('/drive');
    expect(
      h.controller.handleKeyUp({ key: 'Control', ctrlKey: false, altKey: false, metaKey: false }),
    ).toBe(true);
    expect(h.navigated).toEqual(['/notes', '/drive']);
  });

  it('pre-selects index 0 (MRU Pillar or Mail) forward and index 5 reverse when outside a Pillar', () => {
    // Fresh session starting on /settings -> MRU defaults to rail order (Mail at 0).
    const fresh = createHarness({ pathname: '/settings' });
    expect(
      fresh.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(true);
    expect(fresh.controller.getState().selectedIndex).toBe(0);
    expect(fresh.controller.getState().order[0]).toBe('/mail');
    expect(
      fresh.controller.handleKeyUp({
        key: 'Control',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
      }),
    ).toBe(true);
    expect(fresh.navigated).toEqual(['/mail']);

    // After visiting Calendar then navigating to /admin, forward selects Calendar (0) and Shift-reverse selects last (5).
    const afterVisit = createHarness({ pathname: '/calendar' });
    afterVisit.controller.syncPathname('/admin');
    expect(
      afterVisit.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none')
        .handled,
    ).toBe(true);
    expect(afterVisit.controller.getState().selectedIndex).toBe(0);
    expect(afterVisit.controller.getState().order[0]).toBe('/calendar');
    afterVisit.controller.cancel();

    expect(
      afterVisit.controller.handleKeyDown(
        keyEvent('~', 'Backquote', { ctrl: true, shift: true }),
        'none',
      ).handled,
    ).toBe(true);
    expect(afterVisit.controller.getState().selectedIndex).toBe(5);
    expect(afterVisit.controller.getState().order[5]).toBe('/notes');
    expect(
      afterVisit.controller.handleKeyUp({
        key: 'Control',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
      }),
    ).toBe(true);
    expect(afterVisit.navigated).toEqual(['/notes']);
  });

  it('cancels cleanly on Escape, blur/visibilitychange cancel, or cycling back to active Pillar without navigating', () => {
    const h = createHarness({ pathname: '/mail' });
    h.controller.syncPathname('/contacts');

    // Escape cancels without navigating.
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(true);
    expect(
      h.controller.handleKeyDown(keyEvent('Escape', 'Escape', { ctrl: true }), 'none').handled,
    ).toBe(true);
    expect(h.controller.getState().open).toBe(false);
    expect(
      h.controller.handleKeyUp({ key: 'Control', ctrlKey: false, altKey: false, metaKey: false }),
    ).toBe(false);
    expect(h.navigated).toEqual([]);

    // blur / visibilitychange calls cancel() cleanly without navigating.
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(true);
    h.controller.cancel();
    expect(h.controller.getState().open).toBe(false);
    expect(h.navigated).toEqual([]);

    // Releasing Ctrl while index 0 (already active Pillar) is selected closes without redundant navigation.
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(true);
    expect(
      h.controller.handleKeyDown(keyEvent('ArrowLeft', 'ArrowLeft', { ctrl: true }), 'none')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(0);
    expect(
      h.controller.handleKeyUp({ key: 'Control', ctrlKey: false, altKey: false, metaKey: false }),
    ).toBe(true);
    expect(h.controller.getState().open).toBe(false);
    expect(h.navigated).toEqual([]);

    // Clicking any Pillar switches immediately.
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(true);
    h.controller.commit('/drive');
    expect(h.controller.getState().open).toBe(false);
    expect(h.navigated).toEqual(['/drive']);
  });

  it('notifies onOpen to close the ? shortcut card and respects guards (IME, AltGraph, recording, modal dialogs)', () => {
    const h = createHarness({ pathname: '/mail' });

    // Ignored during IME composition, AltGraph, defaultPrevented, repeat, recording, or open modal dialogs.
    expect(
      h.controller.handleKeyDown(
        keyEvent('`', 'Backquote', { ctrl: true, isComposing: true }),
        'none',
      ).handled,
    ).toBe(false);
    expect(
      h.controller.handleKeyDown(
        keyEvent('`', 'Backquote', { ctrl: true, alt: true, altGraph: true }),
        'none',
      ).handled,
    ).toBe(false);
    expect(
      h.controller.handleKeyDown(
        keyEvent('`', 'Backquote', { ctrl: true, defaultPrevented: true }),
        'none',
      ).handled,
    ).toBe(false);
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true, repeat: true }), 'none')
        .handled,
    ).toBe(false);

    h.setRecordingShortcut(true);
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(false);
    h.setRecordingShortcut(false);

    h.setBlockingDialog(true);
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'none').handled,
    ).toBe(false);
    h.setBlockingDialog(false);
    expect(h.onOpen).not.toHaveBeenCalled();

    // Works inside text inputs and <select> when bound with a non-Shift modifier, and calls onOpen (? card handoff).
    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'text').handled,
    ).toBe(true);
    expect(h.onOpen).toHaveBeenCalledTimes(1);
    h.controller.cancel();

    expect(
      h.controller.handleKeyDown(keyEvent('`', 'Backquote', { ctrl: true }), 'select').handled,
    ).toBe(true);
    expect(h.onOpen).toHaveBeenCalledTimes(2);
    h.controller.cancel();
  });

  it('accepts PWA Ctrl+Tab and Ctrl+Shift+Tab directly without ever interfering with plain Tab or Shift+Tab', () => {
    const h = createHarness({ pathname: '/mail' });

    // Plain Tab and Shift+Tab never trigger the switcher when closed.
    expect(h.controller.handleKeyDown(keyEvent('Tab', 'Tab'), 'none').handled).toBe(false);
    expect(
      h.controller.handleKeyDown(keyEvent('Tab', 'Tab', { shift: true }), 'none').handled,
    ).toBe(false);
    expect(h.controller.handleKeyDown(keyEvent('Tab', 'Tab', { alt: true }), 'none').handled).toBe(
      false,
    );
    expect(h.controller.handleKeyDown(keyEvent('Tab', 'Tab', { meta: true }), 'none').handled).toBe(
      false,
    );
    expect(
      h.controller.handleKeyDown(keyEvent('Tab', 'Tab', { ctrl: true, alt: true }), 'none').handled,
    ).toBe(false);

    // Ctrl+Tab opens forward and selects index 1 (Calendar).
    expect(h.controller.handleKeyDown(keyEvent('Tab', 'Tab', { ctrl: true }), 'text').handled).toBe(
      true,
    );
    expect(h.controller.getState().open).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(1);

    // Ctrl+Shift+Tab while open steps backward to index 0, then wraps to 5 (Notes).
    expect(
      h.controller.handleKeyDown(keyEvent('Tab', 'Tab', { ctrl: true, shift: true }), 'text')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(0);
    expect(
      h.controller.handleKeyDown(keyEvent('Tab', 'Tab', { ctrl: true, shift: true }), 'text')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(5);
    expect(
      h.controller.handleKeyUp({ key: 'Control', ctrlKey: false, altKey: false, metaKey: false }),
    ).toBe(true);
    expect(h.navigated).toEqual(['/notes']);

    // Opening directly with Ctrl+Shift+Tab pre-selects index 5 (last Pillar).
    h.controller.syncPathname('/notes');
    expect(
      h.controller.handleKeyDown(keyEvent('Tab', 'Tab', { ctrl: true, shift: true }), 'none')
        .handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(5);
    expect(h.controller.getState().order[5]).toBe('/drive');
  });

  it('supports non-US keyboard layouts, customized Alt/Meta bindings, and rebound non-modifier keys (arrows/Tab/Enter/Escape)', () => {
    // German layout: Backquote prints ^ (Dead) forward and ° on Shift.
    const germanLayout = { Backquote: '^' };
    expect(
      matchPillarSwitcherTrigger(keyEvent('Dead', 'Backquote', { ctrl: true }), 'ctrl+`', {
        get: (c) => germanLayout[c as keyof typeof germanLayout],
      }),
    ).toEqual({ direction: 'forward', holdModifiers: ['Control'], hasNonShiftModifier: true });
    expect(
      matchPillarSwitcherTrigger(
        keyEvent('°', 'Backquote', { ctrl: true, shift: true }),
        'ctrl+`',
        { get: (c) => germanLayout[c as keyof typeof germanLayout] },
      ),
    ).toEqual({
      direction: 'backward',
      holdModifiers: ['Control'],
      hasNonShiftModifier: true,
      isShiftReverse: true,
    });

    // Customized Alt+Q holds Alt and commits on Alt release; Option+Shift+Q reverses.
    const altH = createHarness({ pathname: '/mail', binding: 'alt+q' });
    expect(
      altH.controller.handleKeyDown(keyEvent('œ', 'KeyQ', { alt: true }), 'text').handled,
    ).toBe(true);
    expect(altH.controller.getState().holdModifiers).toEqual(['Alt']);
    expect(altH.controller.getState().selectedIndex).toBe(1);
    expect(
      altH.controller.handleKeyDown(keyEvent('Œ', 'KeyQ', { alt: true, shift: true }), 'text')
        .handled,
    ).toBe(true);
    expect(altH.controller.getState().selectedIndex).toBe(0);
    expect(
      altH.controller.handleKeyDown(keyEvent('ArrowRight', 'ArrowRight', { alt: true }), 'text')
        .handled,
    ).toBe(true);
    expect(
      altH.controller.handleKeyUp({ key: 'Alt', ctrlKey: false, altKey: false, metaKey: false }),
    ).toBe(true);
    expect(altH.navigated).toEqual(['/calendar']);

    // Rebound to a key without a holdable modifier (`q`): blocked in text inputs,
    // opens outside text inputs, uses ArrowLeft/ArrowRight/Tab to move, Enter to commit, Escape to cancel.
    const plainH = createHarness({ pathname: '/mail', binding: 'q' });
    expect(plainH.controller.handleKeyDown(keyEvent('q', 'KeyQ'), 'text').handled).toBe(false);
    expect(plainH.controller.handleKeyDown(keyEvent('q', 'KeyQ'), 'none').handled).toBe(true);
    expect(plainH.controller.getState().open).toBe(true);
    expect(plainH.controller.getState().holdModifiers).toEqual([]);
    expect(plainH.controller.getState().selectedIndex).toBe(1);

    // Tab advances, Shift+Tab steps backward, Enter commits.
    expect(plainH.controller.handleKeyDown(keyEvent('Tab', 'Tab'), 'none').handled).toBe(true);
    expect(plainH.controller.getState().selectedIndex).toBe(2);
    expect(
      plainH.controller.handleKeyDown(keyEvent('Tab', 'Tab', { shift: true }), 'none').handled,
    ).toBe(true);
    expect(plainH.controller.getState().selectedIndex).toBe(1);
    expect(
      plainH.controller.handleKeyDown(keyEvent('ArrowRight', 'ArrowRight'), 'none').handled,
    ).toBe(true);
    expect(plainH.controller.getState().selectedIndex).toBe(2);
    expect(plainH.controller.handleKeyDown(keyEvent('Enter', 'Enter'), 'none').handled).toBe(true);
    expect(plainH.controller.getState().open).toBe(false);
    expect(plainH.navigated).toEqual(['/contacts']);

    // Two-key chord rebound via openManual opens in non-holdable mode and cancels on Escape.
    plainH.controller.openManual();
    expect(plainH.controller.getState().open).toBe(true);
    expect(plainH.controller.handleKeyDown(keyEvent('Escape', 'Escape'), 'none').handled).toBe(
      true,
    );
    expect(plainH.controller.getState().open).toBe(false);
  });

  it('never steals an explicitly bound Shift shortcut when closed and swallows unhandled keys while open', () => {
    // Rebinding nav.switchPillar to `alt+m` must not steal default `alt+shift+m` (Go to Mail) while closed,
    // while Alt+Shift+M still steps backward once the switcher is open.
    const otherMatcher = createShortcutMatcher(
      shortcuts.filter((entry) => entry.id !== 'nav.switchPillar'),
      'Drive',
    );
    const h = createHarness({
      pathname: '/drive',
      binding: 'alt+m',
      hasOtherShortcutMatch: (event) => {
        otherMatcher.reset();
        return otherMatcher.press(keyboardStrokes(event), 0) !== null;
      },
    });

    // While closed, Alt+Shift+M yields to Go to Mail.
    expect(
      h.controller.handleKeyDown(keyEvent('M', 'KeyM', { alt: true, shift: true }), 'none').handled,
    ).toBe(false);
    expect(h.controller.getState().open).toBe(false);

    // Alt+M opens forward (index 1), and Alt+Shift+M while open reverses back to index 0.
    expect(h.controller.handleKeyDown(keyEvent('m', 'KeyM', { alt: true }), 'none').handled).toBe(
      true,
    );
    expect(h.controller.getState().open).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(1);
    expect(
      h.controller.handleKeyDown(keyEvent('M', 'KeyM', { alt: true, shift: true }), 'none').handled,
    ).toBe(true);
    expect(h.controller.getState().selectedIndex).toBe(0);

    // While open, unhandled non-modifier keys (e.g. Delete, e) are swallowed so Drive/Pillar handlers
    // underneath never execute, while modifier-only keys (Shift) remain unblocked.
    expect(
      h.controller.handleKeyDown(keyEvent('Shift', 'ShiftLeft', { alt: true, shift: true }), 'none')
        .handled,
    ).toBe(false);
    expect(h.controller.handleKeyDown(keyEvent('Delete', 'Delete', { alt: true }), 'none')).toEqual(
      {
        handled: true,
        preventDefault: true,
        stopPropagation: true,
      },
    );
    expect(h.controller.handleKeyDown(keyEvent('e', 'KeyE', { alt: true }), 'none')).toEqual({
      handled: true,
      preventDefault: true,
      stopPropagation: true,
    });
    expect(h.controller.getState().open).toBe(true);
  });
});
