import type { components } from '../../api/schema';
import type { AlarmDraft } from '../alarm-units';
import type { CounterProposalPayload } from '../counter-proposal';
import type { AttendeeStatusEntry } from '../event-guests';
import type {
  buildEventResponseBody,
  CreateDraft,
  EventDeclineOptions,
  EventResponseScope,
  EventResponseStatus,
  GridCreateTime,
  GridTimeChange,
  RecurrenceRule,
} from '../shared-rules';

export type CalendarEvent = components['schemas']['CalendarEventResource'];
export type CalendarResource = components['schemas']['CalendarResource'];
export type CalendarEventDocument = components['schemas']['CalendarEventDocument'];
export type CalendarEventLinkedEmail = components['schemas']['LinkedEmailResource'];
export type CalendarEventPatch = components['schemas']['EditCalendarEventRequest'];
export type CreateCalendarEventBody = components['schemas']['CreateCalendarEventInputBody'];
export type EventResponseBody = ReturnType<typeof buildEventResponseBody>;

export type AttendeeParticipation = 'accepted' | 'tentative' | 'declined' | 'needs_action';

export interface InvitationPlan {
  invite: string[];
  update: string[];
  cancel: string[];
}

export interface CalendarSenderIdentity {
  id: string;
  account_id: string;
  email: string;
  display_name?: string;
  is_primary?: boolean;
}

export interface CalendarMailAccount {
  id: string;
  email: string;
  has_smtp: boolean;
  state: string;
}

export interface LocalDeclineNotifyCapability {
  canNotify: boolean;
  disabledReason?: string;
}

export type ReadOnlyGuestList =
  | { kind: 'none' }
  | { kind: 'statuses'; items: (AttendeeStatusEntry & { statusLabel: string })[] }
  | { kind: 'addresses'; items: string[] };

export interface DetailsReadError {
  status?: number;
  message: string;
}

export type RecurrenceScope = 'occurrence' | 'following' | 'series';
export type EventStartAction = 'edit' | 'duplicate' | 'delete';
export type CalendarDraftTarget = CalendarEvent | 'new';
export type CalendarSessionErrorCode = 'missingCalendar';

export type CalendarEventEditSource = Pick<CalendarEvent, 'start' | 'summary' | 'calendar_id'> &
  components['schemas']['Details'] & {
    attendee_statuses?: components['schemas']['AttendeeStatus'][] | null;
    linked_email?: CalendarEventLinkedEmail;
  };

/** Private Outpost-only Linked Email carried in an event create/edit draft. */
export type CalendarEventLinkedEmailDraft = {
  message_id: string;
  subject: string;
  sender?: string;
  sent_at?: string;
  status?: CalendarEventLinkedEmail['status'];
};

/** What the grid's quick create carries into the full editor. */
export type CalendarCreateDetails = {
  summary: string;
  location?: string;
  dismissedTitleLocations?: string[];
  calendar_id: string;
  allDay: boolean;
};

/** Optional pre-fill payload carried from Mail "Add to calendar" or Universal Create. */
export interface CreateEventSeed {
  title?: string;
  description?: string;
  linkedEmail?: CalendarEventLinkedEmailDraft;
  start?: string;
  end?: string;
  allDay?: boolean;
  timezone?: string;
  url?: string;
  location?: string;
  locationSuggestion?: string;
  inferred?: boolean;
}

export type CalendarEventDraftFields = {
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
  recurrence?: RecurrenceRule;
  alarms: AlarmDraft[];
  linkedEmail?: CalendarEventLinkedEmailDraft;
};

export type EventTimingValidationError = {
  field: 'start' | 'end';
  message: string;
};

export type QuickTimingValidationError = {
  field: 'start' | 'end';
  message: string;
};

export type RememberedTimedClock = {
  /** Clock portion (`HH:MM:SS`) of Start remembered before toggling All day on. */
  startTime: string;
  /** Clock portion (`HH:MM:SS`) of End remembered before toggling All day on, or `''` if End was empty. */
  endTime: string;
  /** True when timed End was midnight (`00:00:00`) on a day after Start. */
  endsAtNextMidnight?: boolean;
};

export interface TimeInputValidity {
  start: boolean;
  end: boolean;
}

export type NumericBoundsIssue =
  | { field: 'alarm'; key: number; message: string }
  | { field: 'recurrence-interval'; message: string }
  | { field: 'recurrence-count'; message: string };

export type DetailsReadStatus = 'idle' | 'loading' | 'refetching' | 'ready' | 'error';

