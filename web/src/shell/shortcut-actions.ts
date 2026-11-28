import { createContext } from 'react';
import type { ShortcutActionId } from '../shortcuts/registry';

export const ShellShortcutActions = createContext<(action: ShortcutActionId) => void>(() => {});
