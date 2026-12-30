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
  EditorActiveState,
  FocusTarget,
  IdempotentOpKey,
  PreservedCalendarDraft,
  QuickFormActiveState,
  RecurrenceScope,
  ReplaceDraftPrompt,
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

    if (settlement.ok) {
      const nextRetry =
        opKind === 'createEvent'
          ? clearRetryKeys(state, 'create')
          : { retryKeys: state.retryKeys, retryPayloads: state.retryPayloads };

      const activeSelection =
        state.active.kind === 'editor' || state.active.kind === 'quickForm'
          ? state.active.selection
          : null;
      const savedStartDay =
        settlement.event?.wall_start?.slice(0, 10) ??
        settlement.event?.start?.slice(0, 10) ??
        (state.active.kind === 'editor' ? state.active.fields.start.slice(0, 10) : undefined);

      // If the user left Calendar while this mutation was in flight, the draft
      // was stashed in `preservedDraft` — drop it on success; keep unrelated drafts.
      const keepPreserved =
        state.preservedDraft &&
        activeSelection &&
        !isSameCalendarDraftTarget(state.preservedDraft.selection, activeSelection)
          ? state.preservedDraft
          : null;

      const settled: CalendarEventSessionState = maybeAutoResume({
        ...state,
        active: { kind: 'idle' },
        preservedDraft: keepPreserved,
        replacePrompt: null,
        pendingOp: null,
        ...nextRetry,
      });

      const intents: CalendarSessionIntent[] = [];
      const currentLinkKey = deepLinkKey(state.context);
      const linkMatchesSavedEvent = Boolean(
        state.context.deepLinkEventID &&
        activeSelection &&
        activeSelection !== 'new' &&
        activeSelection.id === state.context.deepLinkEventID,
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

    // Mutation failed: retain active (or preserved) draft & retry keys intact.
    const isConflict = settlement.status === 412;
    const intents: CalendarSessionIntent[] = [];
    let nextActive = state.active;
    let nextPreserved = state.preservedDraft;

    if (state.active.kind === 'editor') {
      nextActive = {
        ...state.active,
        error: settlement.message,
        conflictStale: isConflict,
      };
      if (isConflict && state.active.snapshot) {
        const recurrenceID =
          state.active.selection === 'new' ? undefined : state.active.selection.recurrence_id;
        intents.push({
          kind: 'refetchEvent',
          eventID: state.active.snapshot.id,
          ...(recurrenceID ? { recurrenceID } : {}),
        });
      }
    } else if (state.active.kind === 'quickForm') {
      nextActive = {
        ...state.active,
        error: settlement.message,
        conflictStale: isConflict,
      };
      if (isConflict && state.active.snapshot) {
        const recurrenceID =
          state.active.selection === 'new' ? undefined : state.active.selection.recurrence_id;
        intents.push({
          kind: 'refetchEvent',
          eventID: state.active.snapshot.id,
          ...(recurrenceID ? { recurrenceID } : {}),
        });
      }
    } else if (state.preservedDraft) {
      // Save failed after unmount or deep-link preemption: preserve error/conflict state on preservedDraft.
      nextPreserved = {
        ...state.preservedDraft,
        error: settlement.message,
        conflictStale: isConflict,
      };
      if (isConflict && state.preservedDraft.snapshot) {
        const recurrenceID =
          state.preservedDraft.selection === 'new'
            ? undefined
            : state.preservedDraft.selection.recurrence_id;
        intents.push({
          kind: 'refetchEvent',
          eventID: state.preservedDraft.snapshot.id,
          ...(recurrenceID ? { recurrenceID } : {}),
        });
      }
    }

    return {
      state: {
        ...state,
        active: nextActive,
        preservedDraft: nextPreserved,
        pendingOp: null,
        ...bumpFocus(state, 'error'),
      },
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
      active: rebaseActiveIfConflict(
        syncDefaultCalendarOnSettle(state.active, nextContext),
        nextContext,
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
      return closeActiveToIdle(state);
    }
  }
}
