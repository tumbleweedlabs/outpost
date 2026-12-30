import { useRef, type RefObject } from 'react';
import type { MailIdentity } from '../mail/identities';
import type { AddToTasksQuickAddExtra } from '../tasks/add-to-tasks';
import { buildEventFollowQuickAddExtra } from '../tasks/follow';
import { openTaskDialog } from '../workbench/workbench-store';
import { eventRange, type CalendarResource, type TimeFormat } from './dates';
import { duplicateActionLabel, getCalendarEventActionRules } from './event-actions';
import type { EventConfirmationViewModel } from './event-confirmations-view';
import type { EventDetailsActionsProps, EventDetailsViewProps } from './event-details-view';
import type { EventEditorViewProps } from './event-editor-view';
import { isReceivedInvitation } from './event-guests';
import {
  allDayEndToExclusive,
  allDayEndToInclusive,
  selectDeclineCapabilities,
  selectDetailsGuestList,
  selectDetailsRSVPInfo,
  selectEditorNoSenderNotice,
  selectInviteViewInfo,
  viewerWall,
  type CalendarEventSessionState,
  type CalendarSessionActiveState,
  type CalendarSessionCommand,
  type CalendarSessionIntent,
  type CounterProposalPayload,
  type EditorActiveState,
  type EventResponseStatus,
  type FocusCue,
  type QuickFormActiveState,
} from './event-session';
import { safeHttpURL } from './links';
import type { LocationAutocompleteHandle } from './location-autocomplete';
import { getWritableCalendars } from './shared-rules';
import { zoneLabel } from './time-zones';

export interface EventDialogRefs {
  heading: RefObject<HTMLHeadingElement | null>;
  titleInput: RefObject<HTMLInputElement | null>;
  locationInput: RefObject<LocationAutocompleteHandle | null>;
  calendarInput: RefObject<HTMLSelectElement | null>;
  cancelButton: RefObject<HTMLButtonElement | null>;
  sendButton: RefObject<HTMLButtonElement | null>;
  thisEventOnlyButton: RefObject<HTMLButtonElement | null>;
  editButton: RefObject<HTMLButtonElement | null>;
  deleteButton: RefObject<HTMLButtonElement | null>;
  editRSVPButton: RefObject<HTMLButtonElement | null>;
  responseButtons: RefObject<Partial<Record<EventResponseStatus, HTMLButtonElement | null>>>;
  proposeCounterButton: RefObject<HTMLButtonElement | null>;
  declineNoteInput: RefObject<HTMLTextAreaElement | null>;
  errorMessage: RefObject<HTMLParagraphElement | null>;
  lastRespondedStatus: RefObject<EventResponseStatus | null>;
}

export type SessionDispatch = (command: CalendarSessionCommand) => CalendarSessionIntent[];

export function useEventDialogRefs(): EventDialogRefs {
  return {
    heading: useRef<HTMLHeadingElement>(null),
    titleInput: useRef<HTMLInputElement>(null),
    locationInput: useRef<LocationAutocompleteHandle>(null),
    calendarInput: useRef<HTMLSelectElement>(null),
    cancelButton: useRef<HTMLButtonElement>(null),
    sendButton: useRef<HTMLButtonElement>(null),
    thisEventOnlyButton: useRef<HTMLButtonElement>(null),
    editButton: useRef<HTMLButtonElement>(null),
    deleteButton: useRef<HTMLButtonElement>(null),
    editRSVPButton: useRef<HTMLButtonElement | null>(null),
    responseButtons: useRef<Partial<Record<EventResponseStatus, HTMLButtonElement | null>>>({}),
    proposeCounterButton: useRef<HTMLButtonElement | null>(null),
    declineNoteInput: useRef<HTMLTextAreaElement>(null),
    errorMessage: useRef<HTMLParagraphElement>(null),
    lastRespondedStatus: useRef<EventResponseStatus | null>(null),
  };
}

