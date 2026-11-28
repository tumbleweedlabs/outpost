export type ShortcutActionId =
  | 'palette.open'
  | 'shell.toggleSidebar'
  | 'shell.toggleRail'
  | 'shell.focusFilter'
  | 'shell.cheatSheet'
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
  | 'nav.contacts'
  | 'nav.settings'
  | 'drive.hiddenFiles'
  | 'drive.details';

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  scope: 'Global' | 'Shell' | 'Navigation' | 'Drive' | 'Calendar';
  description: string;
  binding: string;
}

export const shortcuts: readonly ShortcutDefinition[] = [
  { id: 'palette.open', label: 'Search and commands', scope: 'Global', description: 'Open the command palette', binding: 'mod+k' },
  { id: 'shell.cheatSheet', label: 'Keyboard shortcuts', scope: 'Global', description: 'Open the shortcut guide', binding: '?' },
  { id: 'shell.toggleSidebar', label: 'Toggle sidebar', scope: 'Shell', description: 'Show or hide the pillar sidebar', binding: '[' },
  { id: 'shell.toggleRail', label: 'Toggle navigation rail', scope: 'Shell', description: 'Show or hide navigation labels', binding: '\\' },
  { id: 'shell.focusFilter', label: 'Focus filter', scope: 'Shell', description: 'Focus the current pillar’s filter', binding: '/' },
  { id: 'nav.email', label: 'Go to Mail', scope: 'Navigation', description: 'Open Mail', binding: 'g e' },
  { id: 'nav.drive', label: 'Go to Drive', scope: 'Navigation', description: 'Open Drive', binding: 'g d' },
  { id: 'nav.notes', label: 'Go to Notes', scope: 'Navigation', description: 'Open Notes', binding: 'g n' },
  { id: 'nav.calendar', label: 'Go to Calendar', scope: 'Navigation', description: 'Open Calendar', binding: 'g c' },
  { id: 'calendar.newEvent', label: 'New event', scope: 'Calendar', description: 'Open the Calendar event form', binding: 'c' },
  { id: 'calendar.today', label: 'Today', scope: 'Calendar', description: 'Jump to today', binding: 't' },
  { id: 'calendar.previous', label: 'Previous period', scope: 'Calendar', description: 'Go to the previous day, week, or month', binding: 'arrowleft' },
  { id: 'calendar.next', label: 'Next period', scope: 'Calendar', description: 'Go to the next day, week, or month', binding: 'arrowright' },
  { id: 'calendar.day', label: 'Day view', scope: 'Calendar', description: 'Show one day', binding: 'd' },
  { id: 'calendar.week', label: 'Week view', scope: 'Calendar', description: 'Show one week', binding: 'w' },
  { id: 'calendar.month', label: 'Month view', scope: 'Calendar', description: 'Show one month', binding: 'm' },
  { id: 'calendar.agenda', label: 'Agenda view', scope: 'Calendar', description: 'Show a chronological list', binding: 'a' },
  { id: 'nav.contacts', label: 'Go to Contacts', scope: 'Navigation', description: 'Open Contacts', binding: 'g k' },
  { id: 'nav.settings', label: 'Go to User Settings', scope: 'Navigation', description: 'Open User Settings', binding: 'g s' },
  { id: 'drive.hiddenFiles', label: 'Toggle hidden files', scope: 'Drive', description: 'Show or hide dotfiles in Drive', binding: 'mod+.' },
  { id: 'drive.details', label: 'Toggle Details', scope: 'Drive', description: 'Show or hide the Drive item inspector', binding: 'i' },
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

function conflictingShortcut(definition: ShortcutDefinition, definitions: readonly ShortcutDefinition[]) {
  return definitions.find((other) => other.id !== definition.id && bindingConflicts(definition.binding, other.binding));
}

export function configuredShortcuts(overrides?: Record<string, string>): readonly ShortcutDefinition[] {
  if (!overrides) return shortcuts;
  let definitions = shortcuts.map((definition) => {
    const binding = parseBinding(overrides[definition.id] ?? '');
    return binding && !binding.some(isReserved) ? { ...definition, binding: binding.join(' ') } : definition;
  });
  // Older clients can write preferences without checking collisions. Resolve
  // them together so a valid swap between two shortcuts still works.
  for (;;) {
    const resolved = definitions.map((definition, index) => conflictingShortcut(definition, definitions) ? shortcuts[index]! : definition);
    if (resolved.every((definition, index) => definition === definitions[index])) return resolved;
    definitions = resolved;
  }
}

export function validateBindings(overrides: Partial<Record<ShortcutActionId, string>>) {
  const errors: Partial<Record<ShortcutActionId, string>> = {};
  const definitions = shortcuts.map((definition) => ({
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

export function createShortcutMatcher(definitions: readonly ShortcutDefinition[]) {
  const bindings = definitions.flatMap(({ id, binding }) => {
    const strokes = parseBinding(binding);
    return strokes ? [{ id, first: strokes[0]!, second: strokes[1] }] : [];
  });
  let pending: { stroke: string; expiresAt: number } | undefined;

  return {
    reset() { pending = undefined; },
    press(stroke: string, now: number): { action: ShortcutActionId } | { pending: true } | null {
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
