import {
  Archive,
  Clock,
  Code2,
  Ellipsis,
  Flag,
  FolderInput,
  Forward,
  Reply,
  ReplyAll,
  MailCheck,
  MailOpen,
  Printer,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { replyTarget, useReplyStarter, type ReplySource } from './compose/reply';
import type { ShortcutActionId } from '../shortcuts/registry';
import type { MailMessageAction } from './triage-api';
import './thread-bar.css';

export type ShortcutBindings = Partial<Record<ShortcutActionId, string>>;

interface MailThreadBarProps {
  /** Names the toolbar, such as "Conversation actions" or "Selected messages". */
  label: string;
  available: ReadonlySet<MailMessageAction>;
  /** Every target is flagged, so Flag unflags. */
  flagged: boolean;
  /** Some target is unread, so the read button marks read. */
  unread: boolean;
  pending: boolean;
  /** The User's keys for the actions, shown in the tooltips. */
  shortcuts: ShortcutBindings;
  onAction: (action: MailMessageAction) => void;
  onToggleRead: () => void;
  /** Opens the folder picker (V). */
  onMove?: () => void;
  /** The Snooze menu, or nothing when this mail can't be snoozed. */
  snooze?: ReactNode;
  onViewSource?: () => void;
  onPrint?: () => void;
  /**
   * On a phone the bar sits at the bottom of the open message, in place of
   * the tab bar: Archive, Trash, Snooze, Reply and More. Reply answers the
   * newest of `messages`.
   */
  phone?: { userID: string; threadID: string; messages: readonly ReplySource[] };
}

type Slot = { action: MailMessageAction; label: string; icon: LucideIcon; tone?: 'danger' };

const archiveSlot: Slot = { action: 'archive', label: 'Archive', icon: Archive };
const notSpamSlot: Slot = { action: 'not_spam', label: 'Not spam', icon: ShieldCheck };
const trashSlot: Slot = { action: 'trash', label: 'Trash', icon: Trash2 };
const deleteSlot: Slot = { action: 'delete', label: 'Delete forever', icon: XCircle, tone: 'danger' };

/**
 * One row of icon buttons for the open conversation, or for the checked rows:
 * Archive, Trash, Move | Snooze, Flag, Mark read | More. Each button keeps its
 * place in every folder, so a run of clicks never lands on the wrong one: in
 * Spam the first button is Not spam, and in Trash the second is Delete
 * forever. Archive, Trash and Move show their names when the bar has room.
 */
export function MailThreadBar(props: MailThreadBarProps) {
  return props.phone ? <MailPhoneBar {...props} phone={props.phone} /> : <MailDesktopBar {...props} />;
}

function MailDesktopBar({
  label,
  available,
  flagged,
  unread,
  pending,
  shortcuts,
  onAction,
  onToggleRead,
  onMove,
  snooze,
  onViewSource,
  onPrint,
}: MailThreadBarProps) {
  const first = available.has('not_spam') ? notSpamSlot : archiveSlot;
  const second = !available.has('trash') && available.has('delete') ? deleteSlot : trashSlot;
  const more: Slot[] = [];
  if (available.has('spam')) more.push({ action: 'spam', label: 'Spam', icon: ShieldAlert });
  if (second !== deleteSlot && available.has('delete')) more.push(deleteSlot);

  const slotButton = (slot: Slot, shortcut: ShortcutActionId | undefined, className?: string) => {
    const enabled = available.has(slot.action);
    return (
      <IconButton
        icon={slot.icon}
        label={slot.label}
        shortcut={shortcut ? shortcuts[shortcut] : undefined}
        tone={slot.tone}
        className={className}
        aria-disabled={!enabled || pending || undefined}
        onClick={() => enabled && !pending && onAction(slot.action)}
      />
    );
  };

  return (
    <div className="mail-thread-bar" role="toolbar" aria-label={label} data-testid="mail-thread-bar">
      <div className="mail-thread-bar-group" role="group" aria-label="Move">
        {slotButton(first, first === archiveSlot ? 'mail.archive' : undefined, 'mail-bar-labelled')}
        {slotButton(second, second === trashSlot ? 'mail.trash' : undefined, 'mail-bar-labelled')}
        {onMove && (
          <IconButton
            icon={FolderInput}
            label="Move"
            aria-label="Move to folder"
            shortcut={shortcuts['mail.move']}
            className="mail-bar-labelled"
            aria-disabled={pending || undefined}
            onClick={() => !pending && onMove()}
          />
        )}
      </div>
      <span className="mail-thread-bar-sep" role="separator" aria-orientation="vertical" />
      <div className="mail-thread-bar-group" role="group" aria-label="Mark">
        {snooze ?? <IconButton icon={Clock} label="Snooze" aria-disabled="true" />}
        <IconButton
          icon={Flag}
          label="Flag"
          shortcut={shortcuts['mail.flag']}
          aria-pressed={flagged}
          className="mail-bar-flag"
          onClick={() => onAction(flagged ? 'unflag' : 'flag')}
        />
        <IconButton
          icon={unread ? MailCheck : MailOpen}
          label={unread ? 'Mark read' : 'Mark unread'}
          shortcut={shortcuts['mail.toggleRead']}
          onClick={onToggleRead}
        />
      </div>
      {(more.length > 0 || onViewSource || onPrint) && (
        <>
          <span className="mail-thread-bar-sep" role="separator" aria-orientation="vertical" />
          <Menu
            side="bottom"
            trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More actions" />} />}
          >
            {more.map((slot) => (
              <MenuItem
                key={slot.action}
                className="menu-item"
                data-danger={slot.tone === 'danger' ? 'true' : undefined}
                disabled={pending}
                onClick={() => onAction(slot.action)}
              >
                <slot.icon size={16} strokeWidth={1.5} aria-hidden="true" />
                {slot.label}
              </MenuItem>
            ))}
            {onViewSource && (
              <MenuItem className="menu-item" onClick={onViewSource}>
                <Code2 size={16} strokeWidth={1.5} aria-hidden="true" />
                View source
              </MenuItem>
            )}
            {onPrint && (
              <MenuItem className="menu-item" onClick={onPrint}>
                <Printer size={16} strokeWidth={1.5} aria-hidden="true" />
                Print
              </MenuItem>
            )}
          </Menu>
        </>
      )}
    </div>
  );
}

/**
 * The open message's bar on a phone: the moves a thumb needs most, each with
 * its name, and every other action under More.
 */
function MailPhoneBar({
  label,
  available,
  flagged,
  unread,
  pending,
  onAction,
  onToggleRead,
  onMove,
  snooze,
  onViewSource,
  onPrint,
  phone,
}: MailThreadBarProps & { phone: NonNullable<MailThreadBarProps['phone']> }) {
  const reply = useReplyStarter(phone.userID, phone.threadID);
  const target = replyTarget(phone.messages);
  const canReply = reply.canSend && !reply.opening && target !== null;
  const first = available.has('not_spam') ? notSpamSlot : archiveSlot;
  const second = !available.has('trash') && available.has('delete') ? deleteSlot : trashSlot;
  const more: Slot[] = [];
  if (available.has('spam')) more.push({ action: 'spam', label: 'Spam', icon: ShieldAlert });
  if (second !== deleteSlot && available.has('delete')) more.push(deleteSlot);

  const slotButton = (slot: Slot) => {
    const enabled = available.has(slot.action);
    return (
      <button
        type="button"
        className="mail-phone-action"
        data-tone={slot.tone}
        aria-disabled={!enabled || pending || undefined}
        onClick={() => enabled && !pending && onAction(slot.action)}
      >
        <slot.icon size={20} aria-hidden="true" />
        <span>{slot.label}</span>
      </button>
    );
  };

  return (
    <div className="mail-phone-bar" role="toolbar" aria-label={label} data-testid="mail-thread-bar">
      {slotButton(first)}
      {slotButton(second)}
      {snooze && <span className="mail-phone-snooze">{snooze}</span>}
      <button
        type="button"
        className="mail-phone-action"
        aria-disabled={!canReply || undefined}
        title={reply.explanation || undefined}
        onClick={() => canReply && reply.start('reply', target)}
      >
        <Reply size={20} aria-hidden="true" />
        <span>Reply</span>
      </button>
      <Menu
        side="top"
        trigger={(
          <MenuTrigger render={(
            <button type="button" className="mail-phone-action" aria-label="More actions">
              <Ellipsis size={20} aria-hidden="true" />
              <span aria-hidden="true">More</span>
            </button>
          )} />
        )}
      >
        <MenuItem className="menu-item" disabled={!canReply} onClick={() => target && reply.start('reply_all', target)}>
          <ReplyAll size={15} aria-hidden="true" />
          Reply all
        </MenuItem>
        <MenuItem className="menu-item" disabled={!canReply} onClick={() => target && reply.start('forward', target)}>
          <Forward size={15} aria-hidden="true" />
          Forward
        </MenuItem>
        <MenuSeparator className="menu-separator" />
        {onMove && (
          <MenuItem className="menu-item" disabled={pending} onClick={onMove}>
            <FolderInput size={15} aria-hidden="true" />
            Move to folder
          </MenuItem>
        )}
        <MenuItem className="menu-item" disabled={pending} onClick={() => onAction(flagged ? 'unflag' : 'flag')}>
          <Flag size={15} aria-hidden="true" />
          {flagged ? 'Unflag' : 'Flag'}
        </MenuItem>
        <MenuItem className="menu-item" onClick={onToggleRead}>
          {unread ? <MailCheck size={15} aria-hidden="true" /> : <MailOpen size={15} aria-hidden="true" />}
          {unread ? 'Mark read' : 'Mark unread'}
        </MenuItem>
        {more.map((slot) => (
          <MenuItem
            key={slot.action}
            className="menu-item"
            data-danger={slot.tone === 'danger' ? 'true' : undefined}
            disabled={pending}
            onClick={() => onAction(slot.action)}
          >
            <slot.icon size={15} aria-hidden="true" />
            {slot.label}
          </MenuItem>
        ))}
        {(onViewSource || onPrint) && <MenuSeparator className="menu-separator" />}
        {onViewSource && (
          <MenuItem className="menu-item" onClick={onViewSource}>
            <Code2 size={15} aria-hidden="true" />
            View source
          </MenuItem>
        )}
        {onPrint && (
          <MenuItem className="menu-item" onClick={onPrint}>
            <Printer size={15} aria-hidden="true" />
            Print
          </MenuItem>
        )}
      </Menu>
      {reply.failed && <span role="alert" className="sr-only">Could not start the reply. Try again.</span>}
    </div>
  );
}

/** Prints the open message or conversation, and nothing else on the page. */
export function printReader() {
  const root = document.documentElement;
  root.classList.add('mail-printing');
  const done = () => {
    root.classList.remove('mail-printing');
    window.removeEventListener('afterprint', done);
  };
  window.addEventListener('afterprint', done);
  window.print();
}
