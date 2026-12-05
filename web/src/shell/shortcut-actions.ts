import { createContext } from 'react';
import { shortcuts, type ShortcutActionId, type ShortcutDefinition } from '../shortcuts/registry';

/** Runs a shell action, such as `palette.open`, from anywhere inside the Workspace. */
export const ShellShortcutActions = createContext<(action: ShortcutActionId) => void>(() => {});

/** Every shortcut with the signed-in User's own bindings, for a tooltip or menu that shows one (`shortcutBinding`). */
export const ShellShortcuts = createContext<readonly ShortcutDefinition[]>(shortcuts);

/** Opens today's Daily Note via the shell-level mutation so errors render in `<main>`. */
export const ShellToday = createContext<{ open: () => void; isPending: boolean }>({
  open: () => {},
  isPending: false,
});