export function buildQuickEditFormProps({
  active,
  title,
  writable,
  format,
  pending,
  titleRef,
  dispatch,
}: {
  active: QuickFormActiveState;
  title: string;
  writable: readonly CalendarResource[];
  format: TimeFormat;
  pending: boolean;
  titleRef: RefObject<HTMLInputElement | null>;
  dispatch: SessionDispatch;
}) {
  return {
    label: title,
    titleRef,
    untouchedTiming: active.before,
    draft: active.draft,
    calendars: writable,
    format,
    pending,
    error: active.error,
    externalTimingError: active.timingError,
    managedValidation: true,
    onFieldChange: (
      patch: Partial<
        Pick<
          QuickFormActiveState['draft'],
          'summary' | 'location' | 'day' | 'calendar_id' | 'dismissedTitleLocations'
        >
      >,
    ) => dispatch({ type: 'updateQuickField', patch }),
    onStartChange: (start: number) => dispatch({ type: 'setQuickStart', start }),
    onEndChange: (end: number) => dispatch({ type: 'setQuickEnd', end }),
    onAllDayChange: (allDay: boolean) => dispatch({ type: 'setQuickAllDay', allDay }),
    onDismissTitleLocation: (key: string) => dispatch({ type: 'dismissQuickTitleLocation', key }),
    onStartTimeValidityChange: (valid: boolean) =>
      dispatch({ type: 'setTimeInputValidity', field: 'start', valid }),
    onEndTimeValidityChange: (valid: boolean) =>
      dispatch({ type: 'setTimeInputValidity', field: 'end', valid }),
    onSubmit: () => dispatch({ type: 'submit' }),
    onCancel: () => dispatch({ type: 'dismiss', reason: 'cancel' }),
    onMore: () => dispatch({ type: 'expandToFullEditor' }),
  };
}

export function isDialogOverlayMode(active: CalendarSessionActiveState): boolean {
  return (
    active.kind !== 'idle' &&
    active.kind !== 'details' &&
    active.kind !== 'quickForm' &&
    active.kind !== 'gridTimeChangePending'
  );
}

export function resolveFocusCueElement(
  cue: FocusCue,
  root: ParentNode,
  refs: EventDialogRefs,
): HTMLElement | null {
  switch (cue.target) {
    case 'title':
      return refs.titleInput.current;
    case 'calendar':
      return refs.calendarInput.current;
    case 'start-date':
      return root.querySelector<HTMLElement>('[data-testid="calendar-event-start-date"]');
    case 'start-time':
      return root.querySelector<HTMLElement>(
        '[data-testid="calendar-event-start-time"], [data-testid="calendar-quick-start"]',
      );
    case 'end-date':
      return root.querySelector<HTMLElement>('[data-testid="calendar-event-end-date"]');
    case 'end-time':
      return root.querySelector<HTMLElement>(
        '[data-testid="calendar-event-end-time"], [data-testid="calendar-quick-end"]',
      );
    case 'recurrence-until':
      return root.querySelector<HTMLElement>('[data-testid="calendar-recurrence-until"]');
    case 'recurrence-interval':
      return root.querySelector<HTMLElement>(
        '.calendar-event-recurrence input[type="number"][max="999"]',
      );
    case 'recurrence-count':
      return root.querySelector<HTMLElement>(
        '.calendar-event-recurrence input[type="number"][max="10000"]',
      );
    case 'alarm':
      return (
        (cue.key !== undefined
          ? root.querySelector<HTMLElement>(`input[name="alarm_offset"][id$="-amount-${cue.key}"]`)
          : null) ?? root.querySelector<HTMLElement>('input[name="alarm_offset"]')
      );
    case 'error':
      return refs.errorMessage.current;
    case 'heading':
      return refs.heading.current;
    case 'edit-button':
      return refs.editButton.current ?? refs.heading.current;
    case 'delete-button':
      return refs.deleteButton.current ?? refs.heading.current;
    case 'edit-rsvp-button':
      return (
        (refs.lastRespondedStatus.current
          ? refs.responseButtons.current[refs.lastRespondedStatus.current]
          : null) ??
        refs.editRSVPButton.current ??
        refs.heading.current
      );
    case 'propose-counter-button':
      return refs.proposeCounterButton.current ?? refs.heading.current;
    case 'cancel-button':
      return refs.cancelButton.current;
    case 'send-button':
      return refs.sendButton.current;
    case 'this-event-only-button':
      return refs.thisEventOnlyButton.current;
    case 'decline-note':
      return refs.declineNoteInput.current;
    case 'calendar-grid':
      return null;
  }
}