/**
 * Normalized external read context fed synchronously into the session by the
 * view / React Query host. Extensible for details, RSVP, and invitation flows.
 */
export interface CalendarSessionReadContext {
  date: string;
  today: string;
  visibleDays: readonly string[];
  timezone: string;
  calendars: readonly CalendarResource[];
  defaultCalendarID?: string;
  preferencesSettled: boolean;
  isPhone?: boolean;
  /** Active deep-linked event ID (`?event=...`), or null/undefined when none. */
  deepLinkEventID?: string | null;
  /** Active deep-linked occurrence recurrence_id (`?occurrence=...`). */
  deepLinkRecurrenceID?: string | null;
  /** True while a non-event overlay (sidebar Calendar form or Task dialog) is open. */
  externalOverlayOpen?: boolean;
  /** Read synchronization for event details, series participation, and mail senders. */
  detailsStatus?: DetailsReadStatus;
  detailsError?: DetailsReadError | null;
  snapshot?: CalendarEventDocument | null;
  seriesParticipation?: string;
  ownEmails?: readonly string[];
  /**
   * Normalized outbound-capable Sending Identities across active SMTP Mail Accounts
   * (unfiltered by organizer). `undefined` while loading or failed; `[]` when no
   * outbound SMTP Mail Account exists.
   */
  senders?: readonly CalendarSenderIdentity[];
  /** True when loading Mail Accounts or Mail Identities failed over the network. */
  sendersFailed?: boolean;
  /** Normalized Mail Accounts for local Received Invitation decline SMTP checks. */
  accounts?: readonly CalendarMailAccount[];
  /** Normalized Mail Identities across all Mail Accounts for local decline matching. */
  identities?: readonly CalendarSenderIdentity[];
  syncConnections?: readonly { id: string; kind: string }[];
}

export type AwaitedMutationKind =
  | 'createEvent'
  | 'patchEvent'
  | 'duplicateEvent'
  | 'declineOnDelete'
  | 'respondToInvitation'
  | 'proposeNewTime'
  | 'commitGridTimeChange';

export type IdempotentOpKey = 'create' | 'duplicate' | 'respond' | 'declineOnDelete';

export interface PendingGridTimeChangeOutcome {
  kind: GridTimeChange['kind'];
  recurring: boolean;
  emailed: boolean;
  noUsableSender: boolean;
  eventID: string;
  snapshotETag: string;
  /** Original wall timing before drag, for quiet Undo rollback on non-recurring drags. */
  undoBody?: CalendarEventPatch;
}

export interface PendingDeclineTarget {
  eventID: string;
  scope?: EventResponseScope;
  recurrenceID?: string;
}

/**
 * Tracks the single in-flight awaited mutation.
 *
 * Host contract: every emitted awaited mutation intent (`createEvent`, `patchEvent`,
 * etc.) MUST be settled via `settleMutation({ opID, ... })` even after `unmountView`,
 * unless the session is reset by `clearForUser`.
 */
export interface PendingMutationOp {
  opID: number;
  kind: AwaitedMutationKind;
  /** Deep-link key active when the mutation was submitted, so unrelated later deep links are not closed on settle. */
  deepLinkKeyAtSubmit: string | null;
  /** Present for `commitGridTimeChange` to emit the exact post-commit toast/Undo intent. */
  gridOutcome?: PendingGridTimeChangeOutcome;
  /** Present for `respondToInvitation` to distinguish Accept/Maybe (stays in details) from Decline (moves to Trash). */
  responseStatus?: EventResponseStatus;
  /** Present for `declineOnDelete` and declining `respondToInvitation` for scope-aware preservedDraft clearing. */
  declineTarget?: PendingDeclineTarget;
}

export type FocusTarget =
  | 'title'
  | 'calendar'
  | 'start-date'
  | 'start-time'
  | 'end-date'
  | 'end-time'
  | 'recurrence-until'
  | 'recurrence-interval'
  | 'recurrence-count'
  | 'alarm'
  | 'error'
  | 'heading'
  | 'edit-button'
  | 'delete-button'
  | 'edit-rsvp-button'
  | 'propose-counter-button'
  | 'cancel-button'
  | 'send-button'
  | 'this-event-only-button'
  | 'decline-note'
  | 'calendar-grid';

export interface FocusCue {
  target: FocusTarget;
  seq: number;
  /** Specific alarm row key when `target === 'alarm'`. */
  key?: number;
}

