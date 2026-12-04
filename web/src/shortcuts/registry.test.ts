import { describe, expect, it } from 'vitest';
import {
  bindingConflicts,
  configuredShortcuts,
  createShortcutMatcher,
  parseBinding,
  pillarScopeForPath,
  scopesConflict,
  shortcuts,
  validateBindings,
  type ShortcutDefinition,
} from './registry';
import { createShortcutCoordinator } from './use-shortcuts';

type TestActionId = (typeof shortcuts)[number]['id'] | 'email.replyAll';

const shortcutsWithEmail: readonly ShortcutDefinition<TestActionId>[] = [
  ...shortcuts,
  { id: 'email.replyAll', label: 'Reply all', scope: 'Email', description: 'Reply to all recipients', binding: 'a' },
];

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
    const definitions = configuredShortcuts({ 'nav.notes': 'q n', 'nav.drive': 'invalid' });
    const matcher = createShortcutMatcher(definitions);
    matcher.press('q', 0);
    expect(matcher.press('n', 250)).toEqual({ action: 'nav.notes' });
    matcher.press('g', 300);
    expect(matcher.press('n', 500)).toBeNull();
    matcher.press('g', 600);
    expect(matcher.press('d', 800)).toEqual({ action: 'nav.drive' });
  });

  it('keeps valid swaps and falls back for conflicting saved bindings', () => {
    const definitions = configuredShortcuts({
      'nav.drive': 'g e', 'nav.email': 'g d',
      'nav.notes': 'q', 'nav.contacts': 'q', 'nav.settings': 'y s',
    });
    const matcher = createShortcutMatcher(definitions);
    expect(matcher.press('q', 0)).toBeNull();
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
    expect(validateBindings({ 'nav.notes': 'q n' })).toEqual({});
  });

  it('matches the registry chord only within the chord window', () => {
    const matcher = createShortcutMatcher(shortcuts, 'Calendar');
    expect(matcher.press('g', 0)).toEqual({ pending: true });
    expect(matcher.press('n', 250)).toEqual({ action: 'nav.notes' });
    matcher.press('g', 300);
    expect(matcher.press('n', 1500)).toEqual({ action: 'calendar.newEvent' });
  });

  it('cancels an unfinished chord when input editing begins', () => {
    const matcher = createShortcutMatcher(shortcuts);
    matcher.press('g', 0);
    matcher.reset();
    expect(matcher.press('n', 250)).toBeNull();
    expect(matcher.press('ctrl+k', 251)).toEqual({ action: 'palette.open' });
    expect(matcher.press('meta+k', 252)).toEqual({ action: 'palette.open' });
  });

  it('checks conflicts per pillar while Global, Shell and Navigation conflict with everything', () => {
    expect(scopesConflict('Calendar', 'Email')).toBe(false);
    expect(scopesConflict('Calendar', 'Drive')).toBe(false);
    expect(scopesConflict('Drive', 'Email')).toBe(false);
    expect(scopesConflict('Email', 'Email')).toBe(true);
    expect(scopesConflict('Calendar', 'Calendar')).toBe(true);
    for (const shared of ['Global', 'Shell', 'Navigation'] as const) {
      expect(scopesConflict(shared, 'Calendar')).toBe(true);
      expect(scopesConflict(shared, 'Drive')).toBe(true);
      expect(scopesConflict(shared, 'Email')).toBe(true);
      expect(scopesConflict('Email', shared)).toBe(true);
      expect(scopesConflict(shared, 'Shell')).toBe(true);
    }

    // Calendar and Email can share A; Drive can share Email's C and Calendar's N.
    expect(validateBindings({}, shortcutsWithEmail)).toEqual({});
    expect(validateBindings({ 'drive.details': 'c' }, shortcutsWithEmail)).toEqual({});
    expect(validateBindings({ 'drive.details': 'n' }, shortcutsWithEmail)).toEqual({});

    // Same-pillar conflicts are still rejected.
    const samePillar = validateBindings({ 'email.replyAll': 'c' }, shortcutsWithEmail);
    expect(samePillar['email.replyAll']).toMatch(/conflicts with/i);
    expect(samePillar['email.compose']).toMatch(/conflicts with/i);
    expect(samePillar['calendar.newEvent']).toBeUndefined();

    // Shell and Navigation still conflict with every pillar.
    const shellConflict = validateBindings({ 'shell.toggleSidebar': 'c' }, shortcutsWithEmail);
    expect(shellConflict['shell.toggleSidebar']).toMatch(/conflicts with/i);
    expect(shellConflict['email.compose']).toMatch(/conflicts with/i);
    expect(validateBindings({ 'shell.toggleSidebar': 'n' }, shortcutsWithEmail)['calendar.newEvent']).toMatch(/conflicts with/i);

    const navConflict = validateBindings({ 'nav.notes': 'a' }, shortcutsWithEmail);
    expect(navConflict['nav.notes']).toMatch(/conflicts with/i);
    expect(navConflict['calendar.agenda']).toMatch(/conflicts with/i);
    expect(navConflict['email.replyAll']).toMatch(/conflicts with/i);

    // Pillar shortcuts conflict with Shell and Navigation shortcuts and chord prefixes.
    expect(validateBindings({ 'email.compose': '/' }, shortcutsWithEmail)['email.compose']).toMatch(/conflicts with/i);
    expect(validateBindings({ 'email.compose': 'g' }, shortcutsWithEmail)['email.compose']).toMatch(/conflicts with/i);
    expect(validateBindings({ 'email.compose': '?' }, shortcutsWithEmail)['email.compose']).toMatch(/conflicts with/i);
  });

  it('keeps cross-pillar overrides in configuredShortcuts and falls back on same-pillar or shared collisions', () => {
    const definitions = configuredShortcuts({
      'drive.details': 'c',
      'email.compose': 'q',
      'calendar.newEvent': 'q',
      'email.replyAll': 'g',
    }, shortcutsWithEmail);
    const byId = new Map(definitions.map((d) => [d.id, d.binding]));
    expect(byId.get('drive.details')).toBe('c');
    expect(byId.get('email.compose')).toBe('q');
    expect(byId.get('calendar.newEvent')).toBe('q');
    // Collides with Navigation chord prefix `g *` -> falls back to default `a`.
    expect(byId.get('email.replyAll')).toBe('a');
  });

  it('maps pillar paths to scopes and returns null outside pillars', () => {
    expect(pillarScopeForPath('/mail')).toBe('Email');
    expect(pillarScopeForPath('/mail/inbox')).toBe('Email');
    expect(pillarScopeForPath('/drive')).toBe('Drive');
    expect(pillarScopeForPath('/drive/shared')).toBe('Drive');
    expect(pillarScopeForPath('/notes')).toBe('Notes');
    expect(pillarScopeForPath('/notes/itm_123')).toBe('Notes');
    expect(pillarScopeForPath('/calendar')).toBe('Calendar');
    expect(pillarScopeForPath('/contacts')).toBe('Contacts');
    expect(pillarScopeForPath('/settings')).toBeNull();
    expect(pillarScopeForPath('/settings/shortcuts')).toBeNull();
    expect(pillarScopeForPath('/admin')).toBeNull();
    expect(pillarScopeForPath('/mailbox')).toBeNull();
  });

  it('fires Calendar and Email overlapping keys only while that pillar is open', () => {
    const calendarMatcher = createShortcutMatcher(shortcutsWithEmail, 'Calendar');
    expect(calendarMatcher.press('n', 0)).toEqual({ action: 'calendar.newEvent' });
    expect(calendarMatcher.press('a', 100)).toEqual({ action: 'calendar.agenda' });
    expect(calendarMatcher.press('i', 200)).toBeNull();
    expect(calendarMatcher.press('g', 300)).toEqual({ pending: true });
    expect(calendarMatcher.press('c', 400)).toEqual({ action: 'nav.calendar' });

    const emailMatcher = createShortcutMatcher(shortcutsWithEmail, 'Email');
    expect(emailMatcher.press('c', 0)).toEqual({ action: 'email.compose' });
    expect(emailMatcher.press('a', 100)).toEqual({ action: 'email.replyAll' });
    expect(emailMatcher.press('d', 200)).toBeNull();
    expect(emailMatcher.press('i', 300)).toBeNull();
    expect(emailMatcher.press('g', 400)).toEqual({ pending: true });
    expect(emailMatcher.press('c', 500)).toEqual({ action: 'nav.calendar' });

    const driveMatcher = createShortcutMatcher(shortcutsWithEmail, 'Drive');
    expect(driveMatcher.press('i', 0)).toEqual({ action: 'drive.details' });
    expect(driveMatcher.press('c', 100)).toBeNull();
    expect(driveMatcher.press('a', 200)).toBeNull();

    const outsidePillarMatcher = createShortcutMatcher(shortcutsWithEmail);
    expect(outsidePillarMatcher.press('c', 0)).toBeNull();
    expect(outsidePillarMatcher.press('a', 100)).toBeNull();
    expect(outsidePillarMatcher.press('i', 200)).toBeNull();
    expect(outsidePillarMatcher.press('?', 300)).toEqual({ action: 'shell.cheatSheet' });
    expect(outsidePillarMatcher.press('g', 400)).toEqual({ pending: true });
    expect(outsidePillarMatcher.press('e', 500)).toEqual({ action: 'nav.email' });
  });

  it('coordinates shell chords and pillar single-key shortcuts across registrations', () => {
    const coordinator = createShortcutCoordinator<TestActionId>();
    const fired: string[] = [];
    const shellDefs = shortcutsWithEmail.filter(({ scope }) => scope === 'Global' || scope === 'Shell' || scope === 'Navigation');
    const driveDefs = configuredShortcuts({ 'drive.details': 'c' }, shortcutsWithEmail).filter(({ scope }) => scope === 'Drive');
    const emailDefs = shortcutsWithEmail.filter(({ scope }) => scope === 'Email');

    const unregShell = coordinator.register({
      order: 1,
      definitions: [...shellDefs, ...emailDefs],
      activePillar: 'Drive',
      onAction: (action) => fired.push('shell:' + action),
    });
    const unregDrive = coordinator.register({
      order: 2,
      definitions: driveDefs,
      activePillar: 'Drive',
      onAction: (action) => fired.push('drive:' + action),
    });

    // Single `c` fires Drive's customized shortcut, not Email's or Calendar's.
    expect(coordinator.dispatch('c', 0, false)).toBe(true);
    expect(fired).toEqual(['drive:drive.details']);

    // Chord `g c` takes precedence over Drive's single `c` and dispatches to the shell.
    expect(coordinator.dispatch('g', 100, false)).toBe(true);
    expect(coordinator.dispatch('c', 250, false)).toBe(true);
    expect(fired).toEqual(['drive:drive.details', 'shell:nav.calendar']);

    // While editing text, only `palette.open` fires; pillar shortcuts do not.
    expect(coordinator.dispatch('c', 400, true)).toBe(false);
    expect(coordinator.dispatch('ctrl+k', 450, true)).toBe(true);
    expect(fired).toEqual(['drive:drive.details', 'shell:nav.calendar', 'shell:palette.open']);

    // Switching to Email lets Email's handler win over an ancestor registration with the same ID.
    unregDrive();
    unregShell();
    fired.length = 0;

    const unregShellEmail = coordinator.register({
      order: 1,
      definitions: [...shellDefs, ...emailDefs],
      activePillar: 'Email',
      onAction: (action) => fired.push('shell:' + action),
    });
    const unregEmail = coordinator.register({
      order: 2,
      definitions: emailDefs,
      activePillar: 'Email',
      onAction: (action) => fired.push('email:' + action),
    });

    expect(coordinator.dispatch('c', 600, false)).toBe(true);
    expect(coordinator.dispatch('a', 700, false)).toBe(true);
    expect(fired).toEqual(['email:email.compose', 'email:email.replyAll']);

    unregEmail();
    unregShellEmail();
  });
});
