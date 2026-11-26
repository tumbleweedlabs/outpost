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
  | 'nav.contacts'
  | 'nav.settings';

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  scope: 'Global' | 'Shell' | 'Navigation';
  description: string;
  defaultBinding: string;
}

export const shortcuts: readonly ShortcutDefinition[] = [
  { id: 'palette.open', label: 'Search and commands', scope: 'Global', description: 'Open the command palette', defaultBinding: 'mod+k' },
  { id: 'shell.cheatSheet', label: 'Keyboard shortcuts', scope: 'Global', description: 'Open the shortcut guide', defaultBinding: '?' },
  { id: 'shell.toggleSidebar', label: 'Toggle sidebar', scope: 'Shell', description: 'Show or hide the pillar sidebar', defaultBinding: '[' },
  { id: 'shell.toggleRail', label: 'Toggle navigation rail', scope: 'Shell', description: 'Show or hide navigation labels', defaultBinding: '\\' },
  { id: 'shell.focusFilter', label: 'Focus filter', scope: 'Shell', description: 'Focus the current pillar’s filter', defaultBinding: '/' },
  { id: 'nav.email', label: 'Go to Mail', scope: 'Navigation', description: 'Open Mail', defaultBinding: 'g e' },
  { id: 'nav.drive', label: 'Go to Drive', scope: 'Navigation', description: 'Open Drive', defaultBinding: 'g d' },
  { id: 'nav.notes', label: 'Go to Notes', scope: 'Navigation', description: 'Open Notes', defaultBinding: 'g n' },
  { id: 'nav.calendar', label: 'Go to Calendar', scope: 'Navigation', description: 'Open Calendar', defaultBinding: 'g c' },
  { id: 'nav.contacts', label: 'Go to Contacts', scope: 'Navigation', description: 'Open Contacts', defaultBinding: 'g k' },
  { id: 'nav.settings', label: 'Go to User Settings', scope: 'Navigation', description: 'Open User Settings', defaultBinding: 'g s' },
];

export function shortcutBinding(action: ShortcutActionId): string {
  return shortcuts.find(({ id }) => id === action)?.defaultBinding ?? '';
}

const modifiers = ['mod', 'ctrl', 'meta', 'alt', 'shift'];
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
        (keys.has('mod') && (keys.has('ctrl') || keys.has('meta')))) return null;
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

export function createShortcutMatcher(definitions: readonly ShortcutDefinition[]) {
  const bindings = definitions.flatMap(({ id, defaultBinding }) => {
    const strokes = parseBinding(defaultBinding);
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
  const printableSymbol = /^[\p{P}\p{S}]$/u.test(key);
  return [
    event.ctrlKey && 'ctrl',
    event.metaKey && 'meta',
    event.altKey && 'alt',
    event.shiftKey && !printableSymbol && 'shift',
    key,
  ].filter(Boolean).join('+');
}

export function shortcutLabel(binding: string): string {
  const mod = /Mac|iPhone|iPad/u.test(navigator.platform) ? '⌘' : 'Ctrl+';
  return binding.replace('mod+', mod).toUpperCase().replace('CTRL', 'Ctrl');
}
