import { ContextMenu } from '@base-ui/react/context-menu';
import { Ellipsis } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../components/ui/icon-button';
import { Check } from 'lucide-react';
import { Menu, MenuItem, MenuRadioGroup, MenuRadioIndicator, MenuRadioItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';

/** What a note's ⋯ menu and right-click menu can do; a missing action leaves its item out. */
export interface NoteMenuActions {
  pinned: boolean;
  pin?: () => void;
  rename?: () => void;
  duplicate?: () => void;
  move?: () => void;
  showInDrive?: () => void;
  remove?: () => void;
  /** Styled or Raw, offered in the menu where the toolbar has no room for them (a phone). */
  mode?: { value: 'styled' | 'raw'; set: (mode: 'styled' | 'raw') => void };
}

/** The menu's items, under a muted line naming the note they act on. */
export function NoteMenuItems({ title, actions }: { title?: string; actions: NoteMenuActions }) {
  const { pinned, pin, rename, duplicate, move, showInDrive, remove, mode } = actions;
  return <>
    {title && <div className="notes-menu-heading" aria-hidden="true"><bdi>{title}</bdi></div>}
    {mode && <>
      <MenuRadioGroup value={mode.value}>
        {(['styled', 'raw'] as const).map((value) => (
          <MenuRadioItem key={value} value={value} className="menu-item" closeOnClick onClick={() => mode.set(value)}>
            <span className="menu-check"><MenuRadioIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuRadioIndicator></span>
            {value === 'styled' ? 'Styled' : 'Raw Markdown'}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      <MenuSeparator className="menu-separator" />
    </>}
    {pin && <MenuItem className="menu-item" onClick={pin}>{pinned ? 'Unpin' : 'Pin'}</MenuItem>}
    {rename && <MenuItem className="menu-item" onClick={rename}>Rename</MenuItem>}
    {duplicate && <MenuItem className="menu-item" onClick={duplicate}>Duplicate</MenuItem>}
    {move && <MenuItem className="menu-item" onClick={move}>Move…</MenuItem>}
    {showInDrive && <MenuItem className="menu-item" onClick={showInDrive}>Show in Drive</MenuItem>}
    {remove && <>
      <MenuSeparator className="menu-separator" />
      <MenuItem className="menu-item" data-tone="danger" onClick={remove}>Delete</MenuItem>
    </>}
  </>;
}

/**
 * Rename moves focus into the note's title, which an open menu would not
 * allow, so it runs as the menu hands focus back, in place of that.
 */
function useRenameOnClose(actions: NoteMenuActions | undefined) {
  const pending = useRef<() => void>(null);
  const deferred = actions?.rename ? { ...actions, rename: () => { pending.current = actions.rename!; } } : actions;
  const finalFocus = (fallback: () => boolean | HTMLElement | null) => () => {
    const rename = pending.current;
    if (!rename) return fallback();
    pending.current = null;
    rename();
    return false;
  };
  return { deferred, finalFocus };
}

/**
 * The ⋯ button that opens a note's actions. `row` names the element around it
 * that the menu opens below, such as the list row it acts on, so the menu
 * leaves that row's outline in view.
 */
export function NoteMenuButton({ title, actions, className, onOpenChange, row }: {
  title: string; actions: NoteMenuActions; className?: string; onOpenChange?: (open: boolean) => void; row?: string;
}) {
  const label = `Actions for ${title}`;
  const { deferred, finalFocus } = useRenameOnClose(actions);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Menu side="bottom" label={label} onOpenChange={onOpenChange} finalFocus={finalFocus(() => true)}
      sideOffset={row ? 4 : undefined} anchor={row ? () => trigger.current?.closest(row) ?? trigger.current : undefined}
      trigger={<MenuTrigger ref={trigger} render={<IconButton icon={Ellipsis} label="More actions" aria-label={label} className={className} />} />}>
      <NoteMenuItems title={title} actions={deferred!} />
    </Menu>
  );
}

/**
 * Right-click on a note row opens the same actions as its ⋯ button. The row is
 * found from the click, so one menu serves the whole list.
 */
export function NoteContextMenu({ actionsFor, children }: {
  actionsFor: (id: string) => { title: string; actions: NoteMenuActions } | undefined;
  children: ReactNode;
}) {
  const [current, setCurrent] = useState<{ title: string; actions: NoteMenuActions }>();
  const rowLink = useRef<HTMLElement>(null);
  const targetRow = useRef<HTMLElement>(null);
  const { deferred, finalFocus } = useRenameOnClose(current?.actions);
  return (
    <ContextMenu.Root onOpenChange={(open, details) => {
      // The row the menu acts on stays marked until the menu closes.
      targetRow.current?.removeAttribute('data-menu-target');
      targetRow.current = null;
      if (!open) return;
      const target = details.event.target;
      const row = target instanceof Element ? target.closest<HTMLElement>('[data-note-id]') : null;
      const found = row?.dataset.noteId ? actionsFor(row.dataset.noteId) : undefined;
      if (!found) {
        details.cancel();
        return;
      }
      setCurrent(found);
      rowLink.current = row?.querySelector('.notes-list-link') ?? null;
      targetRow.current = row;
      row?.setAttribute('data-menu-target', '');
    }}>
      <ContextMenu.Trigger className="notes-list-context">{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="menu-positioner" sideOffset={4}>
          <ContextMenu.Popup className="menu-popup" aria-label={current ? `Actions for ${current.title}` : 'Note actions'}
            finalFocus={finalFocus(() => rowLink.current ?? true)}>
            {deferred && <NoteMenuItems title={current?.title} actions={deferred} />}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