export function deriveEventDialogMeta(
  session: CalendarEventSessionState,
  calendars: readonly CalendarResource[],
  format: TimeFormat,
) {
  const { active, context } = session;
  const { timezone } = context;
  const pending = session.pendingOp !== null;
  const hidden =
    active.kind === 'idle' ||
    active.kind === 'gridTimeChangePending' ||
    (active.kind === 'quickForm' && active.variant === 'create');
  const selection = !hidden ? active.selection : 'new';
  const snapshot = !hidden ? active.snapshot : undefined;
  const recurrenceID = selection === 'new' ? undefined : selection.recurrence_id;
  const staleSelection = Boolean(
    selection !== 'new' && recurrenceID && snapshot && selection.etag !== snapshot.etag,
  );
  const silentStartAction = Boolean(
    active.kind === 'details' &&
    (active.startAction === 'delete' || active.startAction === 'duplicate') &&
    !active.startActionConsumed &&
    active.detailsStatus !== 'error' &&
    !staleSelection,
  );
  const visible = !hidden && !silentStartAction;

  const writable = getWritableCalendars(calendars);
  const occurrence = selection === 'new' ? undefined : selection.occurrence_details;
  const shown = occurrence && selection !== 'new' ? { ...selection, ...occurrence } : snapshot;
  const activeScope =
    active.kind === 'editor' ||
    active.kind === 'quickForm' ||
    active.kind === 'editScope' ||
    active.kind === 'delete' ||
    active.kind === 'invite' ||
    active.kind === 'decline'
      ? active.scope
      : 'occurrence';
  const scoped = Boolean(snapshot?.recurring && recurrenceID);
  const wholeSeries = Boolean(snapshot?.recurring && (!scoped || activeScope === 'series'));
  const eventCalendarID =
    selection === 'new' ? '' : (snapshot?.calendar_id ?? selection.calendar_id);
  const recurring = snapshot?.recurring ?? false;
  const actionRules =
    selection === 'new'
      ? undefined
      : getCalendarEventActionRules({
          event: { calendar_id: eventCalendarID, recurring },
          calendars,
          stale: staleSelection,
          pending,
          linkSources: shown,
        });
  const readOnly = actionRules?.readOnly ?? false;
  const targetCalendarID =
    active.kind === 'editor'
      ? active.fields.calendar_id
      : active.kind === 'duplicate'
        ? active.calendarID
        : eventCalendarID;
  const providerSynced = Boolean(
    writable.find(({ id: calID }) => calID === targetCalendarID)?.sync_connection_id,
  );
  const range =
    selection === 'new'
      ? undefined
      : {
          start: viewerWall(selection.start, timezone),
          end: selection.end ? viewerWall(selection.end, timezone) : '',
        };
  const when = range ? eventRange(range.start, range.end, format) : undefined;
  const title = resolveDialogTitle(active, shown?.summary, scoped, wholeSeries);

  return {
    visible,
    pending,
    selection,
    snapshot,
    recurrenceID,
    staleSelection,
    writable,
    shown,
    scoped,
    wholeSeries,
    recurring,
    actionRules,
    readOnly,
    providerSynced,
    range,
    when,
    title,
    activeError: !hidden ? active.error : '',
  };
}