export interface QuickFormActiveState {
  kind: 'quickForm';
  variant: 'create' | 'edit';
  selection: CalendarDraftTarget;
  draft: CreateDraft;
  before: CreateDraft;
  desiredDurationMinutes: number;
  inputValidity: TimeInputValidity;
  timingError?: QuickTimingValidationError;
  error: string;
  conflictStale: boolean;
  /** Present when `variant === 'edit'`. */
  original?: CalendarEventDraftFields;
  snapshot?: CalendarEventDocument;
  scope: RecurrenceScope;
  dismissedTitleLocations: string[];
  userPickedCalendar: boolean;
  appliedDefaultOnSettle: boolean;
}

export interface EditorActiveState {
  kind: 'editor';
  variant: 'quick' | 'create' | 'edit';
  expanded: boolean;
  selection: CalendarDraftTarget;
  fields: CalendarEventDraftFields;
  /** Clean baseline used for Shell draft dot, unload guard, and PATCH diffing. */
  dirtyBaseline: CalendarEventDraftFields;
  /** Clean baseline used by Phone Back auto-save (includes external Mail seeds, omits quick-create text). */
  phoneBackBaseline: CalendarEventDraftFields;
  snapshot?: CalendarEventDocument;
  scope: RecurrenceScope;
  createTime?: GridCreateTime;
  createDetails?: CalendarCreateDetails;
  seedLocationSuggestion?: string;
  seedInferred?: boolean;
  dismissedTitleLocations: string[];
  rememberedTimedClock?: RememberedTimedClock;
  lastValidDuration?: { allDay: boolean; duration: number };
  inputValidity: TimeInputValidity;
  titleError: string;
  timingError?: EventTimingValidationError;
  numericError?: NumericBoundsIssue;
  recurrenceUntilError?: string;
  error: string;
  errorCode?: CalendarSessionErrorCode;
  conflictStale: boolean;
  userPickedCalendar: boolean;
  appliedDefaultOnSettle: boolean;
}

export interface DetailsActiveState {
  kind: 'details';
  selection: CalendarEvent;
  snapshot?: CalendarEventDocument;
  detailsStatus: DetailsReadStatus;
  startAction?: EventStartAction;
  startActionConsumed: boolean;
  deleteQueued: boolean;
  error: string;
  conflictStale: boolean;
  /** Inline RSVP and Propose new time UI state. */
  editingRSVP: boolean;
  inlineScope: EventResponseScope;
  proposingCounter: boolean;
  counterDirty: boolean;
  counterStatus: string;
}

export interface EditScopeActiveState {
  kind: 'editScope';
  selection: CalendarEvent;
  snapshot?: CalendarEventDocument;
  detailsStatus?: DetailsReadStatus;
  scope: RecurrenceScope;
  /** True when a recurring drag cannot apply to the whole series. */
  seriesLocked: boolean;
  /** Present when opened from a recurring time-grid drag/resize. */
  timeChange?: GridTimeChange;
  /** True when user confirmed a recurring Sent Invitation drag while senders were still loading. */
  waitingForSenders?: boolean;
  error: string;
  conflictStale: boolean;
}

export interface GridTimeChangePendingActiveState {
  kind: 'gridTimeChangePending';
  selection: CalendarEvent;
  timeChange: GridTimeChange;
  snapshot?: CalendarEventDocument;
  detailsStatus: DetailsReadStatus;
  error: string;
  conflictStale: boolean;
}

export interface RespondScopeActiveState {
  kind: 'respondScope';
  selection: CalendarEvent;
  snapshot: CalendarEventDocument;
  status: Exclude<EventResponseStatus, 'declined'>;
  error: string;
  conflictStale: boolean;
}

export interface DeclineActiveState {
  kind: 'decline';
  origin: 'rsvp' | 'delete';
  selection: CalendarEvent;
  snapshot: CalendarEventDocument;
  scope: EventResponseScope;
  showNote: boolean;
  note: string;
  followingTasksAction: 'keep' | 'delete';
  startAction?: EventStartAction;
  error: string;
  conflictStale: boolean;
}

export type InviteOrigin = 'create' | 'edit' | 'delete' | 'gridTimeChange';

export type InviteReturnState =
  | EditorActiveState
  | QuickFormActiveState
  | DeleteActiveState
  | EditScopeActiveState
  | null;

