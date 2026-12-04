export type ShortcutActionId =
  | 'palette.open'
  | 'shell.toggleSidebar'
  | 'shell.toggleRail'
  | 'shell.focusFilter'
  | 'shell.cheatSheet'
  | 'shell.undo'
  | 'nav.email'
  | 'nav.drive'
  | 'nav.notes'
  | 'nav.calendar'
  | 'calendar.newEvent'
  | 'calendar.today'
  | 'calendar.previous'
  | 'calendar.next'
  | 'calendar.day'
  | 'calendar.week'
  | 'calendar.month'
  | 'calendar.agenda'
  | 'calendar.delete'
  | 'nav.contacts'
  | 'contacts.next'
  | 'contacts.previous'
  | 'contacts.new'
  | 'contacts.edit'
  | 'nav.settings'
  | 'notes.new'
  | 'drive.hiddenFiles'
  | 'drive.details'
  | 'email.compose'
  | 'email.reply'
  | 'email.replyAll'
  | 'email.forward'
  | 'mail.next'
  | 'mail.previous'
  | 'mail.archive'
  | 'mail.trash'
  | 'mail.flag'
  | 'mail.toggleRead'
  | 'mail.select'
  | 'mail.move'
  | 'mail.snooze';

export type SharedShortcutScope = 'Global' | 'Shell' | 'Navigation';
export type PillarShortcutScope = 'Email' | 'Drive' | 'Notes' | 'Calendar' | 'Contacts';
export type ShortcutScope = SharedShortcutScope | PillarShortcutScope;

export const shortcutScopes: readonly ShortcutScope[] = [
  'Global',
  'Shell',
  'Navigation',
  'Email',
  'Drive',
  'Notes',
  'Calendar',
  'Contacts',
];

export interface ShortcutDefinition<Id extends string = ShortcutActionId> {
  id: Id;
  label: string;
  scope: ShortcutScope;
  description: string;
  binding: string;
}

export function isSharedShortcutScope(scope: ShortcutScope): scope is SharedShortcutScope {
  return scope === 'Global' || scope === 'Shell' || scope === 'Navigation';
}

export function scopesConflict(a: ShortcutScope, b: ShortcutScope): boolean {
  return a === b || isSharedShortcutScope(a) || isSharedShortcutScope(b);
}

const pillarScopeByPrefix: readonly (readonly [string, PillarShortcutScope])[] = [
  ['/mail', 'Email'],
  ['/drive', 'Drive'],
  ['/notes', 'Notes'],
  ['/calendar', 'Calendar'],
  ['/contacts', 'Contacts'],
];

export function pillarScopeForPath(pathname: string): PillarShortcutScope | null {
  for (const [prefix, scope] of pillarScopeByPrefix) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return scope;
  }
  return null;
}

export function isScopeActive(scope: ShortcutScope, activePillar: PillarShortcutScope | null): boolean {
  return isSharedShortcutScope(scope) || (activePillar !== null && scope === activePillar);
}

