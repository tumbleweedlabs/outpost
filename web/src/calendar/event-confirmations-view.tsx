import { useId, type RefObject } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { InvitationDeclineChoices } from '../components/ui/invitation-rsvp';
import type { MailIdentity } from '../mail/identities';
import { deleteEventWithFollowingTasksLabel } from '../tasks/follow';
import {
  formatDate,
  formatMinutes,
  wallMinutes,
  type CalendarResource,
  type TimeFormat,
} from './dates';
import { InvitationStep } from './invitation-step';
import type { EventResponseScope, GridTimeChange } from './shared-rules';

export type EventRecurrenceScope = 'occurrence' | 'following' | 'series';

export interface EventInvitationPlan {
  invite: string[];
  update: string[];
  cancel: string[];
}

const scopeOptions: [EventRecurrenceScope, string][] = [
  ['occurrence', 'This occurrence'],
  ['following', 'This and following occurrences'],
  ['series', 'Entire series'],
];

const receivedScopeOptions: [EventResponseScope, string][] = [
  ['occurrence', 'This event only'],
  ['series', 'All events'],
];

function detailTime(value: string, format: TimeFormat, zone?: string) {
  const day = formatDate(value.slice(0, 10), { dateStyle: 'medium' });
  if (value.length === 10) return day;
  return [day, formatMinutes(wallMinutes(value), format), zone].filter(Boolean).join(' · ');
}

