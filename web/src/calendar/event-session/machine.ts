import { addCivilDays, createWallClock } from '../../lib/wall-clock';
import {
  appendDismissedTitleLocationKey,
  mergeDismissedTitleLocationKeys,
} from '../location-logic';
import {
  getDefaultCalendarID,
  getWritableCalendars,
  shiftEndForStartChange,
  validEventDuration,
  type CreateDraft,
  type GridCreateTime,
} from '../shared-rules';
import { resolvePhoneBackAction } from './back-action';
import {
  areEditorFieldsDirty,
  buildCreateEventBody,
  buildEditPatchBody,
  createCalendarDraftFields,
  createPhoneCreateBaseline,
  hasNonEmptySeed,
  isQuickCreatePhoneSheetDirty,
  isQuickCreateShellDirty,
  isQuickEditDirty,
  isSameCalendarDraftTarget,
  normalizeSeed,
  quickEditToDraftFields,
  validateEditorNumericBounds,
} from './draft';
import {
  canDeleteEventImmediately,
  canStartEventAction,
  clearPreservedDraftForDelete,
  getSessionEventRules,
  isCalendarEventReadOnly,
  isSeriesLockedForGridTimeChange,
  isStaleOccurrenceSelection,
} from './rules';
import {
  applyQuickStartChange,
  desktopNewEventRange,
  normalizeWall,
  quickEditFitsSingleDay,
  resolveQuickEndChange,
  toggleEventAllDay,
  validateEventDraftTiming,
  validateQuickTiming,
  viewerWall,
  wallMinutes,
  wallTime,
} from './timing';
import type {
  CalendarCreateDetails,
  CalendarEvent,
  CalendarEventDocument,
  CalendarEventDraftFields,
  CalendarEventSessionState,
  CalendarSessionActiveState,
  CalendarSessionCommand,
  CalendarSessionIntent,
  CalendarSessionReadContext,
  CalendarSessionRuntimeDeps,
  CalendarSessionTransition,
  CreateEventSeed,
  DeleteActiveState,
  DetailsActiveState,
  DetailsReadStatus,
  DuplicateActiveState,
  EditScopeActiveState,
  EditorActiveState,
  EventStartAction,
  FocusTarget,
  IdempotentOpKey,
  PreservedCalendarDraft,
  QuickFormActiveState,
  RecurrenceScope,
  ReplaceDraftPrompt,
  ScheduledEventDelete,
} from './types';