export interface InviteActiveState {
  kind: 'invite';
  from: InviteOrigin;
  selection: CalendarDraftTarget;
  snapshot?: CalendarEventDocument;
  /** Effective organizer email for sender filtering (scope-aware for recurring drags). */
  organizer?: string;
  scope: RecurrenceScope;
  plan: InvitationPlan;
  senderID: string;
  loadFailed: boolean;
  followingTasksAction?: 'keep' | 'delete';
  gridTimeChange?: {
    selection: CalendarEvent;
    snapshot: CalendarEventDocument;
    timeChange: GridTimeChange;
    scope?: RecurrenceScope;
  };
  /** Originating active state restored on Back; `null` for non-recurring `gridTimeChange` (closes to `idle`). */
  returnState: InviteReturnState;
  error: string;
  conflictStale: boolean;
}

export interface DuplicateActiveState {
  kind: 'duplicate';
  selection: CalendarEvent;
  snapshot: CalendarEventDocument;
  calendarID: string;
  readOnly: boolean;
  userPickedCalendar: boolean;
  appliedDefaultOnSettle: boolean;
  startAction?: EventStartAction;
  error: string;
  errorCode?: CalendarSessionErrorCode;
  conflictStale: boolean;
}

export interface DeleteActiveState {
  kind: 'delete';
  selection: CalendarEvent;
  snapshot: CalendarEventDocument;
  scope: RecurrenceScope;
  startAction?: EventStartAction;
  error: string;
  conflictStale: boolean;
}

/** Active mode union for the Web Calendar Event Session. */
export type CalendarSessionActiveState =
  | { kind: 'idle' }
  | DetailsActiveState
  | QuickFormActiveState
  | EditorActiveState
  | EditScopeActiveState
  | GridTimeChangePendingActiveState
  | RespondScopeActiveState
  | DeclineActiveState
  | InviteActiveState
  | DuplicateActiveState
  | DeleteActiveState;

export type PreservedCalendarDraft =
  | {
      kind: 'quickForm';
      variant: 'create' | 'edit';
      userID: string;
      selection: CalendarDraftTarget;
      draft: CreateDraft;
      before: CreateDraft;
      desiredDurationMinutes: number;
      original?: CalendarEventDraftFields;
      snapshot?: CalendarEventDocument;
      scope: RecurrenceScope;
      dismissedTitleLocations: string[];
      userPickedCalendar: boolean;
      appliedDefaultOnSettle: boolean;
      error?: string;
      conflictStale?: boolean;
    }
  | {
      kind: 'editor';
      variant: 'quick' | 'create' | 'edit';
      expanded: boolean;
      userID: string;
      selection: CalendarDraftTarget;
      fields: CalendarEventDraftFields;
      dirtyBaseline: CalendarEventDraftFields;
      phoneBackBaseline: CalendarEventDraftFields;
      snapshot?: CalendarEventDocument;
      scope: RecurrenceScope;
      createTime?: GridCreateTime;
      createDetails?: CalendarCreateDetails;
      seedLocationSuggestion?: string;
      seedInferred?: boolean;
      dismissedTitleLocations: string[];
      rememberedTimedClock?: RememberedTimedClock;
      lastValidDuration?: { allDay: boolean; duration: number };
      userPickedCalendar: boolean;
      appliedDefaultOnSettle: boolean;
      error?: string;
      conflictStale?: boolean;
    };

export type ReplaceDraftPrompt =
  | {
      kind: 'quickCreate';
      draft: CreateDraft;
      before?: CreateDraft;
    }
  | {
      kind: 'new';
      createTime?: GridCreateTime;
      createDetails?: CalendarCreateDetails;
      seed?: CreateEventSeed;
      nowMs?: number;
    }
  | {
      kind: 'edit';
      event: CalendarEvent;
      snapshot: CalendarEventDocument;
      scope?: RecurrenceScope;
      preferQuickEdit?: boolean;
      enterEditScope?: boolean;
    };

