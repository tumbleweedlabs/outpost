import { describe, expect, it } from 'vitest';
import { bindingConflicts, configuredShortcuts, createShortcutMatcher, parseBinding, shortcuts, validateBindings } from './registry';

describe('workspace shortcuts', () => {
  it('normalizes modifiers and parses two sequential strokes', () => {
    expect(parseBinding(' Shift+Ctrl+K  e ')).toEqual(['ctrl+shift+k', 'e']);
    expect(parseBinding('G E')).toEqual(['g', 'e']);
    expect(parseBinding('g e x')).toBeNull();
    expect(parseBinding('mod+ctrl+k')).toBeNull();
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

  it('reports conflicts against effective defaults and rejects unusable key combinations', () => {
    expect(validateBindings({ 'nav.notes': 'g' })['nav.notes']).toMatch(/conflicts with/i);
    expect(validateBindings({ 'nav.notes': 'mod+w' })['nav.notes']).toMatch(/browser or system/i);
    expect(validateBindings({ 'nav.notes': 'j n' })).toEqual({});
  });

  it('matches the registry chord only within the chord window', () => {
    const matcher = createShortcutMatcher(shortcuts);
    expect(matcher.press('g', 0)).toEqual({ pending: true });
    expect(matcher.press('n', 250)).toEqual({ action: 'nav.notes' });
    matcher.press('g', 300);
    expect(matcher.press('c', 1500)).toBeNull();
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