export const shortcuts: readonly ShortcutDefinition[] = [
  { id: 'palette.open', label: 'Search and commands', scope: 'Global', description: 'Open the command palette', binding: 'mod+k' },
  { id: 'shell.cheatSheet', label: 'Keyboard shortcuts', scope: 'Global', description: 'Open the shortcut guide', binding: '?' },
  { id: 'shell.undo', label: 'Undo', scope: 'Global', description: 'Undo the action in the latest notice', binding: 'z' },
  { id: 'shell.toggleSidebar', label: 'Toggle sidebar', scope: 'Shell', description: 'Show or hide the app sidebar', binding: '[' },
  { id: 'shell.toggleRail', label: 'Toggle navigation rail', scope: 'Shell', description: 'Show or hide navigation labels', binding: '\\' },
  { id: 'shell.focusFilter', label: 'Focus filter', scope: 'Shell', description: 'Focus the current app’s filter', binding: '/' },
  { id: 'nav.email', label: 'Go to Mail', scope: 'Navigation', description: 'Open Mail', binding: 'g e' },
  { id: 'nav.drive', label: 'Go to Drive', scope: 'Navigation', description: 'Open Drive', binding: 'g d' },
  { id: 'nav.notes', label: 'Go to Notes', scope: 'Navigation', description: 'Open Notes', binding: 'g n' },
  { id: 'nav.calendar', label: 'Go to Calendar', scope: 'Navigation', description: 'Open Calendar', binding: 'g c' },
  { id: 'calendar.newEvent', label: 'New event', scope: 'Calendar', description: 'Open the Calendar event form', binding: 'n' },
  { id: 'calendar.today', label: 'Today', scope: 'Calendar', description: 'Jump to today', binding: 't' },
  { id: 'calendar.previous', label: 'Previous period', scope: 'Calendar', description: 'Go to the previous day, week, or month', binding: 'arrowleft' },
  { id: 'calendar.next', label: 'Next period', scope: 'Calendar', description: 'Go to the next day, week, or month', binding: 'arrowright' },
  { id: 'calendar.day', label: 'Day view', scope: 'Calendar', description: 'Show one day', binding: 'd' },
  { id: 'calendar.week', label: 'Week view', scope: 'Calendar', description: 'Show one week', binding: 'w' },
  { id: 'calendar.month', label: 'Month view', scope: 'Calendar', description: 'Show one month', binding: 'm' },
  { id: 'calendar.agenda', label: 'Agenda view', scope: 'Calendar', description: 'Show a chronological list', binding: 'a' },
  { id: 'calendar.delete', label: 'Delete event', scope: 'Calendar', description: 'Delete the selected event, with Undo (Backspace works too)', binding: 'delete' },
  { id: 'nav.contacts', label: 'Go to Contacts', scope: 'Navigation', description: 'Open Contacts', binding: 'g k' },
  { id: 'contacts.next', label: 'Next contact', scope: 'Contacts', description: 'Open the next contact in the list', binding: 'arrowdown' },
  { id: 'contacts.previous', label: 'Previous contact', scope: 'Contacts', description: 'Open the previous contact in the list', binding: 'arrowup' },
  { id: 'contacts.new', label: 'New contact', scope: 'Contacts', description: 'Open the new contact form', binding: 'n' },
  { id: 'contacts.edit', label: 'Edit contact', scope: 'Contacts', description: 'Edit the open contact', binding: 'e' },
  { id: 'nav.settings', label: 'Go to User Settings', scope: 'Navigation', description: 'Open User Settings', binding: 'g s' },
  { id: 'notes.new', label: 'New note', scope: 'Notes', description: 'Create a note in the selected folder', binding: 'n' },
  { id: 'drive.hiddenFiles', label: 'Toggle hidden files', scope: 'Drive', description: 'Show or hide dotfiles in Drive', binding: 'mod+.' },
  { id: 'drive.details', label: 'Toggle Details', scope: 'Drive', description: 'Show or hide the Drive item inspector', binding: 'i' },
  { id: 'email.compose', label: 'Compose', scope: 'Email', description: 'Write a new message', binding: 'c' },
  { id: 'email.reply', label: 'Reply', scope: 'Email', description: 'Reply to the open conversation', binding: 'r' },
  { id: 'email.replyAll', label: 'Reply all', scope: 'Email', description: 'Reply to everyone in the open conversation', binding: 'a' },
  { id: 'email.forward', label: 'Forward', scope: 'Email', description: 'Forward the open conversation’s newest message', binding: 'f' },
  { id: 'mail.next', label: 'Next message', scope: 'Email', description: 'Open the next message in the list', binding: 'j' },
  { id: 'mail.previous', label: 'Previous message', scope: 'Email', description: 'Open the previous message in the list', binding: 'k' },
  { id: 'mail.archive', label: 'Archive', scope: 'Email', description: 'Archive the open or checked messages', binding: 'e' },
  { id: 'mail.trash', label: 'Move to Trash', scope: 'Email', description: 'Move the open or checked messages to Trash', binding: '#' },
  { id: 'mail.flag', label: 'Flag', scope: 'Email', description: 'Flag or unflag the open or checked messages', binding: 's' },
  { id: 'mail.toggleRead', label: 'Mark read or unread', scope: 'Email', description: 'Mark the open or checked messages read, or unread when they are all read', binding: 'u' },
  { id: 'mail.select', label: 'Select message', scope: 'Email', description: 'Check or uncheck the open message', binding: 'x' },
  { id: 'mail.move', label: 'Move to folder', scope: 'Email', description: 'Choose a folder to move the open or checked messages to', binding: 'v' },
  { id: 'mail.snooze', label: 'Snooze', scope: 'Email', description: 'Snooze the open or checked conversations', binding: 'b' },
];