function resolveDialogTitle(
  active: CalendarSessionActiveState,
  shownSummary: string | undefined,
  scoped: boolean,
  wholeSeries: boolean,
): string {
  switch (active.kind) {
    case 'idle':
    case 'gridTimeChangePending':
      return '';
    case 'invite':
      return 'Email the attendees?';
    case 'details':
      return shownSummary || active.selection.summary || 'Untitled event';
    case 'editScope':
      return 'Edit recurring event';
    case 'respondScope':
      return active.status === 'accepted'
        ? 'Accept recurring event'
        : 'Answer Maybe to recurring event';
    case 'decline':
      return scoped
        ? 'Decline recurring invitation?'
        : active.origin === 'delete'
          ? 'Decline and move to Trash?'
          : 'Decline invitation?';
    case 'duplicate':
      return duplicateActionLabel(
        { readOnly: active.readOnly, recurring: Boolean(active.snapshot.recurring) },
        'dialog',
      );
    case 'delete':
      return scoped ? 'Move recurring event to Trash?' : 'Move event to Trash?';
    case 'quickForm':
      return active.variant === 'edit' ? 'Edit event' : 'New event';
    case 'editor':
      if (active.variant === 'quick') return 'New event';
      if (active.variant === 'create') return 'Event options';
      return wholeSeries ? 'Edit series' : 'Edit event';
  }
}

