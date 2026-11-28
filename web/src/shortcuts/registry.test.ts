import { describe, expect, it } from 'vitest';
import { bindingConflicts, configuredShortcuts, createShortcutMatcher, parseBinding, shortcuts, validateBindings } from './registry';

describe('workspace shortcuts', () => {
  it('normalizes modifiers and parses two sequential strokes', () => {
    expect(parseBinding(' Shift+Ctrl+K  e ')).toEqual(['ctrl+shift+k', 'e']);
    expect(parseBinding('G E')).toEqual(['g', 'e']);
    expect(parseBinding('g e x')).toBeNull();
    expect(parseBinding('mod+ctrl+k')).toBeNull();
    expect(parseBinding('shift+?')).toBeNull();
    expect(parseBinding('?')).toEqual(['?']);
  });

  it('detects duplicate bindings, chord prefixes and platform modifier overlap', () => {
    expect(bindingConflicts('G E', 'g e')).toBe(true);
    expect(bindingConflicts('g', 'g k')).toBe(true);
    expect(bindingConflicts('g e', 'g k')).toBe(false);
    expect(bindingConflicts('mod+k', 'ctrl+k')).toBe(true);
    expect(bindingConflicts('mod+k', 'meta+k')).toBe(true);
    expect(bindingConflicts('x', 'shift+x')).toBe(false);
  });

  it('uses a saved binding in the workspace and keeps defaults for missing bindings', () => {
    const definitions = configuredShortcuts({ 'nav.notes': 'j n', 'nav.drive': 'invalid' });
    const matcher = createShortcutMatcher(definitions);
    matcher.press('j', 0);
    expect(matcher.press('n', 250)).toEqual({ action: 'nav.notes' });
    matcher.press('g', 300);
    expect(matcher.press('n', 500)).toBeNull();
    matcher.press('g', 600);
    expect(matcher.press('d', 800)).toEqual({ action: 'nav.drive' });
  });

  it('keeps valid swaps and falls back for conflicting saved bindings', () => {
    const definitions = configuredShortcuts({
      'nav.drive': 'g e', 'nav.email': 'g d',
      'nav.notes': 'z', 'nav.contacts': 'z', 'nav.settings': 'y s',
    });
    const matcher = createShortcutMatcher(definitions);
    expect(matcher.press('z', 0)).toBeNull();
    matcher.press('g', 100);
    expect(matcher.press('d', 200)).toEqual({ action: 'nav.email' });
    matcher.press('g', 300);
    expect(matcher.press('n', 400)).toEqual({ action: 'nav.notes' });
    matcher.press('y', 500);
    expect(matcher.press('s', 600)).toEqual({ action: 'nav.settings' });
  });

  it('reports conflicts against effective defaults and rejects unusable key combinations', () => {
    expect(validateBindings({ 'nav.notes': 'g' })['nav.notes']).toMatch(/conflicts with/i);
    for (const binding of ['mod+w', 'mod+f', 'alt+3']) {
      expect(validateBindings({ 'nav.notes': binding })['nav.notes']).toMatch(/browser or system/i);
    }
    expect(validateBindings({ 'nav.notes': 'j n' })).toEqual({});
  });

  it('matches the registry chord only within the chord window', () => {
    const matcher = createShortcutMatcher(shortcuts);
    expect(matcher.press('g', 0)).toEqual({ pending: true });
    expect(matcher.press('n', 250)).toEqual({ action: 'nav.notes' });
    matcher.press('g', 300);
    expect(matcher.press('c', 1500)).toEqual({ action: 'calendar.newEvent' });
  });

  it('cancels an unfinished chord when input editing begins', () => {
    const matcher = createShortcutMatcher(shortcuts);
    matcher.press('g', 0);
    matcher.reset();
    expect(matcher.press('n', 250)).toBeNull();
    expect(matcher.press('ctrl+k', 251)).toEqual({ action: 'palette.open' });
    expect(matcher.press('meta+k', 252)).toEqual({ action: 'palette.open' });
  });
});
