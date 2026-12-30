import { useId, type ReactNode, type Ref, type RefObject } from 'react';
import { Ellipsis, Link2, Mail, MapPin, Pencil, Trash2, X } from 'lucide-react';
import { Link } from '@tanstack/react-router';
import { IconButton } from '../components/ui/icon-button';
import { InvitationAnsweredRow } from '../components/ui/invitation-rsvp';
import { Menu, MenuItem, MenuLinkItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { Sheet } from '../components/ui/sheet';
import { ComposeLink, ComposeLinks } from '../mail/people/compose-link';
import { AddToTasksMenu, type AddToTasksQuickAddExtra } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { formatAlarmOffset } from './alarm-units';
import { calendarColor } from './color';
import type { CounterProposalPayload, CounterProposalSource } from './counter-proposal';
import { CounterProposalForm } from './counter-proposal-form';
import { EventUrlText, JoinMeetingButton, LinkedText } from './event-links';
import {
  isAnsweredParticipation,
  selfParticipationStatusLabel,
  type EventResponseScope,
  type EventResponseStatus,
} from './shared-rules';

type Answer = EventResponseStatus;

const answers: { status: Answer; label: string }[] = [
  { status: 'accepted', label: 'Accept' },
  { status: 'tentative', label: 'Maybe' },
  { status: 'declined', label: 'Decline' },
];

const receivedScopeOptions: [EventResponseScope, string][] = [
  ['occurrence', 'This event only'],
  ['series', 'All events'],
];

export type EventDetailsAttendeeParticipation =
  | 'accepted'
  | 'tentative'
  | 'declined'
  | 'needs_action';

export interface EventDetailsAttendeeStatus {
  email: string;
  name?: string;
  status: EventDetailsAttendeeParticipation;
}

export type EventDetailsGuestList =
  | { kind: 'none' }
  | { kind: 'statuses'; items: readonly EventDetailsAttendeeStatus[] }
  | { kind: 'addresses'; items: readonly string[] };

export interface EventDetailsMoveTarget {
  id: string;
  name: string;
  color: string;
}

export interface EventDetailsCalendarInfo {
  name: string;
  color: string;
}

export interface EventDetailsLinkedEmail {
  message_id: string;
  subject: string;
  sender?: string;
  status: 'live' | 'in_trash' | 'deleted';
}

export interface EventDetailsWhen {
  day: string;
  time?: string;
}

export interface EventDetailsInvitationResponse {
  participation?: string;
  recurring: boolean;
  asksScope: boolean;
  canCounter: boolean;
  counterBlockedReason?: string;
  counterFormKey: string;
  source: CounterProposalSource;
  seriesSource?: CounterProposalSource;
  timezone: string;
  recurrenceID?: string;
  pending: boolean;
  isPhone: boolean;
  editingRSVP: boolean;
  inlineScope: EventResponseScope;
  proposing: boolean;
  counterDirty: boolean;
  statusMessage?: string;
  onToggleEditingRSVP: () => void;
  onInlineScopeChange: (scope: EventResponseScope) => void;
  onProposingChange: (open: boolean) => void;
  onCancelProposing: () => void;
  onCounterDirtyChange: (dirty: boolean) => void;
  onRespond: (status: Exclude<Answer, 'declined'>, explicitScope?: EventResponseScope) => void;
  onDecline: (explicitScope?: EventResponseScope) => void;
  onCounter: (payload: CounterProposalPayload) => void;
  buttonRef?: (status: Answer, element: HTMLButtonElement | null) => void;
  editRSVPButtonRef?: (element: HTMLButtonElement | null) => void;
  proposeButtonRef?: (element: HTMLButtonElement | null) => void;
}

export interface EventDetailsActionsProps {
  userID: string;
  eventID?: string;
  eventTitle: string;
  hasEvent: boolean;
  readOnly: boolean;
  staleSelection: boolean;
  pending: boolean;
  recurring: boolean;
  isPhone: boolean;
  canEdit: boolean;
  canDelete: boolean;
  hasWritableCalendar: boolean;
  duplicateLabel: string;
  exportLabel: string;
  moveTargets: readonly EventDetailsMoveTarget[];
  addToTasksExtra?: AddToTasksQuickAddExtra | (() => AddToTasksQuickAddExtra | undefined);
  headingRef: RefObject<HTMLHeadingElement | null>;
  editButtonRef: RefObject<HTMLButtonElement | null>;
  deleteButtonRef: RefObject<HTMLButtonElement | null>;
  onEdit: () => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onMoveTo: (calendarID: string) => void;
  onClose: () => void;
}

export interface EventDetailsDesktopHeader {
  id: string;
  title: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  actions: ReactNode;
}

export interface EventDetailsViewProps {
  containerRef?: Ref<HTMLDivElement>;
  header?: EventDetailsDesktopHeader;
  userID: string;
  eventID?: string;
  error: string;
  errorMessageRef: RefObject<HTMLParagraphElement | null>;
  isPending: boolean;
  isError: boolean;
  staleSelection: boolean;
  when?: EventDetailsWhen;
  startDateTime?: string;
  zoneRange?: EventDetailsWhen;
  sourceZoneLabel?: string;
  calendar?: EventDetailsCalendarInfo;
  readOnly: boolean;
  location?: string;
  meetingLinkHref?: string;
  url?: string;
  showUrl: boolean;
  description?: string;
  hasDetails: boolean;
  availability?: 'busy' | 'free';
  organizer?: string;
  guestList: EventDetailsGuestList;
  alarmOffsets?: readonly { minutes_before: number }[] | null;
  recurring: boolean;
  recurrenceSummary?: string;
  syncState?: string;
  syncDetail?: string;
  providerSynced: boolean;
  invitationResponse?: EventDetailsInvitationResponse;
  linkedEmail?: EventDetailsLinkedEmail;
  onClose: () => void;
  onOpenLinkedTask: (task: { ref: string }) => void;
}

function attendeeStatusLabel(status: EventDetailsAttendeeParticipation): string {
  switch (status) {
    case 'accepted':
      return 'Accepted';
    case 'tentative':
      return 'Maybe';
    case 'declined':
      return 'Declined';
    case 'needs_action':
      return 'Pending';
  }
}

export function EventDetailsActions({
  userID,
  eventID,
  eventTitle,
  hasEvent,
  readOnly,
  staleSelection,
  pending,
  recurring,
  isPhone,
  canEdit,
  canDelete,
  hasWritableCalendar,
  duplicateLabel,
  exportLabel,
  moveTargets,
  addToTasksExtra,
  headingRef,
  editButtonRef,
  deleteButtonRef,
  onEdit,
  onDelete,
  onDuplicate,
  onMoveTo,
  onClose,
}: EventDetailsActionsProps) {
  return (
    <div className="calendar-event-popover-actions">
      {eventID && (
        <AddToTasksMenu
          userID={userID}
          target={{
            kind: 'event',
            id: eventID,
            title: eventTitle,
          }}
          variant="icon"
          testID="calendar-event-add-to-tasks"
          extraQuickAdd={addToTasksExtra}
          onBeforeNewTask={onClose}
          onBeforeExistingPicker={onClose}
        />
      )}
      {hasEvent && !readOnly && (
        <IconButton
          icon={Pencil}
          label="Edit event"
          ref={editButtonRef}
          disabled={!canEdit}
          onClick={onEdit}
        />
      )}
      {hasEvent && !readOnly && (
        <IconButton
          icon={Trash2}
          label="Move to Trash"
          tone="danger"
          ref={deleteButtonRef}
          disabled={!canDelete}
          onClick={onDelete}
        />
      )}
      {hasEvent && eventID && (
        <Menu
          side="bottom"
          finalFocus={isPhone ? undefined : headingRef}
          trigger={
            <MenuTrigger
              render={<IconButton icon={Ellipsis} label="More event actions" disabled={pending} />}
            />
          }
        >
          {hasWritableCalendar && (
            <MenuItem className="menu-item" onClick={onDuplicate}>
              {duplicateLabel}
            </MenuItem>
          )}
          <MenuLinkItem
            className="menu-item"
            href={`/api/v1/calendar/events/${eventID}/export`}
            download
          >
            {exportLabel}
          </MenuLinkItem>
          {!readOnly && !staleSelection && moveTargets.length > 0 && (
            <>
              <MenuSeparator className="menu-separator" />
              {moveTargets.map((target) => (
                <MenuItem key={target.id} className="menu-item" onClick={() => onMoveTo(target.id)}>
                  <span
                    className="calendar-swatch"
                    style={calendarColor(target.color)}
                    aria-hidden="true"
                  />
                  Move to {target.name}
                  {recurring && ' (series)'}
                </MenuItem>
              ))}
            </>
          )}
        </Menu>
      )}
      <IconButton icon={X} label="Close" onClick={onClose} />
    </div>
  );
}

/**
 * Stateless presentation of the synced account's or email recipient's answer to
 * an invitation: unanswered invites show Accept / Maybe / Decline directly;
 * answered invites collapse to a compact status label beside "Edit RSVP".
 */
function InvitationResponseView({
  participation,
  recurring,
  asksScope,
  canCounter,
  counterBlockedReason,
  counterFormKey,
  source,
  seriesSource,
  timezone,
  recurrenceID,
  pending,
  isPhone,
  editingRSVP,
  inlineScope,
  proposing,
  counterDirty,
  statusMessage,
  onToggleEditingRSVP,
  onInlineScopeChange,
  onProposingChange,
  onCancelProposing,
  onCounterDirtyChange,
  onRespond,
  onDecline,
  onCounter,
  buttonRef,
  editRSVPButtonRef,
  proposeButtonRef,
}: EventDetailsInvitationResponse) {
  const id = useId();
  const counterFormID = `${id}-counter-form`;
  const counterBlockedID = `${id}-counter-blocked`;
  const editPanelID = `${id}-rsvp-edit`;
  const answered = isAnsweredParticipation(participation);
  const statusLabel = selfParticipationStatusLabel(participation);
  const showCounterButton = canCounter || Boolean(counterBlockedReason);
  const showCounterForm = proposing && canCounter;
  const blockedNote = !canCounter ? counterBlockedReason : undefined;

  const counterForm = (
    <CounterProposalForm
      key={counterFormKey}
      id={counterFormID}
      hideHeading={isPhone}
      onDirtyChange={isPhone ? onCounterDirtyChange : undefined}
      source={source}
      seriesSource={seriesSource}
      timezone={timezone}
      recurrenceID={asksScope ? recurrenceID : undefined}
      allowScopeChoice={asksScope}
      pending={pending}
      onSubmit={onCounter}
      onCancel={onCancelProposing}
    />
  );

  const proposeButton = showCounterButton ? (
    <button
      ref={(element) => {
        proposeButtonRef?.(element);
      }}
      type="button"
      className="secondary-button"
      aria-expanded={showCounterForm}
      aria-controls={showCounterForm ? counterFormID : undefined}
      aria-disabled={pending || !canCounter || undefined}
      aria-describedby={blockedNote ? counterBlockedID : undefined}
      data-blocked={!pending && !canCounter ? 'true' : undefined}
      onClick={() => {
        if (!pending && canCounter) {
          onProposingChange(!proposing);
        }
      }}
    >
      Propose new time
    </button>
  ) : null;

  const handleAnswerButton = (status: Answer, useInlineScope: boolean) => {
    if (pending) return;
    if (status === 'declined') {
      onDecline(useInlineScope && asksScope ? inlineScope : undefined);
      return;
    }
    if (asksScope || participation !== status) {
      onRespond(status, useInlineScope && asksScope ? inlineScope : undefined);
    }
  };

  return (
    <div className="calendar-event-response">
      {answered ? (
        <>
          <InvitationAnsweredRow
            status={participation}
            statusLabel={statusLabel}
            statusID={id}
            statusTestID="calendar-rsvp-status"
            editing={editingRSVP}
            editPanelID={editPanelID}
            editButtonRef={(element) => editRSVPButtonRef?.(element)}
            editTestID="calendar-edit-rsvp"
            pending={pending}
            onToggleEdit={onToggleEditingRSVP}
            trailing={proposeButton}
          />
          {editingRSVP && (
            <div id={editPanelID} className="ui-rsvp-editor" data-testid="calendar-rsvp-editor">
              {asksScope && (
                <fieldset className="calendar-rsvp-scope" aria-label="Apply RSVP to">
                  {receivedScopeOptions.map(([value, label]) => (
                    <label key={value}>
                      <input
                        type="radio"
                        name={`${id}-rsvp-scope`}
                        value={value}
                        checked={inlineScope === value}
                        disabled={pending}
                        onChange={() => onInlineScopeChange(value)}
                      />
                      {label}
                    </label>
                  ))}
                </fieldset>
              )}
              <div
                role="group"
                aria-label="Your answer"
                className="calendar-event-response-actions"
              >
                {answers.map(({ status, label }) => (
                  <button
                    key={status}
                    ref={(element) => buttonRef?.(status, element)}
                    type="button"
                    className="secondary-button"
                    aria-pressed={participation === status}
                    aria-disabled={pending || undefined}
                    onClick={() => handleAnswerButton(status, true)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <p id={id} className="calendar-event-response-label">
            You have not answered this invitation.
            {recurring && !asksScope && ' · applies to every occurrence'}
          </p>
          <div role="group" aria-labelledby={id} className="calendar-event-response-actions">
            {answers.map(({ status, label }) => (
              <button
                key={status}
                ref={(element) => buttonRef?.(status, element)}
                type="button"
                className="secondary-button"
                aria-pressed={participation === status}
                aria-disabled={pending || undefined}
                onClick={() => handleAnswerButton(status, false)}
              >
                {label}
              </button>
            ))}
            {proposeButton}
          </div>
        </>
      )}
      {showCounterForm &&
        (isPhone ? (
          <Sheet
            title="Propose new time"
            testID="calendar-counter-proposal-sheet"
            phoneForm="sheet"
            dirty={pending || counterDirty ? true : undefined}
            close={() => {
              if (pending) return false;
              onCancelProposing();
            }}
          >
            {counterForm}
          </Sheet>
        ) : (
          counterForm
        ))}
      {blockedNote && (
        <p
          id={counterBlockedID}
          className="calendar-event-counter-note"
          data-testid="calendar-event-counter-blocked"
        >
          {blockedNote}
        </p>
      )}
      {statusMessage && (
        <p
          className="calendar-event-counter-status"
          role="status"
          data-testid="calendar-event-counter-status"
        >
          {statusMessage}
        </p>
      )}
    </div>
  );
}

export function EventDetailsView({
  containerRef,
  header,
  userID,
  eventID,
  error,
  errorMessageRef,
  isPending,
  isError,
  staleSelection,
  when,
  startDateTime,
  zoneRange,
  sourceZoneLabel,
  calendar,
  readOnly,
  location,
  meetingLinkHref,
  url,
  showUrl,
  description,
  hasDetails,
  availability,
  organizer,
  guestList,
  alarmOffsets,
  recurring,
  recurrenceSummary,
  syncState,
  syncDetail,
  providerSynced,
  invitationResponse,
  linkedEmail,
  onClose,
  onOpenLinkedTask,
}: EventDetailsViewProps) {
  return (
    <div ref={containerRef} className="calendar-event-read">
      {header && (
        <div className="calendar-event-popover-head">
          <h2 id={header.id} ref={header.headingRef} tabIndex={-1}>
            {header.title}
          </h2>
          {header.actions}
        </div>
      )}
      {error && (
        <p role="alert" tabIndex={-1} ref={errorMessageRef}>
          {error}
        </p>
      )}
      {isPending && <p role="status">Loading event…</p>}
      {isError && <p role="alert">Could not load event details.</p>}
      {staleSelection && (
        <p role="status">
          This series changed. Close these details and select the occurrence again.
        </p>
      )}
      {when && (
        <p className="calendar-event-when">
          {startDateTime !== undefined ? (
            <time dateTime={startDateTime}>{when.day}</time>
          ) : (
            <span>{when.day}</span>
          )}
          {when.time && <span>{when.time}</span>}
          {zoneRange && sourceZoneLabel && (
            <small>{[zoneRange.time || zoneRange.day, sourceZoneLabel].join(' · ')}</small>
          )}
        </p>
      )}
      {calendar && (
        <p className="calendar-event-line">
          <span
            className="calendar-swatch"
            style={calendarColor(calendar.color)}
            aria-hidden="true"
          />
          <span>
            {calendar.name}
            {readOnly && ' · Read only'}
          </span>
        </p>
      )}
      {location && (
        <p className="calendar-event-line">
          <MapPin size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>
            <LinkedText text={location} />
          </span>
        </p>
      )}
      {meetingLinkHref && (
        <p className="calendar-event-join">
          <JoinMeetingButton href={meetingLinkHref} />
        </p>
      )}
      {showUrl && url && (
        <p className="calendar-event-line">
          <Link2 size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>
            <EventUrlText value={url} />
          </span>
        </p>
      )}
      {description && (
        <p className="calendar-event-description">
          <LinkedText text={description} />
        </p>
      )}
      {hasDetails && (
        <dl className="calendar-event-details">
          {availability === 'free' && (
            <>
              <dt>Availability</dt>
              <dd>Free</dd>
            </>
          )}
          {organizer && (
            <>
              <dt>Organizer</dt>
              <dd>
                <ComposeLink address={organizer} onOpen={onClose} />
              </dd>
            </>
          )}
          {guestList.kind === 'statuses' ? (
            <>
              <dt>Attendees</dt>
              <dd>
                <ul
                  className="calendar-attendee-statuses"
                  aria-label="Attendees"
                  data-testid="calendar-attendee-statuses"
                >
                  {guestList.items.map((attendee, index) => (
                    <li
                      key={`${attendee.email.toLowerCase()}-${index}`}
                      className="calendar-attendee-status-row"
                      data-status={attendee.status}
                    >
                      <span className="calendar-attendee-person">
                        {attendee.name &&
                          attendee.name.toLowerCase() !== attendee.email.toLowerCase() && (
                            <span className="calendar-attendee-name">{attendee.name}</span>
                          )}
                        <ComposeLink
                          address={attendee.email}
                          name={attendee.name}
                          onOpen={onClose}
                        />
                      </span>
                      <span className="calendar-attendee-badge" data-status={attendee.status}>
                        {attendeeStatusLabel(attendee.status)}
                      </span>
                    </li>
                  ))}
                </ul>
              </dd>
            </>
          ) : (
            guestList.kind === 'addresses' && (
              <>
                <dt>Attendees</dt>
                <dd>
                  <ComposeLinks addresses={[...guestList.items]} onOpen={onClose} />
                </dd>
              </>
            )
          )}
          {!!alarmOffsets?.length && (
            <>
              <dt>Reminders</dt>
              <dd>
                {alarmOffsets
                  .map(({ minutes_before }) => formatAlarmOffset(minutes_before))
                  .join(', ')}
              </dd>
            </>
          )}
          {recurring && (
            <>
              <dt>Repeats</dt>
              <dd>{recurrenceSummary || 'Recurring series'}</dd>
            </>
          )}
          {syncState && (
            <>
              <dt>Sync</dt>
              <dd role="status">
                {syncState === 'failed'
                  ? 'Not sent to the provider yet. Outpost will retry' +
                    (syncDetail ? ': ' + syncDetail : '.')
                  : 'Waiting to send to the provider'}
              </dd>
            </>
          )}
        </dl>
      )}
      {hasDetails && providerSynced && (
        <p className="text-xs">Edits and deletes here also change this event on the provider.</p>
      )}
      {invitationResponse && <InvitationResponseView {...invitationResponse} />}
      {linkedEmail && (
        <div className="calendar-event-linked-email" data-testid="calendar-event-linked-email">
          <span className="calendar-event-linked-email-heading">Linked email</span>
          {linkedEmail.status === 'deleted' ? (
            <div className="calendar-linked-email-row" data-status="deleted">
              <Mail size={14} strokeWidth={1.75} aria-hidden="true" />
              <span className="calendar-linked-email-text">
                <span
                  className="calendar-linked-email-subject"
                  title={linkedEmail.subject || '(No subject)'}
                >
                  {linkedEmail.subject || '(No subject)'}
                </span>
                {linkedEmail.sender && (
                  <span className="calendar-linked-email-sender">{linkedEmail.sender}</span>
                )}
              </span>
              <span className="calendar-linked-email-status" data-status="deleted">
                Deleted
              </span>
            </div>
          ) : (
            <Link
              to="/mail"
              search={{ message: linkedEmail.message_id }}
              className="calendar-linked-email-row calendar-linked-email-link"
              data-status={linkedEmail.status}
              onClick={onClose}
            >
              <Mail size={14} strokeWidth={1.75} aria-hidden="true" />
              <span className="calendar-linked-email-text">
                <span
                  className="calendar-linked-email-subject"
                  title={linkedEmail.subject || '(No subject)'}
                >
                  {linkedEmail.subject || '(No subject)'}
                </span>
                {linkedEmail.sender && (
                  <span className="calendar-linked-email-sender">{linkedEmail.sender}</span>
                )}
              </span>
              {linkedEmail.status === 'in_trash' && (
                <span className="calendar-linked-email-status" data-status="in_trash">
                  In Trash
                </span>
              )}
            </Link>
          )}
        </div>
      )}
      {eventID && (
        <LinkedTasksList
          userID={userID}
          kind="event"
          targetID={eventID}
          compact
          testID="calendar-event-linked-tasks"
          onOpenTask={onOpenLinkedTask}
        />
      )}
    </div>
  );
}