export function buildEventDetailsBindings({
  session,
  meta,
  dispatch,
  userID,
  calendars,
  format,
  isPhone,
  addToTasksExtra,
  refs,
  containerRef,
}: {
  session: CalendarEventSessionState;
  meta: ReturnType<typeof deriveEventDialogMeta>;
  dispatch: SessionDispatch;
  userID: string;
  calendars: readonly CalendarResource[];
  format: TimeFormat;
  isPhone: boolean;
  addToTasksExtra?: AddToTasksQuickAddExtra;
  refs: EventDialogRefs;
  containerRef: (node: HTMLDivElement | null) => void;
}): { actionsProps: EventDetailsActionsProps; viewProps: EventDetailsViewProps } {
  const { active, context } = session;
  const { timezone } = context;
  const detailsState = active.kind === 'details' ? active : null;
  const {
    selection,
    snapshot,
    recurrenceID,
    staleSelection,
    shown,
    recurring,
    actionRules,
    readOnly,
    providerSynced,
    range,
    when,
    pending,
    activeError,
  } = meta;

  const eventID = selection === 'new' ? '' : selection.id;
  const sourceZone = shown && shown.start.length !== 10 ? (shown.timezone ?? '') : '';
  const otherZone = Boolean(
    sourceZone &&
    sourceZone !== timezone &&
    !['UTC', 'Etc/UTC'].includes(sourceZone) &&
    shown?.wall_start,
  );
  const zoneRange =
    otherZone && shown ? eventRange(shown.wall_start, shown.wall_end ?? '', format) : undefined;
  const join = actionRules?.meetingLink;
  const urlHref = safeHttpURL(shown?.url);
  const calendar = calendars.find(
    (item) =>
      item.id === (shown?.calendar_id ?? (selection === 'new' ? '' : selection.calendar_id)),
  );
  const rsvpInfo = selectDetailsRSVPInfo(session);

  const actionsProps: EventDetailsActionsProps = {
    userID,
    eventID: selection !== 'new' && eventID ? eventID : undefined,
    eventTitle:
      shown?.summary || (selection === 'new' ? '' : selection.summary) || 'Untitled event',
    hasEvent: Boolean(snapshot),
    readOnly,
    staleSelection,
    pending,
    recurring,
    isPhone,
    canEdit: Boolean(actionRules?.canEdit),
    canDelete: Boolean(actionRules?.canDelete),
    hasWritableCalendar: Boolean(actionRules?.hasWritableCalendar),
    duplicateLabel:
      actionRules?.duplicateLabel ?? duplicateActionLabel({ readOnly, recurring }, 'dialog'),
    exportLabel: actionRules?.exportLabel ?? (recurring ? 'Export series' : 'Export event'),
    moveTargets: actionRules?.moveTargets ?? [],
    addToTasksExtra:
      addToTasksExtra ??
      (() =>
        buildEventFollowQuickAddExtra({
          eventID,
          dueDate: range?.start ? range.start.slice(0, 10) : undefined,
          dueTime: range?.start && range.start.length >= 16 ? range.start.slice(11, 16) : undefined,
        })),
    headingRef: refs.heading,
    editButtonRef: refs.editButton,
    deleteButtonRef: refs.deleteButton,
    onEdit: () => dispatch({ type: 'startDetailsAction', action: 'edit' }),
    onDelete: () => dispatch({ type: 'startDetailsAction', action: 'delete' }),
    onDuplicate: () => dispatch({ type: 'startDetailsAction', action: 'duplicate' }),
    onMoveTo: (calendarID) => dispatch({ type: 'moveToCalendar', calendarID }),
    onClose: () => dispatch({ type: 'dismiss', reason: 'close-button' }),
  };

  const viewProps: EventDetailsViewProps = {
    containerRef,
    userID,
    eventID: selection !== 'new' && eventID ? eventID : undefined,
    error: activeError,
    errorMessageRef: refs.errorMessage,
    isPending: detailsState?.detailsStatus === 'loading',
    isError: detailsState?.detailsStatus === 'error',
    staleSelection,
    when,
    startDateTime: shown?.start,
    zoneRange,
    sourceZoneLabel: otherZone ? zoneLabel(sourceZone) : undefined,
    calendar,
    readOnly,
    location: shown?.location,
    meetingLinkHref: join?.href,
    url: shown?.url,
    showUrl: Boolean(shown?.url) && (!join || urlHref !== join.href),
    description: shown?.description,
    hasDetails: Boolean(shown),
    availability: shown?.availability,
    organizer: shown?.organizer,
    guestList: selectDetailsGuestList(session),
    alarmOffsets: shown?.alarm_offsets,
    recurring,
    recurrenceSummary: snapshot?.recurrence_summary,
    syncState: snapshot?.sync_state,
    syncDetail: snapshot?.sync_detail,
    providerSynced,
    invitationResponse:
      detailsState && rsvpInfo?.showInvitationResponse && snapshot
        ? {
            participation: snapshot.participation,
            recurring: snapshot.recurring,
            asksScope: rsvpInfo.asksScope,
            canCounter: snapshot.can_counter,
            counterBlockedReason: snapshot.counter_blocked_reason,
            counterFormKey: `${snapshot.etag}:${recurrenceID ?? ''}`,
            source: {
              start: shown?.start ?? (selection === 'new' ? '' : selection.start),
              end: shown?.end ?? (selection === 'new' ? '' : selection.end),
              allDay: (shown?.start ?? (selection === 'new' ? '' : selection.start)).length === 10,
            },
            seriesSource: {
              start: snapshot.start,
              end: snapshot.end,
              allDay: snapshot.start.length === 10,
            },
            timezone,
            recurrenceID,
            pending,
            isPhone,
            editingRSVP: detailsState.editingRSVP,
            inlineScope: detailsState.inlineScope,
            proposing: detailsState.proposingCounter,
            counterDirty: detailsState.counterDirty,
            statusMessage: detailsState.counterStatus || undefined,
            onToggleEditingRSVP: () => dispatch({ type: 'toggleDetailsEditRSVP' }),
            onInlineScopeChange: (scope) => dispatch({ type: 'setDetailsInlineScope', scope }),
            onProposingChange: (open) => dispatch({ type: 'setDetailsProposingCounter', open }),
            onCancelProposing: () =>
              dispatch({ type: 'setDetailsProposingCounter', open: false, returnFocus: true }),
            onCounterDirtyChange: (dirty) => dispatch({ type: 'setDetailsCounterDirty', dirty }),
            onRespond: (status, explicitScope) => {
              refs.lastRespondedStatus.current = status;
              dispatch({ type: 'respondToInvitation', status, scope: explicitScope });
            },
            onDecline: (explicitScope) => {
              refs.lastRespondedStatus.current = 'declined';
              dispatch({ type: 'startDecline', scope: explicitScope });
            },
            onCounter: (payload: CounterProposalPayload) =>
              dispatch({ type: 'submitCounterProposal', payload }),
            buttonRef: (status, element) => {
              refs.responseButtons.current[status] = element;
            },
            editRSVPButtonRef: (element) => {
              refs.editRSVPButton.current = element;
            },
            proposeButtonRef: (element) => {
              refs.proposeCounterButton.current = element;
            },
          }
        : undefined,
    linkedEmail: snapshot?.linked_email,
    onClose: () => dispatch({ type: 'dismiss', reason: 'close-button' }),
    onOpenLinkedTask: (task) => {
      dispatch({ type: 'dismiss', reason: 'close-button' });
      openTaskDialog(task.ref);
    },
  };

  return { actionsProps, viewProps };
}