export function shortcutBinding(action: ShortcutActionId, definitions = shortcuts): string {
  return definitions.find(({ id }) => id === action)?.binding ?? '';
}

const modifiers = ['mod', 'ctrl', 'meta', 'alt', 'shift'];
const printableSymbol = /^[\p{P}\p{S}]$/u;
const namedKey = /^(?:arrow(?:up|down|left|right)|f(?:[1-9]|1[0-2])|escape|enter|backspace|delete|space|tab|home|end|pageup|pagedown)$/u;

export function parseBinding(binding: string): string[] | null {
  const strokes = binding.trim().toLowerCase().split(/\s+/u);
  if (strokes.length > 2) return null;
  const normalized: string[] = [];
  for (const stroke of strokes) {
    const parts = stroke.split('+');
    const key = parts.pop() ?? '';
    const keys = new Set(parts);
    if ((!/^[a-z0-9\p{P}\p{S}]$/u.test(key) && !namedKey.test(key)) ||
        keys.size !== parts.length || parts.some((part) => !modifiers.includes(part)) ||
        (keys.has('mod') && (keys.has('ctrl') || keys.has('meta'))) ||
        (keys.has('shift') && printableSymbol.test(key))) return null;
    normalized.push([...modifiers.filter((part) => keys.has(part)), key].join('+'));
  }
  return normalized;
}

function equivalentStroke(a: string, b: string): boolean {
  const expand = (stroke: string) => stroke.startsWith('mod+')
    ? [stroke.replace('mod+', 'ctrl+'), stroke.replace('mod+', 'meta+')]
    : [stroke];
  return expand(a).some((candidate) => expand(b).includes(candidate));
}

export function bindingConflicts(a: string, b: string): boolean {
  const first = parseBinding(a);
  const second = parseBinding(b);
  if (!first || !second) return false;
  const [shorter, longer] = first.length <= second.length ? [first, second] : [second, first];
  return shorter.every((stroke, index) => equivalentStroke(stroke, longer[index]!));
}

// Keep essential keyboard navigation and common browser/system actions available.
const reservedKey = /^(?:tab|escape|enter|space|f[1-9]|f1[0-2])$/u;
const browserShortcut = /^(?:mod|ctrl|meta)\+(?:shift\+)?[0-9acdfghjlnopqrstuvwxz]$/u;
const systemShortcut = /^alt\+(?:[0-9]|arrowleft|arrowright)$/u;

function isReserved(stroke: string) {
  const key = stroke.split('+').at(-1)!;
  return reservedKey.test(key) || browserShortcut.test(stroke) || systemShortcut.test(stroke);
}

function conflictingShortcut<Id extends string>(
  definition: ShortcutDefinition<Id>,
  definitions: readonly ShortcutDefinition<Id>[],
) {
  return definitions.find((other) =>
    other.id !== definition.id &&
    scopesConflict(definition.scope, other.scope) &&
    bindingConflicts(definition.binding, other.binding),
  );
}

