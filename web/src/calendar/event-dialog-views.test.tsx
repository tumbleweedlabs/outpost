import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import type { CalendarResource } from './dates';
import { EventConfirmationsView, EventReplaceDraftDialog } from './event-confirmations-view';
import { EventDetailsActions, EventDetailsView } from './event-details-view';
import { EventEditorView, type EventEditorDraft } from './event-editor-view';

const sampleCalendars: CalendarResource[] = [
  {
    id: 'cal-1',
    name: 'Personal',
    slug: 'personal',
    color: '#2563eb',
    dav_exposed: true,
    hidden: false,
    order: 0,
    read_only: false,
    etag: '"cal-1"',
  },
  {
    id: 'cal-2',
    name: 'Work',
    slug: 'work',
    color: '#16a34a',
    dav_exposed: true,
    hidden: false,
    order: 1,
    read_only: false,
    etag: '"cal-2"',
  },
];

const noop = () => {};

function renderWithQuery(node: React.ReactNode): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('Extracted stateless EventDialog views', () => {
  it('renders EventDetailsView with links, Join meeting, attendee statuses, inline Edit RSVP, Propose new time, and header actions', () => {
    setDateTimePreferences({ dateFormat: 'dmy', timeFormat: '24h', weekStart: 'monday' });
    const actions = (
      <EventDetailsActions
        userID="user-1"
        eventID="evt-1"
        eventTitle="Design Review"
        hasEvent
        readOnly={false}
        staleSelection={false}
        pending={false}
        recurring={false}
        isPhone={false}
        canEdit
        canDelete
        hasWritableCalendar
        duplicateLabel="Duplicate event"
        exportLabel="Export event"
        moveTargets={[{ id: 'cal-2', name: 'Work', color: '#16a34a' }]}
        headingRef={{ current: null }}
        editButtonRef={{ current: null }}
        deleteButtonRef={{ current: null }}
        onEdit={noop}
        onDelete={noop}
        onDuplicate={noop}
        onMoveTo={noop}
        onClose={noop}
      />
    );
    const html = renderWithQuery(
      <EventDetailsView
        header={{
          id: 'evt-heading',
          title: 'Design Review',
          headingRef: { current: null },
          actions,
        }}
        userID="user-1"
        eventID="evt-1"
        error=""
        errorMessageRef={{ current: null }}
        isPending={false}
        isError={false}
        staleSelection={false}
        when={{ day: 'Thu, 18 Mar 2027', time: '10:00 – 11:00' }}
        startDateTime="2027-03-18T10:00:00Z"
        calendar={{ name: 'Personal', color: '#2563eb' }}
        readOnly={false}
        location="Room 2 https://maps.example.test/r2"
        meetingLinkHref="https://meet.example.test/abc"
        url="https://docs.example.test/spec"
        showUrl
        description="Agenda at https://notes.example.test/agenda"
        hasDetails
        availability="free"
        organizer="alice@example.test"
        guestList={{
          kind: 'statuses',
          items: [
            { email: 'bob@example.test', name: 'Bob', status: 'accepted' },
            { email: 'dave@example.test', name: 'Dave', status: 'tentative' },
            { email: 'eve@example.test', name: 'Eve', status: 'declined' },
            { email: 'carol@example.test', status: 'needs_action' },
          ],
        }}
        alarmOffsets={[{ minutes_before: 15 }]}
        recurring
        recurrenceSummary="Weekly on Thursday"
        providerSynced
        invitationResponse={{
          participation: 'accepted',
          recurring: true,
          asksScope: true,
          canCounter: true,
          counterFormKey: 'etag-1:20270318T100000Z',
          source: { start: '2027-03-18T10:00:00Z', end: '2027-03-18T11:00:00Z', allDay: false },
          timezone: 'UTC',
          recurrenceID: '20270318T100000Z',
          pending: false,
          isPhone: false,
          editingRSVP: true,
          inlineScope: 'occurrence',
          proposing: true,
          counterDirty: false,
          statusMessage: 'Time proposal sent.',
          onToggleEditingRSVP: noop,
          onInlineScopeChange: noop,
          onProposingChange: noop,
          onCancelProposing: noop,
          onCounterDirtyChange: noop,
          onRespond: noop,
          onDecline: noop,
          onCounter: noop,
        }}
        linkedEmail={{
          message_id: 'msg-1',
          subject: 'Prep notes',
          sender: 'Alice',
          status: 'deleted',
        }}
        onClose={noop}
        onOpenLinkedTask={noop}
      />,
    );

    expect(html).toContain('class="calendar-event-read"');
    expect(html).toContain('class="calendar-event-popover-head"');
    expect(html).toContain('aria-label="Edit event"');
    expect(html).toContain('aria-label="Move to Trash"');
    expect(html).toContain('aria-label="More event actions"');
    expect(html).toContain('Join meeting');
    expect(html).toContain('https://meet.example.test/abc');
    expect(html).toContain('https://docs.example.test/spec');
    expect(html).toContain('data-testid="calendar-attendee-statuses"');
    expect(html).toContain('Accepted');
    expect(html).toContain('Maybe');
    expect(html).toContain('Declined');
    expect(html).toContain('Pending');
    expect(html).toContain('data-testid="calendar-edit-rsvp"');
    expect(html).toContain('data-testid="calendar-rsvp-editor"');
    expect(html).toContain('Apply RSVP to');
    expect(html).toContain('Propose new time');
    expect(html).toContain('data-testid="counter-proposal-start-date"');
    expect(html).toContain('data-testid="calendar-event-counter-status"');
    expect(html).toContain('data-testid="calendar-event-linked-email"');
  });

  it('renders EventEditorView full fields, validation ARIA bindings, linked email, NoSenderNotice, and Phone page footer omission', () => {
    setDateTimePreferences({ dateFormat: 'ymd', timeFormat: '24h', weekStart: 'monday' });
    const draft: EventEditorDraft = {
      summary: 'Team Offsite',
      calendar_id: 'cal-1',
      allDay: false,
      start: '2027-03-18T09:00:00',
      end: '2027-03-18T10:30:00',
      timezone: 'UTC',
      location: 'HQ',
      conference_url: 'https://meet.example.test/team',
      url: 'https://example.test/offsite',
      description: 'Quarterly planning',
      availability: 'busy',
      attendees: ['bob@example.test'],
      hiddenSelfAttendees: [],
      attendeeText: '',
      alarms: [{ key: 1, value: '15', unit: 'minutes' }],
      linkedEmail: {
        message_id: 'msg-9',
        subject: 'Offsite invite',
        sender: 'Boss',
        status: 'live',
      },
    };
    const desktopHtml = renderWithQuery(
      <EventEditorView
        mode="edit"
        full
        isPhonePage={false}
        userID="user-1"
        date="2027-03-18"
        format="24h"
        pending={false}
        readOnly={false}
        providerSynced
        wholeSeries
        showCalendar
        showEndFields
        showRecurrence
        showOccurrenceRemindersNote
        canRemoveLinkedEmail
        timingLocked={false}
        noSender
        draft={draft}
        allDayEndDate=""
        calendars={sampleCalendars}
        zoneOptions={['UTC', 'America/Los_Angeles']}
        titleError="Enter an event title."
        timingError={{ field: 'end', message: 'End must be after start.' }}
        dismissedTitleLocations={[]}
        otherAlarms={1}
        titleInputRef={{ current: null }}
        locationInputRef={{ current: null }}
        calendarInputRef={{ current: null }}
        cancelButtonRef={{ current: null }}
        onSummaryChange={noop}
        onCalendarChange={noop}
        onToggleAllDay={noop}
        onStartChange={noop}
        onEndChange={noop}
        onAllDayEndDateChange={noop}
        onStartTimeValidityChange={noop}
        onEndTimeValidityChange={noop}
        onTimezoneChange={noop}
        onLocationChange={noop}
        onDismissTitleLocationKey={noop}
        onRecurrenceChange={noop}
        onAlarmsChange={noop}
        onConferenceUrlChange={noop}
        onUrlChange={noop}
        onDescriptionChange={noop}
        onRemoveLinkedEmail={noop}
        onAvailabilityChange={noop}
        onAttendeesChange={noop}
        onAttendeeTextChange={noop}
        onMoreOptions={noop}
        onCancel={noop}
      />,
    );

    expect(desktopHtml).toContain('data-testid="calendar-event-title-error"');
    expect(desktopHtml).toContain('aria-invalid="true"');
    expect(desktopHtml).toContain('data-testid="calendar-event-timing-error"');
    expect(desktopHtml).toContain('data-testid="calendar-event-start-date"');
    expect(desktopHtml).toContain('data-testid="calendar-event-start-time"');
    expect(desktopHtml).toContain('data-testid="calendar-event-end-date"');
    expect(desktopHtml).toContain('data-testid="calendar-event-end-time"');
    expect(desktopHtml).toContain('data-testid="calendar-event-location"');
    expect(desktopHtml).toContain('data-testid="calendar-form-linked-email"');
    expect(desktopHtml).toContain('aria-label="Remove linked email"');
    expect(desktopHtml).toContain('No Mail Account can send mail');
    expect(desktopHtml).toContain('Save series');

    const phoneHtml = renderWithQuery(
      <EventEditorView
        mode="quick"
        full={false}
        isPhonePage
        userID="user-1"
        date="2027-03-18"
        format="24h"
        pending={false}
        readOnly={false}
        providerSynced={false}
        wholeSeries={false}
        showCalendar
        showEndFields
        showRecurrence={false}
        showOccurrenceRemindersNote={false}
        canRemoveLinkedEmail
        timingLocked={false}
        noSender={false}
        draft={{ ...draft, allDay: true, start: '2027-03-18', end: '2027-03-20' }}
        allDayEndDate="2027-03-19"
        calendars={sampleCalendars}
        zoneOptions={['UTC']}
        titleError=""
        dismissedTitleLocations={[]}
        otherAlarms={0}
        titleInputRef={{ current: null }}
        locationInputRef={{ current: null }}
        calendarInputRef={{ current: null }}
        cancelButtonRef={{ current: null }}
        onSummaryChange={noop}
        onCalendarChange={noop}
        onToggleAllDay={noop}
        onStartChange={noop}
        onEndChange={noop}
        onAllDayEndDateChange={noop}
        onStartTimeValidityChange={noop}
        onEndTimeValidityChange={noop}
        onTimezoneChange={noop}
        onLocationChange={noop}
        onDismissTitleLocationKey={noop}
        onRecurrenceChange={noop}
        onAlarmsChange={noop}
        onConferenceUrlChange={noop}
        onUrlChange={noop}
        onDescriptionChange={noop}
        onRemoveLinkedEmail={noop}
        onAvailabilityChange={noop}
        onAttendeesChange={noop}
        onAttendeeTextChange={noop}
        onMoreOptions={noop}
        onCancel={noop}
      />,
    );

    expect(phoneHtml).toContain('class="calendar-event-times"');
    expect(phoneHtml).toContain('data-value="2027-03-19"');
    expect(phoneHtml).toContain('More options');
    expect(phoneHtml).not.toContain('type="submit"');
  });

  it('renders every EventConfirmationsView mode and EventReplaceDraftDialog', () => {
    setDateTimePreferences({ dateFormat: 'dmy', timeFormat: '24h', weekStart: 'monday' });
    const cancelRef = { current: null };

    const editScopeHtml = renderWithQuery(
      <EventConfirmationsView
        cancelButtonRef={cancelRef}
        view={{
          mode: 'editScope',
          scope: 'occurrence',
          seriesLocked: true,
          timeChange: { kind: 'move', start: '2027-03-18T14:00:00' },
          format: '24h',
          timezone: 'UTC',
          detailsPending: false,
          detailsError: false,
          staleSelection: false,
          hasEvent: true,
          readOnly: false,
          providerSynced: true,
          onScopeChange: noop,
          onCancel: noop,
        }}
      />,
    );
    expect(editScopeHtml).toContain('New start');
    expect(editScopeHtml).toContain('To change the entire series, use the event editor.');
    expect(editScopeHtml).toContain('Save changes');

    const respondScopeHtml = renderWithQuery(
      <EventConfirmationsView
        cancelButtonRef={cancelRef}
        view={{
          mode: 'respondScope',
          eventSummary: 'Weekly Sync',
          eventDay: 'Thu, 18 Mar 2027',
          descriptionID: 'dlg-respond-desc',
          providerSynced: true,
          thisEventOnlyButtonRef: { current: null },
          onRespond: noop,
          onCancel: noop,
        }}
      />,
    );
    expect(respondScopeHtml).toContain('id="dlg-respond-desc"');
    expect(respondScopeHtml).toContain('data-testid="calendar-rsvp-all-events"');
    expect(respondScopeHtml).toContain('data-testid="calendar-rsvp-this-event"');

    const declineHtml = renderWithQuery(
      <EventConfirmationsView
        cancelButtonRef={cancelRef}
        view={{
          mode: 'decline',
          eventSummary: 'External Invite',
          eventDay: 'Thu, 18 Mar 2027',
          descriptionID: 'dlg-decline-desc',
          scoped: true,
          declineScope: 'series',
          showFollowingTasks: true,
          followingTaskCount: 2,
          declineFollowingTasks: 'keep',
          canNotifyDecline: true,
          isCalDAVSynced: false,
          pending: false,
          showDeclineNote: true,
          declineNote: 'Conflict',
          declineNoteInputRef: { current: null },
          onDeclineScopeChange: noop,
          onDeclineFollowingTasksChange: noop,
          onToggleDeclineNote: noop,
          onDeclineNoteChange: noop,
          onDeclineSend: noop,
          onDeclineSilent: noop,
          onCancel: noop,
        }}
      />,
    );
    expect(declineHtml).toContain('id="dlg-decline-desc"');
    expect(declineHtml).toContain('data-testid="calendar-decline-following-tasks"');
    expect(declineHtml).toContain('data-testid="calendar-decline-send"');
    expect(declineHtml).toContain('data-testid="calendar-decline-note-input"');

    const inviteHtml = renderWithQuery(
      <EventConfirmationsView
        cancelButtonRef={cancelRef}
        view={{
          mode: 'invite',
          plan: { invite: ['bob@example.test'], update: [], cancel: [] },
          senders: [
            {
              id: 'id-1',
              account_id: 'acc-1',
              email: 'me@example.test',
              display_name: 'Me',
              is_primary: true,
              etag: '"id-1"',
              reply_to: '',
              new_signature_id: '',
              new_signature_text: '',
              new_signature_html: '',
              reply_signature_id: '',
              reply_signature_text: '',
              reply_signature_html: '',
              created_at: '2027-01-01T00:00:00Z',
              updated_at: '2027-01-01T00:00:00Z',
            },
          ],
          sendersFailed: false,
          chosenSender: 'id-1',
          providerSynced: false,
          sendButtonRef: { current: null },
          onSenderChange: noop,
          onBack: noop,
          onDontSend: noop,
        }}
      />,
    );
    expect(inviteHtml).toContain('bob@example.test');
    expect(inviteHtml).toContain('Back');
    expect(inviteHtml).toContain('Don&#x27;t send');
    expect(inviteHtml).toContain('Send');

    const nonRecurringDragInviteHtml = renderWithQuery(
      <EventConfirmationsView
        cancelButtonRef={cancelRef}
        view={{
          mode: 'invite',
          plan: { invite: [], update: ['bob@example.test'], cancel: [] },
          senders: [],
          sendersFailed: false,
          chosenSender: '',
          providerSynced: false,
          sendButtonRef: { current: null },
          backLabel: 'Cancel',
          onSenderChange: noop,
          onBack: noop,
          onDontSend: noop,
        }}
      />,
    );
    expect(nonRecurringDragInviteHtml).toContain('Cancel');

    const duplicateHtml = renderWithQuery(
      <EventConfirmationsView
        cancelButtonRef={cancelRef}
        view={{
          mode: 'duplicate',
          submitLabel: 'Copy to Calendar',
          calendarID: 'cal-1',
          calendars: sampleCalendars,
          providerSynced: false,
          calendarInputRef: { current: null },
          onCalendarChange: noop,
          onCancel: noop,
        }}
      />,
    );
    expect(duplicateHtml).toContain('Copy to Calendar');
    expect(duplicateHtml).toContain('Personal');

    const deleteHtml = renderWithQuery(
      <EventConfirmationsView
        cancelButtonRef={cancelRef}
        view={{
          mode: 'delete',
          eventSummary: 'Series Event',
          scoped: true,
          scope: 'series',
          wholeSeries: true,
          receivedInvitation: false,
          askFollowingTasks: true,
          followingTaskCount: 3,
          readOnly: false,
          providerSynced: false,
          onScopeChange: noop,
          onDeleteEventOnly: noop,
          onDeleteEventAndTasks: noop,
          onCancel: noop,
        }}
      />,
    );
    expect(deleteHtml).toContain('data-testid="calendar-delete-trash-note"');
    expect(deleteHtml).toContain('data-testid="calendar-delete-following-note"');
    expect(deleteHtml).toContain('data-testid="calendar-delete-event-only"');
    expect(deleteHtml).toContain('data-testid="calendar-delete-event-and-tasks"');

    expect(EventReplaceDraftDialog({ open: false, onConfirm: noop, onCancel: noop })).toBeNull();

    const openReplace = EventReplaceDraftDialog({ open: true, onConfirm: noop, onCancel: noop });
    expect(openReplace).not.toBeNull();
    expect(openReplace?.props).toMatchObject({
      title: 'Discard your unsaved event draft?',
      confirmLabel: 'Discard draft',
      cancelLabel: 'Resume draft',
      destructive: true,
      testID: 'discard-calendar-draft',
      onConfirm: noop,
      close: noop,
    });
  });
});
