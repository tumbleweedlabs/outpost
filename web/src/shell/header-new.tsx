/*
 * The Workspace Header's Split + New Universal Create button, to the right of search.
 *
 * - Left side: 1-click active Pillar default creation keeping the existing
 *   accessible name (Compose, Upload, New note, New event, New contact).
 * - Right chevron: menu with all create actions for the active Pillar on top,
 *   a horizontal rule, and one primary create action per unfocused Pillar below
 *   in stable Navigation Rail order.
 * - Outside a Pillar (User Settings, Admin): single + New menu button listing
 *   all five Pillars' primary create actions.
 * - On phones (< 768px): text label hides so the button collapses to +.
 */
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { useNavigate } from '@tanstack/react-router';
import {
  BookUser,
  CalendarDays,
  CalendarPlus,
  ChevronDown,
  FilePlus2,
  FolderPlus,
  FolderUp,
  LayoutTemplate,
  Plus,
  SquarePen,
  Upload,
  UserPlus,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Tip } from '../components/ui/icon-button';
import { KeyChips } from '../components/ui/key-chips';
import { useDriveUploads } from '../drive/uploads';
import { openCompose } from '../mail/compose/store';
import { shortcutBinding } from '../shortcuts/registry';
import {
  createPillarForPath,
  getCreateMenuSections,
  mergeCreateAvailability,
  primaryCreateAction,
  runRegisteredCreateHandler,
  useCreateRegistry,
  type CreateActionAvailability,
  type CreateActionDefinition,
  type CreateActionId,
} from './create-actions';
import type { HeaderSlotProps } from './header-slots';
import { ShellToday } from './shortcut-actions';
import './header-new.css';

const actionIcons: Record<CreateActionId, LucideIcon> = {
  'mail.compose': SquarePen,
  'drive.upload': Upload,
  'drive.uploadFolder': FolderUp,
  'drive.newFolder': FolderPlus,
  'notes.newNote': FilePlus2,
  'notes.newFolder': FolderPlus,
  'notes.today': CalendarDays,
  'notes.fromTemplate': LayoutTemplate,
  'calendar.newEvent': CalendarPlus,
  'calendar.newCalendar': CalendarDays,
  'contacts.newContact': UserPlus,
  'contacts.newAddressBook': BookUser,
};

