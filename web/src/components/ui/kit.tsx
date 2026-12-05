/*
 * The interface kit page (/ui-kit): one working example of each shared piece
 * in this folder, so they can be seen and tested in the real shell. It is not
 * linked from the app. The browser tests in web/e2e/ui-kit.e2e.ts drive it.
 */
import { useParams } from '@tanstack/react-router';
import {
  Archive, Bell, CalendarDays, Clock, Columns2, Inbox, Keyboard, List, MessageSquare, PanelRight, Reply, ReplyAll, Rows2, Square, Trash2,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDialog } from './confirm-dialog';
import { EmptyState } from './empty-state';
import { IconButton, IconToolbar } from './icon-button';
import { KeyChips } from './key-chips';
import { Popover } from './popover';
import { RelativeTime } from './relative-time';
import { SectionLayout, type SectionGroup } from './section-layout';
import { Sheet } from './sheet';
import { SidebarSettingsLink } from './sidebar-settings-link';
import { showToast } from './toast';
import { PillarBar, PillarSelectionBar, PillarViewSwitcher } from '../../shell/pillar-frame';

const groups: SectionGroup[] = [
  {
    label: 'Feedback',
    sections: [
      { id: 'toasts', label: 'Toasts', icon: Bell, to: '/ui-kit/$section', params: { section: 'toasts' } },
      { id: 'confirm', label: 'Confirm dialog', icon: Trash2, to: '/ui-kit/$section', params: { section: 'confirm' } },
      { id: 'empty', label: 'Empty state', icon: Inbox, to: '/ui-kit/$section', params: { section: 'empty' } },
    ],
  },
  {
    label: 'Surfaces',
    sections: [
      { id: 'popover', label: 'Popover', icon: MessageSquare, to: '/ui-kit/$section', params: { section: 'popover' } },
      { id: 'sheet', label: 'Sheet', icon: PanelRight, to: '/ui-kit/$section', params: { section: 'sheet' } },
    ],
  },
  {
    label: 'Controls',
    sections: [
      { id: 'buttons', label: 'Icon buttons', description: 'With key chips', icon: Keyboard, to: '/ui-kit/$section', params: { section: 'buttons' } },
      { id: 'time', label: 'Relative time', icon: Clock, to: '/ui-kit/$section', params: { section: 'time' } },
    ],
  },
];

export function UIKit() {
  const section = useParams({ strict: false, select: (params) => (params as { section?: string }).section ?? null });
  return (
    <>
      <header className="workspace-heading"><h1>Interface kit</h1></header>
      <SectionLayout title="Interface kit" home="/ui-kit" current={section} groups={groups}>
        {section === 'toasts' && <ToastDemo />}
        {section === 'confirm' && <ConfirmDemo />}
        {section === 'empty' && <EmptyState icon={Inbox} message="Nothing here yet" detail="Things you add show up here."
          action={<button type="button" className="primary-button">Add something</button>} testID="kit-empty" />}
        {section === 'popover' && <PopoverDemo />}
        {section === 'sheet' && <SheetDemo />}
        {section === 'buttons' && <ButtonsDemo />}
        {section === 'time' && <TimeDemo />}
        {section === null && <p className="muted">Choose a piece to try it.</p>}
      </SectionLayout>
    </>
  );
}

function ToastDemo() {
  const [count, setCount] = useState(3);
  return (
    <div className="account-actions">
      <p data-testid="kit-count">Items: {count}</p>
      <button type="button" className="secondary-button" onClick={() => {
        setCount((value) => value - 1);
        showToast({ message: 'Item removed', action: { label: 'Undo', run: () => setCount((value) => value + 1) } });
      }}>Remove an item</button>
      <button type="button" className="secondary-button" onClick={() => showToast({ message: 'Saved' })}>Show a notice</button>
      <button type="button" className="secondary-button" onClick={() => showToast({ message: 'Could not save', detail: 'Check your connection and try again.', tone: 'error' })}>
        Show an error
      </button>
    </div>
  );
}

function ConfirmDemo() {
  const [open, setOpen] = useState<'plain' | 'typed' | null>(null);
  const [result, setResult] = useState('');
  return (
    <div className="account-actions">
      <button type="button" className="secondary-button" onClick={() => setOpen('plain')}>Archive all</button>
      <button type="button" className="secondary-button" onClick={() => setOpen('typed')}>Delete account</button>
      <p role="status">{result}</p>
      {open === 'plain' && <ConfirmDialog title="Archive all messages?" message="They stay searchable in Archive." confirmLabel="Archive all"
        onConfirm={() => { setResult('Archived'); setOpen(null); }} close={() => setOpen(null)} />}
      {open === 'typed' && <ConfirmDialog title="Delete this account?" message="Its mail, notes and files are deleted for good." confirmLabel="Delete account"
        destructive typeToConfirm="work" onConfirm={async () => { setResult('Deleted'); }} close={() => setOpen(null)} />}
    </div>
  );
}