export interface CalendarEventSessionState {
  userID: string;
  /** True while the Calendar view hosting this session is mounted. */
  viewMounted: boolean;
  context: CalendarSessionReadContext;
  active: CalendarSessionActiveState;
  /** User-scoped suspended dirty draft surviving Pillar switches and deep-link preemption. */
  preservedDraft: PreservedCalendarDraft | null;
  /** Orthogonal "Discard your unsaved event draft?" confirmation overlay. */
  replacePrompt: ReplaceDraftPrompt | null;
  pendingOp: PendingMutationOp | null;
  /** Draft target owned by `pendingOp` when submitted from an editor/quickForm; null for non-draft actions like Move/Duplicate. */
  pendingDraftTarget: CalendarDraftTarget | null;
  /** Event target owned by a non-draft `pendingOp` (Move, Duplicate, GridTimeChange) so 412 refetches target the right event even if unmounted. */
  pendingNonDraftTarget: { eventID: string; recurrenceID?: string } | null;
  /** Payload-keyed idempotency keys for create / duplicate / respond / declineOnDelete. */
  retryKeys: Partial<Record<IdempotentOpKey, string>>;
  /** Serialized payload associated with each active retry key. */
  retryPayloads: Partial<Record<IdempotentOpKey, string>>;
  focusCue: FocusCue | null;
  /** Monotonic counters for opIDs, focusCues, and distinct active form/event instances. */
  nextOpID: number;
  focusSeq: number;
  activeInstanceID: number;
  /** Tracks which deep-link event ID already preempted or resumed to avoid re-preempting before URL clears. */
  handledDeepLinkKey: string | null;
}

export type CalendarMutationSettlement =
  | {
      opID: number;
      ok: true;
      event?: CalendarEventDocument;
    }
  | {
      opID: number;
      ok: false;
      status?: number;
      code?: string;
      message: string;
    };

export type CalendarSessionCommand =
  | { type: 'syncContext'; context: Partial<CalendarSessionReadContext> }
  | { type: 'mountView'; context?: Partial<CalendarSessionReadContext> }
  | { type: 'unmountView' }
  | { type: 'clearForUser' }
  | { type: 'openQuickCreate'; draft: CreateDraft; before?: CreateDraft }
  | {
      type: 'openNew';
      createTime?: GridCreateTime;
      createDetails?: CalendarCreateDetails;
      seed?: CreateEventSeed;
      now?: Date;
    }
  | {
      type: 'openEvent';
      event: CalendarEvent;
      snapshot?: CalendarEventDocument;
      startAction?: EventStartAction;
      detailsStatus?: DetailsReadStatus;
    }
  | {
      type: 'openGridTimeChange';
      event: CalendarEvent;
      timeChange: GridTimeChange;
      snapshot?: CalendarEventDocument;
      detailsStatus?: DetailsReadStatus;
    }
  | { type: 'startDetailsAction'; action: EventStartAction }
  | { type: 'pressDeleteKey' }
  | { type: 'moveToCalendar'; calendarID: string }
  | { type: 'setEditScope'; scope: RecurrenceScope }
  | { type: 'setDuplicateCalendar'; calendarID: string }
  | { type: 'setDeleteScope'; scope: RecurrenceScope }
  | { type: 'confirmDelete'; followingTasksAction?: 'keep' | 'delete' }
  | { type: 'toggleDetailsEditRSVP' }
  | { type: 'setDetailsInlineScope'; scope: EventResponseScope }
  | { type: 'setDetailsProposingCounter'; open: boolean; returnFocus?: boolean }
  | { type: 'setDetailsCounterDirty'; dirty: boolean }
  | { type: 'submitCounterProposal'; payload: CounterProposalPayload }
  | {
      type: 'respondToInvitation';
      status: Exclude<EventResponseStatus, 'declined'>;
      scope?: EventResponseScope;
    }
  | { type: 'confirmRespondScope'; scope: EventResponseScope }
  | { type: 'startDecline'; scope?: EventResponseScope }
  | { type: 'setDeclineScope'; scope: EventResponseScope }
  | { type: 'toggleDeclineNote'; open?: boolean }
  | { type: 'setDeclineNote'; note: string }
  | { type: 'setDeclineFollowingTasks'; action: 'keep' | 'delete' }
  | { type: 'confirmDecline'; notify: boolean; note?: string }
  | { type: 'setInviteSender'; senderID: string }
  | { type: 'confirmInvite'; send: boolean }
  | { type: 'phoneBack' }
  | {
      type: 'openEdit';
      event: CalendarEvent;
      snapshot: CalendarEventDocument;
      scope?: RecurrenceScope;
      preferQuickEdit?: boolean;
    }
  | {
      type: 'updateQuickField';
      patch: Partial<
        Pick<
          CreateDraft,
          'summary' | 'location' | 'day' | 'calendar_id' | 'dismissedTitleLocations'
        >
      >;
    }
  | { type: 'setQuickStart'; start: number }
  | { type: 'setQuickEnd'; end: number }
  | { type: 'setQuickAllDay'; allDay: boolean }
  | { type: 'dismissQuickTitleLocation'; key: string }
  | { type: 'updateEditorField'; patch: Partial<CalendarEventDraftFields> }
  | { type: 'setEditorStart'; start: string }
  | { type: 'setEditorEnd'; end: string }
  | { type: 'toggleEditorAllDay'; allDay: boolean }
  | { type: 'setEditorRecurrence'; recurrence?: RecurrenceRule }
  | { type: 'setEditorAlarms'; alarms: AlarmDraft[] }
  | { type: 'dismissEditorTitleLocation'; key: string }
  | { type: 'setTimeInputValidity'; field: 'start' | 'end'; valid: boolean }
  | { type: 'expandToFullEditor' }
  | { type: 'submit' }
  | { type: 'dismiss'; reason?: 'cancel' | 'escape-key' | 'close-button' }
  | { type: 'clickAway'; isShellNavigation?: boolean }
  | { type: 'confirmReplaceDraft' }
  | { type: 'cancelReplaceDraft'; resumePreserved?: boolean }
  | { type: 'settleMutation'; settlement: CalendarMutationSettlement }
  | { type: 'rollbackImmediateDelete'; draft: PreservedCalendarDraft };

