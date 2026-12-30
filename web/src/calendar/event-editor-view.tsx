import { useId, type RefObject } from 'react';
import { Mail, X } from 'lucide-react';
import { DatePicker } from '../components/ui/date-picker';
import { TimeCombobox } from '../components/ui/time-combobox';
import { clockTimeToMinutes } from '../lib/clock-time';
import { AlarmEditor } from './alarm-editor';
import type { AlarmDraft } from './alarm-units';
import { AttendeeField } from './attendee-field';
import type { CalendarResource, TimeFormat } from './dates';
import { NoSenderNotice } from './invitation-step';
import { LocationAutocomplete, type LocationAutocompleteHandle } from './location-autocomplete';
import { RecurrenceEditor } from './recurrence-editor';
import type { RecurrenceRule } from './shared-rules';
import { TimeZoneField } from './time-zone-field';
import { TitleLocationChip } from './title-location-chip';
import {
  splitWallDateTime,
  updateTimedEndDate,
  updateTimedEndTime,
  updateTimedStartDate,
  updateTimedStartTime,
} from './wall-fields';

export interface EventEditorLinkedEmail {
  message_id: string;
  subject: string;
  sender?: string;
  status?: 'live' | 'in_trash' | 'deleted';
}

export interface EventEditorDraft {
  summary: string;
  calendar_id: string;
  allDay: boolean;
  start: string;
  end: string;
  timezone: string;
  location: string;
  conference_url: string;
  url: string;
  description: string;
  availability: 'busy' | 'free';
  attendees: string[];
  hiddenSelfAttendees: string[];
  attendeeText: string;
  alarms: AlarmDraft[];
  linkedEmail?: EventEditorLinkedEmail;
}

export type EventEditorTimingError = {
  field: 'start' | 'end';
  message: string;
};

export interface EventEditorViewProps {
  mode: 'quick' | 'create' | 'edit';
  full: boolean;
  isPhonePage: boolean;
  userID: string;
  date: string;
  format: TimeFormat;
  pending: boolean;
  readOnly: boolean;
  providerSynced: boolean;
  wholeSeries: boolean;
  showCalendar: boolean;
  showEndFields: boolean;
  showRecurrence: boolean;
  showOccurrenceRemindersNote: boolean;
  canRemoveLinkedEmail: boolean;
  timingLocked: boolean;
  noSender: boolean;
  draft: EventEditorDraft;
  /** Inclusive all-day end date (`YYYY-MM-DD`, or `''` when unset). */
  allDayEndDate: string;
  calendars: readonly CalendarResource[];
  zoneOptions: string[];
  titleError: string;
  timingError?: EventEditorTimingError;
  seedTitle?: string;
  seedLocationSuggestion?: string;
  dismissedTitleLocations: readonly string[];
  recurrenceOriginal?: RecurrenceRule;
  recurrenceAdvancedSummary?: string;
  recurrencePreserveLabel?: string;
  otherAlarms: number;
  titleInputRef: RefObject<HTMLInputElement | null>;
  locationInputRef: RefObject<LocationAutocompleteHandle | null>;
  calendarInputRef: RefObject<HTMLSelectElement | null>;
  cancelButtonRef: RefObject<HTMLButtonElement | null>;
  onSummaryChange: (summary: string) => void;
  onCalendarChange: (calendarID: string) => void;
  onToggleAllDay: (allDay: boolean) => void;
  onStartChange: (wallStart: string) => void;
  onEndChange: (wallEnd: string) => void;
  onAllDayEndDateChange: (inclusiveEndDate: string) => void;
  onStartTimeValidityChange: (valid: boolean) => void;
  onEndTimeValidityChange: (valid: boolean) => void;
  onTimezoneChange: (timezone: string) => void;
  onLocationChange: (location: string) => void;
  onDismissTitleLocationKey: (key: string) => void;
  onRecurrenceChange: (recurrence?: RecurrenceRule) => void;
  onAlarmsChange: (alarms: AlarmDraft[]) => void;
  onConferenceUrlChange: (url: string) => void;
  onUrlChange: (url: string) => void;
  onDescriptionChange: (description: string) => void;
  onRemoveLinkedEmail: () => void;
  onAvailabilityChange: (availability: 'busy' | 'free') => void;
  onAttendeesChange: (updater: (current: string[]) => string[]) => void;
  onAttendeeTextChange: (text: string) => void;
  onMoreOptions: () => void;
  onCancel: () => void;
}