function PopoverDemo() {
  const slot = useRef<HTMLDivElement>(null);
  const [slotOpen, setSlotOpen] = useState(false);
  return (
    <div className="grid gap-4">
      <Popover label="Snooze until" title="Snooze until" testID="kit-popover"
        trigger={<button type="button" className="secondary-button">Snooze</button>}>
        {(close) => (
          <>
            <button type="button" className="secondary-button" onClick={close}>Tomorrow morning</button>
            <button type="button" className="secondary-button" onClick={close}>Next week</button>
          </>
        )}
      </Popover>
      <div ref={slot} className="secondary-button inline-flex w-fit items-center gap-2" tabIndex={0} role="button" data-testid="kit-slot"
        onClick={() => setSlotOpen(true)} onKeyDown={(event) => { if (event.key === 'Enter') setSlotOpen(true); }}>
        <CalendarDays size={16} aria-hidden="true" /> 10:00 – 11:00, open slot
      </div>
      <Popover label="New event" testID="kit-slot-popover" open={slotOpen} onOpenChange={setSlotOpen}
        anchor={() => slot.current?.getBoundingClientRect()} side="right">
        <label className="account-field">Title<input /></label>
      </Popover>
    </div>
  );
}

function SheetDemo() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" className="secondary-button" onClick={() => setOpen(true)}>Edit details</button>
      {open && (
        <Sheet title="Edit details" testID="kit-sheet" close={() => setOpen(false)}
          footer={<button type="button" className="primary-button" onClick={() => setOpen(false)}>Done</button>}>
          <label className="account-field">Name<input defaultValue="Example" /></label>
          <label className="account-field">Notes<textarea rows={4} /></label>
        </Sheet>
      )}
    </div>
  );
}

function ButtonsDemo() {
  const [last, setLast] = useState('');
  const [view, setView] = useState<'list' | 'split' | 'rows'>('split');
  const [selecting, setSelecting] = useState(false);
  return (
    <div className="grid gap-4">
      <div className="flex" data-testid="kit-toolbar-row">
        <IconToolbar label="Message actions">
          <IconButton icon={Reply} label="Reply" shortcut="r" onClick={() => setLast('Reply')} />
          <IconButton icon={ReplyAll} label="Reply all" shortcut="a" onClick={() => setLast('Reply all')} />
          <IconButton icon={Archive} label="Archive" shortcut="e" onClick={() => setLast('Archive')} />
          <IconButton icon={Trash2} label="Delete" shortcut="#" tone="danger" onClick={() => setLast('Delete')} />
        </IconToolbar>
      </div>
      <div className="flex items-center gap-2">
        <IconButton icon={Square} label="Select" shortcut="g e" onClick={() => setLast('Select')} />
        <span>Search: <KeyChips binding="mod+k" /></span>
      </div>
      <div className="flex flex-wrap items-center gap-2" data-testid="kit-compact-buttons">
        <button type="button" className="primary-button" onClick={() => setLast('Primary')}>Primary</button>
        <button type="button" className="secondary-button" onClick={() => setSelecting((v) => !v)}>
          {selecting ? 'Exit selection' : 'Toggle selection'}
        </button>
      </div>
      <div className="relative rounded-md border border-[var(--border-hairline)]" data-testid="kit-pillar-bar-demo">
        <PillarBar selecting={selecting} data-testid="kit-pillar-bar">
          {selecting ? (
            <PillarSelectionBar count={2} onClear={() => setSelecting(false)} testID="kit-selection-bar">
              <IconButton icon={Archive} label="Archive selected" onClick={() => setLast('Archive selected')} />
            </PillarSelectionBar>
          ) : (
            <>
              <span className="pillar-bar-title">Sample bar</span>
              <div className="pillar-bar-actions">
                <PillarViewSwitcher
                  label="Sample view"
                  mode="icons"
                  value={view}
                  onChange={(next) => { setView(next); setLast(next); }}
                  options={[
                    { id: 'split', label: 'Right split', icon: Columns2 },
                    { id: 'rows', label: 'Bottom split', icon: Rows2 },
                    { id: 'list', label: 'Full list', icon: List },
                  ]}
                />
              </div>
            </>
          )}
        </PillarBar>
      </div>
      <div className="max-w-56" data-testid="kit-sidebar-footer">
        <SidebarSettingsLink to="/settings/mail" label="Mail settings" testID="kit-settings-link" />
      </div>
      <p role="status">{last}</p>
    </div>
  );
}

function TimeDemo() {
  const [mounted] = useState(() => Date.now());
  return (
    <ul className="grid gap-2">
      <li>Just now: <RelativeTime value={mounted} /></li>
      <li>Earlier: <RelativeTime value={mounted - 5 * 60_000} /></li>
      <li>Last year: <RelativeTime value="2025-01-04T09:30:00Z" /></li>
    </ul>
  );
}