export function buildEventConfirmationViewModel({
  session,
  meta,
  dispatch,
  id,
  format,
  rawSenders,
  refs,
  onCancel,
}: {
  session: CalendarEventSessionState;
  meta: ReturnType<typeof deriveEventDialogMeta>;
  dispatch: SessionDispatch;
  id: string;
  format: TimeFormat;
  rawSenders?: readonly MailIdentity[];
  refs: EventDialogRefs;
  onCancel: () => void;
}): EventConfirmationViewModel | null {
  const { active, context } = session;
  const { timezone } = context;
  const {
    snapshot,
    staleSelection,
    writable,
    shown,
    scoped,
    wholeSeries,
    readOnly,
    providerSynced,
    when,
    title,
    pending,
  } = meta;

  switch (active.kind) {
    case 'editScope':
      return {
        mode: 'editScope',
        scope: active.scope,
        seriesLocked: active.seriesLocked,
        timeChange: active.timeChange,
        format,
        timezone,
        detailsPending: active.detailsStatus === 'loading',
        detailsError: active.detailsStatus === 'error',
        staleSelection,
        hasEvent: Boolean(snapshot),
        readOnly,
        providerSynced,
        onScopeChange: (scope) => dispatch({ type: 'setEditScope', scope }),
        onCancel,
      };
    case 'respondScope':
      return {
        mode: 'respondScope',
        eventSummary: shown?.summary || 'Untitled event',
        eventDay: when?.day,
        descriptionID: `${id}-respond-desc`,
        providerSynced,
        thisEventOnlyButtonRef: refs.thisEventOnlyButton,
        onRespond: (scope) => dispatch({ type: 'confirmRespondScope', scope }),
        onCancel,
      };
    case 'decline': {
      const declineCaps = selectDeclineCapabilities(session);
      if (!declineCaps) return null;
      return {
        mode: 'decline',
        eventSummary: shown?.summary || 'Untitled event',
        eventDay: when?.day,
        descriptionID: `${id}-decline-desc`,
        scoped,
        declineScope: active.scope,
        showFollowingTasks: declineCaps.showFollowingTasks,
        followingTaskCount: declineCaps.followingTaskCount,
        declineFollowingTasks: active.followingTasksAction,
        canNotifyDecline: declineCaps.canNotify,
        declineNoSMTPReason: declineCaps.disabledReason,
        isCalDAVSynced: declineCaps.isCalDAVSynced,
        pending,
        showDeclineNote: active.showNote,
        declineNote: active.note,
        declineNoteInputRef: refs.declineNoteInput,
        onDeclineScopeChange: (scope) => dispatch({ type: 'setDeclineScope', scope }),
        onDeclineFollowingTasksChange: (action) =>
          dispatch({ type: 'setDeclineFollowingTasks', action }),
        onToggleDeclineNote: () => dispatch({ type: 'toggleDeclineNote' }),
        onDeclineNoteChange: (note) => dispatch({ type: 'setDeclineNote', note }),
        onDeclineSend: () =>
          dispatch({
            type: 'confirmDecline',
            notify: true,
            note: active.showNote ? active.note : undefined,
          }),
        onDeclineSilent: () => dispatch({ type: 'confirmDecline', notify: false }),
        onCancel,
      };
    }
    case 'invite': {
      const inviteInfo = selectInviteViewInfo(session);
      if (!inviteInfo) return null;
      const senderByID = rawSenders ? new Map(rawSenders.map((s) => [s.id, s])) : undefined;
      const inviteSenders =
        inviteInfo.usableSenders && senderByID
          ? inviteInfo.usableSenders
              .map((s) => senderByID.get(s.id))
              .filter((s): s is MailIdentity => Boolean(s))
          : undefined;
      return {
        mode: 'invite',
        plan: active.plan,
        senders: inviteSenders,
        sendersFailed: inviteInfo.loadFailed,
        chosenSender: inviteInfo.chosenSender,
        providerSynced,
        sendButtonRef: refs.sendButton,
        backLabel: active.returnState === null ? 'Cancel' : 'Back',
        onSenderChange: (senderID) => dispatch({ type: 'setInviteSender', senderID }),
        onBack: onCancel,
        onDontSend: () => dispatch({ type: 'confirmInvite', send: false }),
      };
    }
    case 'duplicate':
      return {
        mode: 'duplicate',
        submitLabel: title,
        calendarID: active.calendarID,
        calendars: writable,
        providerSynced,
        calendarInputRef: refs.calendarInput,
        onCalendarChange: (calendarID) => dispatch({ type: 'setDuplicateCalendar', calendarID }),
        onCancel,
      };
    case 'delete':
      return {
        mode: 'delete',
        eventSummary: shown?.summary || 'Untitled event',
        scoped,
        scope: active.scope,
        wholeSeries,
        receivedInvitation: isReceivedInvitation(active.snapshot, context.ownEmails),
        askFollowingTasks:
          (active.snapshot.following_task_count ?? 0) > 0 &&
          (!active.snapshot.recurring || wholeSeries),
        followingTaskCount: active.snapshot.following_task_count ?? 0,
        readOnly,
        providerSynced,
        onScopeChange: (scope) => dispatch({ type: 'setDeleteScope', scope }),
        onDeleteEventOnly: () => dispatch({ type: 'confirmDelete', followingTasksAction: 'keep' }),
        onDeleteEventAndTasks: () =>
          dispatch({ type: 'confirmDelete', followingTasksAction: 'delete' }),
        onCancel,
      };
    default:
      return null;
  }
}

