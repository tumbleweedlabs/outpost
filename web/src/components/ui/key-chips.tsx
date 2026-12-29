/*
 * KeyChips: shows a shortcut binding as keyboard keys.
 *
 *   <KeyChips binding="mod+k" />   ->  [Ctrl] [K]   (⌘ K on a Mac)
 *   <KeyChips binding="g e" />     ->  [G] then [E]
 *   <KeyChips binding="shift+arrowleft" />  ->  [Shift] [←]
 *
 * `binding` uses the shortcut registry's syntax (web/src/shortcuts/registry.ts):
 * strokes separated by a space, keys in a stroke joined by `+`, and `mod`
 * meaning ⌘ on Apple platforms and Ctrl elsewhere. `keyChipStrokes()` returns
 * the same labels as plain strings, for places that need text (aria-label,
 * tooltips). An empty binding renders nothing.
 */
import './key-chips.css';

const namedKeys: Record<string, string> = {
  arrowleft: '←',
  arrowright: '→',
  arrowup: '↑',
  arrowdown: '↓',
  escape: 'Esc',
  enter: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  space: 'Space',
  tab: 'Tab',
  home: 'Home',
  end: 'End',
  pageup: 'Page Up',
  pagedown: 'Page Down',
};

function isApple() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/u.test(navigator.platform);
}

function keyLabel(key: string, apple: boolean): string {
  switch (key) {
    case 'mod':
      return apple ? '⌘' : 'Ctrl';
    case 'ctrl':
      return apple ? '⌃' : 'Ctrl';
    case 'meta':
      return apple ? '⌘' : 'Meta';
    case 'alt':
      return apple ? '⌥' : 'Alt';
    case 'shift':
      return apple ? '⇧' : 'Shift';
  }
  return namedKeys[key] ?? key.toUpperCase();
}

/** The keys of each stroke, as display labels: `'g e'` gives `[['G'], ['E']]`. */
export function keyChipStrokes(binding: string, apple = isApple()): string[][] {
  const trimmed = binding.trim().toLowerCase();
  if (!trimmed) return [];
  return trimmed.split(/\s+/u).map((stroke) => {
    // A lone '+' is a key, not a separator.
    const keys =
      stroke === '+'
        ? ['+']
        : stroke.endsWith('++')
          ? [...stroke.slice(0, -2).split('+'), '+']
          : stroke.split('+');
    return keys.map((key) => keyLabel(key, apple));
  });
}

/** Plain text for a binding, such as "Ctrl K" or "G then E". */
export function keyChipText(binding: string): string {
  return keyChipStrokes(binding)
    .map((keys) => keys.join(' '))
    .join(' then ');
}

export function KeyChips({ binding, className }: { binding: string; className?: string }) {
  const strokes = keyChipStrokes(binding);
  if (!strokes.length) return null;
  return (
    <span className={'key-chips' + (className ? ' ' + className : '')} data-testid="key-chips">
      {strokes.map((keys, strokeIndex) => (
        <span className="key-chips-stroke" key={strokeIndex}>
          {strokeIndex > 0 && <span className="key-chips-then">then</span>}
          {keys.map((key, keyIndex) => (
            <kbd key={keyIndex}>{key}</kbd>
          ))}
        </span>
      ))}
    </span>
  );
}