export function EventEditorView({
  mode,
  full,
  isPhonePage,
  userID,
  date,
  format,
  pending,
  readOnly,
  providerSynced,
  wholeSeries,
  showCalendar,
  showEndFields,
  showRecurrence,
  showOccurrenceRemindersNote,
  canRemoveLinkedEmail,
  timingLocked,
  noSender,
  draft,
  allDayEndDate,
  calendars,
  zoneOptions,
  titleError,
  timingError,
  seedTitle,
  seedLocationSuggestion,
  dismissedTitleLocations,
  recurrenceOriginal,
  recurrenceAdvancedSummary,
  recurrencePreserveLabel,
  otherAlarms,
  titleInputRef,
  locationInputRef,
  calendarInputRef,
  cancelButtonRef,
  onSummaryChange,
  onCalendarChange,
  onToggleAllDay,
  onStartChange,
  onEndChange,
  onAllDayEndDateChange,
  onStartTimeValidityChange,
  onEndTimeValidityChange,
  onTimezoneChange,
  onLocationChange,
  onDismissTitleLocationKey,
  onRecurrenceChange,
  onAlarmsChange,
  onConferenceUrlChange,
  onUrlChange,
  onDescriptionChange,
  onRemoveLinkedEmail,
  onAvailabilityChange,
  onAttendeesChange,
  onAttendeeTextChange,
  onMoreOptions,
  onCancel,
}: EventEditorViewProps) {
  const id = useId();
  const titleErrorId = `${id}-title-error`;
  const startDateId = `${id}-start-date`;
  const startDateLabelId = `${id}-start-date-label`;
  const startTimeId = `${id}-start-time`;
  const endDateId = `${id}-end-date`;
  const endDateLabelId = `${id}-end-date-label`;
  const endTimeId = `${id}-end-time`;
  const timingErrorId = `${id}-timing-error`;
  const startParts = splitWallDateTime(draft.start);
  const endParts = splitWallDateTime(draft.end);
  const startMinutes =
    !draft.allDay && startParts.time ? clockTimeToMinutes(startParts.time) : undefined;
  const sameTimedDay =
    !draft.allDay &&
    Boolean(startParts.date && (!endParts.date || endParts.date === startParts.date));
  const startDescribedBy = timingError?.field === 'start' ? timingErrorId : undefined;
  const endDescribedBy = timingError?.field === 'end' ? timingErrorId : undefined;

  return (
    <>
      <label>
        Event title
        <input
          ref={titleInputRef}
          required
          maxLength={255}
          value={draft.summary}
          aria-invalid={titleError ? true : undefined}
          aria-describedby={titleError ? titleErrorId : undefined}
          onChange={(change) => onSummaryChange(change.currentTarget.value)}
        />
      </label>
      {titleError && (
        <p
          id={titleErrorId}
          className="calendar-event-error"
          role="alert"
          data-testid="calendar-event-title-error"
        >
          {titleError}
        </p>
      )}
      <TitleLocationChip
        title={draft.summary}
        location={draft.location}
        calendarId={draft.calendar_id}
        seededTitle={seedTitle}
        seededSuggestion={seedLocationSuggestion}
        dismissedKeys={dismissedTitleLocations}
        disabled={pending}
        onAccept={(place) => {
          onLocationChange(place);
          locationInputRef.current?.focusAndSuggest(place);
        }}
        onDismissKey={onDismissTitleLocationKey}
        onAfterDismiss={() => {
          titleInputRef.current?.focus();
        }}
      />
      {showCalendar && (
        <label>
          Calendar
          <select
            ref={calendarInputRef}
            required
            value={draft.calendar_id}
            onChange={(change) => onCalendarChange(change.currentTarget.value)}
          >
            {calendars.map(({ id: value, name }) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="calendar-event-all-day">
        <input
          type="checkbox"
          checked={draft.allDay}
          disabled={timingLocked}
          onChange={(change) => onToggleAllDay(change.currentTarget.checked)}
        />{' '}
        All day
      </label>
      {draft.allDay ? (
        <div className="calendar-event-times">
          <div className="calendar-field">
            <label id={startDateLabelId} htmlFor={startDateId}>
              Start date
            </label>
            <DatePicker
              id={startDateId}
              labelledBy={startDateLabelId}
              popoverLabel="Choose start date"
              value={draft.start}
              disabled={pending || timingLocked}
              invalid={timingError?.field === 'start'}
              describedBy={startDescribedBy}
              size="compact"
              testID="calendar-event-start-date"
              onChange={(nextDate) => {
                if (nextDate) onStartChange(nextDate);
              }}
            />
          </div>
          {showEndFields && (
            <div className="calendar-field">
              <label id={endDateLabelId} htmlFor={endDateId}>
                End date
              </label>
              <DatePicker
                id={endDateId}
                labelledBy={endDateLabelId}
                popoverLabel="Choose end date"
                placeholder="Optional"
                value={allDayEndDate}
                allowClear
                clearLabel="Clear end date"
                disabled={pending}
                invalid={timingError?.field === 'end'}
                describedBy={endDescribedBy}
                size="compact"
                testID="calendar-event-end-date"
                onChange={onAllDayEndDateChange}
              />
            </div>
          )}
        </div>
      ) : (
        <div className="calendar-event-datetime-stack">
          <div className="calendar-event-datetime-row">
            <div className="calendar-field">
              <label id={startDateLabelId} htmlFor={startDateId}>
                Start date
              </label>
              <DatePicker
                id={startDateId}
                labelledBy={startDateLabelId}
                popoverLabel="Choose start date"
                value={startParts.date}
                disabled={pending || timingLocked}
                invalid={timingError?.field === 'start'}
                describedBy={startDescribedBy}
                size="compact"
                testID="calendar-event-start-date"
                onChange={(nextDate) => {
                  if (nextDate) onStartChange(updateTimedStartDate(nextDate, draft.start));
                }}
              />
            </div>
            <div className="calendar-field">
              <label htmlFor={startTimeId}>Start time</label>
              <TimeCombobox
                id={startTimeId}
                popupLabel="Start time options"
                value={startParts.time}
                timeFormat={format}
                stepMinutes={30}
                required
                disabled={pending || timingLocked}
                invalid={timingError?.field === 'start'}
                describedBy={startDescribedBy}
                size="compact"
                testID="calendar-event-start-time"
                onValidityChange={onStartTimeValidityChange}
                onChange={(nextTime) => {
                  if (nextTime) onStartChange(updateTimedStartTime(nextTime, draft.start, date));
                }}
              />
            </div>
          </div>
          {showEndFields && (
            <div className="calendar-event-datetime-row">
              <div className="calendar-field">
                <label id={endDateLabelId} htmlFor={endDateId}>
                  End date
                </label>
                <DatePicker
                  id={endDateId}
                  labelledBy={endDateLabelId}
                  popoverLabel="Choose end date"
                  placeholder="Optional"
                  value={endParts.date}
                  allowClear
                  clearLabel="Clear end date"
                  disabled={pending}
                  invalid={timingError?.field === 'end'}
                  describedBy={endDescribedBy}
                  size="compact"
                  testID="calendar-event-end-date"
                  onChange={(nextDate) =>
                    onEndChange(updateTimedEndDate(nextDate, draft.end, draft.start))
                  }
                />
              </div>
              <div className="calendar-field">
                <label htmlFor={endTimeId}>End time</label>
                <TimeCombobox
                  id={endTimeId}
                  popupLabel="End time options"
                  placeholder="Optional"
                  value={endParts.time}
                  timeFormat={format}
                  stepMinutes={sameTimedDay ? 15 : 30}
                  referenceMinutes={sameTimedDay ? startMinutes : undefined}
                  showDuration={sameTimedDay && startMinutes !== undefined}
                  allowMidnightEnd={sameTimedDay}
                  allowClear
                  clearLabel="Clear end time"
                  disabled={pending}
                  invalid={timingError?.field === 'end'}
                  describedBy={endDescribedBy}
                  size="compact"
                  testID="calendar-event-end-time"
                  onValidityChange={onEndTimeValidityChange}
                  onChange={(nextTime) =>
                    onEndChange(updateTimedEndTime(nextTime, draft.end, draft.start, date))
                  }
                />
              </div>
            </div>
          )}
        </div>
      )}
      {timingError && (
        <p
          id={timingErrorId}
          className="calendar-event-error"
          role="alert"
          data-testid="calendar-event-timing-error"
        >
          {timingError.message}
        </p>
      )}
      {full && !draft.allDay && (
        <TimeZoneField
          label="Event time zone"
          value={draft.timezone}
          zones={zoneOptions}
          popoverList
          showOptionsOnOpen
          disabled={timingLocked}
          onChange={onTimezoneChange}
        />
      )}
      <LocationAutocomplete
        ref={locationInputRef}
        value={draft.location}
        disabled={pending}
        testID="calendar-event-location"
        onChange={onLocationChange}
      />
      {full && (
        <>
          {showRecurrence && (
            <RecurrenceEditor
              original={recurrenceOriginal}
              advancedSummary={recurrenceAdvancedSummary}
              preserveLabel={recurrencePreserveLabel}
              start={draft.start}
              onChange={onRecurrenceChange}
            />
          )}
          <AlarmEditor alarms={draft.alarms} otherAlarms={otherAlarms} onChange={onAlarmsChange} />
          {showOccurrenceRemindersNote && (
            <p>Occurrences with their own reminders keep those reminders.</p>
          )}
          <label>
            Video meeting link
            <input
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://"
              value={draft.conference_url}
              onChange={(change) => onConferenceUrlChange(change.currentTarget.value)}
            />
          </label>
          <label>
            URL
            <input
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://"
              value={draft.url}
              onChange={(change) => onUrlChange(change.currentTarget.value)}
            />
          </label>
          <label>
            Description
            <textarea
              rows={3}
              value={draft.description}
              onChange={(change) => onDescriptionChange(change.currentTarget.value)}
            />
          </label>
          {draft.linkedEmail && (
            <div className="calendar-linked-email-field" data-testid="calendar-form-linked-email">
              <span className="calendar-linked-email-label">Linked email</span>
              <div
                className="calendar-linked-email-chip"
                data-status={draft.linkedEmail.status ?? 'live'}
              >
                <Mail size={14} strokeWidth={1.75} aria-hidden="true" />
                <span className="calendar-linked-email-text">
                  <span
                    className="calendar-linked-email-subject"
                    title={draft.linkedEmail.subject || '(No subject)'}
                  >
                    {draft.linkedEmail.subject || '(No subject)'}
                  </span>
                  {draft.linkedEmail.sender && (
                    <span className="calendar-linked-email-sender">{draft.linkedEmail.sender}</span>
                  )}
                </span>
                {draft.linkedEmail.status === 'in_trash' && (
                  <span className="calendar-linked-email-status" data-status="in_trash">
                    In Trash
                  </span>
                )}
                {draft.linkedEmail.status === 'deleted' && (
                  <span className="calendar-linked-email-status" data-status="deleted">
                    Deleted
                  </span>
                )}
                {canRemoveLinkedEmail && (
                  <button
                    type="button"
                    className="calendar-linked-email-remove"
                    aria-label="Remove linked email"
                    onClick={onRemoveLinkedEmail}
                  >
                    <X size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                )}
              </div>
              <small>
                {!canRemoveLinkedEmail
                  ? 'Linked email applies to the entire series. Edit the entire series to remove it.'
                  : 'Private to you in Outpost. Never synced to external calendars or sent to attendees.'}
              </small>
            </div>
          )}
          <label>
            Availability
            <select
              value={draft.availability}
              onChange={(change) =>
                onAvailabilityChange(change.currentTarget.value === 'free' ? 'free' : 'busy')
              }
            >
              <option value="busy">Busy</option>
              <option value="free">Free</option>
            </select>
          </label>
          <AttendeeField
            userID={userID}
            attendees={draft.attendees}
            excludedSelf={draft.hiddenSelfAttendees}
            text={draft.attendeeText}
            setAttendees={onAttendeesChange}
            setText={onAttendeeTextChange}
          />
          {noSender && <NoSenderNotice />}
        </>
      )}
      {providerSynced && <small>Saving sends this change to the provider account.</small>}
      <div className="calendar-event-actions">
        {mode === 'quick' && (
          <button className="secondary-button" type="button" onClick={onMoreOptions}>
            More options
          </button>
        )}
        <button ref={cancelButtonRef} className="secondary-button" type="button" onClick={onCancel}>
          Cancel
        </button>
        {!isPhonePage && (
          <button className="primary-button" type="submit" disabled={readOnly}>
            {wholeSeries ? 'Save series' : 'Save event'}
          </button>
        )}
      </div>
    </>
  );
}