function RecurrenceScopeField({
  scope,
  onChange,
  seriesLocked,
  receivedInvitation,
}: {
  scope: EventRecurrenceScope;
  onChange: (scope: EventRecurrenceScope) => void;
  seriesLocked?: boolean;
  receivedInvitation?: boolean;
}) {
  const options: [EventRecurrenceScope, string][] = receivedInvitation
    ? receivedScopeOptions
    : scopeOptions;
  return (
    <fieldset className="calendar-recurrence-scope">
      <legend>Apply to</legend>
      {options.map(([value, label]) => (
        <label className="calendar-event-all-day" key={value}>
          <input
            type="radio"
            name="recurrence-scope"
            value={value}
            checked={scope === value}
            disabled={value === 'series' && seriesLocked}
            onChange={() => onChange(value)}
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

export type EventConfirmationViewModel =
  | {
      mode: 'editScope';
      scope: EventRecurrenceScope;
      seriesLocked: boolean;
      timeChange?: GridTimeChange;
      format: TimeFormat;
      timezone: string;
      detailsPending: boolean;
      detailsError: boolean;
      staleSelection: boolean;
      hasEvent: boolean;
      readOnly: boolean;
      providerSynced: boolean;
      onScopeChange: (scope: EventRecurrenceScope) => void;
      onCancel: () => void;
    }
  | {
      mode: 'respondScope';
      eventSummary: string;
      eventDay?: string;
      descriptionID: string;
      providerSynced: boolean;
      thisEventOnlyButtonRef: RefObject<HTMLButtonElement | null>;
      onRespond: (scope: EventResponseScope) => void;
      onCancel: () => void;
    }
  | {
      mode: 'decline';
      eventSummary: string;
      eventDay?: string;
      descriptionID: string;
      scoped: boolean;
      declineScope: EventResponseScope;
      showFollowingTasks: boolean;
      followingTaskCount: number;
      declineFollowingTasks: 'keep' | 'delete';
      canNotifyDecline: boolean;
      declineNoSMTPReason?: string;
      isCalDAVSynced: boolean;
      pending: boolean;
      showDeclineNote: boolean;
      declineNote: string;
      declineNoteInputRef: RefObject<HTMLTextAreaElement | null>;
      onDeclineScopeChange: (scope: EventResponseScope) => void;
      onDeclineFollowingTasksChange: (action: 'keep' | 'delete') => void;
      onToggleDeclineNote: () => void;
      onDeclineNoteChange: (note: string) => void;
      onDeclineSend: () => void;
      onDeclineSilent: () => void;
      onCancel: () => void;
    }
  | {
      mode: 'invite';
      plan: EventInvitationPlan;
      senders?: MailIdentity[];
      sendersFailed: boolean;
      chosenSender: string;
      providerSynced: boolean;
      sendButtonRef: RefObject<HTMLButtonElement | null>;
      backLabel?: 'Back' | 'Cancel';
      onSenderChange: (senderID: string) => void;
      onBack: () => void;
      onDontSend: () => void;
    }
  | {
      mode: 'duplicate';
      submitLabel: string;
      calendarID: string;
      calendars: readonly CalendarResource[];
      providerSynced: boolean;
      calendarInputRef: RefObject<HTMLSelectElement | null>;
      onCalendarChange: (calendarID: string) => void;
      onCancel: () => void;
    }
  | {
      mode: 'delete';
      eventSummary: string;
      scoped: boolean;
      scope: EventRecurrenceScope;
      wholeSeries: boolean;
      receivedInvitation: boolean;
      askFollowingTasks: boolean;
      followingTaskCount: number;
      readOnly: boolean;
      providerSynced: boolean;
      onScopeChange: (scope: EventRecurrenceScope) => void;
      onDeleteEventOnly: () => void;
      onDeleteEventAndTasks: () => void;
      onCancel: () => void;
    };

export interface EventConfirmationsViewProps {
  view: EventConfirmationViewModel;
  cancelButtonRef: RefObject<HTMLButtonElement | null>;
}

export function EventConfirmationsView({ view, cancelButtonRef }: EventConfirmationsViewProps) {
  const id = useId();

  switch (view.mode) {
    case 'editScope':
      return (
        <>
          {view.timeChange && (
            <>
              <p>
                {view.timeChange.kind === 'move' ? 'New start' : 'New end'} ·{' '}
                {detailTime(
                  view.timeChange.kind === 'move' ? view.timeChange.start : view.timeChange.end,
                  view.format,
                  view.timezone,
                )}
              </p>
              {view.detailsPending && <p role="status">Loading series…</p>}
              {view.detailsError && <p role="alert">Could not load the series.</p>}
              {view.staleSelection && (
                <p role="status">This series changed. Close this dialog and try again.</p>
              )}
              {view.readOnly && <p role="status">This Calendar is read only.</p>}
              {view.seriesLocked && (
                <small>To change the entire series, use the event editor.</small>
              )}
            </>
          )}
          <RecurrenceScopeField
            scope={view.scope}
            onChange={view.onScopeChange}
            seriesLocked={view.seriesLocked}
          />
          {view.providerSynced && <small>Saving sends this change to the provider account.</small>}
          <div className="calendar-event-actions">
            <button
              ref={cancelButtonRef}
              className="secondary-button"
              type="button"
              onClick={view.onCancel}
            >
              Cancel
            </button>
            <button
              className="primary-button"
              type="submit"
              disabled={
                view.readOnly ||
                (!!view.timeChange &&
                  (!view.hasEvent ||
                    view.staleSelection ||
                    (view.seriesLocked && view.scope === 'series')))
              }
            >
              {view.timeChange ? 'Save changes' : 'Continue'}
            </button>
          </div>
        </>
      );

    case 'respondScope':
      return (
        <>
          <p>
            {view.eventSummary || 'Untitled event'}
            {view.eventDay ? ` · ${view.eventDay}` : ''}
          </p>
          <p id={view.descriptionID}>
            Apply your answer to this event only, or to all events in the series?
          </p>
          {view.providerSynced && (
            <small>Your answer goes to the organizer through the provider account.</small>
          )}
          <div className="calendar-event-actions">
            <button
              ref={cancelButtonRef}
              className="secondary-button"
              type="button"
              onClick={view.onCancel}
            >
              Cancel
            </button>
            <button
              className="secondary-button"
              type="button"
              data-testid="calendar-rsvp-all-events"
              onClick={() => view.onRespond('series')}
            >
              All events
            </button>
            <button
              ref={view.thisEventOnlyButtonRef}
              className="primary-button"
              type="button"
              data-testid="calendar-rsvp-this-event"
              onClick={() => view.onRespond('occurrence')}
            >
              This event only
            </button>
          </div>
        </>
      );

    case 'decline':
      return (
        <>
          <p>
            {view.eventSummary || 'Untitled event'}
            {view.eventDay ? ` · ${view.eventDay}` : ''}
          </p>
          <p id={view.descriptionID}>
            {view.scoped
              ? view.declineScope === 'series'
                ? 'Declining moves every occurrence in the series to Calendar Trash for 30 days.'
                : 'Declining moves this occurrence to Calendar Trash for 30 days.'
              : 'Declining moves this invitation to Calendar Trash for 30 days.'}
          </p>
          {view.scoped && (
            <RecurrenceScopeField
              scope={view.declineScope}
              onChange={(nextScope) => {
                if (nextScope === 'occurrence' || nextScope === 'series') {
                  view.onDeclineScopeChange(nextScope);
                }
              }}
              receivedInvitation
            />
          )}
          {view.showFollowingTasks && (
            <fieldset
              className="calendar-recurrence-scope"
              data-testid="calendar-decline-following-tasks"
            >
              <legend>
                {view.followingTaskCount === 1
                  ? '1 task follows this event'
                  : `${view.followingTaskCount} tasks follow this event`}
              </legend>
              <label className="calendar-event-all-day">
                <input
                  type="radio"
                  name={`${id}-decline-tasks`}
                  value="keep"
                  checked={view.declineFollowingTasks === 'keep'}
                  onChange={() => view.onDeclineFollowingTasksChange('keep')}
                />
                Keep linked tasks
              </label>
              <label className="calendar-event-all-day">
                <input
                  type="radio"
                  name={`${id}-decline-tasks`}
                  value="delete"
                  checked={view.declineFollowingTasks === 'delete'}
                  onChange={() => view.onDeclineFollowingTasksChange('delete')}
                />
                {deleteEventWithFollowingTasksLabel(view.followingTaskCount)}
              </label>
            </fieldset>
          )}
          <InvitationDeclineChoices
            noteID={`${id}-decline-note`}
            canNotify={view.canNotifyDecline}
            noSMTPNote={view.declineNoSMTPReason}
            isCalDAVSynced={view.isCalDAVSynced}
            pending={view.pending}
            showNote={view.showDeclineNote}
            note={view.declineNote}
            noteRef={view.declineNoteInputRef}
            onToggleNote={view.onToggleDeclineNote}
            onNoteChange={view.onDeclineNoteChange}
            onDeclineSend={view.onDeclineSend}
            onDeclineSilent={view.onDeclineSilent}
            testIDs={{
              noSMTP: 'calendar-decline-no-smtp',
              send: 'calendar-decline-send',
              withNote: 'calendar-decline-with-note',
              noteBox: 'calendar-decline-note-box',
              noteInput: 'calendar-decline-note-input',
              noteSubmit: 'calendar-decline-note-submit',
              silent: 'calendar-decline-silent',
              caldavNote: 'calendar-decline-caldav-note',
            }}
          />
          <div className="calendar-event-actions">
            <button
              ref={cancelButtonRef}
              className="secondary-button"
              type="button"
              onClick={view.onCancel}
            >
              Cancel
            </button>
          </div>
        </>
      );

    case 'invite':
      return (
        <>
          <InvitationStep
            plan={view.plan}
            senders={view.senders}
            failed={view.sendersFailed}
            senderID={view.chosenSender}
            onSender={view.onSenderChange}
          />
          {view.providerSynced && <small>Saving sends this change to the provider account.</small>}
          <div className="calendar-event-actions">
            <button className="secondary-button" type="button" onClick={view.onBack}>
              {view.backLabel ?? 'Back'}
            </button>
            <button className="secondary-button" type="button" onClick={view.onDontSend}>
              Don't send
            </button>
            <button
              ref={view.sendButtonRef}
              className="primary-button"
              type="submit"
              disabled={!view.chosenSender}
            >
              Send
            </button>
          </div>
        </>
      );

    case 'duplicate':
      return (
        <>
          <label>
            Calendar
            <select
              ref={view.calendarInputRef}
              required
              value={view.calendarID}
              onChange={(change) => view.onCalendarChange(change.currentTarget.value)}
            >
              {view.calendars.map(({ id: value, name }) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {view.providerSynced && <small>Saving sends this change to the provider account.</small>}
          <div className="calendar-event-actions">
            <button
              ref={cancelButtonRef}
              className="secondary-button"
              type="button"
              onClick={view.onCancel}
            >
              Cancel
            </button>
            <button className="primary-button" type="submit">
              {view.submitLabel}
            </button>
          </div>
        </>
      );

    case 'delete':
      return (
        <>
          {view.scoped && (
            <RecurrenceScopeField
              scope={view.scope}
              onChange={view.onScopeChange}
              receivedInvitation={view.receivedInvitation}
            />
          )}
          <p>{view.eventSummary || 'Untitled event'}</p>
          {view.scoped && (
            <p data-testid="calendar-delete-trash-note">
              {view.wholeSeries
                ? 'This moves every occurrence in the series to Trash for 30 days.'
                : view.scope === 'following'
                  ? 'This moves this and all following occurrences to Trash for 30 days.'
                  : 'This moves this occurrence to Trash for 30 days.'}
            </p>
          )}
          {view.askFollowingTasks && (
            <p data-testid="calendar-delete-following-note">
              {view.followingTaskCount === 1
                ? '1 task follows this event. Deleted tasks move to Trash.'
                : `${view.followingTaskCount} tasks follow this event. Deleted tasks move to Trash.`}
            </p>
          )}
          {view.providerSynced && <small>Saving sends this change to the provider account.</small>}
          {view.askFollowingTasks ? (
            <div className="calendar-event-actions">
              <button
                ref={cancelButtonRef}
                className="secondary-button"
                type="button"
                onClick={view.onCancel}
              >
                Cancel
              </button>
              <button
                className="secondary-button"
                type="button"
                data-testid="calendar-delete-event-only"
                disabled={view.readOnly}
                onClick={view.onDeleteEventOnly}
              >
                Move only the event to Trash
              </button>
              <button
                className="primary-button"
                type="button"
                data-tone="danger"
                data-testid="calendar-delete-event-and-tasks"
                disabled={view.readOnly}
                onClick={view.onDeleteEventAndTasks}
              >
                {deleteEventWithFollowingTasksLabel(view.followingTaskCount)}
              </button>
            </div>
          ) : (
            <div className="calendar-event-actions">
              <button
                ref={cancelButtonRef}
                className="secondary-button"
                type="button"
                onClick={view.onCancel}
              >
                Cancel
              </button>
              <button
                className="primary-button"
                type="submit"
                data-tone="danger"
                disabled={view.readOnly}
              >
                Move to Trash
              </button>
            </div>
          )}
        </>
      );
  }
}

export interface EventReplaceDraftDialogProps {
  open: boolean;
  message?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function EventReplaceDraftDialog({
  open,
  message = 'You have unsaved edits to another event. Discard them to edit this event, or resume your draft.',
  onConfirm,
  onCancel,
}: EventReplaceDraftDialogProps) {
  if (!open) return null;
  return (
    <ConfirmDialog
      title="Discard your unsaved event draft?"
      message={message}
      confirmLabel="Discard draft"
      cancelLabel="Resume draft"
      destructive
      testID="discard-calendar-draft"
      onConfirm={onConfirm}
      close={onCancel}
    />
  );
}