export interface EventInvitationSending {
  from: string;
  to?: readonly string[];
}

export interface ScheduledEventDelete {
  id: string;
  etag: string;
  title?: string;
  scope?: RecurrenceScope;
  recurrenceID?: string;
  sendFrom?: string;
  sendTo?: string[];
  followingTasksAction?: 'keep' | 'delete';
  decline?: EventDeclineOptions;
  idempotencyKey?: string;
}

export interface GridTimeChangeUndoAction {
  kind: 'revertGridTimeChange';
  action: GridTimeChange['kind'];
  eventID: string;
  etag: string;
  /** Quiet rollback PATCH body — Undo NEVER sends invitation emails. */
  body: CalendarEventPatch;
}

export type CalendarSessionIntent =
  | {
      kind: 'createEvent';
      opID: number;
      body: CreateCalendarEventBody;
      idempotencyKey: string;
      invitations?: EventInvitationSending;
    }
  | {
      kind: 'patchEvent';
      opID: number;
      eventID: string;
      etag: string;
      body: CalendarEventPatch;
      scope?: RecurrenceScope;
      recurrenceID?: string;
      invitations?: EventInvitationSending;
    }
  | {
      kind: 'duplicateEvent';
      opID: number;
      eventID: string;
      etag: string;
      calendarID: string;
      idempotencyKey: string;
    }
  | {
      kind: 'respondToInvitation';
      opID: number;
      eventID: string;
      etag: string;
      title?: string;
      status: EventResponseStatus;
      scope?: EventResponseScope;
      recurrenceID?: string;
      body: EventResponseBody;
      idempotencyKey: string;
    }
  | {
      kind: 'declineOnDelete';
      opID: number;
      item: ScheduledEventDelete;
    }
  | {
      kind: 'proposeNewTime';
      opID: number;
      eventID: string;
      etag: string;
      body: Omit<CounterProposalPayload, 'calendar_id'>;
    }
  | {
      kind: 'commitGridTimeChange';
      opID: number;
      selection: CalendarEvent;
      snapshot: CalendarEventDocument;
      timeChange: GridTimeChange;
      scope?: RecurrenceScope;
      invitations?: EventInvitationSending;
    }
  | {
      kind: 'scheduleDelete';
      item: ScheduledEventDelete;
      /** Matching preservedDraft cleared optimistically on delete, restored if immediate DELETE fails. */
      clearedDraft?: PreservedCalendarDraft;
    }
  | {
      kind: 'optimisticQuickCreate';
      draft: CreateDraft;
      timezone: string;
    }
  | { kind: 'clearEventSearchParam' }
  | { kind: 'navigateToDate'; date: string }
  | { kind: 'restoreCalendarFocus' }
  | { kind: 'refetchEvent'; eventID: string; recurrenceID?: string }
  | {
      kind: 'showToast';
      message: string;
      detail?: string;
      tone?: 'default' | 'error';
      undo?: GridTimeChangeUndoAction;
    };

export interface CalendarSessionTransition {
  state: CalendarEventSessionState;
  intents: CalendarSessionIntent[];
}

export interface CalendarSessionRuntimeDeps {
  now?: () => Date;
  newRetryKey?: () => string;
}

export type {
  AttendeeStatusEntry,
  CounterProposalPayload,
  CreateDraft,
  EventDeclineOptions,
  EventResponseScope,
  EventResponseStatus,
  GridCreateTime,
  GridTimeChange,
  RecurrenceRule,
};