export function buildEventEditorProps({
  session,
  editorState,
  meta,
  dispatch,
  userID,
  timeZones,
  format,
  isPhonePage,
  refs,
  onCancel,
}: {
  session: CalendarEventSessionState;
  editorState: EditorActiveState;
  meta: ReturnType<typeof deriveEventDialogMeta>;
  dispatch: SessionDispatch;
  userID: string;
  timeZones: string[];
  format: TimeFormat;
  isPhonePage: boolean;
  refs: EventDialogRefs;
  onCancel: () => void;
}): EventEditorViewProps {
  const { snapshot, writable, shown, scoped, wholeSeries, readOnly, providerSynced, pending } =
    meta;
  const full = editorState.expanded;
  const alarmEditSource = wholeSeries || editorState.scope === 'following' ? snapshot : shown;
  const advancedSummary =
    wholeSeries && !snapshot?.recurrence ? snapshot?.recurrence_summary : undefined;
  const extraZone =
    snapshot?.timezone ||
    (editorState.selection === 'new' ? editorState.fields.timezone : undefined);
  const zoneOptions =
    extraZone && !timeZones.includes(extraZone) ? [extraZone, ...timeZones] : timeZones;

  return {
    mode: editorState.variant,
    full,
    isPhonePage,
    userID,
    date: session.context.date,
    format,
    pending,
    readOnly,
    providerSynced,
    wholeSeries,
    showCalendar: !scoped || editorState.scope !== 'occurrence',
    showEndFields: full || Boolean(editorState.createTime?.end),
    showRecurrence: !scoped || editorState.scope !== 'occurrence',
    showOccurrenceRemindersNote:
      editorState.variant === 'edit' && (wholeSeries || editorState.scope === 'following'),
    canRemoveLinkedEmail: !scoped || wholeSeries,
    timingLocked: Boolean(advancedSummary && !editorState.fields.recurrence),
    noSender: selectEditorNoSenderNotice(session),
    draft: editorState.fields,
    allDayEndDate: allDayEndToInclusive(editorState.fields.end),
    calendars: writable,
    zoneOptions,
    titleError: editorState.titleError,
    timingError: editorState.timingError,
    seedTitle:
      editorState.selection === 'new' && editorState.phoneBackBaseline.summary
        ? editorState.phoneBackBaseline.summary
        : undefined,
    seedLocationSuggestion: editorState.seedLocationSuggestion,
    dismissedTitleLocations: editorState.dismissedTitleLocations,
    recurrenceOriginal: wholeSeries ? snapshot?.recurrence : undefined,
    recurrenceAdvancedSummary:
      scoped && editorState.scope === 'following'
        ? 'The remaining recurrence stays in effect.'
        : advancedSummary,
    recurrencePreserveLabel:
      scoped && editorState.scope === 'following' ? 'Keep remaining schedule' : undefined,
    otherAlarms: alarmEditSource?.other_alarms ?? 0,
    titleInputRef: refs.titleInput,
    locationInputRef: refs.locationInput,
    calendarInputRef: refs.calendarInput,
    cancelButtonRef: refs.cancelButton,
    onSummaryChange: (summary) => dispatch({ type: 'updateEditorField', patch: { summary } }),
    onCalendarChange: (calendar_id) =>
      dispatch({ type: 'updateEditorField', patch: { calendar_id } }),
    onToggleAllDay: (allDay) => dispatch({ type: 'toggleEditorAllDay', allDay }),
    onStartChange: (start) => dispatch({ type: 'setEditorStart', start }),
    onEndChange: (end) => dispatch({ type: 'setEditorEnd', end }),
    onAllDayEndDateChange: (nextDate) =>
      dispatch({ type: 'setEditorEnd', end: allDayEndToExclusive(nextDate) }),
    onStartTimeValidityChange: (valid) =>
      dispatch({ type: 'setTimeInputValidity', field: 'start', valid }),
    onEndTimeValidityChange: (valid) =>
      dispatch({ type: 'setTimeInputValidity', field: 'end', valid }),
    onTimezoneChange: (timezone) => dispatch({ type: 'updateEditorField', patch: { timezone } }),
    onLocationChange: (location) => dispatch({ type: 'updateEditorField', patch: { location } }),
    onDismissTitleLocationKey: (key) => dispatch({ type: 'dismissEditorTitleLocation', key }),
    onRecurrenceChange: (recurrence) => dispatch({ type: 'setEditorRecurrence', recurrence }),
    onAlarmsChange: (alarms) => dispatch({ type: 'setEditorAlarms', alarms }),
    onConferenceUrlChange: (conference_url) =>
      dispatch({ type: 'updateEditorField', patch: { conference_url } }),
    onUrlChange: (url) => dispatch({ type: 'updateEditorField', patch: { url } }),
    onDescriptionChange: (description) =>
      dispatch({ type: 'updateEditorField', patch: { description } }),
    onRemoveLinkedEmail: () =>
      dispatch({ type: 'updateEditorField', patch: { linkedEmail: undefined } }),
    onAvailabilityChange: (availability) =>
      dispatch({ type: 'updateEditorField', patch: { availability } }),
    onAttendeesChange: (updater) =>
      dispatch({
        type: 'updateEditorField',
        patch: { attendees: updater(editorState.fields.attendees) },
      }),
    onAttendeeTextChange: (attendeeText) =>
      dispatch({ type: 'updateEditorField', patch: { attendeeText } }),
    onMoreOptions: () => dispatch({ type: 'expandToFullEditor' }),
    onCancel,
  };
}