export function configuredShortcuts<Id extends string = ShortcutActionId>(
  overrides?: Record<string, string>,
  base: readonly ShortcutDefinition<Id>[] = shortcuts as readonly ShortcutDefinition<Id>[],
): readonly ShortcutDefinition<Id>[] {
  if (!overrides) return base;
  let definitions = base.map((definition) => {
    const binding = parseBinding(overrides[definition.id] ?? '');
    return binding && !binding.some(isReserved) ? { ...definition, binding: binding.join(' ') } : definition;
  });
  // Older clients can write preferences without checking collisions. Resolve
  // them together so a valid swap between two shortcuts still works.
  for (;;) {
    const resolved = definitions.map((definition, index) =>
      conflictingShortcut(definition, definitions) ? base[index]! : definition,
    );
    if (resolved.every((definition, index) => definition === definitions[index])) return resolved;
    definitions = resolved;
  }
}

export function validateBindings<Id extends string = ShortcutActionId>(
  overrides: Partial<Record<Id, string>>,
  base: readonly ShortcutDefinition<Id>[] = shortcuts as readonly ShortcutDefinition<Id>[],
) {
  const errors: Partial<Record<Id, string>> = {};
  const definitions = base.map((definition) => ({
    ...definition, binding: overrides[definition.id] ?? definition.binding,
  }));
  for (const definition of definitions) {
    const strokes = parseBinding(definition.binding);
    if (!strokes) {
      errors[definition.id] = 'Enter a key or a two-key chord. Type symbols such as ? directly.';
    } else if (strokes.some(isReserved)) {
      errors[definition.id] = 'This key combination is reserved for the browser or system.';
    } else {
      const conflict = conflictingShortcut(definition, definitions);
      if (conflict) errors[definition.id] = 'Conflicts with “' + conflict.label + '”.';
    }
  }
  return errors;
}

export function createShortcutMatcher<Id extends string = ShortcutActionId>(
  definitions: readonly ShortcutDefinition<Id>[],
  activePillar: PillarShortcutScope | null = null,
) {
  const bindings = definitions.flatMap(({ id, scope, binding }) => {
    if (!isScopeActive(scope, activePillar)) return [];
    const strokes = parseBinding(binding);
    return strokes ? [{ id, first: strokes[0]!, second: strokes[1] }] : [];
  });
  let pending: { stroke: string; expiresAt: number } | undefined;

  return {
    reset() { pending = undefined; },
    press(stroke: string, now: number): { action: Id } | { pending: true } | null {
      const prefix = pending;
      pending = undefined;
      if (prefix && now < prefix.expiresAt) {
        const chord = bindings.find(({ first, second }) =>
          second && equivalentStroke(first, prefix.stroke) && equivalentStroke(second, stroke));
        if (chord) return { action: chord.id };
      }
      const matching = bindings.filter(({ first }) => equivalentStroke(first, stroke));
      const single = matching.find(({ second }) => !second);
      if (single) return { action: single.id };
      if (matching.length) {
        pending = { stroke, expiresAt: now + 1000 };
        return { pending: true };
      }
      return null;
    },
  };
}

export function keyboardStroke(event: KeyboardEvent): string {
  const key = event.key === ' ' ? 'space' : event.key.toLowerCase();
  return [
    event.ctrlKey && 'ctrl',
    event.metaKey && 'meta',
    event.altKey && 'alt',
    event.shiftKey && !printableSymbol.test(key) && 'shift',
    key,
  ].filter(Boolean).join('+');
}

export function shortcutLabel(binding: string): string {
  const mod = /Mac|iPhone|iPad/u.test(navigator.platform) ? '⌘' : 'Ctrl+';
  return binding.replace('mod+', mod).toUpperCase().replace('CTRL', 'Ctrl');
}