function defaultRetryKey(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return `cal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function deepLinkKey(
  context: Pick<CalendarSessionReadContext, 'deepLinkEventID' | 'deepLinkRecurrenceID'>,
): string | null {
  if (!context.deepLinkEventID) return null;
  return `${context.deepLinkEventID}\0${context.deepLinkRecurrenceID ?? ''}`;
}

export function createInitialSessionState(
  userID: string,
  context: CalendarSessionReadContext,
): CalendarEventSessionState {
  return {
    userID,
    context,
    active: { kind: 'idle' },
    preservedDraft: null,
    replacePrompt: null,
    pendingOp: null,
    pendingDraftTarget: null,
    pendingNonDraftTarget: null,
    retryKeys: {},
    retryPayloads: {},
    focusCue: null,
    nextOpID: 1,
    focusSeq: 0,
    handledDeepLinkKey: deepLinkKey(context),
  };
}

/** True when the active editor's fields differ from `dirtyBaseline` (Shell draft dot / unload guard). */
export function isEditorDirtyForShell(editor: EditorActiveState): boolean {
  return areEditorFieldsDirty(editor.fields, editor.dirtyBaseline);
}

/** True when the active editor's fields differ from `phoneBackBaseline` (Phone look Back auto-save). */
export function isEditorDirtyForPhoneBack(editor: EditorActiveState): boolean {
  return areEditorFieldsDirty(editor.fields, editor.phoneBackBaseline);
}

/** True when the active mode itself holds an unsaved dirty draft for Shell preservation. */
export function isActiveDraftDirty(active: CalendarSessionActiveState): boolean {
  if (active.kind === 'quickForm') {
    return active.variant === 'create'
      ? isQuickCreateShellDirty(active.draft, active.before)
      : isQuickEditDirty(active.draft, active.before);
  }
  if (active.kind === 'editor') {
    return isEditorDirtyForShell(active);
  }
  return false;
}

/** True when the Phone quick-create sheet should block stray taps/swipes (includes whitespace-only text). */
export function isPhoneQuickCreateSheetDirty(state: CalendarEventSessionState): boolean {
  if (state.active.kind !== 'quickForm' || state.active.variant !== 'create') return false;
  return (
    state.pendingOp !== null ||
    isQuickCreatePhoneSheetDirty(state.active.draft, state.active.before)
  );
}

/** True when the session holds ANY dirty draft (active or suspended in `preservedDraft`). */
export function hasDirtyDraft(state: CalendarEventSessionState): boolean {
  return state.preservedDraft !== null || isActiveDraftDirty(state.active);
}

function bumpFocus(
  state: CalendarEventSessionState,
  target: FocusTarget,
  key?: number,
): { focusSeq: number; focusCue: CalendarEventSessionState['focusCue'] } {
  const seq = state.focusSeq + 1;
  return {
    focusSeq: seq,
    focusCue: key !== undefined ? { target, key, seq } : { target, seq },
  };
}

function clearRetryKeys(
  state: CalendarEventSessionState,
  only?: IdempotentOpKey,
): Pick<CalendarEventSessionState, 'retryKeys' | 'retryPayloads'> {
  if (!only) {
    return { retryKeys: {}, retryPayloads: {} };
  }
  const nextKeys = { ...state.retryKeys };
  const nextPayloads = { ...state.retryPayloads };
  delete nextKeys[only];
  delete nextPayloads[only];
  return { retryKeys: nextKeys, retryPayloads: nextPayloads };
}

function resolveRetryKey(
  state: CalendarEventSessionState,
  opKey: IdempotentOpKey,
  payload: unknown,
  newRetryKey: () => string,
): {
  key: string;
  retryKeys: CalendarEventSessionState['retryKeys'];
  retryPayloads: CalendarEventSessionState['retryPayloads'];
} {
  const serialized = JSON.stringify(payload);
  const existingKey = state.retryKeys[opKey];
  if (existingKey && state.retryPayloads[opKey] === serialized) {
    return { key: existingKey, retryKeys: state.retryKeys, retryPayloads: state.retryPayloads };
  }
  const key = newRetryKey();
  return {
    key,
    retryKeys: { ...state.retryKeys, [opKey]: key },
    retryPayloads: { ...state.retryPayloads, [opKey]: serialized },
  };
}

function activeToPreserved(
  userID: string,
  active: CalendarSessionActiveState,
): PreservedCalendarDraft | null {
  if (!isActiveDraftDirty(active)) return null;
  if (active.kind === 'quickForm') {
    return {
      kind: 'quickForm',
      variant: active.variant,
      userID,
      selection: active.selection,
      draft: active.draft,
      before: active.before,
      desiredDurationMinutes: active.desiredDurationMinutes,
      original: active.original,
      snapshot: active.snapshot,
      scope: active.scope,
      dismissedTitleLocations: active.dismissedTitleLocations,
      userPickedCalendar: active.userPickedCalendar,
      appliedDefaultOnSettle: active.appliedDefaultOnSettle,
      ...(active.error ? { error: active.error } : {}),
      ...(active.conflictStale ? { conflictStale: true } : {}),
    };
  }
  if (active.kind === 'editor') {
    return {
      kind: 'editor',
      variant: active.variant,
      expanded: active.expanded,
      userID,
      selection: active.selection,
      fields: active.fields,
      dirtyBaseline: active.dirtyBaseline,
      phoneBackBaseline: active.phoneBackBaseline,
      snapshot: active.snapshot,
      scope: active.scope,
      createTime: active.createTime,
      createDetails: active.createDetails,
      seedLocationSuggestion: active.seedLocationSuggestion,
      seedInferred: active.seedInferred,
      dismissedTitleLocations: active.dismissedTitleLocations,
      rememberedTimedClock: active.rememberedTimedClock,
      lastValidDuration: active.lastValidDuration,
      userPickedCalendar: active.userPickedCalendar,
      appliedDefaultOnSettle: active.appliedDefaultOnSettle,
      ...(active.error ? { error: active.error } : {}),
      ...(active.conflictStale ? { conflictStale: true } : {}),
    };
  }
  return null;
}

function preservedToActive(preserved: PreservedCalendarDraft): CalendarSessionActiveState {
  if (preserved.kind === 'quickForm') {
    return {
      kind: 'quickForm',
      variant: preserved.variant,
      selection: preserved.selection,
      draft: preserved.draft,
      before: preserved.before,
      desiredDurationMinutes: preserved.desiredDurationMinutes,
      inputValidity: { start: true, end: true },
      timingError: undefined,
      error: preserved.error ?? '',
      conflictStale: Boolean(preserved.conflictStale),
      original: preserved.original,
      snapshot: preserved.snapshot,
      scope: preserved.scope,
      dismissedTitleLocations: preserved.dismissedTitleLocations,
      userPickedCalendar: preserved.userPickedCalendar,
      appliedDefaultOnSettle: preserved.appliedDefaultOnSettle,
    };
  }
  return {
    kind: 'editor',
    variant: preserved.variant,
    expanded: preserved.expanded,
    selection: preserved.selection,
    fields: preserved.fields,
    dirtyBaseline: preserved.dirtyBaseline,
    phoneBackBaseline: preserved.phoneBackBaseline,
    snapshot: preserved.snapshot,
    scope: preserved.scope,
    createTime: preserved.createTime,
    createDetails: preserved.createDetails,
    seedLocationSuggestion: preserved.seedLocationSuggestion,
    seedInferred: preserved.seedInferred,
    dismissedTitleLocations: preserved.dismissedTitleLocations,
    rememberedTimedClock: preserved.rememberedTimedClock,
    lastValidDuration: preserved.lastValidDuration,
    inputValidity: { start: true, end: true },
    titleError: '',
    timingError: undefined,
    numericError: undefined,
    recurrenceUntilError: undefined,
    error: preserved.error ?? '',
    conflictStale: Boolean(preserved.conflictStale),
    userPickedCalendar: preserved.userPickedCalendar,
    appliedDefaultOnSettle: preserved.appliedDefaultOnSettle,
  };
}

function syncDefaultCalendarOnSettle(
  active: CalendarSessionActiveState,
  context: CalendarSessionReadContext,
): CalendarSessionActiveState {
  const defaultCalendar = getDefaultCalendarID(context.calendars, context.defaultCalendarID);
  if (!defaultCalendar) return active;
  const writable = getWritableCalendars(context.calendars);

  if (active.kind === 'editor' && active.selection === 'new') {
    const calendarValid = writable.some((cal) => cal.id === active.fields.calendar_id);
    const shouldApplySettledDefault =
      context.preferencesSettled && !active.appliedDefaultOnSettle && !active.userPickedCalendar;
    const nextApplied = active.appliedDefaultOnSettle || shouldApplySettledDefault;
    if (
      (shouldApplySettledDefault || !calendarValid) &&
      active.fields.calendar_id !== defaultCalendar
    ) {
      return {
        ...active,
        appliedDefaultOnSettle: nextApplied,
        fields: { ...active.fields, calendar_id: defaultCalendar },
        dirtyBaseline: { ...active.dirtyBaseline, calendar_id: defaultCalendar },
        phoneBackBaseline: { ...active.phoneBackBaseline, calendar_id: defaultCalendar },
      };
    }
    if (nextApplied !== active.appliedDefaultOnSettle) {
      return { ...active, appliedDefaultOnSettle: nextApplied };
    }
    return active;
  }

  if (active.kind === 'quickForm' && active.variant === 'create') {
    const calendarValid = writable.some((cal) => cal.id === active.draft.calendar_id);
    const shouldApplySettledDefault =
      context.preferencesSettled && !active.appliedDefaultOnSettle && !active.userPickedCalendar;
    const nextApplied = active.appliedDefaultOnSettle || shouldApplySettledDefault;
    if (
      (shouldApplySettledDefault || !calendarValid) &&
      active.draft.calendar_id !== defaultCalendar
    ) {
      return {
        ...active,
        appliedDefaultOnSettle: nextApplied,
        draft: { ...active.draft, calendar_id: defaultCalendar },
        before: { ...active.before, calendar_id: defaultCalendar },
      };
    }
    if (nextApplied !== active.appliedDefaultOnSettle) {
      return { ...active, appliedDefaultOnSettle: nextApplied };
    }
    return active;
  }

  return active;
}

function buildRebasedBaseline(
  context: CalendarSessionReadContext,
  selection: CalendarEvent | 'new',
  freshSnapshot: CalendarEventDocument,
  scope: RecurrenceScope,
): CalendarEventDraftFields {
  const defaultCalendar = getDefaultCalendarID(context.calendars, context.defaultCalendarID);
  const recurrenceID = selection === 'new' ? undefined : selection.recurrence_id;
  const occurrence = selection === 'new' ? undefined : selection.occurrence_details;
  const shown =
    occurrence && selection !== 'new' && selection.etag === freshSnapshot.etag
      ? { ...selection, ...occurrence }
      : freshSnapshot;
  const scoped = Boolean(freshSnapshot.recurring && recurrenceID);
  const wholeSeries = Boolean(freshSnapshot.recurring && (!scoped || scope === 'series'));
  const editSource = scope === 'series' ? freshSnapshot : shown;
  const alarmSource = wholeSeries || scope === 'following' ? freshSnapshot : shown;

  return createCalendarDraftFields(
    context.date,
    defaultCalendar,
    context.timezone,
    editSource,
    alarmSource,
    freshSnapshot.linked_email,
    freshSnapshot.attendee_statuses,
  );
}

/**
 * After a 412 stale-ETag conflict triggers `refetchEvent`, rebases the draft's
 * snapshot, ETag, and clean baselines onto the fresh server snapshot while
 * preserving all of the User's unsaved edits so retrying Save can succeed.
 */
function rebaseActiveIfConflict(
  active: CalendarSessionActiveState,
  context: CalendarSessionReadContext,
): CalendarSessionActiveState {
  const fresh = context.snapshot;
  if (!fresh) return active;

  if (
    active.kind === 'editor' &&
    active.variant === 'edit' &&
    active.conflictStale &&
    active.snapshot &&
    active.snapshot.id === fresh.id &&
    active.snapshot.etag !== fresh.etag
  ) {
    const baseline = buildRebasedBaseline(context, active.selection, fresh, active.scope);
    return {
      ...active,
      snapshot: fresh,
      dirtyBaseline: baseline,
      phoneBackBaseline: baseline,
      conflictStale: false,
    };
  }

  if (
    active.kind === 'quickForm' &&
    active.variant === 'edit' &&
    active.conflictStale &&
    active.snapshot &&
    active.snapshot.id === fresh.id &&
    active.snapshot.etag !== fresh.etag
  ) {
    const baseline = buildRebasedBaseline(context, active.selection, fresh, active.scope);
    return {
      ...active,
      snapshot: fresh,
      original: baseline,
      conflictStale: false,
    };
  }

  return active;
}

function rebasePreservedIfConflict(
  preserved: PreservedCalendarDraft | null,
  context: CalendarSessionReadContext,
): PreservedCalendarDraft | null {
  const fresh = context.snapshot;
  if (!preserved || !fresh || !preserved.conflictStale || !preserved.snapshot) return preserved;
  if (preserved.snapshot.id !== fresh.id || preserved.snapshot.etag === fresh.etag)
    return preserved;

  if (preserved.kind === 'editor' && preserved.variant === 'edit') {
    const baseline = buildRebasedBaseline(context, preserved.selection, fresh, preserved.scope);
    return {
      ...preserved,
      snapshot: fresh,
      dirtyBaseline: baseline,
      phoneBackBaseline: baseline,
      conflictStale: false,
    };
  }
  if (preserved.kind === 'quickForm' && preserved.variant === 'edit') {
    const baseline = buildRebasedBaseline(context, preserved.selection, fresh, preserved.scope);
    return {
      ...preserved,
      snapshot: fresh,
      original: baseline,
      conflictStale: false,
    };
  }
  return preserved;
}

function maybeAutoResume(state: CalendarEventSessionState): CalendarEventSessionState {
  if (
    state.active.kind !== 'idle' ||
    state.pendingOp !== null ||
    !state.preservedDraft ||
    state.replacePrompt !== null ||
    state.context.deepLinkEventID ||
    state.context.externalOverlayOpen
  ) {
    return state;
  }
  const resumed = syncDefaultCalendarOnSettle(
    preservedToActive(state.preservedDraft),
    state.context,
  );
  const focusTarget: FocusTarget =
    (resumed.kind === 'editor' || resumed.kind === 'quickForm') && resumed.error
      ? 'error'
      : 'title';
  return {
    ...state,
    active: resumed,
    preservedDraft: null,
    ...bumpFocus(state, focusTarget),
  };
}

function closeActiveToIdle(
  state: CalendarEventSessionState,
  options: { clearDeepLink?: boolean; keepUnrelatedPreserved?: boolean } = {},
): CalendarSessionTransition {
  const shouldClearDeepLink =
    options.clearDeepLink !== false && Boolean(state.context.deepLinkEventID);
  const closed = maybeAutoResume({
    ...state,
    active: { kind: 'idle' },
    replacePrompt: null,
    ...clearRetryKeys(state),
  });
  const intents: CalendarSessionIntent[] = [];
  if (shouldClearDeepLink) {
    intents.push({ kind: 'clearEventSearchParam' });
  }
  if (closed.active.kind === 'idle') {
    intents.push({ kind: 'restoreCalendarFocus' });
  }
  return { state: closed, intents };
}

function buildNewEditorState(
  context: CalendarSessionReadContext,
  options: {
    createTime?: GridCreateTime;
    createDetails?: CalendarCreateDetails;
    seed?: CreateEventSeed;
    now: Date;
  },
): EditorActiveState {
  const defaultCalendar = getDefaultCalendarID(context.calendars, context.defaultCalendarID);
  const seed = normalizeSeed(options.seed);
  const wallClock = createWallClock(context.timezone || 'UTC').wallClock;

  const createTime: GridCreateTime =
    options.createTime ??
    (seed?.start
      ? {
          start: seed.start,
          ...(seed.end
            ? { end: seed.end }
            : seed.allDay
              ? { end: addCivilDays(seed.start.slice(0, 10), 1) }
              : {}),
        }
      : desktopNewEventRange(
          options.now,
          wallClock,
          context.date,
          context.visibleDays,
          context.today,
        ));

  const base = createCalendarDraftFields(context.date, defaultCalendar, context.timezone);
  const dirtyBaseline: CalendarEventDraftFields = {
    ...base,
    start: createTime.start,
    ...(createTime.end !== undefined ? { end: createTime.end } : {}),
    ...(seed?.allDay ? { allDay: true } : {}),
    ...(seed?.timezone && !seed.allDay ? { timezone: seed.timezone } : {}),
    ...(options.createDetails
      ? {
          calendar_id: options.createDetails.calendar_id || defaultCalendar,
          allDay: options.createDetails.allDay,
        }
      : {}),
  };

  const phoneBackBaseline = createPhoneCreateBaseline(dirtyBaseline, seed);

  const fields: CalendarEventDraftFields = {
    ...dirtyBaseline,
    ...(options.createDetails
      ? {
          summary: options.createDetails.summary,
          ...(options.createDetails.location ? { location: options.createDetails.location } : {}),
        }
      : {}),
    ...(seed?.title ? { summary: seed.title } : {}),
    ...(seed?.description ? { description: seed.description } : {}),
    ...(seed?.linkedEmail ? { linkedEmail: seed.linkedEmail } : {}),
    ...(seed?.url ? { url: seed.url } : {}),
    ...(seed?.location ? { location: seed.location } : {}),
  };

  const shouldExpand = Boolean(
    options.createDetails ||
    seed?.description ||
    seed?.linkedEmail ||
    seed?.url ||
    seed?.location ||
    seed?.locationSuggestion ||
    seed?.inferred,
  );
  const duration = validEventDuration(fields.start, fields.end, fields.allDay);

  return {
    kind: 'editor',
    variant: shouldExpand ? 'create' : 'quick',
    expanded: shouldExpand,
    selection: 'new',
    fields,
    dirtyBaseline,
    phoneBackBaseline,
    scope: 'occurrence',
    createTime,
    createDetails: options.createDetails,
    seedLocationSuggestion: seed?.locationSuggestion,
    seedInferred: seed?.inferred,
    dismissedTitleLocations: mergeDismissedTitleLocationKeys(
      undefined,
      options.createDetails?.dismissedTitleLocations,
    ),
    rememberedTimedClock: undefined,
    lastValidDuration: duration !== undefined ? { allDay: fields.allDay, duration } : undefined,
    inputValidity: { start: true, end: true },
    titleError: '',
    timingError: undefined,
    numericError: undefined,
    recurrenceUntilError: undefined,
    error: '',
    conflictStale: false,
    userPickedCalendar: false,
    appliedDefaultOnSettle: context.preferencesSettled,
  };
}

function buildEditState(
  context: CalendarSessionReadContext,
  event: CalendarEvent,
  snapshot: CalendarEventDocument,
  scope: RecurrenceScope | undefined,
  preferQuickEdit = true,
): QuickFormActiveState | EditorActiveState {
  const defaultCalendar = getDefaultCalendarID(context.calendars, context.defaultCalendarID);
  const resolvedScope: RecurrenceScope = scope ?? (event.recurrence_id ? 'occurrence' : 'series');
  const occurrence = event.occurrence_details;
  const shown = occurrence ? { ...event, ...occurrence } : snapshot;
  const scoped = Boolean(snapshot.recurring && event.recurrence_id);
  const wholeSeries = Boolean(snapshot.recurring && (!scoped || resolvedScope === 'series'));
  const editSource = resolvedScope === 'series' ? snapshot : shown;
  const alarmSource = wholeSeries || resolvedScope === 'following' ? snapshot : shown;

  if (!event.recurring && preferQuickEdit && quickEditFitsSingleDay(event, context.timezone)) {
    const start = viewerWall(event.start, context.timezone);
    const end = event.end ? viewerWall(event.end, context.timezone) : '';
    const day = start.slice(0, 10);
    const allDay = start.length === 10;
    const startMins = allDay ? 9 * 60 : Math.round(wallMinutes(start));
    const endMins = allDay ? 10 * 60 : end.slice(0, 10) > day ? 1440 : Math.round(wallMinutes(end));
    const quickDraft: CreateDraft = {
      day,
      allDay,
      summary: snapshot.summary,
      location: snapshot.location ?? '',
      calendar_id: snapshot.calendar_id,
      start: startMins,
      end: endMins,
    };
    const original = createCalendarDraftFields(
      context.date,
      defaultCalendar,
      context.timezone,
      snapshot,
      snapshot,
      snapshot.linked_email,
      snapshot.attendee_statuses,
    );
    return {
      kind: 'quickForm',
      variant: 'edit',
      selection: event,
      draft: quickDraft,
      before: quickDraft,
      desiredDurationMinutes: endMins > startMins ? endMins - startMins : 60,
      inputValidity: { start: true, end: true },
      timingError: undefined,
      error: '',
      conflictStale: false,
      original,
      snapshot,
      scope: resolvedScope,
      dismissedTitleLocations: [],
      userPickedCalendar: false,
      appliedDefaultOnSettle: context.preferencesSettled,
    };
  }

  const original = createCalendarDraftFields(
    context.date,
    defaultCalendar,
    context.timezone,
    editSource,
    alarmSource,
    snapshot.linked_email,
    snapshot.attendee_statuses,
  );
  const duration = validEventDuration(original.start, original.end, original.allDay);

  return {
    kind: 'editor',
    variant: 'edit',
    expanded: true,
    selection: event,
    fields: original,
    dirtyBaseline: original,
    phoneBackBaseline: original,
    snapshot,
    scope: resolvedScope,
    dismissedTitleLocations: [],
    rememberedTimedClock: undefined,
    lastValidDuration: duration !== undefined ? { allDay: original.allDay, duration } : undefined,
    inputValidity: { start: true, end: true },
    titleError: '',
    timingError: undefined,
    numericError: undefined,
    recurrenceUntilError: undefined,
    error: '',
    conflictStale: false,
    userPickedCalendar: false,
    appliedDefaultOnSettle: context.preferencesSettled,
  };
}

function submitQuickForm(
  state: CalendarEventSessionState,
  active: QuickFormActiveState,
): CalendarSessionTransition {
  if (!active.draft.summary.trim()) {
    return {
      state: {
        ...state,
        active: { ...active, error: 'Enter an event title.' },
        ...bumpFocus(state, 'title'),
      },
      intents: [],
    };
  }
  if (!active.draft.allDay && !active.inputValidity.start) {
    return {
      state: { ...state, ...bumpFocus(state, 'start-time') },
      intents: [],
    };
  }
  if (!active.draft.allDay && !active.inputValidity.end) {
    return {
      state: { ...state, ...bumpFocus(state, 'end-time') },
      intents: [],
    };
  }

  const timingUnchanged =
    active.variant === 'edit' &&
    active.draft.day === active.before.day &&
    active.draft.allDay === active.before.allDay &&
    active.draft.start === active.before.start &&
    active.draft.end === active.before.end;

  if (!timingUnchanged) {
    const timingIssue = validateQuickTiming(active.draft);
    if (timingIssue) {
      return {
        state: {
          ...state,
          active: { ...active, timingError: timingIssue },
          ...bumpFocus(state, timingIssue.field === 'start' ? 'start-time' : 'end-time'),
        },
        intents: [],
      };
    }
  }

  if (active.variant === 'create') {
    const keepPreserved =
      state.preservedDraft && state.preservedDraft.selection !== 'new'
        ? state.preservedDraft
        : null;
    const nextState: CalendarEventSessionState = maybeAutoResume({
      ...state,
      active: { kind: 'idle' },
      preservedDraft: keepPreserved,
      replacePrompt: null,
      ...clearRetryKeys(state),
    });
    const intents: CalendarSessionIntent[] = [
      {
        kind: 'optimisticQuickCreate',
        draft: active.draft,
        timezone: state.context.timezone,
      },
    ];
    if (
      state.context.visibleDays.length > 0 &&
      !state.context.visibleDays.includes(active.draft.day)
    ) {
      intents.push({ kind: 'navigateToDate', date: active.draft.day });
    }
    return {
      state: nextState,
      intents,
    };
  }

  // quickEdit submission
  if (!active.original || !active.snapshot) {
    return { state, intents: [] };
  }
  const nextFields = quickEditToDraftFields(
    active.draft,
    active.before,
    active.original,
    state.context.timezone,
  );
  const recurrenceID = active.selection === 'new' ? undefined : active.selection.recurrence_id;
  const body = buildEditPatchBody(
    nextFields,
    active.original,
    active.snapshot,
    active.scope,
    recurrenceID,
  );
  if (Object.keys(body).length === 0) {
    return closeActiveToIdle(state);
  }

  const opID = state.nextOpID;
  const scoped = Boolean(active.snapshot.recurring && recurrenceID);
  const wholeSeries = Boolean(active.snapshot.recurring && (!scoped || active.scope === 'series'));

  return {
    state: {
      ...state,
      active: { ...active, timingError: undefined, error: '' },
      pendingOp: { opID, kind: 'patchEvent', deepLinkKeyAtSubmit: deepLinkKey(state.context) },
      pendingDraftTarget: active.selection,
      pendingNonDraftTarget: null,
      nextOpID: opID + 1,
    },
    intents: [
      {
        kind: 'patchEvent',
        opID,
        eventID: active.snapshot.id,
        etag: active.snapshot.etag,
        body,
        ...(active.snapshot.recurring
          ? wholeSeries
            ? { scope: 'series' as const }
            : { scope: active.scope, recurrenceID }
          : {}),
      },
    ],
  };
}

function submitEditor(
  state: CalendarEventSessionState,
  active: EditorActiveState,
  newRetryKey: () => string,
): CalendarSessionTransition {
  if (active.variant === 'edit') {
    const eventCalendarID =
      active.snapshot?.calendar_id ??
      (active.selection !== 'new' ? active.selection.calendar_id : '');
    if (isCalendarEventReadOnly(eventCalendarID, state.context.calendars)) {
      return { state, intents: [] };
    }
  }
  const { fields } = active;
  if (!fields.summary.trim()) {
    return {
      state: {
        ...state,
        active: { ...active, titleError: 'Enter an event title.' },
        ...bumpFocus(state, 'title'),
      },
      intents: [],
    };
  }
  if (!fields.allDay && !active.inputValidity.start) {
    return {
      state: {
        ...state,
        active: { ...active, titleError: '' },
        ...bumpFocus(state, 'start-time'),
      },
      intents: [],
    };
  }
  if (!fields.allDay && !active.inputValidity.end) {
    return {
      state: {
        ...state,
        active: { ...active, titleError: '' },
        ...bumpFocus(state, 'end-time'),
      },
      intents: [],
    };
  }

  const recurrenceID = active.selection === 'new' ? undefined : active.selection.recurrence_id;
  const scoped = Boolean(active.snapshot?.recurring && recurrenceID);
  const calendarRequired = !scoped || active.scope !== 'occurrence';
  if (calendarRequired && !fields.calendar_id) {
    return {
      state: {
        ...state,
        active: { ...active, titleError: '', error: 'Choose a calendar.' },
        ...bumpFocus(state, 'calendar'),
      },
      intents: [],
    };
  }

  const timingUntouched =
    active.variant === 'edit' &&
    fields.allDay === active.dirtyBaseline.allDay &&
    fields.start === active.dirtyBaseline.start &&
    fields.end === active.dirtyBaseline.end;

  if (!timingUntouched) {
    const timingIssue = validateEventDraftTiming(fields);
    if (timingIssue) {
      const startDate = fields.start.slice(0, 10);
      const endDate = fields.end.slice(0, 10);
      const sameTimedDay =
        !fields.allDay && Boolean(startDate && (!endDate || endDate === startDate));
      const focusTarget: FocusTarget =
        timingIssue.field === 'start' ? 'start-date' : sameTimedDay ? 'end-time' : 'end-date';
      return {
        state: {
          ...state,
          active: { ...active, titleError: '', timingError: timingIssue },
          ...bumpFocus(state, focusTarget),
        },
        intents: [],
      };
    }
  }

  if (
    fields.recurrence?.until &&
    fields.start &&
    fields.recurrence.until < fields.start.slice(0, 10)
  ) {
    return {
      state: {
        ...state,
        active: {
          ...active,
          titleError: '',
          timingError: undefined,
          recurrenceUntilError: 'Last repeat date must be on or after the start date.',
        },
        ...bumpFocus(state, 'recurrence-until'),
      },
      intents: [],
    };
  }

  const numericIssue = validateEditorNumericBounds(fields);
  if (numericIssue) {
    const focusTarget: FocusTarget = numericIssue.field === 'alarm' ? 'alarm' : numericIssue.field;
    return {
      state: {
        ...state,
        active: {
          ...active,
          titleError: '',
          timingError: undefined,
          recurrenceUntilError: undefined,
          numericError: numericIssue,
        },
        ...bumpFocus(
          state,
          focusTarget,
          numericIssue.field === 'alarm' ? numericIssue.key : undefined,
        ),
      },
      intents: [],
    };
  }

  const cleanedActive: EditorActiveState = {
    ...active,
    titleError: '',
    timingError: undefined,
    recurrenceUntilError: undefined,
    numericError: undefined,
    error: '',
    conflictStale: false,
  };

  if (active.variant === 'edit' && active.snapshot) {
    const body = buildEditPatchBody(
      fields,
      active.dirtyBaseline,
      active.snapshot,
      active.scope,
      recurrenceID,
    );
    if (Object.keys(body).length === 0) {
      return closeActiveToIdle(state);
    }
    const opID = state.nextOpID;
    const wholeSeries = Boolean(
      active.snapshot.recurring && (!scoped || active.scope === 'series'),
    );
    return {
      state: {
        ...state,
        active: cleanedActive,
        pendingOp: { opID, kind: 'patchEvent', deepLinkKeyAtSubmit: deepLinkKey(state.context) },
        pendingDraftTarget: active.selection,
        pendingNonDraftTarget: null,
        nextOpID: opID + 1,
      },
      intents: [
        {
          kind: 'patchEvent',
          opID,
          eventID: active.snapshot.id,
          etag: active.snapshot.etag,
          body,
          ...(active.snapshot.recurring
            ? wholeSeries
              ? { scope: 'series' as const }
              : { scope: active.scope, recurrenceID }
            : {}),
        },
      ],
    };
  }

  const body = buildCreateEventBody(fields);
  const { key, retryKeys, retryPayloads } = resolveRetryKey(state, 'create', body, newRetryKey);
  const opID = state.nextOpID;
  return {
    state: {
      ...state,
      active: cleanedActive,
      pendingOp: { opID, kind: 'createEvent', deepLinkKeyAtSubmit: deepLinkKey(state.context) },
      pendingDraftTarget: 'new',
      pendingNonDraftTarget: null,
      retryKeys,
      retryPayloads,
      nextOpID: opID + 1,
    },
    intents: [
      {
        kind: 'createEvent',
        opID,
        body,
        idempotencyKey: key,
      },
    ],
  };
}

function executeOpenQuickCreate(
  state: CalendarEventSessionState,
  draft: CreateDraft,
  before?: CreateDraft,
): CalendarSessionTransition {
  const baseline = before ?? draft;
  const desired = draft.end > draft.start ? draft.end - draft.start : 60;
  const quickForm: QuickFormActiveState = {
    kind: 'quickForm',
    variant: 'create',
    selection: 'new',
    draft,
    before: baseline,
    desiredDurationMinutes: desired,
    inputValidity: { start: true, end: true },
    timingError: undefined,
    error: '',
    conflictStale: false,
    scope: 'occurrence',
    dismissedTitleLocations: [...(draft.dismissedTitleLocations ?? [])],
    userPickedCalendar: false,
    appliedDefaultOnSettle: state.context.preferencesSettled,
  };
  const intents: CalendarSessionIntent[] = [];
  if (state.context.deepLinkEventID) {
    intents.push({ kind: 'clearEventSearchParam' });
  }
  return {
    state: {
      ...state,
      active: quickForm,
      replacePrompt: null,
      handledDeepLinkKey: deepLinkKey(state.context),
      ...clearRetryKeys(state),
      ...bumpFocus(state, 'title'),
    },
    intents,
  };
}

function executeOpenNew(
  state: CalendarEventSessionState,
  options: {
    createTime?: GridCreateTime;
    createDetails?: CalendarCreateDetails;
    seed?: CreateEventSeed;
    now: Date;
  },
): CalendarSessionTransition {
  const editor = buildNewEditorState(state.context, options);
  const intents: CalendarSessionIntent[] = [];
  if (state.context.deepLinkEventID) {
    intents.push({ kind: 'clearEventSearchParam' });
  }
  return {
    state: {
      ...state,
      active: editor,
      replacePrompt: null,
      handledDeepLinkKey: deepLinkKey(state.context),
      ...clearRetryKeys(state),
      ...bumpFocus(state, 'title'),
    },
    intents,
  };
}

function executeOpenEdit(
  state: CalendarEventSessionState,
  options: {
    event: CalendarEvent;
    snapshot: CalendarEventDocument;
    scope?: RecurrenceScope;
    preferQuickEdit?: boolean;
  },
): CalendarSessionTransition {
  const nextActive = buildEditState(
    state.context,
    options.event,
    options.snapshot,
    options.scope,
    options.preferQuickEdit,
  );
  return {
    state: {
      ...state,
      active: nextActive,
      replacePrompt: null,
      ...clearRetryKeys(state),
      ...bumpFocus(state, 'title'),
    },
    intents: [],
  };
}

function buildDetailsState(
  selection: CalendarEvent,
  snapshot: CalendarEventDocument | undefined,
  detailsStatus: DetailsReadStatus,
  options: { startAction?: EventStartAction; startActionConsumed?: boolean } = {},
): DetailsActiveState {
  return {
    kind: 'details',
    selection,
    snapshot,
    detailsStatus,
    startAction: options.startAction,
    startActionConsumed: options.startActionConsumed ?? false,
    deleteQueued: false,
    error: '',
    conflictStale: false,
    editingRSVP: false,
    inlineScope: 'occurrence',
    proposingCounter: false,
    counterDirty: false,
    counterStatus: '',
  };
}

function resolveReturningDetailsStatus(
  context: CalendarSessionReadContext,
  snapshot: CalendarEventDocument | undefined,
): DetailsReadStatus {
  if (context.detailsStatus !== undefined) {
    return context.detailsStatus;
  }
  return snapshot ? 'ready' : 'idle';
}

function executeImmediateDelete(
  state: CalendarEventSessionState,
  item: ScheduledEventDelete,
  deleteTarget: { eventID: string; scope?: RecurrenceScope; recurrenceID?: string },
): CalendarSessionTransition {
  const nextPreserved = clearPreservedDraftForDelete(state.preservedDraft, deleteTarget);
  const baseClosed = closeActiveToIdle({
    ...state,
    preservedDraft: nextPreserved,
    pendingDraftTarget: null,
    pendingNonDraftTarget: null,
  });
  return {
    state: baseClosed.state,
    intents: [{ kind: 'scheduleDelete', item }, ...baseClosed.intents],
  };
}

function executeDeleteConfirm(
  state: CalendarEventSessionState,
  active: DeleteActiveState,
  followingTasksAction?: 'keep' | 'delete',
): CalendarSessionTransition {
  if (
    isCalendarEventReadOnly(active.snapshot.calendar_id, state.context.calendars) ||
    isStaleOccurrenceSelection(active.selection, active.snapshot)
  ) {
    return { state, intents: [] };
  }
  const recurrenceID = active.selection.recurrence_id;
  const scoped = Boolean(active.snapshot.recurring && recurrenceID);
  const wholeSeries = Boolean(active.snapshot.recurring && (!scoped || active.scope === 'series'));
  const followingTaskCount = active.snapshot.following_task_count ?? 0;
  const askFollowingTasks = followingTaskCount > 0 && (!active.snapshot.recurring || wholeSeries);
  if (askFollowingTasks && !followingTasksAction) {
    return { state, intents: [] };
  }

  const deleteScope: RecurrenceScope | undefined = !active.snapshot.recurring
    ? undefined
    : wholeSeries
      ? 'series'
      : active.scope;
  const item: ScheduledEventDelete = {
    id: active.snapshot.id,
    etag: active.snapshot.etag,
    title: active.snapshot.summary,
    ...(deleteScope === 'series'
      ? { scope: 'series' as const }
      : deleteScope
        ? { scope: deleteScope, recurrenceID }
        : {}),
    ...(followingTasksAction &&
    followingTaskCount > 0 &&
    (!active.snapshot.recurring || wholeSeries)
      ? { followingTasksAction }
      : {}),
  };
  return executeImmediateDelete(state, item, {
    eventID: active.snapshot.id,
    scope: deleteScope,
    recurrenceID: deleteScope && deleteScope !== 'series' ? recurrenceID : undefined,
  });
}

function openDetailsAction(
  state: CalendarEventSessionState,
  details: DetailsActiveState,
  action: EventStartAction,
  options: { fromStartAction?: boolean } = {},
): CalendarSessionTransition {
  const snapshot = details.snapshot;
  if (!snapshot) return { state, intents: [] };
  const stale = isStaleOccurrenceSelection(details.selection, snapshot);
  const rules = getSessionEventRules(snapshot.calendar_id, state.context.calendars);
  const blockedByStale = stale && (action !== 'duplicate' || Boolean(options.fromStartAction));
  if (blockedByStale || !canStartEventAction(action, rules)) {
    const consumed: DetailsActiveState = {
      ...details,
      startActionConsumed: details.startActionConsumed || Boolean(options.fromStartAction),
      deleteQueued: false,
    };
    return { state: { ...state, active: consumed }, intents: [] };
  }

  if (action === 'delete') {
    if (canDeleteEventImmediately(snapshot, state.context.ownEmails)) {
      return executeImmediateDelete(
        state,
        { id: snapshot.id, etag: snapshot.etag, title: snapshot.summary },
        { eventID: snapshot.id },
      );
    }
    const delState: DeleteActiveState = {
      kind: 'delete',
      selection: details.selection,
      snapshot,
      scope: details.selection.recurrence_id ? 'occurrence' : 'series',
      startAction:
        options.fromStartAction && details.startAction === 'delete' ? 'delete' : undefined,
      error: '',
      conflictStale: false,
    };
    return {
      state: {
        ...state,
        active: delState,
        replacePrompt: null,
        ...bumpFocus(state, 'cancel-button'),
      },
      intents: [],
    };
  }

  if (action === 'duplicate') {
    const defaultCalendar = getDefaultCalendarID(
      state.context.calendars,
      state.context.defaultCalendarID,
    );
    const dupState: DuplicateActiveState = {
      kind: 'duplicate',
      selection: details.selection,
      snapshot,
      calendarID: rules.readOnly ? defaultCalendar : snapshot.calendar_id,
      readOnly: rules.readOnly,
      userPickedCalendar: false,
      appliedDefaultOnSettle: state.context.preferencesSettled,
      startAction:
        options.fromStartAction && details.startAction === 'duplicate' ? 'duplicate' : undefined,
      error: '',
      conflictStale: false,
    };
    return {
      state: {
        ...state,
        active: dupState,
        replacePrompt: null,
        ...clearRetryKeys(state, 'duplicate'),
        ...bumpFocus(state, 'calendar'),
      },
      intents: [],
    };
  }

  // action === 'edit'
  if (
    state.preservedDraft &&
    isSameCalendarDraftTarget(state.preservedDraft.selection, details.selection)
  ) {
    const resumed = syncDefaultCalendarOnSettle(
      preservedToActive(state.preservedDraft),
      state.context,
    );
    const intents: CalendarSessionIntent[] = [];
    if (state.context.deepLinkEventID) {
      intents.push({ kind: 'clearEventSearchParam' });
    }
    return {
      state: {
        ...state,
        active: resumed,
        preservedDraft: null,
        replacePrompt: null,
        handledDeepLinkKey: deepLinkKey(state.context),
        ...bumpFocus(state, 'title'),
      },
      intents,
    };
  }

  if (state.preservedDraft !== null) {
    const consumedDetails: DetailsActiveState = {
      ...details,
      startActionConsumed: true,
      deleteQueued: false,
    };
    const prompt: ReplaceDraftPrompt = {
      kind: 'edit',
      event: details.selection,
      snapshot,
      enterEditScope: Boolean(details.selection.recurrence_id),
    };
    return {
      state: {
        ...state,
        active: consumedDetails,
        replacePrompt: prompt,
      },
      intents: [],
    };
  }

  if (details.selection.recurrence_id) {
    const editScopeState: EditScopeActiveState = {
      kind: 'editScope',
      selection: details.selection,
      snapshot,
      scope: 'occurrence',
      seriesLocked: false,
      error: '',
      conflictStale: false,
    };
    return {
      state: {
        ...state,
        active: editScopeState,
        replacePrompt: null,
        ...bumpFocus(state, 'heading'),
      },
      intents: [],
    };
  }

  return executeOpenEdit(state, {
    event: details.selection,
    snapshot,
  });
}

function maybeRunDetailsPendingAction(state: CalendarEventSessionState): CalendarSessionTransition {
  if (state.active.kind !== 'details' || state.pendingOp !== null || state.replacePrompt !== null) {
    return { state, intents: [] };
  }
  const details = state.active;
  const action: EventStartAction | undefined = details.deleteQueued
    ? 'delete'
    : !details.startActionConsumed
      ? details.startAction
      : undefined;
  if (!action || !details.snapshot || details.detailsStatus === 'error') {
    return { state, intents: [] };
  }
  if (action === 'delete' && details.detailsStatus !== 'ready') {
    return { state, intents: [] };
  }
  if (isStaleOccurrenceSelection(details.selection, details.snapshot)) {
    return {
      state: {
        ...state,
        active: { ...details, startActionConsumed: true, deleteQueued: false },
      },
      intents: [],
    };
  }
  const marked: DetailsActiveState = {
    ...details,
    startActionConsumed: true,
    deleteQueued: false,
  };
  return openDetailsAction({ ...state, active: marked }, marked, action, {
    fromStartAction: !details.deleteQueued,
  });
}

function syncNonEditorActiveContext(
  active: CalendarSessionActiveState,
  context: CalendarSessionReadContext,
  patch: Partial<CalendarSessionReadContext> | undefined,
): CalendarSessionActiveState {
  // Only apply a snapshot explicitly carried by the incoming context patch so
  // unrelated syncContext updates (e.g. `today`) never roll back a newer snapshot.
  const fresh = patch?.snapshot ?? undefined;
  if (active.kind === 'details') {
    const matched = fresh && fresh.id === active.selection.id ? fresh : undefined;
    const nextSnapshot = matched ?? active.snapshot;
    const nextStatus: DetailsReadStatus =
      patch?.detailsStatus !== undefined
        ? patch.detailsStatus
        : matched && active.detailsStatus === 'loading'
          ? 'ready'
          : active.detailsStatus;
    const etagChanged = Boolean(
      matched && active.snapshot && matched.etag !== active.snapshot.etag,
    );
    const nextDeleteQueued = nextStatus === 'error' ? false : active.deleteQueued;
    if (
      nextSnapshot === active.snapshot &&
      nextStatus === active.detailsStatus &&
      !etagChanged &&
      nextDeleteQueued === active.deleteQueued
    ) {
      return active;
    }
    return {
      ...active,
      snapshot: nextSnapshot,
      detailsStatus: nextStatus,
      deleteQueued: nextDeleteQueued,
      ...(etagChanged ? { conflictStale: false } : {}),
    };
  }
  if (active.kind === 'editScope') {
    const matched = fresh && fresh.id === active.selection.id ? fresh : undefined;
    if (!matched) return active;
    const nextSeriesLocked = isSeriesLockedForGridTimeChange(matched, active.timeChange);
    const nextScope: RecurrenceScope =
      nextSeriesLocked && active.scope === 'series' && active.selection.recurrence_id
        ? 'occurrence'
        : active.scope;
    const etagChanged = Boolean(active.snapshot && matched.etag !== active.snapshot.etag);
    return {
      ...active,
      snapshot: matched,
      seriesLocked: nextSeriesLocked,
      scope: nextScope,
      ...(etagChanged ? { conflictStale: false } : {}),
    };
  }
  if (active.kind === 'duplicate') {
    const matched =
      fresh && fresh.id === active.snapshot.id && fresh.etag !== active.snapshot.etag
        ? fresh
        : undefined;
    const writable = getWritableCalendars(context.calendars);
    const defaultCalendar = getDefaultCalendarID(context.calendars, context.defaultCalendarID);
    const shouldApplySettledDefault =
      active.readOnly &&
      context.preferencesSettled &&
      !active.appliedDefaultOnSettle &&
      !active.userPickedCalendar;
    const nextApplied = active.appliedDefaultOnSettle || shouldApplySettledDefault;
    const calendarInvalid =
      active.readOnly && !writable.some((cal) => cal.id === active.calendarID);
    const nextCalendarID =
      (shouldApplySettledDefault || calendarInvalid) &&
      defaultCalendar &&
      active.calendarID !== defaultCalendar
        ? defaultCalendar
        : active.calendarID;
    if (
      !matched &&
      nextCalendarID === active.calendarID &&
      nextApplied === active.appliedDefaultOnSettle
    ) {
      return active;
    }
    return {
      ...active,
      appliedDefaultOnSettle: nextApplied,
      calendarID: nextCalendarID,
      ...(matched ? { snapshot: matched, conflictStale: false } : {}),
    };
  }
  if (active.kind === 'delete') {
    const matched =
      fresh && fresh.id === active.snapshot.id && fresh.etag !== active.snapshot.etag
        ? fresh
        : undefined;
    if (!matched) return active;
    return { ...active, snapshot: matched, conflictStale: false };
  }
  return active;
}

/**
 * Pure synchronous Web Calendar Event Session reducer.
 * Zero React, DOM, network, or async dependencies.
 */
export function reduceCalendarEventSession(
  state: CalendarEventSessionState,
  command: CalendarSessionCommand,
  deps: CalendarSessionRuntimeDeps = {},
): CalendarSessionTransition {
  const now = deps.now ?? (() => new Date());
  const newRetryKey = deps.newRetryKey ?? defaultRetryKey;

  if (command.type === 'clearForUser') {
    return {
      state: {
        ...state,
        active: { kind: 'idle' },
        preservedDraft: null,
        replacePrompt: null,
        pendingOp: null,
        pendingDraftTarget: null,
        pendingNonDraftTarget: null,
        retryKeys: {},
        retryPayloads: {},
        handledDeepLinkKey: deepLinkKey(state.context),
      },
      intents: [],
    };
  }

  if (command.type === 'settleMutation') {
    const { settlement } = command;
    if (!state.pendingOp || state.pendingOp.opID !== settlement.opID) {
      // Stale or mismatched opID settlement is strictly dropped.
      return { state, intents: [] };
    }

    const opKind = state.pendingOp.kind;
    const linkAtSubmit = state.pendingOp.deepLinkKeyAtSubmit;
    const draftTargetAtSubmit = state.pendingDraftTarget;
    const nonDraftTargetAtSubmit = state.pendingNonDraftTarget;

    const draftOwnsActive =
      draftTargetAtSubmit !== null &&
      (state.active.kind === 'editor' || state.active.kind === 'quickForm') &&
      isSameCalendarDraftTarget(state.active.selection, draftTargetAtSubmit);
    const nonDraftOwnsActive =
      draftTargetAtSubmit === null &&
      (state.active.kind === 'details' ||
        state.active.kind === 'editScope' ||
        state.active.kind === 'duplicate' ||
        state.active.kind === 'delete');
    const opOwnsActive = draftOwnsActive || nonDraftOwnsActive;

    if (settlement.ok) {
      const nextRetry =
        opKind === 'createEvent'
          ? clearRetryKeys(state, 'create')
          : opKind === 'duplicateEvent'
            ? clearRetryKeys(state, 'duplicate')
            : { retryKeys: state.retryKeys, retryPayloads: state.retryPayloads };

      const activeSelection =
        opOwnsActive &&
        (state.active.kind === 'editor' ||
          state.active.kind === 'quickForm' ||
          state.active.kind === 'details' ||
          state.active.kind === 'duplicate' ||
          state.active.kind === 'editScope' ||
          state.active.kind === 'delete')
          ? state.active.selection
          : null;
      const savedStartDay =
        settlement.event?.wall_start?.slice(0, 10) ??
        settlement.event?.start?.slice(0, 10) ??
        (opOwnsActive && state.active.kind === 'editor'
          ? state.active.fields.start.slice(0, 10)
          : undefined);

      // Clear preservedDraft ONLY if this mutation was saving that exact draft target
      // (e.g. user left Calendar while save was in flight). Non-draft actions like Move
      // to Calendar, Duplicate, or recurring drag NEVER wipe an unrelated preservedDraft.
      const keepPreserved =
        state.preservedDraft &&
        !(
          draftTargetAtSubmit !== null &&
          isSameCalendarDraftTarget(state.preservedDraft.selection, draftTargetAtSubmit)
        )
          ? state.preservedDraft
          : null;

      const nextActiveAfterSuccess =
        opOwnsActive || state.active.kind === 'idle' ? ({ kind: 'idle' } as const) : state.active;

      const settled: CalendarEventSessionState = maybeAutoResume({
        ...state,
        active: nextActiveAfterSuccess,
        preservedDraft: keepPreserved,
        replacePrompt: opOwnsActive ? null : state.replacePrompt,
        pendingOp: null,
        pendingDraftTarget: null,
        pendingNonDraftTarget: null,
        ...nextRetry,
      });

      const intents: CalendarSessionIntent[] = [];
      const currentLinkKey = deepLinkKey(state.context);
      const savedEventID =
        activeSelection && activeSelection !== 'new'
          ? activeSelection.id
          : nonDraftTargetAtSubmit?.eventID;
      const linkMatchesSavedEvent = Boolean(
        state.context.deepLinkEventID &&
        savedEventID &&
        savedEventID === state.context.deepLinkEventID,
      );
      const linkExistedAtSubmit = Boolean(
        currentLinkKey && linkAtSubmit !== null && currentLinkKey === linkAtSubmit,
      );
      if (linkMatchesSavedEvent || linkExistedAtSubmit) {
        intents.push({ kind: 'clearEventSearchParam' });
      }
      if (
        opKind === 'createEvent' &&
        savedStartDay &&
        state.context.visibleDays.length > 0 &&
        !state.context.visibleDays.includes(savedStartDay)
      ) {
        intents.push({ kind: 'navigateToDate', date: savedStartDay });
      }
      if (settled.active.kind === 'idle') {
        intents.push({ kind: 'restoreCalendarFocus' });
      }
      return { state: settled, intents };
    }

    // Mutation failed: retain active (or matching preserved) state & retry keys intact.
    const isConflict = settlement.status === 412;
    const intents: CalendarSessionIntent[] = [];
    let nextActive = state.active;
    let nextPreserved = state.preservedDraft;
    let focusError = true;

    const pushRefetchIfConflict = (
      snapshot: CalendarEventDocument | undefined,
      selection: CalendarEvent | 'new',
    ) => {
      if (!isConflict || !snapshot) return;
      const recurrenceID = selection === 'new' ? undefined : selection.recurrence_id;
      intents.push({
        kind: 'refetchEvent',
        eventID: snapshot.id,
        ...(recurrenceID ? { recurrenceID } : {}),
      });
    };

    if (
      opOwnsActive &&
      (state.active.kind === 'editor' ||
        state.active.kind === 'quickForm' ||
        state.active.kind === 'details' ||
        state.active.kind === 'editScope' ||
        state.active.kind === 'duplicate' ||
        state.active.kind === 'delete')
    ) {
      nextActive = {
        ...state.active,
        error: settlement.message,
        conflictStale: isConflict,
      };
      pushRefetchIfConflict(state.active.snapshot, state.active.selection);
    } else if (
      state.preservedDraft &&
      draftTargetAtSubmit !== null &&
      isSameCalendarDraftTarget(state.preservedDraft.selection, draftTargetAtSubmit)
    ) {
      // Draft save failed after unmount or deep-link preemption: preserve error/conflict state on preservedDraft.
      nextPreserved = {
        ...state.preservedDraft,
        error: settlement.message,
        conflictStale: isConflict,
      };
      pushRefetchIfConflict(state.preservedDraft.snapshot, state.preservedDraft.selection);
    } else if (draftTargetAtSubmit === null) {
      // Non-draft mutation (Move, Duplicate, GridTimeChange) failed after unmount or overlay closed its view.
      // Never pollute an unrelated active or preserved draft with its error; surface via toast and refetch B on 412.
      focusError = false;
      intents.push({ kind: 'showToast', message: settlement.message, tone: 'error' });
      if (isConflict && nonDraftTargetAtSubmit) {
        intents.push({
          kind: 'refetchEvent',
          eventID: nonDraftTargetAtSubmit.eventID,
          ...(nonDraftTargetAtSubmit.recurrenceID
            ? { recurrenceID: nonDraftTargetAtSubmit.recurrenceID }
            : {}),
        });
      }
    }

    const baseFailed: CalendarEventSessionState = {
      ...state,
      active: nextActive,
      preservedDraft: nextPreserved,
      pendingOp: null,
      pendingDraftTarget: null,
      pendingNonDraftTarget: null,
      ...(focusError ? bumpFocus(state, 'error') : {}),
    };
    const finalFailed =
      draftTargetAtSubmit === null && baseFailed.active.kind === 'idle'
        ? maybeAutoResume(baseFailed)
        : baseFailed;

    return {
      state: finalFailed,
      intents,
    };
  }

  if (command.type === 'syncContext' || command.type === 'mountView') {
    const prevContext = state.context;
    const nextContext: CalendarSessionReadContext = command.context
      ? { ...prevContext, ...command.context }
      : prevContext;
    const nextLinkKey = deepLinkKey(nextContext);
    const prevOverlay = Boolean(prevContext.externalOverlayOpen);
    const nextOverlay = Boolean(nextContext.externalOverlayOpen);

    let nextState: CalendarEventSessionState = {
      ...state,
      context: nextContext,
      active: syncNonEditorActiveContext(
        rebaseActiveIfConflict(syncDefaultCalendarOnSettle(state.active, nextContext), nextContext),
        nextContext,
        command.context,
      ),
      preservedDraft: rebasePreservedIfConflict(state.preservedDraft, nextContext),
    };

    const newDeepLinkArrived = Boolean(nextLinkKey && nextLinkKey !== state.handledDeepLinkKey);
    const overlayJustOpened = nextOverlay && !prevOverlay;

    if (newDeepLinkArrived || overlayJustOpened) {
      const stashed = activeToPreserved(state.userID, nextState.active);
      nextState = {
        ...nextState,
        active: { kind: 'idle' },
        preservedDraft: stashed ?? nextState.preservedDraft,
        replacePrompt: null,
        handledDeepLinkKey: nextLinkKey,
      };
    } else if (!nextLinkKey) {
      nextState = {
        ...nextState,
        handledDeepLinkKey: null,
      };
    }

    nextState = maybeAutoResume(nextState);
    if (nextState.active.kind === 'details') {
      return maybeRunDetailsPendingAction(nextState);
    }
    return { state: nextState, intents: [] };
  }

  if (command.type === 'unmountView') {
    const stashed = activeToPreserved(state.userID, state.active);
    return {
      state: {
        ...state,
        active: { kind: 'idle' },
        preservedDraft: stashed ?? state.preservedDraft,
        replacePrompt: null,
      },
      intents: [],
    };
  }

  // While an awaited mutation is in flight, block interactive commands.
  if (state.pendingOp !== null) {
    return { state, intents: [] };
  }

  switch (command.type) {
    case 'openEvent': {
      const stashed = activeToPreserved(state.userID, state.active);
      // Do not trust leftover snapshot or detailsStatus from an earlier visit or different event.
      const matchedSnapshot = command.snapshot;
      const detailsStatus: DetailsReadStatus =
        command.detailsStatus ?? (matchedSnapshot ? 'ready' : 'loading');
      const details = buildDetailsState(command.event, matchedSnapshot, detailsStatus, {
        startAction: command.startAction,
      });
      const opened: CalendarEventSessionState = {
        ...state,
        context: { ...state.context, detailsStatus },
        active: details,
        preservedDraft: stashed ?? state.preservedDraft,
        replacePrompt: null,
        ...clearRetryKeys(state),
        ...bumpFocus(state, 'heading'),
      };
      return maybeRunDetailsPendingAction(opened);
    }

    case 'startDetailsAction': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      if (command.action === 'delete') {
        const calendarID = state.active.snapshot?.calendar_id ?? state.active.selection.calendar_id;
        const rules = getSessionEventRules(calendarID, state.context.calendars);
        if (
          rules.readOnly ||
          state.active.detailsStatus === 'error' ||
          isStaleOccurrenceSelection(state.active.selection, state.active.snapshot)
        ) {
          return { state, intents: [] };
        }
        if (!state.active.snapshot || state.active.detailsStatus !== 'ready') {
          return {
            state: {
              ...state,
              active: { ...state.active, deleteQueued: true },
            },
            intents: [],
          };
        }
      }
      return openDetailsAction(state, state.active, command.action);
    }

    case 'pressDeleteKey': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      const calendarID = state.active.snapshot?.calendar_id ?? state.active.selection.calendar_id;
      const rules = getSessionEventRules(calendarID, state.context.calendars);
      if (
        rules.readOnly ||
        state.active.detailsStatus === 'error' ||
        isStaleOccurrenceSelection(state.active.selection, state.active.snapshot)
      ) {
        return { state, intents: [] };
      }
      if (!state.active.snapshot || state.active.detailsStatus !== 'ready') {
        return {
          state: {
            ...state,
            active: { ...state.active, deleteQueued: true },
          },
          intents: [],
        };
      }
      return openDetailsAction(state, state.active, 'delete');
    }

    case 'moveToCalendar': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      const snapshot = state.active.snapshot;
      if (!snapshot || isStaleOccurrenceSelection(state.active.selection, snapshot)) {
        return { state, intents: [] };
      }
      const rules = getSessionEventRules(snapshot.calendar_id, state.context.calendars);
      const validTarget =
        !rules.readOnly &&
        command.calendarID !== snapshot.calendar_id &&
        rules.writable.some((cal) => cal.id === command.calendarID);
      if (!validTarget) return { state, intents: [] };

      const opID = state.nextOpID;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            error: '',
            conflictStale: false,
            deleteQueued: false,
            startActionConsumed: true,
          },
          pendingOp: { opID, kind: 'patchEvent', deepLinkKeyAtSubmit: deepLinkKey(state.context) },
          pendingDraftTarget: null,
          pendingNonDraftTarget: {
            eventID: snapshot.id,
            ...(state.active.selection.recurrence_id
              ? { recurrenceID: state.active.selection.recurrence_id }
              : {}),
          },
          nextOpID: opID + 1,
        },
        intents: [
          {
            kind: 'patchEvent',
            opID,
            eventID: snapshot.id,
            etag: snapshot.etag,
            body: { calendar_id: command.calendarID },
            ...(snapshot.recurring ? { scope: 'series' as const } : {}),
          },
        ],
      };
    }

    case 'openGridTimeChange': {
      if (state.active.kind !== 'idle' || state.context.externalOverlayOpen) {
        return { state, intents: [] };
      }
      if (!command.event.recurring) {
        return { state, intents: [] };
      }
      const matchedSnapshot = command.snapshot;
      const seriesLocked = isSeriesLockedForGridTimeChange(matchedSnapshot, command.timeChange);
      const initialScope: RecurrenceScope = command.event.recurrence_id ? 'occurrence' : 'series';
      const editScopeState: EditScopeActiveState = {
        kind: 'editScope',
        selection: command.event,
        snapshot: matchedSnapshot,
        scope: initialScope,
        seriesLocked,
        timeChange: command.timeChange,
        error: '',
        conflictStale: false,
      };
      return {
        state: {
          ...state,
          active: editScopeState,
          replacePrompt: null,
          ...clearRetryKeys(state),
          ...bumpFocus(state, 'heading'),
        },
        intents: [],
      };
    }

    case 'setEditScope': {
      if (state.active.kind !== 'editScope') return { state, intents: [] };
      if (command.scope === 'series' && state.active.seriesLocked) {
        return { state, intents: [] };
      }
      return {
        state: {
          ...state,
          active: { ...state.active, scope: command.scope },
        },
        intents: [],
      };
    }

    case 'setDuplicateCalendar': {
      if (state.active.kind !== 'duplicate') return { state, intents: [] };
      const nextError =
        state.active.error === 'Choose a calendar.' && command.calendarID ? '' : state.active.error;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            calendarID: command.calendarID,
            userPickedCalendar: true,
            error: nextError,
          },
        },
        intents: [],
      };
    }

    case 'setDeleteScope': {
      if (state.active.kind !== 'delete') return { state, intents: [] };
      return {
        state: {
          ...state,
          active: { ...state.active, scope: command.scope },
        },
        intents: [],
      };
    }

    case 'confirmDelete': {
      if (state.active.kind !== 'delete' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      return executeDeleteConfirm(state, state.active, command.followingTasksAction);
    }

    case 'phoneBack': {
      if (state.replacePrompt !== null) {
        return {
          state: { ...state, replacePrompt: null },
          intents: [],
        };
      }
      const decision = resolvePhoneBackAction(state);
      switch (decision.kind) {
        case 'stay':
          return { state, intents: [] };

        case 'close-clean':
          if (state.active.kind === 'idle') return { state, intents: [] };
          return closeActiveToIdle(state);

        case 'return-to-details': {
          const active = state.active;
          if (
            active.kind === 'delete' ||
            active.kind === 'editScope' ||
            (active.kind === 'quickForm' && active.variant === 'edit')
          ) {
            if (active.selection === 'new') return closeActiveToIdle(state);
            return {
              state: {
                ...state,
                active: buildDetailsState(
                  active.selection,
                  active.snapshot,
                  resolveReturningDetailsStatus(state.context, active.snapshot),
                  { startActionConsumed: true },
                ),
                ...(active.kind === 'quickForm' ? clearRetryKeys(state) : {}),
                ...bumpFocus(state, decision.focusTarget),
              },
              intents: [],
            };
          }
          return closeActiveToIdle(state);
        }

        case 'validation-error': {
          if (state.active.kind !== 'editor') return { state, intents: [] };
          const active = state.active;
          const nextActive: EditorActiveState = {
            ...active,
            titleError:
              decision.field === 'summary' ? (decision.message ?? 'Enter an event title.') : '',
            timingError: decision.timingError,
            recurrenceUntilError:
              decision.field === 'recurrence-until'
                ? (decision.message ?? 'Last repeat date must be on or after the start date.')
                : undefined,
            numericError: decision.numericError,
            error:
              decision.field === 'calendar'
                ? (decision.message ?? 'Choose a calendar.')
                : active.error === 'Choose a calendar.'
                  ? ''
                  : active.error,
          };
          return {
            state: {
              ...state,
              active: nextActive,
              ...bumpFocus(state, decision.focusTarget, decision.focusKey),
            },
            intents: [],
          };
        }

        case 'auto-save': {
          if (state.active.kind !== 'editor') return { state, intents: [] };
          return submitEditor(state, state.active, newRetryKey);
        }

        case 'return-from-invite':
        case 'confirm-invite':
          return { state, intents: [] };
      }
    }

    case 'openQuickCreate': {
      // Ignore grid clicks while an editor or quickEdit is active (matches live agenda.tsx).
      if (
        state.active.kind === 'editor' ||
        (state.active.kind === 'quickForm' && state.active.variant === 'edit')
      ) {
        return { state, intents: [] };
      }
      // Protect an existing dirty quickCreate or preserved draft behind replacePrompt.
      if (
        (state.active.kind === 'quickForm' &&
          state.active.variant === 'create' &&
          isActiveDraftDirty(state.active)) ||
        state.preservedDraft !== null
      ) {
        const prompt: ReplaceDraftPrompt = {
          kind: 'quickCreate',
          draft: command.draft,
          before: command.before,
        };
        return {
          state: { ...state, replacePrompt: prompt },
          intents: [],
        };
      }
      return executeOpenQuickCreate(state, command.draft, command.before);
    }

    case 'openNew': {
      const normalizedSeed = normalizeSeed(command.seed);
      const seeded = hasNonEmptySeed(normalizedSeed);
      if (seeded && hasDirtyDraft(state)) {
        const prompt: ReplaceDraftPrompt = {
          kind: 'new',
          createTime: command.createTime,
          createDetails: command.createDetails,
          seed: normalizedSeed,
          nowMs: (command.now ?? now()).getTime(),
        };
        return {
          state: { ...state, replacePrompt: prompt },
          intents: [],
        };
      }
      if (!seeded && state.active.kind !== 'idle') {
        return { state, intents: [] };
      }
      if (!seeded && state.preservedDraft !== null) {
        const prompt: ReplaceDraftPrompt = {
          kind: 'new',
          createTime: command.createTime,
          createDetails: command.createDetails,
          nowMs: (command.now ?? now()).getTime(),
        };
        return {
          state: { ...state, replacePrompt: prompt },
          intents: [],
        };
      }
      return executeOpenNew(state, {
        createTime: command.createTime,
        createDetails: command.createDetails,
        seed: normalizedSeed,
        now: command.now ?? now(),
      });
    }

    case 'openEdit': {
      // Same-target already active -> keep current edits and focus title.
      if (
        (state.active.kind === 'editor' || state.active.kind === 'quickForm') &&
        isSameCalendarDraftTarget(state.active.selection, command.event)
      ) {
        return {
          state: { ...state, replacePrompt: null, ...bumpFocus(state, 'title') },
          intents: [],
        };
      }

      // Same-target Edit resume: restore saved mode, scope, snapshot, and baselines directly.
      if (
        state.preservedDraft &&
        isSameCalendarDraftTarget(state.preservedDraft.selection, command.event)
      ) {
        const resumed = syncDefaultCalendarOnSettle(
          preservedToActive(state.preservedDraft),
          state.context,
        );
        const intents: CalendarSessionIntent[] = [];
        if (state.context.deepLinkEventID) {
          intents.push({ kind: 'clearEventSearchParam' });
        }
        return {
          state: {
            ...state,
            active: resumed,
            preservedDraft: null,
            replacePrompt: null,
            handledDeepLinkKey: deepLinkKey(state.context),
            ...bumpFocus(state, 'title'),
          },
          intents,
        };
      }

      // Different-target dirty draft exists (active or preserved) -> orthogonal replacePrompt.
      if (hasDirtyDraft(state)) {
        const prompt: ReplaceDraftPrompt = {
          kind: 'edit',
          event: command.event,
          snapshot: command.snapshot,
          scope: command.scope,
          preferQuickEdit: command.preferQuickEdit,
        };
        return {
          state: { ...state, replacePrompt: prompt },
          intents: [],
        };
      }

      return executeOpenEdit(state, {
        event: command.event,
        snapshot: command.snapshot,
        scope: command.scope,
        preferQuickEdit: command.preferQuickEdit,
      });
    }

    case 'confirmReplaceDraft': {
      const prompt = state.replacePrompt;
      if (!prompt) return { state, intents: [] };
      const cleared: CalendarEventSessionState = {
        ...state,
        preservedDraft: null,
        replacePrompt: null,
        ...clearRetryKeys(state),
      };
      if (prompt.kind === 'quickCreate') {
        return executeOpenQuickCreate(cleared, prompt.draft, prompt.before);
      }
      if (prompt.kind === 'new') {
        return executeOpenNew(cleared, {
          createTime: prompt.createTime,
          createDetails: prompt.createDetails,
          seed: prompt.seed,
          now: prompt.nowMs !== undefined ? new Date(prompt.nowMs) : now(),
        });
      }
      if (prompt.enterEditScope) {
        const editScopeState: EditScopeActiveState = {
          kind: 'editScope',
          selection: prompt.event,
          snapshot: prompt.snapshot,
          scope: prompt.scope ?? 'occurrence',
          seriesLocked: false,
          error: '',
          conflictStale: false,
        };
        return {
          state: {
            ...cleared,
            active: editScopeState,
            ...bumpFocus(cleared, 'heading'),
          },
          intents: [],
        };
      }
      return executeOpenEdit(cleared, {
        event: prompt.event,
        snapshot: prompt.snapshot,
        scope: prompt.scope,
        preferQuickEdit: prompt.preferQuickEdit,
      });
    }

    case 'cancelReplaceDraft': {
      if (!state.replacePrompt) return { state, intents: [] };
      let nextState: CalendarEventSessionState = {
        ...state,
        replacePrompt: null,
      };
      const intents: CalendarSessionIntent[] = [];
      if (command.resumePreserved && nextState.active.kind === 'idle' && nextState.preservedDraft) {
        if (nextState.context.deepLinkEventID) {
          intents.push({ kind: 'clearEventSearchParam' });
        }
        nextState = {
          ...nextState,
          context: { ...nextState.context, deepLinkEventID: null, deepLinkRecurrenceID: null },
          handledDeepLinkKey: null,
        };
        nextState = maybeAutoResume(nextState);
      }
      return { state: nextState, intents };
    }

    case 'updateQuickField': {
      if (state.active.kind !== 'quickForm') return { state, intents: [] };
      const nextDraft: CreateDraft = { ...state.active.draft, ...command.patch };
      const nextError =
        command.patch.summary !== undefined && nextDraft.summary.trim() !== ''
          ? ''
          : state.active.error;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            draft: nextDraft,
            error: nextError,
            userPickedCalendar:
              state.active.userPickedCalendar || command.patch.calendar_id !== undefined,
            dismissedTitleLocations:
              command.patch.dismissedTitleLocations !== undefined
                ? [...command.patch.dismissedTitleLocations]
                : state.active.dismissedTitleLocations,
          },
        },
        intents: [],
      };
    }

    case 'setQuickStart': {
      if (state.active.kind !== 'quickForm') return { state, intents: [] };
      const nextRange = applyQuickStartChange(command.start, state.active.desiredDurationMinutes);
      if (!nextRange) return { state, intents: [] };
      const nextDraft: CreateDraft = {
        ...state.active.draft,
        start: nextRange.start,
        end: nextRange.end,
      };
      const timingError =
        state.active.timingError && !validateQuickTiming(nextDraft)
          ? undefined
          : state.active.timingError;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            draft: nextDraft,
            timingError,
          },
        },
        intents: [],
      };
    }

    case 'setQuickEnd': {
      if (state.active.kind !== 'quickForm') return { state, intents: [] };
      const resolvedEnd = resolveQuickEndChange(command.end, state.active.draft.start);
      const nextDesired =
        resolvedEnd > state.active.draft.start
          ? resolvedEnd - state.active.draft.start
          : state.active.desiredDurationMinutes;
      const nextDraft: CreateDraft = {
        ...state.active.draft,
        end: resolvedEnd,
      };
      const timingError =
        state.active.timingError && !validateQuickTiming(nextDraft)
          ? undefined
          : state.active.timingError;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            draft: nextDraft,
            desiredDurationMinutes: nextDesired,
            timingError,
          },
        },
        intents: [],
      };
    }

    case 'setQuickAllDay': {
      if (state.active.kind !== 'quickForm') return { state, intents: [] };
      const nextDraft: CreateDraft = { ...state.active.draft, allDay: command.allDay };
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            draft: nextDraft,
            inputValidity: command.allDay ? { start: true, end: true } : state.active.inputValidity,
            timingError: command.allDay ? undefined : state.active.timingError,
          },
        },
        intents: [],
      };
    }

    case 'dismissQuickTitleLocation': {
      if (state.active.kind !== 'quickForm') return { state, intents: [] };
      const nextKeys = appendDismissedTitleLocationKey(
        state.active.dismissedTitleLocations,
        command.key,
      );
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            dismissedTitleLocations: nextKeys,
            draft: { ...state.active.draft, dismissedTitleLocations: nextKeys },
          },
        },
        intents: [],
      };
    }

    case 'updateEditorField': {
      if (state.active.kind !== 'editor') return { state, intents: [] };
      const nextFields: CalendarEventDraftFields = { ...state.active.fields, ...command.patch };
      const nextDuration = validEventDuration(nextFields.start, nextFields.end, nextFields.allDay);
      const nextTitleError =
        state.active.titleError && nextFields.summary.trim() !== '' ? '' : state.active.titleError;
      const nextTimingError =
        state.active.timingError && !validateEventDraftTiming(nextFields)
          ? undefined
          : state.active.timingError;
      const nextNumericError =
        state.active.numericError && !validateEditorNumericBounds(nextFields)
          ? undefined
          : state.active.numericError;
      const nextUntilError =
        state.active.recurrenceUntilError &&
        (!nextFields.recurrence?.until ||
          !nextFields.start ||
          nextFields.recurrence.until >= nextFields.start.slice(0, 10))
          ? undefined
          : state.active.recurrenceUntilError;
      const nextError =
        state.active.error === 'Choose a calendar.' && nextFields.calendar_id
          ? ''
          : state.active.error;

      return {
        state: {
          ...state,
          active: {
            ...state.active,
            fields: nextFields,
            lastValidDuration:
              nextDuration !== undefined
                ? { allDay: nextFields.allDay, duration: nextDuration }
                : state.active.lastValidDuration,
            titleError: nextTitleError,
            timingError: nextTimingError,
            numericError: nextNumericError,
            recurrenceUntilError: nextUntilError,
            error: nextError,
            userPickedCalendar:
              state.active.userPickedCalendar || command.patch.calendar_id !== undefined,
          },
        },
        intents: [],
      };
    }

    case 'setEditorStart': {
      if (state.active.kind !== 'editor') return { state, intents: [] };
      const current = state.active.fields;
      const nextStart = current.allDay ? command.start : normalizeWall(command.start);
      const preserved =
        state.active.lastValidDuration?.allDay === current.allDay
          ? state.active.lastValidDuration.duration
          : undefined;
      const nextEnd = shiftEndForStartChange(
        current.start,
        current.end,
        nextStart,
        current.allDay,
        preserved,
      );
      const nextFields: CalendarEventDraftFields = { ...current, start: nextStart, end: nextEnd };
      const nextDuration = validEventDuration(nextFields.start, nextFields.end, nextFields.allDay);
      const nextTimingError =
        state.active.timingError && !validateEventDraftTiming(nextFields)
          ? undefined
          : state.active.timingError;
      const nextUntilError =
        state.active.recurrenceUntilError &&
        (!nextFields.recurrence?.until ||
          !nextFields.start ||
          nextFields.recurrence.until >= nextFields.start.slice(0, 10))
          ? undefined
          : state.active.recurrenceUntilError;

      return {
        state: {
          ...state,
          active: {
            ...state.active,
            fields: nextFields,
            lastValidDuration:
              nextDuration !== undefined
                ? { allDay: nextFields.allDay, duration: nextDuration }
                : state.active.lastValidDuration,
            timingError: nextTimingError,
            recurrenceUntilError: nextUntilError,
          },
        },
        intents: [],
      };
    }

    case 'setEditorEnd': {
      if (state.active.kind !== 'editor') return { state, intents: [] };
      const current = state.active.fields;
      const nextEnd = current.allDay ? command.end : normalizeWall(command.end);
      const nextFields: CalendarEventDraftFields = { ...current, end: nextEnd };
      const nextDuration = validEventDuration(nextFields.start, nextFields.end, nextFields.allDay);
      const nextTimingError =
        state.active.timingError && !validateEventDraftTiming(nextFields)
          ? undefined
          : state.active.timingError;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            fields: nextFields,
            lastValidDuration:
              nextDuration !== undefined
                ? { allDay: nextFields.allDay, duration: nextDuration }
                : state.active.lastValidDuration,
            timingError: nextTimingError,
          },
        },
        intents: [],
      };
    }

    case 'toggleEditorAllDay': {
      if (state.active.kind !== 'editor') return { state, intents: [] };
      const next = toggleEventAllDay(
        state.active.fields,
        command.allDay,
        state.active.rememberedTimedClock,
      );
      const nextFields: CalendarEventDraftFields = {
        ...state.active.fields,
        allDay: next.allDay,
        start: next.start,
        end: next.end,
      };
      const nextDuration = validEventDuration(nextFields.start, nextFields.end, nextFields.allDay);
      const nextTimingError =
        state.active.timingError && !validateEventDraftTiming(nextFields)
          ? undefined
          : state.active.timingError;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            fields: nextFields,
            rememberedTimedClock: next.remembered,
            lastValidDuration:
              nextDuration !== undefined
                ? { allDay: nextFields.allDay, duration: nextDuration }
                : state.active.lastValidDuration,
            inputValidity: next.allDay ? { start: true, end: true } : state.active.inputValidity,
            timingError: nextTimingError,
          },
        },
        intents: [],
      };
    }

    case 'setEditorRecurrence': {
      if (state.active.kind !== 'editor') return { state, intents: [] };
      const recurrenceID =
        state.active.selection === 'new' ? undefined : state.active.selection.recurrence_id;
      const scoped = Boolean(state.active.snapshot?.recurring && recurrenceID);
      const wholeSeries = Boolean(
        state.active.snapshot?.recurring && (!scoped || state.active.scope === 'series'),
      );
      const advancedSummary =
        wholeSeries && !state.active.snapshot?.recurrence
          ? state.active.snapshot?.recurrence_summary
          : undefined;

      let nextFields: CalendarEventDraftFields;
      if (!command.recurrence && advancedSummary) {
        const original = state.active.dirtyBaseline;
        nextFields = {
          ...state.active.fields,
          recurrence: undefined,
          start: original.start,
          allDay: original.allDay,
          timezone: original.timezone,
          end:
            state.active.fields.allDay === original.allDay ? state.active.fields.end : original.end,
        };
      } else {
        nextFields = { ...state.active.fields, recurrence: command.recurrence };
      }

      const nextNumericError =
        state.active.numericError && !validateEditorNumericBounds(nextFields)
          ? undefined
          : state.active.numericError;
      const nextUntilError =
        state.active.recurrenceUntilError &&
        (!nextFields.recurrence?.until ||
          !nextFields.start ||
          nextFields.recurrence.until >= nextFields.start.slice(0, 10))
          ? undefined
          : state.active.recurrenceUntilError;

      return {
        state: {
          ...state,
          active: {
            ...state.active,
            fields: nextFields,
            numericError: nextNumericError,
            recurrenceUntilError: nextUntilError,
          },
        },
        intents: [],
      };
    }

    case 'setEditorAlarms': {
      if (state.active.kind !== 'editor') return { state, intents: [] };
      const nextFields: CalendarEventDraftFields = {
        ...state.active.fields,
        alarms: command.alarms,
      };
      const nextNumericError =
        state.active.numericError && !validateEditorNumericBounds(nextFields)
          ? undefined
          : state.active.numericError;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            fields: nextFields,
            numericError: nextNumericError,
          },
        },
        intents: [],
      };
    }

    case 'dismissEditorTitleLocation': {
      if (state.active.kind !== 'editor') return { state, intents: [] };
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            dismissedTitleLocations: appendDismissedTitleLocationKey(
              state.active.dismissedTitleLocations,
              command.key,
            ),
          },
        },
        intents: [],
      };
    }

    case 'setTimeInputValidity': {
      if (state.active.kind === 'quickForm' || state.active.kind === 'editor') {
        return {
          state: {
            ...state,
            active: {
              ...state.active,
              inputValidity: {
                ...state.active.inputValidity,
                [command.field]: command.valid,
              },
            },
          },
          intents: [],
        };
      }
      return { state, intents: [] };
    }

    case 'expandToFullEditor': {
      if (state.active.kind === 'quickForm') {
        if (state.active.variant === 'create') {
          const { draft } = state.active;
          const createTime: GridCreateTime = draft.allDay
            ? { start: draft.day, end: addCivilDays(draft.day, 1) }
            : { start: wallTime(draft.day, draft.start), end: wallTime(draft.day, draft.end) };
          const dismissed = mergeDismissedTitleLocationKeys(
            state.active.dismissedTitleLocations,
            draft.dismissedTitleLocations,
          );
          const createDetails: CalendarCreateDetails = {
            summary: draft.summary,
            ...(draft.location ? { location: draft.location } : {}),
            ...(dismissed.length > 0 ? { dismissedTitleLocations: dismissed } : {}),
            calendar_id: draft.calendar_id,
            allDay: draft.allDay,
          };
          const editor = buildNewEditorState(state.context, {
            createTime,
            createDetails,
            now: now(),
          });
          return {
            state: {
              ...state,
              active: {
                ...editor,
                userPickedCalendar: state.active.userPickedCalendar,
                appliedDefaultOnSettle: state.active.appliedDefaultOnSettle,
              },
              ...bumpFocus(state, 'title'),
            },
            intents: [],
          };
        }

        // quickEdit -> full edit editor
        if (!state.active.original) return { state, intents: [] };
        const fullFields = quickEditToDraftFields(
          state.active.draft,
          state.active.before,
          state.active.original,
          state.context.timezone,
        );
        const duration = validEventDuration(fullFields.start, fullFields.end, fullFields.allDay);
        const dismissed = mergeDismissedTitleLocationKeys(
          state.active.dismissedTitleLocations,
          state.active.draft.dismissedTitleLocations,
        );
        const editor: EditorActiveState = {
          kind: 'editor',
          variant: 'edit',
          expanded: true,
          selection: state.active.selection,
          fields: fullFields,
          dirtyBaseline: state.active.original,
          phoneBackBaseline: state.active.original,
          snapshot: state.active.snapshot,
          scope: state.active.scope,
          dismissedTitleLocations: dismissed,
          rememberedTimedClock: undefined,
          lastValidDuration:
            duration !== undefined ? { allDay: fullFields.allDay, duration } : undefined,
          inputValidity: { start: true, end: true },
          titleError: '',
          timingError: undefined,
          numericError: undefined,
          recurrenceUntilError: undefined,
          error: state.active.error,
          conflictStale: state.active.conflictStale,
          userPickedCalendar: state.active.userPickedCalendar,
          appliedDefaultOnSettle: state.active.appliedDefaultOnSettle,
        };
        return {
          state: {
            ...state,
            active: editor,
            ...bumpFocus(state, 'title'),
          },
          intents: [],
        };
      }

      if (state.active.kind === 'editor' && state.active.variant === 'quick') {
        return {
          state: {
            ...state,
            active: {
              ...state.active,
              variant: 'create',
              expanded: true,
            },
            ...bumpFocus(state, 'title'),
          },
          intents: [],
        };
      }

      return { state, intents: [] };
    }

    case 'submit': {
      if (state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      if (state.active.kind === 'editScope') {
        const active = state.active;
        const calendarID = active.snapshot?.calendar_id ?? active.selection.calendar_id;
        if (isCalendarEventReadOnly(calendarID, state.context.calendars)) {
          return { state, intents: [] };
        }
        if (!active.snapshot || isStaleOccurrenceSelection(active.selection, active.snapshot)) {
          return { state, intents: [] };
        }
        if (active.timeChange) {
          if (active.seriesLocked && active.scope === 'series') {
            return { state, intents: [] };
          }
          const opID = state.nextOpID;
          return {
            state: {
              ...state,
              active: { ...active, error: '', conflictStale: false },
              pendingOp: {
                opID,
                kind: 'commitGridTimeChange',
                deepLinkKeyAtSubmit: deepLinkKey(state.context),
              },
              pendingDraftTarget: null,
              pendingNonDraftTarget: {
                eventID: active.snapshot.id,
                ...(active.selection.recurrence_id
                  ? { recurrenceID: active.selection.recurrence_id }
                  : {}),
              },
              nextOpID: opID + 1,
            },
            intents: [
              {
                kind: 'commitGridTimeChange',
                opID,
                selection: active.selection,
                snapshot: active.snapshot,
                timeChange: active.timeChange,
                scope: active.scope,
              },
            ],
          };
        }
        return executeOpenEdit(state, {
          event: active.selection,
          snapshot: active.snapshot,
          scope: active.scope,
          preferQuickEdit: false,
        });
      }
      if (state.active.kind === 'duplicate') {
        const active = state.active;
        const writable = getWritableCalendars(state.context.calendars);
        if (!active.calendarID || !writable.some((cal) => cal.id === active.calendarID)) {
          return {
            state: {
              ...state,
              active: { ...active, error: 'Choose a calendar.' },
              ...bumpFocus(state, 'calendar'),
            },
            intents: [],
          };
        }
        const payload = {
          id: active.snapshot.id,
          etag: active.snapshot.etag,
          calendar_id: active.calendarID,
        };
        const { key, retryKeys, retryPayloads } = resolveRetryKey(
          state,
          'duplicate',
          payload,
          newRetryKey,
        );
        const opID = state.nextOpID;
        return {
          state: {
            ...state,
            active: { ...active, error: '', conflictStale: false },
            pendingOp: {
              opID,
              kind: 'duplicateEvent',
              deepLinkKeyAtSubmit: deepLinkKey(state.context),
            },
            pendingDraftTarget: null,
            pendingNonDraftTarget: {
              eventID: active.snapshot.id,
              ...(active.selection.recurrence_id
                ? { recurrenceID: active.selection.recurrence_id }
                : {}),
            },
            retryKeys,
            retryPayloads,
            nextOpID: opID + 1,
          },
          intents: [
            {
              kind: 'duplicateEvent',
              opID,
              eventID: active.snapshot.id,
              etag: active.snapshot.etag,
              calendarID: active.calendarID,
              idempotencyKey: key,
            },
          ],
        };
      }
      if (state.active.kind === 'delete') {
        return executeDeleteConfirm(state, state.active);
      }
      if (state.active.kind === 'quickForm') {
        return submitQuickForm(state, state.active);
      }
      if (state.active.kind === 'editor') {
        return submitEditor(state, state.active, newRetryKey);
      }
      return { state, intents: [] };
    }

    case 'clickAway': {
      if (command.isShellNavigation || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      if (state.active.kind === 'quickForm') {
        if (state.active.draft.summary.trim()) {
          return submitQuickForm(state, state.active);
        }
        return closeActiveToIdle(state);
      }
      return { state, intents: [] };
    }

    case 'dismiss': {
      if (state.replacePrompt !== null) {
        return {
          state: { ...state, replacePrompt: null },
          intents: [],
        };
      }
      if (state.active.kind === 'idle') return { state, intents: [] };
      if (state.active.kind === 'delete') {
        if (
          state.active.startAction === 'delete' ||
          state.active.error ||
          command.reason === 'close-button'
        ) {
          return closeActiveToIdle(state);
        }
        return {
          state: {
            ...state,
            active: buildDetailsState(
              state.active.selection,
              state.active.snapshot,
              resolveReturningDetailsStatus(state.context, state.active.snapshot),
              { startActionConsumed: true },
            ),
            ...bumpFocus(state, 'delete-button'),
          },
          intents: [],
        };
      }
      if (state.active.kind === 'editScope') {
        if (state.active.timeChange || state.active.error || command.reason === 'close-button') {
          return closeActiveToIdle(state);
        }
        return {
          state: {
            ...state,
            active: buildDetailsState(
              state.active.selection,
              state.active.snapshot,
              resolveReturningDetailsStatus(state.context, state.active.snapshot),
              { startActionConsumed: true },
            ),
            ...bumpFocus(state, 'edit-button'),
          },
          intents: [],
        };
      }
      if (
        state.active.kind === 'quickForm' &&
        state.active.variant === 'edit' &&
        state.active.selection !== 'new' &&
        (command.reason === 'escape-key' || command.reason === 'cancel')
      ) {
        return {
          state: {
            ...state,
            active: buildDetailsState(
              state.active.selection,
              state.active.snapshot,
              resolveReturningDetailsStatus(state.context, state.active.snapshot),
              { startActionConsumed: true },
            ),
            ...clearRetryKeys(state),
            ...bumpFocus(state, command.reason === 'escape-key' ? 'heading' : 'edit-button'),
          },
          intents: [],
        };
      }
      return closeActiveToIdle(state);
    }
  }
}