export function HeaderNew({ path, shortcuts }: HeaderSlotProps) {
  const navigate = useNavigate();
  const todayAction = useContext(ShellToday);
  const { canWrite, limit, readOnly } = useDriveUploads();
  const activePillar = createPillarForPath(path);
  const availabilityByPillar = useCreateRegistry((s) => s.availabilityByPillar);
  const queuePendingCreate = useCreateRegistry((s) => s.queuePendingCreate);

  const [menuOpen, setMenuOpen] = useState(false);
  const pickedActionRef = useRef(false);

  // Subscribe synchronously to `Ctrl+Alt+N` / `⌘⌥N` menu open requests so
  // keyboard navigation immediately after the shortcut hits the open popup.
  useEffect(() => {
    let lastRequest = useCreateRegistry.getState().menuOpenRequest;
    return useCreateRegistry.subscribe((state) => {
      if (state.menuOpenRequest === lastRequest) return;
      lastRequest = state.menuOpenRequest;
      // Dismiss any open combobox/input focus (such as Workspace Search) before
      // opening + New so Escape closes + New on the first keypress.
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      setMenuOpen(true);
    });
  }, []);

  const availability = useMemo<Partial<Record<CreateActionId, CreateActionAvailability>>>(() => {
    const pillarOverrides = mergeCreateAvailability(availabilityByPillar);
    const driveUploadUnavailable = readOnly || !canWrite || !limit;
    const driveWriteUnavailable = readOnly || !canWrite;
    return {
      'drive.upload': { disabled: driveUploadUnavailable },
      'drive.uploadFolder': { disabled: driveUploadUnavailable },
      'drive.newFolder': { disabled: driveWriteUnavailable },
      'notes.newNote': { disabled: driveWriteUnavailable },
      'notes.newFolder': { disabled: driveWriteUnavailable },
      'notes.fromTemplate': { hidden: true, disabled: driveWriteUnavailable },
      ...pillarOverrides,
    };
  }, [availabilityByPillar, canWrite, limit, readOnly]);

  const primary = activePillar ? primaryCreateAction(activePillar) : null;
  const primaryState = primary ? availability[primary.id] : undefined;
  const sections = useMemo(
    () => getCreateMenuSections(activePillar, availability),
    [activePillar, availability],
  );

  const createShortcut = shortcutBinding('shell.create', shortcuts);
  const menuShortcut = shortcutBinding('shell.newMenu', shortcuts);

  const triggerAction = useCallback((action: CreateActionDefinition) => {
    const state = availability[action.id];
    if (state?.disabled || state?.hidden) return;
    if (runRegisteredCreateHandler(action.id)) return;
    if (action.id === 'mail.compose') {
      if (activePillar !== 'mail') void navigate({ to: '/mail' });
      void openCompose();
      return;
    }
    if (action.id === 'notes.today') {
      todayAction?.open();
      return;
    }
    queuePendingCreate(action.id);
    void navigate({ to: action.path });
  }, [activePillar, availability, navigate, queuePendingCreate, todayAction]);

  const handleSelectItem = useCallback((action: CreateActionDefinition) => {
    pickedActionRef.current = true;
    setMenuOpen(false);
    triggerAction(action);
  }, [triggerAction]);

  const finalFocus = useCallback(() => {
    const picked = pickedActionRef.current;
    pickedActionRef.current = false;
    return !picked;
  }, []);

  const primaryTooltipLabel = useMemo(() => {
    if (!primary) return 'New';
    const base = primary.tooltipLabel ?? primary.buttonLabel ?? primary.label;
    return primaryState?.hint ? `${base} (${primaryState.hint})` : base;
  }, [primary, primaryState?.hint]);

  const renderMenuItem = (action: CreateActionDefinition, showCreateShortcut: boolean) => {
    const Icon = actionIcons[action.id];
    const itemState = availability[action.id];
    const hintID = itemState?.hint ? `header-new-hint-${action.id}` : undefined;
    return (
      <BaseMenu.Item
        key={action.id}
        className="menu-item header-new-menu-item"
        data-testid={`header-new-item-${action.id}`}
        aria-label={action.label}
        aria-describedby={hintID}
        disabled={itemState?.disabled}
        onClick={() => handleSelectItem(action)}
      >
        <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
        <span className="header-new-menu-item-text">
          <span>{action.label}</span>
          {itemState?.hint && (
            <span id={hintID} className="header-new-menu-item-hint">{itemState.hint}</span>
          )}
        </span>
        {showCreateShortcut && createShortcut && (
          <span className="header-new-shortcut" aria-hidden="true">
            <KeyChips binding={createShortcut} />
          </span>
        )}
      </BaseMenu.Item>
    );
  };

  const menuPopup = (
    <BaseMenu.Portal>
      <BaseMenu.Positioner side="bottom" align="end" sideOffset={6} className="menu-positioner">
        <BaseMenu.Popup
          className="menu-popup header-new-menu"
          aria-label="Create new"
          data-testid="header-new-menu"
          finalFocus={finalFocus}
        >
          {sections.active.map((action, index) => renderMenuItem(action, index === 0))}
          {sections.active.length > 0 && sections.other.length > 0 && (
            <BaseMenu.Separator className="menu-separator" data-testid="header-new-separator" />
          )}
          {sections.other.map((action) => renderMenuItem(action, false))}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );

  if (!primary) {
    return (
      <BaseMenu.Root open={menuOpen} onOpenChange={setMenuOpen}>
        <Tip side="bottom" label="Create menu" shortcut={menuShortcut} disabled={menuOpen}>
          <BaseMenu.Trigger
            className="header-new-single"
            aria-label="New"
            data-testid="header-new-chevron"
          >
            <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
            <span className="header-new-label">New</span>
            <ChevronDown size={14} strokeWidth={1.75} className="header-new-chevron-icon" aria-hidden="true" />
          </BaseMenu.Trigger>
        </Tip>
        {menuPopup}
      </BaseMenu.Root>
    );
  }

  const primaryLabel = primary.buttonLabel ?? primary.label;

  return (
    <div className="header-new-split" data-testid="header-new">
      <Tip side="bottom" label={primaryTooltipLabel} shortcut={createShortcut}>
        <button
          type="button"
          className="header-new-primary"
          aria-label={primaryLabel}
          data-testid="header-new-primary"
          disabled={primaryState?.disabled}
          onClick={() => triggerAction(primary)}
        >
          <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
          <span className="header-new-label">{primaryLabel}</span>
        </button>
      </Tip>
      <BaseMenu.Root open={menuOpen} onOpenChange={setMenuOpen}>
        <Tip side="bottom" label="Create menu" shortcut={menuShortcut} disabled={menuOpen}>
          <BaseMenu.Trigger
            className="header-new-chevron"
            aria-label="New"
            data-testid="header-new-chevron"
          >
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
          </BaseMenu.Trigger>
        </Tip>
        {menuPopup}
      </BaseMenu.Root>
    </div>
  );
}
