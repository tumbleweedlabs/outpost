/*
 * The Workspace Header's search slot, in the centre of the bar.
 *
 * For now it holds a button that opens the search and command dialog. The
 * Unified Search ticket replaces the button with the search field itself.
 * Below 768px the button shows its icon only.
 */
import { Search } from 'lucide-react';
import { useContext } from 'react';
import { shortcutBinding, shortcutLabel } from '../shortcuts/registry';
import type { HeaderSlotProps } from './header-slots';
import { ShellShortcutActions } from './shortcut-actions';
import './header-search.css';

export function HeaderSearch({ shortcuts }: HeaderSlotProps) {
  const runAction = useContext(ShellShortcutActions);
  return (
    <button type="button" className="header-search-trigger" data-testid="command-trigger"
      aria-label="Search and commands" onClick={() => runAction('palette.open')}>
      <Search size={16} aria-hidden="true" />
      <span className="header-search-hint">Search</span>
      <kbd>{shortcutLabel(shortcutBinding('palette.open', shortcuts))}</kbd>
    </button>
  );
}
