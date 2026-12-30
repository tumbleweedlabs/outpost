import { addCivilDays, createWallClock } from '../../lib/wall-clock';
import { isReceivedInvitation } from '../event-guests';
import { gridTimingPatch } from '../grid-timing';
import {
  appendDismissedTitleLocationKey,
  mergeDismissedTitleLocationKeys,
} from '../location-logic';
import {
  buildEventResponseBody,
  getDefaultCalendarID,
  getWritableCalendars,
  shiftEndForStartChange,
  validEventDuration,
  type CreateDraft,
  type EventDeclineOptions,
  type EventResponseScope,
  type EventResponseStatus,
  type GridCreateTime,
} from '../shared-rules';
import { resolvePhoneBackAction } from './back-action';
import {
  areEditorFieldsDirty,
  buildCreateEventBody,
  buildEditPatchBody,
  buildQuickEditDraftFromSnapshot,
  createCalendarDraftFields,
  createPhoneCreateBaseline,
  hasNonEmptySeed,
  isQuickCreatePhoneSheetDirty,
  isQuickCreateShellDirty,
  isQuickEditDirty,
  isSameCalendarDraftTarget,
  mergeDraftFieldsOnRebase,
  mergeQuickEditDraftOnRebase,
  normalizeSeed,
  quickEditToDraftFields,
  validateEditor,
  validateEditorNumericBounds,
  type EditorValidationIssue,
} from './draft';
import {
  collectContextOwnEmails,
  defaultSender,
  evaluateGridTimeChangeInvitation,
  evaluateSaveInvitationAsk,
  isCalendarProviderSynced,
  planRecipients,
  resolveUsableSenders,
  type UsableSendersResolution,
} from './invitations';
import {
  canDeleteEventImmediately,
  canNotifyOnLocalDecline,
  canStartEventAction,
  clearPreservedDraftForDelete,
  getSessionEventRules,
  isCalendarEventReadOnly,
  isSeriesLockedForGridTimeChange,
  isStaleOccurrenceSelection,
  needsDeclinePromptForScope,
  needsDeclinePromptOnDelete,
  needsRecurringResponseScope,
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
  wallTime,
} from './timing';
import type {
  CalendarCreateDetails,
  CalendarEvent,
  CalendarEventDocument,
  CalendarEventDraftFields,
  CalendarEventPatch,
  CalendarEventSessionState,
  CalendarSessionActiveState,
  CalendarSessionCommand,
  CalendarSessionIntent,
  CalendarSessionReadContext,
  CalendarSessionRuntimeDeps,
  CalendarSessionTransition,
  CreateEventSeed,
  DeclineActiveState,
  DeleteActiveState,
  DetailsActiveState,
  DetailsReadStatus,
  DuplicateActiveState,
  EditScopeActiveState,
  EditorActiveState,
  EventInvitationSending,
  EventStartAction,
  FocusTarget,
  GridTimeChange,
  GridTimeChangePendingActiveState,
  IdempotentOpKey,
  InvitationPlan,
  InviteActiveState,
  InviteOrigin,
  InviteReturnState,
  PendingGridTimeChangeOutcome,
  PreservedCalendarDraft,
  QuickFormActiveState,
  RecurrenceScope,
  ReplaceDraftPrompt,
  RespondScopeActiveState,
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
    viewMounted: true,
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
    activeInstanceID: 0,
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
  if (
    active.kind === 'invite' &&
    active.returnState &&
    (active.returnState.kind === 'editor' || active.returnState.kind === 'quickForm')
  ) {
    return isActiveDraftDirty(active.returnState);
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
  if (
    active.kind === 'invite' &&
    active.returnState &&
    (active.returnState.kind === 'editor' || active.returnState.kind === 'quickForm')
  ) {
    return activeToPreserved(userID, {
      ...active.returnState,
      error: active.error || active.returnState.error,
      conflictStale: active.conflictStale || active.returnState.conflictStale,
    });
  }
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
 * Recomputes the current invitation plan, usable senders, and effective
 * organizer for an active `invite` step from its latest return state, snapshot,
 * and context (used both during 412 conflict rebase and before confirming Send).
 */
function recomputeInviteAsk(
  active: InviteActiveState,
  returnState: InviteReturnState,
  snapshot: CalendarEventDocument | undefined,
  context: CalendarSessionReadContext,
): { plan: InvitationPlan; senders: UsableSendersResolution; organizer?: string } | undefined {
  const recurrenceID = active.selection === 'new' ? undefined : active.selection.recurrence_id;

  if (active.from === 'create') {
    if (returnState?.kind !== 'editor') return undefined;
    const body = buildCreateEventBody(returnState.fields) as Record<string, unknown>;
    const ask = evaluateSaveInvitationAsk({
      action: 'create',
      context,
      calendarID: returnState.fields.calendar_id,
      draft: returnState.fields,
      body,
    });
    return ask ? { ...ask, organizer: undefined } : undefined;
  }

  if (active.from === 'edit') {
    if (!snapshot) return undefined;
    if (returnState?.kind === 'editor') {
      const body = buildEditPatchBody(
        returnState.fields,
        returnState.dirtyBaseline,
        snapshot,
        returnState.scope,
        recurrenceID,
      ) as Record<string, unknown>;
      if (Object.keys(body).length === 0) return undefined;
      const ask = evaluateSaveInvitationAsk({
        action: 'edit',
        context,
        calendarID: returnState.fields.calendar_id,
        draft: returnState.fields,
        snapshot,
        scope: returnState.scope,
        recurrenceID,
        body,
      });
      return ask ? { ...ask, organizer: snapshot.organizer } : undefined;
    }
    if (returnState?.kind === 'quickForm' && returnState.original) {
      const nextFields = quickEditToDraftFields(
        returnState.draft,
        returnState.before,
        returnState.original,
        context.timezone,
      );
      const body = buildEditPatchBody(
        nextFields,
        returnState.original,
        snapshot,
        returnState.scope,
        recurrenceID,
      ) as Record<string, unknown>;
      if (Object.keys(body).length === 0) return undefined;
      const ask = evaluateSaveInvitationAsk({
        action: 'edit',
        context,
        calendarID: nextFields.calendar_id,
        draft: nextFields,
        snapshot,
        scope: returnState.scope,
        recurrenceID,
        body,
      });
      return ask ? { ...ask, organizer: snapshot.organizer } : undefined;
    }
    return undefined;
  }

  if (active.from === 'delete') {
    if (!snapshot) return undefined;
    const ask = evaluateSaveInvitationAsk({
      action: 'delete',
      context,
      calendarID: snapshot.calendar_id,
      snapshot,
      scope: active.scope,
      recurrenceID,
    });
    return ask ? { ...ask, organizer: snapshot.organizer } : undefined;
  }

  if (active.from === 'gridTimeChange' && active.gridTimeChange) {
    const snap = snapshot ?? active.gridTimeChange.snapshot;
    const evaluated = evaluateGridTimeChangeInvitation({
      context,
      selection: active.gridTimeChange.selection,
      snapshot: snap,
      scope: active.gridTimeChange.scope,
    });
    if (!evaluated.isLocalSentInvitation || !evaluated.plan) return undefined;
    return {
      plan: evaluated.plan,
      senders: evaluated.senders,
      organizer: evaluated.organizer,
    };
  }

  return undefined;
}

/**
 * After a 412 stale-ETag conflict triggers `refetchEvent`, performs a 3-way
 * field-by-field merge onto the fresh server snapshot: untouched fields adopt
 * the latest server copy while the User's edited fields are preserved so
 * retrying Save never overwrites remote changes.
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
    const mergedFields = mergeDraftFieldsOnRebase(active.fields, active.dirtyBaseline, baseline);
    const duration = validEventDuration(mergedFields.start, mergedFields.end, mergedFields.allDay);
    return {
      ...active,
      snapshot: fresh,
      fields: mergedFields,
      dirtyBaseline: baseline,
      phoneBackBaseline: baseline,
      lastValidDuration:
        duration !== undefined
          ? { allDay: mergedFields.allDay, duration }
          : active.lastValidDuration,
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
    const mergedQuick = mergeQuickEditDraftOnRebase(
      active.draft,
      active.before,
      fresh,
      context.timezone,
    );
    return {
      ...active,
      snapshot: fresh,
      draft: mergedQuick.draft,
      before: mergedQuick.before,
      desiredDurationMinutes: mergedQuick.desiredDurationMinutes ?? active.desiredDurationMinutes,
      original: baseline,
      conflictStale: false,
    };
  }

  if (
    active.kind === 'invite' &&
    active.conflictStale &&
    active.snapshot &&
    active.snapshot.id === fresh.id &&
    active.snapshot.etag !== fresh.etag
  ) {
    let nextReturn: InviteReturnState = active.returnState;
    if (nextReturn && (nextReturn.kind === 'editor' || nextReturn.kind === 'quickForm')) {
      const rebased = rebaseActiveIfConflict({ ...nextReturn, conflictStale: true }, context);
      if (rebased.kind === 'editor' || rebased.kind === 'quickForm') {
        nextReturn = rebased;
      }
    } else if (nextReturn && nextReturn.kind === 'editScope') {
      nextReturn = {
        ...nextReturn,
        snapshot: fresh,
        seriesLocked: isSeriesLockedForGridTimeChange(fresh, nextReturn.timeChange),
        conflictStale: false,
      };
    } else if (nextReturn && nextReturn.kind === 'delete') {
      nextReturn = { ...nextReturn, snapshot: fresh, conflictStale: false };
    }

    const ask = recomputeInviteAsk(active, nextReturn, fresh, context);
    if (!ask || (ask.senders.status === 'ready' && ask.senders.senders.length === 0)) {
      if (nextReturn !== null) {
        return {
          ...nextReturn,
          error: active.error,
          conflictStale: false,
        };
      }
      return {
        ...active,
        snapshot: fresh,
        organizer: active.from === 'create' ? undefined : fresh.organizer,
        plan: { invite: [], update: [], cancel: [] },
        ...(active.gridTimeChange
          ? { gridTimeChange: { ...active.gridTimeChange, snapshot: fresh } }
          : {}),
        returnState: nextReturn,
        conflictStale: false,
      };
    }

    const nextSenderID =
      ask.senders.status === 'ready'
        ? ask.senders.senders.some((s) => s.id === active.senderID)
          ? active.senderID
          : (defaultSender(ask.senders.senders)?.id ?? '')
        : '';

    return {
      ...active,
      snapshot: fresh,
      organizer: ask.organizer,
      plan: ask.plan,
      senderID: nextSenderID,
      loadFailed: ask.senders.status === 'failed',
      ...(active.gridTimeChange
        ? { gridTimeChange: { ...active.gridTimeChange, snapshot: fresh } }
        : {}),
      returnState: nextReturn,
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
    const mergedFields = mergeDraftFieldsOnRebase(
      preserved.fields,
      preserved.dirtyBaseline,
      baseline,
    );
    const duration = validEventDuration(mergedFields.start, mergedFields.end, mergedFields.allDay);
    return {
      ...preserved,
      snapshot: fresh,
      fields: mergedFields,
      dirtyBaseline: baseline,
      phoneBackBaseline: baseline,
      lastValidDuration:
        duration !== undefined
          ? { allDay: mergedFields.allDay, duration }
          : preserved.lastValidDuration,
      conflictStale: false,
    };
  }
  if (preserved.kind === 'quickForm' && preserved.variant === 'edit') {
    const baseline = buildRebasedBaseline(context, preserved.selection, fresh, preserved.scope);
    const mergedQuick = mergeQuickEditDraftOnRebase(
      preserved.draft,
      preserved.before,
      fresh,
      context.timezone,
    );
    return {
      ...preserved,
      snapshot: fresh,
      draft: mergedQuick.draft,
      before: mergedQuick.before,
      desiredDurationMinutes:
        mergedQuick.desiredDurationMinutes ?? preserved.desiredDurationMinutes,
      original: baseline,
      conflictStale: false,
    };
  }
  return preserved;
}

function maybeAutoResume(state: CalendarEventSessionState): CalendarEventSessionState {
  if (
    !state.viewMounted ||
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
    const quickDraft = buildQuickEditDraftFromSnapshot(
      {
        start: event.start,
        end: event.end,
        summary: snapshot.summary,
        location: snapshot.location,
        calendar_id: snapshot.calendar_id,
      },
      context.timezone,
    );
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
      desiredDurationMinutes:
        quickDraft.end > quickDraft.start ? quickDraft.end - quickDraft.start : 60,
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

function openInviteStep(
  state: CalendarEventSessionState,
  options: {
    from: InviteOrigin;
    selection: CalendarEvent | 'new';
    snapshot?: CalendarEventDocument;
    organizer?: string;
    scope: RecurrenceScope;
    plan: InvitationPlan;
    senders: ReturnType<typeof resolveUsableSenders>;
    followingTasksAction?: 'keep' | 'delete';
    gridTimeChange?: InviteActiveState['gridTimeChange'];
    returnState: InviteReturnState;
  },
): CalendarSessionTransition {
  const chosenSender =
    options.senders.status === 'ready' ? (defaultSender(options.senders.senders)?.id ?? '') : '';
  const loadFailed = options.senders.status === 'failed';
  const effectiveOrganizer =
    options.from === 'create' ? undefined : (options.organizer ?? options.snapshot?.organizer);
  const inviteActive: InviteActiveState = {
    kind: 'invite',
    from: options.from,
    selection: options.selection,
    snapshot: options.snapshot,
    ...(effectiveOrganizer ? { organizer: effectiveOrganizer } : {}),
    scope: options.scope,
    plan: options.plan,
    senderID: chosenSender,
    loadFailed,
    ...(options.followingTasksAction ? { followingTasksAction: options.followingTasksAction } : {}),
    ...(options.gridTimeChange ? { gridTimeChange: options.gridTimeChange } : {}),
    returnState: options.returnState,
    error: '',
    conflictStale: false,
  };
  return {
    state: {
      ...state,
      active: inviteActive,
      replacePrompt: null,
      ...bumpFocus(state, chosenSender ? 'send-button' : 'cancel-button'),
    },
    intents: [],
  };
}

function returnFromInvite(
  state: CalendarEventSessionState,
  active: InviteActiveState,
): CalendarSessionTransition {
  if (active.returnState === null) {
    return closeActiveToIdle(state, { clearDeepLink: false });
  }
  const preserveConflict =
    active.conflictStale &&
    (active.returnState.kind === 'editor' || active.returnState.kind === 'quickForm');
  const target: FocusTarget = preserveConflict
    ? 'error'
    : active.returnState.kind === 'editor' || active.returnState.kind === 'quickForm'
      ? 'title'
      : active.returnState.kind === 'editScope'
        ? 'heading'
        : 'cancel-button';
  return {
    state: {
      ...state,
      active: {
        ...active.returnState,
        error: preserveConflict ? active.error : '',
        conflictStale: preserveConflict,
      },
      ...bumpFocus(state, target),
    },
    intents: [],
  };
}

function buildGridUndoBody(
  snapshot: Pick<CalendarEventDocument, 'wall_start' | 'wall_end'>,
  timeChange: GridTimeChange,
): CalendarEventPatch {
  if (timeChange.kind === 'resize') {
    return { end: snapshot.wall_end ?? '' };
  }
  return {
    start: snapshot.wall_start,
    ...(snapshot.wall_end ? { end: snapshot.wall_end } : {}),
  };
}

function dispatchCommitGridTimeChange(
  state: CalendarEventSessionState,
  active: EditScopeActiveState | GridTimeChangePendingActiveState | InviteActiveState,
  params: {
    selection: CalendarEvent;
    snapshot: CalendarEventDocument;
    timeChange: GridTimeChange;
    scope?: RecurrenceScope;
    invitations?: EventInvitationSending;
    noUsableSender: boolean;
  },
): CalendarSessionTransition {
  const opID = state.nextOpID;
  const recurring = Boolean(params.scope);
  const gridOutcome: PendingGridTimeChangeOutcome = {
    kind: params.timeChange.kind,
    recurring,
    emailed: Boolean(params.invitations),
    noUsableSender: params.noUsableSender,
    eventID: params.snapshot.id,
    snapshotETag: params.snapshot.etag,
    ...(!recurring ? { undoBody: buildGridUndoBody(params.snapshot, params.timeChange) } : {}),
  };
  return {
    state: {
      ...state,
      active: { ...active, error: '', conflictStale: false },
      pendingOp: {
        opID,
        kind: 'commitGridTimeChange',
        deepLinkKeyAtSubmit: deepLinkKey(state.context),
        gridOutcome,
      },
      pendingDraftTarget: null,
      pendingNonDraftTarget: {
        eventID: params.snapshot.id,
        ...(params.selection.recurrence_id ? { recurrenceID: params.selection.recurrence_id } : {}),
      },
      nextOpID: opID + 1,
    },
    intents: [
      {
        kind: 'commitGridTimeChange',
        opID,
        selection: params.selection,
        snapshot: params.snapshot,
        timeChange: params.timeChange,
        ...(params.scope ? { scope: params.scope } : {}),
        ...(params.invitations ? { invitations: params.invitations } : {}),
      },
    ],
  };
}

function commitQuickEditPatch(
  state: CalendarEventSessionState,
  active: QuickFormActiveState | InviteActiveState,
  source: QuickFormActiveState,
  invitations?: EventInvitationSending,
): CalendarSessionTransition {
  if (!source.original || !source.snapshot) {
    return { state, intents: [] };
  }
  const nextFields = quickEditToDraftFields(
    source.draft,
    source.before,
    source.original,
    state.context.timezone,
  );
  const recurrenceID = source.selection === 'new' ? undefined : source.selection.recurrence_id;
  const body = buildEditPatchBody(
    nextFields,
    source.original,
    source.snapshot,
    source.scope,
    recurrenceID,
  );
  if (Object.keys(body).length === 0) {
    return closeActiveToIdle(state);
  }
  const opID = state.nextOpID;
  const scoped = Boolean(source.snapshot.recurring && recurrenceID);
  const wholeSeries = Boolean(source.snapshot.recurring && (!scoped || source.scope === 'series'));
  return {
    state: {
      ...state,
      active:
        active.kind === 'quickForm'
          ? { ...active, timingError: undefined, error: '', conflictStale: false }
          : { ...active, error: '', conflictStale: false },
      pendingOp: { opID, kind: 'patchEvent', deepLinkKeyAtSubmit: deepLinkKey(state.context) },
      pendingDraftTarget: source.selection,
      pendingNonDraftTarget: null,
      nextOpID: opID + 1,
    },
    intents: [
      {
        kind: 'patchEvent',
        opID,
        eventID: source.snapshot.id,
        etag: source.snapshot.etag,
        body,
        ...(source.snapshot.recurring
          ? wholeSeries
            ? { scope: 'series' as const }
            : { scope: source.scope, recurrenceID }
          : {}),
        ...(invitations ? { invitations } : {}),
      },
    ],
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

  const ask = evaluateSaveInvitationAsk({
    action: 'edit',
    context: state.context,
    calendarID: nextFields.calendar_id,
    draft: nextFields,
    snapshot: active.snapshot,
    scope: active.scope,
    recurrenceID,
    body: body as Record<string, unknown>,
  });
  if (ask && !(ask.senders.status === 'ready' && ask.senders.senders.length === 0)) {
    return openInviteStep(state, {
      from: 'edit',
      selection: active.selection,
      snapshot: active.snapshot,
      scope: active.scope,
      plan: ask.plan,
      senders: ask.senders,
      returnState: { ...active, timingError: undefined, error: '', conflictStale: false },
    });
  }

  return commitQuickEditPatch(state, active, active);
}

function commitEditorSave(
  state: CalendarEventSessionState,
  active: EditorActiveState | InviteActiveState,
  source: EditorActiveState,
  newRetryKey: () => string,
  invitations?: EventInvitationSending,
): CalendarSessionTransition {
  const { fields } = source;
  const recurrenceID = source.selection === 'new' ? undefined : source.selection.recurrence_id;
  const scoped = Boolean(source.snapshot?.recurring && recurrenceID);

  if (source.variant === 'edit' && source.snapshot) {
    const body = buildEditPatchBody(
      fields,
      source.dirtyBaseline,
      source.snapshot,
      source.scope,
      recurrenceID,
    );
    if (Object.keys(body).length === 0) {
      return closeActiveToIdle(state);
    }
    const opID = state.nextOpID;
    const wholeSeries = Boolean(
      source.snapshot.recurring && (!scoped || source.scope === 'series'),
    );
    return {
      state: {
        ...state,
        active:
          active.kind === 'editor'
            ? { ...active, error: '', errorCode: undefined, conflictStale: false }
            : { ...active, error: '', conflictStale: false },
        pendingOp: { opID, kind: 'patchEvent', deepLinkKeyAtSubmit: deepLinkKey(state.context) },
        pendingDraftTarget: source.selection,
        pendingNonDraftTarget: null,
        nextOpID: opID + 1,
      },
      intents: [
        {
          kind: 'patchEvent',
          opID,
          eventID: source.snapshot.id,
          etag: source.snapshot.etag,
          body,
          ...(source.snapshot.recurring
            ? wholeSeries
              ? { scope: 'series' as const }
              : { scope: source.scope, recurrenceID }
            : {}),
          ...(invitations ? { invitations } : {}),
        },
      ],
    };
  }

  const body = buildCreateEventBody(fields);
  const retryPayload = invitations
    ? {
        ...body,
        send_invitations_from: invitations.from,
        ...(invitations.to ? { send_invitations_to: invitations.to } : {}),
      }
    : body;
  const { key, retryKeys, retryPayloads } = resolveRetryKey(
    state,
    'create',
    retryPayload,
    newRetryKey,
  );
  const opID = state.nextOpID;
  return {
    state: {
      ...state,
      active:
        active.kind === 'editor'
          ? { ...active, error: '', errorCode: undefined, conflictStale: false }
          : { ...active, error: '', conflictStale: false },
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
        ...(invitations ? { invitations } : {}),
      },
    ],
  };
}

function applyEditorValidationIssue(
  state: CalendarEventSessionState,
  active: EditorActiveState,
  issue: EditorValidationIssue,
): CalendarSessionTransition {
  const isMissingCalendar = issue.field === 'calendar';
  const clearMissingCalendar = !isMissingCalendar && active.errorCode === 'missingCalendar';
  const nextActive: EditorActiveState = {
    ...active,
    titleError: issue.field === 'summary' ? issue.message : '',
    timingError: issue.field === 'start' || issue.field === 'end' ? issue.timingError : undefined,
    recurrenceUntilError: issue.field === 'recurrence-until' ? issue.message : undefined,
    numericError:
      issue.field === 'alarm' ||
      issue.field === 'recurrence-interval' ||
      issue.field === 'recurrence-count'
        ? issue.numericError
        : undefined,
    error: isMissingCalendar ? issue.message : clearMissingCalendar ? '' : active.error,
    errorCode: isMissingCalendar
      ? 'missingCalendar'
      : clearMissingCalendar
        ? undefined
        : active.errorCode,
  };
  return {
    state: {
      ...state,
      active: nextActive,
      ...bumpFocus(state, issue.focusTarget, 'focusKey' in issue ? issue.focusKey : undefined),
    },
    intents: [],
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
  const issue = validateEditor(active, { checkTimeInputs: true });
  if (issue) {
    return applyEditorValidationIssue(state, active, issue);
  }

  const { fields } = active;
  const recurrenceID = active.selection === 'new' ? undefined : active.selection.recurrence_id;

  const cleanedActive: EditorActiveState = {
    ...active,
    titleError: '',
    timingError: undefined,
    recurrenceUntilError: undefined,
    numericError: undefined,
    error: '',
    errorCode: undefined,
    conflictStale: false,
  };

  const body: Record<string, unknown> =
    cleanedActive.variant === 'edit' && cleanedActive.snapshot
      ? (buildEditPatchBody(
          fields,
          cleanedActive.dirtyBaseline,
          cleanedActive.snapshot,
          cleanedActive.scope,
          recurrenceID,
        ) as Record<string, unknown>)
      : (buildCreateEventBody(fields) as Record<string, unknown>);

  if (cleanedActive.variant === 'edit' && Object.keys(body).length === 0) {
    return closeActiveToIdle(state);
  }

  const ask = evaluateSaveInvitationAsk({
    action: cleanedActive.variant === 'edit' ? 'edit' : 'create',
    context: state.context,
    calendarID: fields.calendar_id,
    draft: fields,
    snapshot: cleanedActive.snapshot,
    scope: cleanedActive.scope,
    recurrenceID,
    body,
  });
  if (ask && !(ask.senders.status === 'ready' && ask.senders.senders.length === 0)) {
    return openInviteStep(state, {
      from: cleanedActive.variant === 'edit' ? 'edit' : 'create',
      selection: cleanedActive.selection,
      snapshot: cleanedActive.snapshot,
      scope: cleanedActive.scope,
      plan: ask.plan,
      senders: ask.senders,
      returnState: cleanedActive,
    });
  }

  return commitEditorSave(state, cleanedActive, cleanedActive, newRetryKey);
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
      activeInstanceID: state.activeInstanceID + 1,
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
      activeInstanceID: state.activeInstanceID + 1,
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
      activeInstanceID: state.activeInstanceID + 1,
      replacePrompt: null,
      ...clearRetryKeys(state),
      ...bumpFocus(state, 'title'),
    },
    intents: [],
  };
}

function syncSelectionFromResponse(
  selection: CalendarEvent,
  updated: CalendarEventDocument | undefined,
): CalendarEvent {
  if (!updated || updated.id !== selection.id) return selection;
  return {
    ...selection,
    etag: updated.etag,
    ...(updated.participation !== undefined ? { participation: updated.participation } : {}),
    ...(updated.has_guests !== undefined ? { has_guests: updated.has_guests } : {}),
  };
}

function submitEditScopeTimeChange(
  state: CalendarEventSessionState,
  active: EditScopeActiveState,
): CalendarSessionTransition {
  if (!active.timeChange) return { state, intents: [] };
  const calendarID = active.snapshot?.calendar_id ?? active.selection.calendar_id;
  if (isCalendarEventReadOnly(calendarID, state.context.calendars)) {
    return { state, intents: [] };
  }
  if (!active.snapshot || isStaleOccurrenceSelection(active.selection, active.snapshot)) {
    return {
      state: active.waitingForSenders
        ? { ...state, active: { ...active, waitingForSenders: false } }
        : state,
      intents: [],
    };
  }
  if (active.seriesLocked && active.scope === 'series') {
    return {
      state: active.waitingForSenders
        ? { ...state, active: { ...active, waitingForSenders: false } }
        : state,
      intents: [],
    };
  }
  if (active.snapshot.calendar_id !== active.selection.calendar_id) {
    return {
      state: {
        ...state,
        active: {
          ...active,
          waitingForSenders: false,
          error: 'This event changed. Try again with its latest time.',
          conflictStale: true,
        },
        ...bumpFocus(state, 'error'),
      },
      intents: [
        {
          kind: 'refetchEvent',
          eventID: active.snapshot.id,
          ...(active.selection.recurrence_id
            ? { recurrenceID: active.selection.recurrence_id }
            : {}),
        },
      ],
    };
  }
  const source = active.selection.occurrence_details
    ? { ...active.selection, ...active.selection.occurrence_details }
    : { ...active.snapshot, ...active.selection };
  try {
    gridTimingPatch(
      source,
      active.timeChange,
      state.context.timezone,
      active.scope === 'series' ? active.snapshot : undefined,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not change this event’s time.';
    return {
      state: {
        ...state,
        active: { ...active, waitingForSenders: false, error: message, conflictStale: false },
        ...bumpFocus(state, 'error'),
      },
      intents: [],
    };
  }

  const evaluated = evaluateGridTimeChangeInvitation({
    context: state.context,
    selection: active.selection,
    snapshot: active.snapshot,
    scope: active.scope,
  });
  if (evaluated.isLocalSentInvitation && evaluated.plan) {
    if (evaluated.senders.status === 'loading') {
      // Wait for sending identities to settle before deciding between invite vs quiet no-sender save.
      return {
        state: {
          ...state,
          active: { ...active, waitingForSenders: true, error: '', conflictStale: false },
        },
        intents: [],
      };
    }
    if (evaluated.senders.status === 'ready' && evaluated.senders.senders.length === 0) {
      return dispatchCommitGridTimeChange(
        state,
        { ...active, waitingForSenders: false },
        {
          selection: active.selection,
          snapshot: active.snapshot,
          timeChange: active.timeChange,
          scope: active.scope,
          noUsableSender: true,
        },
      );
    }
    return openInviteStep(state, {
      from: 'gridTimeChange',
      selection: active.selection,
      snapshot: active.snapshot,
      organizer: evaluated.organizer,
      scope: active.scope,
      plan: evaluated.plan,
      senders: evaluated.senders,
      gridTimeChange: {
        selection: active.selection,
        snapshot: active.snapshot,
        timeChange: active.timeChange,
        scope: active.scope,
      },
      returnState: { ...active, waitingForSenders: false, error: '', conflictStale: false },
    });
  }

  return dispatchCommitGridTimeChange(
    state,
    { ...active, waitingForSenders: false },
    {
      selection: active.selection,
      snapshot: active.snapshot,
      timeChange: active.timeChange,
      scope: active.scope,
      noUsableSender: false,
    },
  );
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
  const clearedDraft =
    state.preservedDraft !== null && nextPreserved === null ? state.preservedDraft : undefined;
  const baseClosed = closeActiveToIdle({
    ...state,
    preservedDraft: nextPreserved,
    pendingDraftTarget: null,
    pendingNonDraftTarget: null,
  });
  return {
    state: baseClosed.state,
    intents: [
      { kind: 'scheduleDelete', item, ...(clearedDraft ? { clearedDraft } : {}) },
      ...baseClosed.intents,
    ],
  };
}

function commitScheduledDelete(
  state: CalendarEventSessionState,
  active: DeleteActiveState,
  followingTasksAction?: 'keep' | 'delete',
  invitations?: EventInvitationSending,
): CalendarSessionTransition {
  const recurrenceID = active.selection.recurrence_id;
  const scoped = Boolean(active.snapshot.recurring && recurrenceID);
  const wholeSeries = Boolean(active.snapshot.recurring && (!scoped || active.scope === 'series'));
  const followingTaskCount = active.snapshot.following_task_count ?? 0;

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
    ...(invitations
      ? {
          sendFrom: invitations.from,
          ...(invitations.to ? { sendTo: [...invitations.to] } : {}),
        }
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

  const ask = evaluateSaveInvitationAsk({
    action: 'delete',
    context: state.context,
    calendarID: active.snapshot.calendar_id,
    snapshot: active.snapshot,
    scope: active.scope,
    recurrenceID,
  });
  if (ask && !(ask.senders.status === 'ready' && ask.senders.senders.length === 0)) {
    return openInviteStep(state, {
      from: 'delete',
      selection: active.selection,
      snapshot: active.snapshot,
      scope: active.scope,
      plan: ask.plan,
      senders: ask.senders,
      followingTasksAction,
      returnState: active,
    });
  }

  return commitScheduledDelete(state, active, followingTasksAction);
}

function executeConfirmInvite(
  state: CalendarEventSessionState,
  active: InviteActiveState,
  send: boolean,
  newRetryKey: () => string,
): CalendarSessionTransition {
  let invitations: EventInvitationSending | undefined;
  if (send) {
    const freshAsk = recomputeInviteAsk(active, active.returnState, active.snapshot, state.context);
    if (freshAsk) {
      if (freshAsk.senders.status !== 'ready') {
        return { state, intents: [] };
      }
      const chosenSender = freshAsk.senders.senders.some((s) => s.id === active.senderID)
        ? active.senderID
        : (defaultSender(freshAsk.senders.senders)?.id ?? '');
      if (!chosenSender) {
        return { state, intents: [] };
      }
      const recipients = planRecipients(freshAsk.plan);
      if (recipients.length > 0) {
        invitations = { from: chosenSender, to: recipients };
      }
    }
  }

  if (active.from === 'delete') {
    if (active.returnState?.kind !== 'delete') return { state, intents: [] };
    return commitScheduledDelete(
      state,
      active.returnState,
      active.followingTasksAction,
      invitations,
    );
  }

  if (active.from === 'gridTimeChange') {
    if (!active.gridTimeChange) return { state, intents: [] };
    const { selection, snapshot, timeChange, scope } = active.gridTimeChange;
    const organizer = active.organizer ?? snapshot.organizer;
    const resolved = resolveUsableSenders(state.context, organizer);
    const noUsableSender = !send && resolved.status === 'ready' && resolved.senders.length === 0;
    return dispatchCommitGridTimeChange(state, active, {
      selection,
      snapshot,
      timeChange,
      scope,
      invitations,
      noUsableSender,
    });
  }

  if (active.returnState?.kind === 'quickForm') {
    return commitQuickEditPatch(state, active, active.returnState, invitations);
  }
  if (active.returnState?.kind === 'editor') {
    return commitEditorSave(state, active, active.returnState, newRetryKey, invitations);
  }
  return { state, intents: [] };
}

function evaluateGridTimeChangePreflight(
  state: CalendarEventSessionState,
): CalendarSessionTransition {
  if (state.active.kind !== 'gridTimeChangePending' || state.pendingOp !== null) {
    return { state, intents: [] };
  }
  const active = state.active;
  const { context } = state;

  const failToIdle = (message: string, refetch?: { eventID: string; recurrenceID?: string }) => {
    const closed = closeActiveToIdle(state, { clearDeepLink: false });
    const intents: CalendarSessionIntent[] = [
      { kind: 'showToast', message, tone: 'error' },
      ...(refetch
        ? [
            {
              kind: 'refetchEvent' as const,
              eventID: refetch.eventID,
              ...(refetch.recurrenceID ? { recurrenceID: refetch.recurrenceID } : {}),
            },
          ]
        : []),
      ...closed.intents,
    ];
    return { state: closed.state, intents };
  };

  if (active.detailsStatus === 'error') {
    const err = context.detailsError;
    const message =
      err?.message ||
      (err?.status === 404
        ? 'This event no longer exists.'
        : err?.status === 412
          ? 'This event changed. Try again with its latest time.'
          : 'Could not load event details.');
    return failToIdle(
      message,
      err?.status === 412
        ? { eventID: active.selection.id, recurrenceID: active.selection.recurrence_id }
        : undefined,
    );
  }

  if (
    !active.snapshot ||
    active.detailsStatus === 'loading' ||
    active.detailsStatus === 'refetching'
  ) {
    return { state, intents: [] };
  }

  const { selection, snapshot, timeChange } = active;

  // 412 stale precondition check before any prompt opens.
  if (snapshot.etag !== selection.etag || snapshot.calendar_id !== selection.calendar_id) {
    return failToIdle('This event changed. Try again with its latest time.', {
      eventID: selection.id,
      recurrenceID: selection.recurrence_id,
    });
  }

  if (isCalendarEventReadOnly(snapshot.calendar_id, context.calendars)) {
    return failToIdle('This Calendar is read only.');
  }

  // Pure up-front DST / grid-timing validation with zero network imports.
  const source = selection.occurrence_details
    ? { ...selection, ...selection.occurrence_details }
    : { ...snapshot, ...selection };
  try {
    gridTimingPatch(source, timeChange, context.timezone);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not change this event’s time.';
    return failToIdle(message);
  }

  const evaluated = evaluateGridTimeChangeInvitation({
    context,
    selection,
    snapshot,
  });

  // Wait for sending identities to settle before classifying / prompting.
  if (evaluated.senders.status === 'loading') {
    return { state, intents: [] };
  }

  if (!evaluated.isLocalSentInvitation || !evaluated.plan) {
    return dispatchCommitGridTimeChange(state, active, {
      selection,
      snapshot,
      timeChange,
      noUsableSender: false,
    });
  }

  // Never misclassify a network load failure as "no sender": open invite fallback.
  if (evaluated.senders.status === 'failed') {
    return openInviteStep(state, {
      from: 'gridTimeChange',
      selection,
      snapshot,
      organizer: evaluated.organizer,
      scope: 'series',
      plan: evaluated.plan,
      senders: evaluated.senders,
      gridTimeChange: { selection, snapshot, timeChange },
      returnState: null,
    });
  }

  if (evaluated.senders.senders.length > 0) {
    return openInviteStep(state, {
      from: 'gridTimeChange',
      selection,
      snapshot,
      organizer: evaluated.organizer,
      scope: 'series',
      plan: evaluated.plan,
      senders: evaluated.senders,
      gridTimeChange: { selection, snapshot, timeChange },
      returnState: null,
    });
  }

  // No usable sender (no outbound SMTP Mail Account or mismatched organizer):
  // save quietly without flickering `invite` and show quiet notice + Undo.
  return dispatchCommitGridTimeChange(state, active, {
    selection,
    snapshot,
    timeChange,
    noUsableSender: true,
  });
}

function submitNonDeclineResponse(
  state: CalendarEventSessionState,
  active: DetailsActiveState | RespondScopeActiveState,
  snapshot: CalendarEventDocument,
  selection: CalendarEvent,
  status: Exclude<EventResponseStatus, 'declined'>,
  responseScope: EventResponseScope | undefined,
  newRetryKey: () => string,
): CalendarSessionTransition {
  const recurrenceID = selection.recurrence_id;
  const effectiveScope: EventResponseScope | undefined = snapshot.recurring
    ? (responseScope ?? (recurrenceID ? 'occurrence' : 'series'))
    : undefined;
  const body = buildEventResponseBody(status, effectiveScope, recurrenceID);
  const { key, retryKeys, retryPayloads } = resolveRetryKey(
    state,
    'respond',
    { kind: 'rsvp', id: snapshot.id, etag: snapshot.etag, body },
    newRetryKey,
  );
  const opID = state.nextOpID;
  const nextActive: DetailsActiveState | RespondScopeActiveState =
    active.kind === 'details'
      ? {
          ...active,
          proposingCounter: false,
          counterDirty: false,
          counterStatus: '',
          error: '',
          conflictStale: false,
        }
      : { ...active, error: '', conflictStale: false };
  return {
    state: {
      ...state,
      active: nextActive,
      pendingOp: {
        opID,
        kind: 'respondToInvitation',
        deepLinkKeyAtSubmit: deepLinkKey(state.context),
        responseStatus: status,
      },
      pendingDraftTarget: null,
      pendingNonDraftTarget: {
        eventID: snapshot.id,
        ...(recurrenceID ? { recurrenceID } : {}),
      },
      retryKeys,
      retryPayloads,
      nextOpID: opID + 1,
    },
    intents: [
      {
        kind: 'respondToInvitation',
        opID,
        eventID: snapshot.id,
        etag: snapshot.etag,
        title: snapshot.summary,
        status,
        ...(effectiveScope ? { scope: effectiveScope } : {}),
        ...(effectiveScope === 'occurrence' && recurrenceID ? { recurrenceID } : {}),
        body,
        idempotencyKey: key,
      },
    ],
  };
}

function submitDeclineAction(
  state: CalendarEventSessionState,
  active: DeclineActiveState,
  notify: boolean,
  noteOverride: string | undefined,
  newRetryKey: () => string,
): CalendarSessionTransition {
  const { snapshot, selection } = active;
  if (
    isCalendarEventReadOnly(snapshot.calendar_id, state.context.calendars) ||
    isStaleOccurrenceSelection(selection, snapshot)
  ) {
    return { state, intents: [] };
  }
  const providerSynced = isCalendarProviderSynced(snapshot.calendar_id, state.context.calendars);
  const notifyCap = canNotifyOnLocalDecline({
    providerSynced,
    attendeeStatuses: snapshot.attendee_statuses,
    accounts: state.context.accounts,
    identities: state.context.identities,
    counterBlockedReason: snapshot.counter_blocked_reason,
  });
  if (notify && !notifyCap.canNotify) {
    return { state, intents: [] };
  }

  const recurrenceID = selection.recurrence_id;
  const effectiveScope: EventResponseScope | undefined = snapshot.recurring
    ? recurrenceID
      ? active.scope
      : 'series'
    : undefined;
  const trimmedNote = notify ? (noteOverride ?? '').trim() : '';
  const declineOptions: EventDeclineOptions = notify
    ? { notify: true, ...(trimmedNote ? { comment: trimmedNote } : {}) }
    : { notify: false };
  const followingTaskCount = snapshot.following_task_count ?? 0;
  const effectiveFollowingTasks =
    active.origin === 'delete' &&
    followingTaskCount > 0 &&
    (!snapshot.recurring || effectiveScope === 'series')
      ? active.followingTasksAction
      : undefined;

  const opKey: IdempotentOpKey = active.origin === 'delete' ? 'declineOnDelete' : 'respond';
  const retryPayload = {
    kind: active.origin,
    id: snapshot.id,
    scope: effectiveScope,
    recurrenceID: effectiveScope === 'occurrence' ? recurrenceID : undefined,
    decline: declineOptions,
    followingTasks: effectiveFollowingTasks,
  };
  const { key, retryKeys, retryPayloads } = resolveRetryKey(
    state,
    opKey,
    retryPayload,
    newRetryKey,
  );
  const opID = state.nextOpID;
  const declineTarget = {
    eventID: snapshot.id,
    scope: effectiveScope,
    recurrenceID: effectiveScope === 'occurrence' ? recurrenceID : undefined,
  };

  if (active.origin === 'delete') {
    const item: ScheduledEventDelete = {
      id: snapshot.id,
      etag: snapshot.etag,
      title: snapshot.summary,
      ...(effectiveScope ? { scope: effectiveScope } : {}),
      ...(effectiveScope === 'occurrence' && recurrenceID ? { recurrenceID } : {}),
      ...(effectiveFollowingTasks ? { followingTasksAction: effectiveFollowingTasks } : {}),
      decline: declineOptions,
      idempotencyKey: key,
    };
    return {
      state: {
        ...state,
        active: { ...active, error: '', conflictStale: false },
        pendingOp: {
          opID,
          kind: 'declineOnDelete',
          deepLinkKeyAtSubmit: deepLinkKey(state.context),
          declineTarget,
        },
        pendingDraftTarget: null,
        pendingNonDraftTarget: {
          eventID: snapshot.id,
          ...(recurrenceID ? { recurrenceID } : {}),
        },
        retryKeys,
        retryPayloads,
        nextOpID: opID + 1,
      },
      intents: [{ kind: 'declineOnDelete', opID, item }],
    };
  }

  const body = buildEventResponseBody('declined', effectiveScope, recurrenceID, declineOptions);
  return {
    state: {
      ...state,
      active: { ...active, error: '', conflictStale: false },
      pendingOp: {
        opID,
        kind: 'respondToInvitation',
        deepLinkKeyAtSubmit: deepLinkKey(state.context),
        responseStatus: 'declined',
        declineTarget,
      },
      pendingDraftTarget: null,
      pendingNonDraftTarget: {
        eventID: snapshot.id,
        ...(recurrenceID ? { recurrenceID } : {}),
      },
      retryKeys,
      retryPayloads,
      nextOpID: opID + 1,
    },
    intents: [
      {
        kind: 'respondToInvitation',
        opID,
        eventID: snapshot.id,
        etag: snapshot.etag,
        title: snapshot.summary,
        status: 'declined',
        ...(effectiveScope ? { scope: effectiveScope } : {}),
        ...(effectiveScope === 'occurrence' && recurrenceID ? { recurrenceID } : {}),
        body,
        idempotencyKey: key,
      },
    ],
  };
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
    const ownEmails = collectContextOwnEmails(state.context);
    if (canDeleteEventImmediately(snapshot, ownEmails)) {
      return executeImmediateDelete(
        state,
        { id: snapshot.id, etag: snapshot.etag, title: snapshot.summary },
        { eventID: snapshot.id },
      );
    }
    if (needsDeclinePromptOnDelete(snapshot, ownEmails)) {
      const declineState: DeclineActiveState = {
        kind: 'decline',
        origin: 'delete',
        selection: details.selection,
        snapshot,
        scope: details.selection.recurrence_id ? 'occurrence' : 'series',
        showNote: false,
        note: '',
        followingTasksAction: 'keep',
        startAction:
          options.fromStartAction && details.startAction === 'delete' ? 'delete' : undefined,
        error: '',
        conflictStale: false,
      };
      return {
        state: {
          ...state,
          active: declineState,
          replacePrompt: null,
          ...clearRetryKeys(state, 'declineOnDelete'),
          ...bumpFocus(state, 'cancel-button'),
        },
        intents: [],
      };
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

function requestDetailsDelete(
  state: CalendarEventSessionState,
  details: DetailsActiveState,
): CalendarSessionTransition {
  const calendarID = details.snapshot?.calendar_id ?? details.selection.calendar_id;
  const rules = getSessionEventRules(calendarID, state.context.calendars);
  if (
    rules.readOnly ||
    details.detailsStatus === 'error' ||
    isStaleOccurrenceSelection(details.selection, details.snapshot)
  ) {
    return { state, intents: [] };
  }
  if (!details.snapshot || details.detailsStatus !== 'ready') {
    return {
      state: {
        ...state,
        active: { ...details, deleteQueued: true },
      },
      intents: [],
    };
  }
  return openDetailsAction(state, details, 'delete');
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
  pendingOp: CalendarEventSessionState['pendingOp'],
): CalendarSessionActiveState {
  // Only apply a snapshot explicitly carried by the incoming context patch so
  // unrelated syncContext updates (e.g. `today`) never roll back a newer snapshot.
  const fresh = patch?.snapshot ?? undefined;
  const ownEmails = collectContextOwnEmails(context);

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
    const participationChanged = Boolean(
      matched && active.snapshot && matched.participation !== active.snapshot.participation,
    );
    const counterDisallowed = Boolean(matched && !matched.can_counter && active.proposingCounter);
    const nextDeleteQueued = nextStatus === 'error' ? false : active.deleteQueued;
    if (
      nextSnapshot === active.snapshot &&
      nextStatus === active.detailsStatus &&
      !etagChanged &&
      !participationChanged &&
      !counterDisallowed &&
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
      ...(participationChanged ? { editingRSVP: false, inlineScope: 'occurrence' as const } : {}),
      ...(counterDisallowed ? { proposingCounter: false, counterDirty: false } : {}),
    };
  }
  if (active.kind === 'gridTimeChangePending') {
    const matched = fresh && fresh.id === active.selection.id ? fresh : undefined;
    const nextSnapshot = matched ?? active.snapshot;
    const nextStatus: DetailsReadStatus =
      patch?.detailsStatus !== undefined
        ? patch.detailsStatus
        : matched && active.detailsStatus === 'loading'
          ? 'ready'
          : active.detailsStatus;
    if (nextSnapshot === active.snapshot && nextStatus === active.detailsStatus) {
      return active;
    }
    return {
      ...active,
      snapshot: nextSnapshot,
      detailsStatus: nextStatus,
    };
  }
  if (active.kind === 'editScope') {
    const matched = fresh && fresh.id === active.selection.id ? fresh : undefined;
    const nextStatus: DetailsReadStatus | undefined =
      patch?.detailsStatus !== undefined
        ? patch.detailsStatus
        : matched && active.detailsStatus === 'loading'
          ? 'ready'
          : active.detailsStatus;
    if (!matched && nextStatus === active.detailsStatus) return active;
    const nextSnapshot = matched ?? active.snapshot;
    const nextSeriesLocked = isSeriesLockedForGridTimeChange(nextSnapshot, active.timeChange);
    const nextScope: RecurrenceScope =
      nextSeriesLocked && active.scope === 'series' && active.selection.recurrence_id
        ? 'occurrence'
        : active.scope;
    const etagChanged = Boolean(
      matched && active.snapshot && matched.etag !== active.snapshot.etag,
    );
    return {
      ...active,
      snapshot: nextSnapshot,
      detailsStatus: nextStatus,
      seriesLocked: nextSeriesLocked,
      scope: nextScope,
      ...(etagChanged ? { conflictStale: false } : {}),
    };
  }
  if (active.kind === 'invite') {
    const organizer =
      active.from === 'create' ? undefined : (active.organizer ?? active.snapshot?.organizer);
    const resolved = resolveUsableSenders(context, organizer);
    const nextLoadFailed = resolved.status === 'failed';
    const nextSenderID =
      resolved.status === 'ready'
        ? resolved.senders.some((s) => s.id === active.senderID)
          ? active.senderID
          : (defaultSender(resolved.senders)?.id ?? '')
        : '';
    // Editor/quickForm returnStates only advance their snapshot through 412 conflict rebase
    // so form state and baseline stay locked together.
    const canAdvanceSnapshot =
      active.returnState?.kind !== 'editor' && active.returnState?.kind !== 'quickForm';
    const matched =
      canAdvanceSnapshot &&
      fresh &&
      active.snapshot &&
      fresh.id === active.snapshot.id &&
      fresh.etag !== active.snapshot.etag
        ? fresh
        : undefined;
    if (nextLoadFailed === active.loadFailed && nextSenderID === active.senderID && !matched) {
      return active;
    }
    let nextReturn: InviteReturnState = active.returnState;
    if (matched && nextReturn) {
      if (nextReturn.kind === 'delete') {
        nextReturn = { ...nextReturn, snapshot: matched, conflictStale: false };
      } else if (nextReturn.kind === 'editScope') {
        nextReturn = {
          ...nextReturn,
          snapshot: matched,
          seriesLocked: isSeriesLockedForGridTimeChange(matched, nextReturn.timeChange),
          conflictStale: false,
        };
      }
    }
    const recomputed = matched
      ? recomputeInviteAsk(active, nextReturn, matched, context)
      : undefined;
    const recomputedSenderID = recomputed
      ? recomputed.senders.status === 'ready'
        ? recomputed.senders.senders.some((s) => s.id === active.senderID)
          ? active.senderID
          : (defaultSender(recomputed.senders.senders)?.id ?? '')
        : ''
      : nextSenderID;
    return {
      ...active,
      loadFailed: recomputed ? recomputed.senders.status === 'failed' : nextLoadFailed,
      senderID: recomputedSenderID,
      ...(matched
        ? {
            snapshot: matched,
            ...(recomputed ? { plan: recomputed.plan, organizer: recomputed.organizer } : {}),
            ...(active.gridTimeChange
              ? { gridTimeChange: { ...active.gridTimeChange, snapshot: matched } }
              : {}),
            returnState: nextReturn,
            conflictStale: false,
          }
        : {}),
    };
  }
  if (active.kind === 'respondScope') {
    const matched =
      fresh && fresh.id === active.snapshot.id && fresh.etag !== active.snapshot.etag
        ? fresh
        : undefined;
    if (!matched) return active;
    return { ...active, snapshot: matched, conflictStale: false };
  }
  if (active.kind === 'decline') {
    const matched =
      fresh && fresh.id === active.snapshot.id && fresh.etag !== active.snapshot.etag
        ? fresh
        : undefined;
    const nextSnapshot = matched ?? active.snapshot;
    const scoped = Boolean(nextSnapshot.recurring && active.selection.recurrence_id);
    if (
      pendingOp === null &&
      active.origin === 'delete' &&
      scoped &&
      active.scope === 'series' &&
      patch?.seriesParticipation !== undefined &&
      !needsDeclinePromptForScope(nextSnapshot, {
        scoped: true,
        scope: 'series',
        seriesParticipation: context.seriesParticipation,
        extraSelfEmails: ownEmails,
      })
    ) {
      return {
        kind: 'delete',
        selection: active.selection,
        snapshot: nextSnapshot,
        scope: 'series',
        startAction: active.startAction,
        error: '',
        conflictStale: false,
      };
    }
    if (!matched) return active;
    return { ...active, snapshot: matched, conflictStale: false };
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
    const nextSnapshot = matched ?? active.snapshot;
    const scoped = Boolean(nextSnapshot.recurring && active.selection.recurrence_id);
    if (
      pendingOp === null &&
      scoped &&
      active.scope === 'series' &&
      patch?.seriesParticipation !== undefined &&
      isReceivedInvitation(nextSnapshot, ownEmails) &&
      needsDeclinePromptForScope(nextSnapshot, {
        scoped: true,
        scope: 'series',
        seriesParticipation: context.seriesParticipation,
        extraSelfEmails: ownEmails,
      })
    ) {
      return {
        kind: 'decline',
        origin: 'delete',
        selection: active.selection,
        snapshot: nextSnapshot,
        scope: 'series',
        showNote: false,
        note: '',
        followingTasksAction: 'keep',
        startAction: active.startAction,
        error: '',
        conflictStale: false,
      };
    }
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

  if (command.type === 'rollbackImmediateDelete') {
    if (command.draft.userID !== state.userID || hasDirtyDraft(state)) {
      return { state, intents: [] };
    }
    return {
      state: {
        ...state,
        preservedDraft: command.draft,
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
    const gridOutcome = state.pendingOp.gridOutcome;
    const responseStatus = state.pendingOp.responseStatus;
    const declineTarget = state.pendingOp.declineTarget;
    const draftTargetAtSubmit = state.pendingDraftTarget;
    const nonDraftTargetAtSubmit = state.pendingNonDraftTarget;

    const draftOwnsActive =
      draftTargetAtSubmit !== null &&
      (state.active.kind === 'editor' ||
        state.active.kind === 'quickForm' ||
        (state.active.kind === 'invite' &&
          (state.active.from === 'create' || state.active.from === 'edit'))) &&
      isSameCalendarDraftTarget(state.active.selection, draftTargetAtSubmit);
    const nonDraftOwnsActive =
      draftTargetAtSubmit === null &&
      (state.active.kind === 'details' ||
        state.active.kind === 'editScope' ||
        state.active.kind === 'gridTimeChangePending' ||
        state.active.kind === 'respondScope' ||
        state.active.kind === 'decline' ||
        (state.active.kind === 'invite' &&
          (state.active.from === 'delete' || state.active.from === 'gridTimeChange')) ||
        state.active.kind === 'duplicate' ||
        state.active.kind === 'delete');
    const opOwnsActive = draftOwnsActive || nonDraftOwnsActive;

    if (settlement.ok) {
      const nextRetry =
        opKind === 'createEvent'
          ? clearRetryKeys(state, 'create')
          : opKind === 'duplicateEvent'
            ? clearRetryKeys(state, 'duplicate')
            : opKind === 'respondToInvitation'
              ? clearRetryKeys(state, 'respond')
              : opKind === 'declineOnDelete'
                ? clearRetryKeys(state, 'declineOnDelete')
                : { retryKeys: state.retryKeys, retryPayloads: state.retryPayloads };

      // 1. In-place Accept / Maybe RSVP keeps details open (returning from respondScope if needed).
      if (opKind === 'respondToInvitation' && responseStatus !== 'declined') {
        if (
          opOwnsActive &&
          (state.active.kind === 'details' || state.active.kind === 'respondScope')
        ) {
          const fromScope = state.active.kind === 'respondScope';
          const nextSnapshot = settlement.event ?? state.active.snapshot;
          const nextSelection = syncSelectionFromResponse(state.active.selection, settlement.event);
          const nextDetails: DetailsActiveState =
            state.active.kind === 'details'
              ? {
                  ...state.active,
                  selection: nextSelection,
                  snapshot: nextSnapshot,
                  editingRSVP: false,
                  inlineScope: 'occurrence',
                  error: '',
                  conflictStale: false,
                }
              : buildDetailsState(
                  nextSelection,
                  nextSnapshot,
                  resolveReturningDetailsStatus(state.context, nextSnapshot),
                  { startActionConsumed: true },
                );
          return {
            state: {
              ...state,
              active: nextDetails,
              pendingOp: null,
              pendingDraftTarget: null,
              pendingNonDraftTarget: null,
              ...nextRetry,
              ...(fromScope ? bumpFocus(state, 'edit-rsvp-button') : {}),
            },
            intents: [],
          };
        }
        const clearedNonActive = maybeAutoResume({
          ...state,
          pendingOp: null,
          pendingDraftTarget: null,
          pendingNonDraftTarget: null,
          ...nextRetry,
        });
        return { state: clearedNonActive, intents: [] };
      }

      // 2. Propose new time keeps details open, closes the counter form, sets status, and returns focus.
      if (opKind === 'proposeNewTime') {
        if (opOwnsActive && state.active.kind === 'details') {
          return {
            state: {
              ...state,
              active: {
                ...state.active,
                selection: syncSelectionFromResponse(state.active.selection, settlement.event),
                snapshot: settlement.event ?? state.active.snapshot,
                proposingCounter: false,
                counterDirty: false,
                counterStatus: 'Time proposal sent.',
                error: '',
                conflictStale: false,
              },
              pendingOp: null,
              pendingDraftTarget: null,
              pendingNonDraftTarget: null,
              ...bumpFocus(state, 'propose-counter-button'),
            },
            intents: [],
          };
        }
        const clearedNonActive = maybeAutoResume({
          ...state,
          pendingOp: null,
          pendingDraftTarget: null,
          pendingNonDraftTarget: null,
        });
        return { state: clearedNonActive, intents: [] };
      }

      const activeSelection =
        opOwnsActive && state.active.kind !== 'idle' ? state.active.selection : null;
      const savedStartDay =
        settlement.event?.wall_start?.slice(0, 10) ??
        settlement.event?.start?.slice(0, 10) ??
        (opOwnsActive && state.active.kind === 'editor'
          ? state.active.fields.start.slice(0, 10)
          : opOwnsActive &&
              state.active.kind === 'invite' &&
              state.active.returnState?.kind === 'editor'
            ? state.active.returnState.fields.start.slice(0, 10)
            : undefined);

      // Clear preservedDraft ONLY if this mutation was saving that exact draft target,
      // or scope-aware when a decline succeeded. Never wipe an unrelated preservedDraft.
      let keepPreserved = state.preservedDraft;
      if (
        keepPreserved &&
        draftTargetAtSubmit !== null &&
        isSameCalendarDraftTarget(keepPreserved.selection, draftTargetAtSubmit)
      ) {
        keepPreserved = null;
      }
      if (keepPreserved && declineTarget) {
        keepPreserved = clearPreservedDraftForDelete(keepPreserved, declineTarget);
      }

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
      if (opKind === 'commitGridTimeChange' && gridOutcome) {
        const verb = gridOutcome.kind === 'resize' ? 'Event resized' : 'Event moved';
        if (gridOutcome.emailed) {
          intents.push({
            kind: 'showToast',
            message: `${verb} · Update sent`,
          });
        } else {
          const snapshotEtag = settlement.event?.etag ?? gridOutcome.snapshotETag;
          intents.push({
            kind: 'showToast',
            message: verb,
            ...(gridOutcome.noUsableSender ? { detail: "Attendees weren't emailed." } : {}),
            ...(!gridOutcome.recurring && gridOutcome.undoBody
              ? {
                  undo: {
                    kind: 'revertGridTimeChange' as const,
                    action: gridOutcome.kind,
                    eventID: gridOutcome.eventID,
                    etag: snapshotEtag,
                    body: gridOutcome.undoBody,
                  },
                }
              : {}),
          });
        }
      }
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
    // Preserved drafts are NEVER cleared on failed decline or failed non-draft mutations.
    const isConflict = settlement.status === 412;
    const intents: CalendarSessionIntent[] = [];
    let nextActive = state.active;
    let nextPreserved = state.preservedDraft;
    let focusError = true;
    let draftFailureStoredOnPreserved = false;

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
      (state.active.kind === 'gridTimeChangePending' ||
        (isConflict && state.active.kind === 'invite' && state.active.from === 'gridTimeChange'))
    ) {
      // Background non-recurring grid commit failed, or a 412 invalidated a grid drag's
      // starting selection/ETag/guest snapshot at the invite step: return to idle, show
      // error toast, and refetch so the User can re-drag with fresh event state.
      nextActive = { kind: 'idle' };
      focusError = false;
      intents.push({ kind: 'showToast', message: settlement.message, tone: 'error' });
      pushRefetchIfConflict(state.active.snapshot, state.active.selection);
    } else if (opOwnsActive && state.active.kind !== 'idle') {
      nextActive =
        state.active.kind === 'editor' || state.active.kind === 'duplicate'
          ? {
              ...state.active,
              error: settlement.message,
              errorCode: undefined,
              conflictStale: isConflict,
            }
          : {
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
      // Draft save failed while active is idle or viewing another target: preserve error/conflict
      // state on preservedDraft, attempt auto-resume below, and toast if it stays hidden.
      nextPreserved = {
        ...state.preservedDraft,
        error: settlement.message,
        conflictStale: isConflict,
      };
      focusError = false;
      draftFailureStoredOnPreserved = true;
      pushRefetchIfConflict(state.preservedDraft.snapshot, state.preservedDraft.selection);
    } else if (draftTargetAtSubmit === null) {
      // Non-draft mutation (Move, Duplicate, GridTimeChange, RSVP, Decline) failed after unmount or overlay closed its view.
      // Never pollute an unrelated active or preserved draft with its error; surface via toast and refetch target on 412.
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
    } else {
      // Draft save failed after the matching draft was already replaced or cleared: never drop the error silently.
      focusError = false;
      intents.push({ kind: 'showToast', message: settlement.message, tone: 'error' });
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
      baseFailed.active.kind === 'idle' ? maybeAutoResume(baseFailed) : baseFailed;

    if (draftFailureStoredOnPreserved && finalFailed.preservedDraft !== null) {
      // Failed draft could not auto-resume right now (view unmounted, overlay/deep-link active,
      // or another event open): notify explicitly via error toast while keeping the error on preservedDraft.
      intents.push({ kind: 'showToast', message: settlement.message, tone: 'error' });
    }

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
      viewMounted: command.type === 'mountView' ? true : state.viewMounted,
      context: nextContext,
      active: syncNonEditorActiveContext(
        rebaseActiveIfConflict(syncDefaultCalendarOnSettle(state.active, nextContext), nextContext),
        nextContext,
        command.context,
        state.pendingOp,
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
    if (nextState.active.kind === 'gridTimeChangePending') {
      return evaluateGridTimeChangePreflight(nextState);
    }
    if (
      nextState.active.kind === 'editScope' &&
      nextState.active.waitingForSenders &&
      nextState.pendingOp === null
    ) {
      return submitEditScopeTimeChange(nextState, nextState.active);
    }
    return { state: nextState, intents: [] };
  }

  if (command.type === 'unmountView') {
    const stashed = activeToPreserved(state.userID, state.active);
    return {
      state: {
        ...state,
        viewMounted: false,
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

  // Interactive commands only originate from a mounted Calendar view.
  const mountedState = state.viewMounted ? state : { ...state, viewMounted: true };
  state = mountedState;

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
        activeInstanceID: state.activeInstanceID + 1,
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
        return requestDetailsDelete(state, state.active);
      }
      return openDetailsAction(state, state.active, command.action);
    }

    case 'pressDeleteKey': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      return requestDetailsDelete(state, state.active);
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
      if (isCalendarEventReadOnly(command.event.calendar_id, state.context.calendars)) {
        return { state, intents: [] };
      }
      const matchedSnapshot = command.snapshot;
      const detailsStatus: DetailsReadStatus =
        command.detailsStatus ?? (matchedSnapshot ? 'ready' : 'loading');

      if (!command.event.recurring) {
        const pendingState: GridTimeChangePendingActiveState = {
          kind: 'gridTimeChangePending',
          selection: command.event,
          timeChange: command.timeChange,
          snapshot: matchedSnapshot,
          detailsStatus,
          error: '',
          conflictStale: false,
        };
        const entered: CalendarEventSessionState = {
          ...state,
          context: { ...state.context, detailsStatus, detailsError: null },
          active: pendingState,
          replacePrompt: null,
          ...clearRetryKeys(state),
        };
        return evaluateGridTimeChangePreflight(entered);
      }

      const seriesLocked = isSeriesLockedForGridTimeChange(matchedSnapshot, command.timeChange);
      const initialScope: RecurrenceScope = command.event.recurrence_id ? 'occurrence' : 'series';
      const editScopeState: EditScopeActiveState = {
        kind: 'editScope',
        selection: command.event,
        snapshot: matchedSnapshot,
        detailsStatus,
        scope: initialScope,
        seriesLocked,
        timeChange: command.timeChange,
        error: '',
        conflictStale: false,
      };
      return {
        state: {
          ...state,
          context: { ...state.context, detailsStatus, detailsError: null },
          active: editScopeState,
          activeInstanceID: state.activeInstanceID + 1,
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
          active: { ...state.active, scope: command.scope, waitingForSenders: false },
        },
        intents: [],
      };
    }

    case 'setDuplicateCalendar': {
      if (state.active.kind !== 'duplicate') return { state, intents: [] };
      const clearMissingCalendar =
        state.active.errorCode === 'missingCalendar' && Boolean(command.calendarID);
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            calendarID: command.calendarID,
            userPickedCalendar: true,
            error: clearMissingCalendar ? '' : state.active.error,
            errorCode: clearMissingCalendar ? undefined : state.active.errorCode,
          },
        },
        intents: [],
      };
    }

    case 'setDeleteScope': {
      if (state.active.kind !== 'delete') return { state, intents: [] };
      const { snapshot, selection } = state.active;
      const ownEmails = collectContextOwnEmails(state.context);
      const scoped = Boolean(snapshot.recurring && selection.recurrence_id);
      if (
        scoped &&
        isReceivedInvitation(snapshot, ownEmails) &&
        (command.scope === 'occurrence' || command.scope === 'series') &&
        needsDeclinePromptForScope(snapshot, {
          scoped: true,
          scope: command.scope,
          seriesParticipation: state.context.seriesParticipation,
          extraSelfEmails: ownEmails,
        })
      ) {
        const declineState: DeclineActiveState = {
          kind: 'decline',
          origin: 'delete',
          selection,
          snapshot,
          scope: command.scope,
          showNote: false,
          note: '',
          followingTasksAction: 'keep',
          startAction: state.active.startAction,
          error: '',
          conflictStale: false,
        };
        return {
          state: {
            ...state,
            active: declineState,
            ...clearRetryKeys(state, 'declineOnDelete'),
            ...bumpFocus(state, 'cancel-button'),
          },
          intents: [],
        };
      }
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

    case 'toggleDetailsEditRSVP': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            editingRSVP: !state.active.editingRSVP,
            ...(state.active.proposingCounter
              ? { proposingCounter: false, counterDirty: false, counterStatus: '' }
              : {}),
          },
        },
        intents: [],
      };
    }

    case 'setDetailsInlineScope': {
      if (state.active.kind !== 'details') return { state, intents: [] };
      return {
        state: {
          ...state,
          active: { ...state.active, inlineScope: command.scope },
        },
        intents: [],
      };
    }

    case 'setDetailsProposingCounter': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      if (command.open && !state.active.snapshot?.can_counter) {
        return { state, intents: [] };
      }
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            proposingCounter: command.open,
            counterDirty: command.open ? state.active.counterDirty : false,
            counterStatus: '',
          },
          ...(!command.open && command.returnFocus
            ? bumpFocus(state, 'propose-counter-button')
            : {}),
        },
        intents: [],
      };
    }

    case 'setDetailsCounterDirty': {
      if (state.active.kind !== 'details') return { state, intents: [] };
      return {
        state: {
          ...state,
          active: { ...state.active, counterDirty: command.dirty },
        },
        intents: [],
      };
    }

    case 'submitCounterProposal': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      const snapshot = state.active.snapshot;
      if (
        !snapshot ||
        !snapshot.can_counter ||
        isCalendarEventReadOnly(snapshot.calendar_id, state.context.calendars) ||
        isStaleOccurrenceSelection(state.active.selection, snapshot)
      ) {
        return { state, intents: [] };
      }
      const { calendar_id: _calendarID, ...body } = command.payload;
      const opID = state.nextOpID;
      return {
        state: {
          ...state,
          active: {
            ...state.active,
            counterStatus: '',
            error: '',
            conflictStale: false,
          },
          pendingOp: {
            opID,
            kind: 'proposeNewTime',
            deepLinkKeyAtSubmit: deepLinkKey(state.context),
          },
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
            kind: 'proposeNewTime',
            opID,
            eventID: snapshot.id,
            etag: snapshot.etag,
            body,
          },
        ],
      };
    }

    case 'respondToInvitation': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      const snapshot = state.active.snapshot;
      if (
        !snapshot ||
        isCalendarEventReadOnly(snapshot.calendar_id, state.context.calendars) ||
        isStaleOccurrenceSelection(state.active.selection, snapshot)
      ) {
        return { state, intents: [] };
      }
      const recurrenceID = state.active.selection.recurrence_id;
      if (!command.scope && needsRecurringResponseScope(snapshot, recurrenceID)) {
        const respondScopeState: RespondScopeActiveState = {
          kind: 'respondScope',
          selection: state.active.selection,
          snapshot,
          status: command.status,
          error: '',
          conflictStale: false,
        };
        return {
          state: {
            ...state,
            active: respondScopeState,
            replacePrompt: null,
            ...bumpFocus(state, 'this-event-only-button'),
          },
          intents: [],
        };
      }
      return submitNonDeclineResponse(
        state,
        state.active,
        snapshot,
        state.active.selection,
        command.status,
        command.scope,
        newRetryKey,
      );
    }

    case 'confirmRespondScope': {
      if (state.active.kind !== 'respondScope' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      const { snapshot, selection, status } = state.active;
      if (
        isCalendarEventReadOnly(snapshot.calendar_id, state.context.calendars) ||
        isStaleOccurrenceSelection(selection, snapshot)
      ) {
        return { state, intents: [] };
      }
      return submitNonDeclineResponse(
        state,
        state.active,
        snapshot,
        selection,
        status,
        command.scope,
        newRetryKey,
      );
    }

    case 'startDecline': {
      if (state.active.kind !== 'details' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      const snapshot = state.active.snapshot;
      if (
        !snapshot ||
        isCalendarEventReadOnly(snapshot.calendar_id, state.context.calendars) ||
        isStaleOccurrenceSelection(state.active.selection, snapshot)
      ) {
        return { state, intents: [] };
      }
      const recurrenceID = state.active.selection.recurrence_id;
      const initialScope: EventResponseScope =
        command.scope ??
        (needsRecurringResponseScope(snapshot, recurrenceID) ? 'occurrence' : 'series');
      const declineState: DeclineActiveState = {
        kind: 'decline',
        origin: 'rsvp',
        selection: state.active.selection,
        snapshot,
        scope: initialScope,
        showNote: false,
        note: '',
        followingTasksAction: 'keep',
        error: '',
        conflictStale: false,
      };
      return {
        state: {
          ...state,
          active: declineState,
          replacePrompt: null,
          ...clearRetryKeys(state, 'respond'),
          ...bumpFocus(state, 'cancel-button'),
        },
        intents: [],
      };
    }

    case 'setDeclineScope': {
      if (state.active.kind !== 'decline') return { state, intents: [] };
      const { snapshot, selection, origin } = state.active;
      const ownEmails = collectContextOwnEmails(state.context);
      const scoped = Boolean(snapshot.recurring && selection.recurrence_id);
      if (
        origin === 'delete' &&
        scoped &&
        !needsDeclinePromptForScope(snapshot, {
          scoped: true,
          scope: command.scope,
          seriesParticipation: state.context.seriesParticipation,
          extraSelfEmails: ownEmails,
        })
      ) {
        const delState: DeleteActiveState = {
          kind: 'delete',
          selection,
          snapshot,
          scope: command.scope,
          startAction: state.active.startAction,
          error: '',
          conflictStale: false,
        };
        return {
          state: {
            ...state,
            active: delState,
            ...clearRetryKeys(state, 'declineOnDelete'),
            ...bumpFocus(state, 'cancel-button'),
          },
          intents: [],
        };
      }
      return {
        state: {
          ...state,
          active: { ...state.active, scope: command.scope },
        },
        intents: [],
      };
    }

    case 'toggleDeclineNote': {
      if (state.active.kind !== 'decline') return { state, intents: [] };
      const nextShow = command.open ?? !state.active.showNote;
      return {
        state: {
          ...state,
          active: { ...state.active, showNote: nextShow },
          ...(nextShow ? bumpFocus(state, 'decline-note') : {}),
        },
        intents: [],
      };
    }

    case 'setDeclineNote': {
      if (state.active.kind !== 'decline') return { state, intents: [] };
      return {
        state: {
          ...state,
          active: { ...state.active, note: command.note },
        },
        intents: [],
      };
    }

    case 'setDeclineFollowingTasks': {
      if (state.active.kind !== 'decline') return { state, intents: [] };
      return {
        state: {
          ...state,
          active: { ...state.active, followingTasksAction: command.action },
        },
        intents: [],
      };
    }

    case 'confirmDecline': {
      if (state.active.kind !== 'decline' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      return submitDeclineAction(state, state.active, command.notify, command.note, newRetryKey);
    }

    case 'setInviteSender': {
      if (state.active.kind !== 'invite') return { state, intents: [] };
      return {
        state: {
          ...state,
          active: { ...state.active, senderID: command.senderID },
        },
        intents: [],
      };
    }

    case 'confirmInvite': {
      if (state.active.kind !== 'invite' || state.replacePrompt !== null) {
        return { state, intents: [] };
      }
      return executeConfirmInvite(state, state.active, command.send, newRetryKey);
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
            active.kind === 'respondScope' ||
            active.kind === 'decline' ||
            (active.kind === 'quickForm' && active.variant === 'edit')
          ) {
            if (active.selection === 'new') return closeActiveToIdle(state);
            const clearKeys =
              active.kind === 'quickForm'
                ? clearRetryKeys(state)
                : active.kind === 'respondScope'
                  ? clearRetryKeys(state, 'respond')
                  : active.kind === 'decline'
                    ? clearRetryKeys(
                        state,
                        active.origin === 'delete' ? 'declineOnDelete' : 'respond',
                      )
                    : { retryKeys: state.retryKeys, retryPayloads: state.retryPayloads };
            return {
              state: {
                ...state,
                active: buildDetailsState(
                  active.selection,
                  active.snapshot,
                  resolveReturningDetailsStatus(state.context, active.snapshot),
                  { startActionConsumed: true },
                ),
                ...clearKeys,
                ...bumpFocus(state, decision.focusTarget),
              },
              intents: [],
            };
          }
          return closeActiveToIdle(state);
        }

        case 'return-from-invite': {
          if (state.active.kind !== 'invite') return { state, intents: [] };
          return returnFromInvite(state, state.active);
        }

        case 'confirm-invite': {
          if (state.active.kind !== 'editor') return { state, intents: [] };
          return submitEditor(state, state.active, newRetryKey);
        }

        case 'validation-error': {
          if (state.active.kind !== 'editor') return { state, intents: [] };
          return applyEditorValidationIssue(state, state.active, decision.issue);
        }

        case 'auto-save': {
          if (state.active.kind !== 'editor') return { state, intents: [] };
          return submitEditor(state, state.active, newRetryKey);
        }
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
            activeInstanceID: cleared.activeInstanceID + 1,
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
      const clearMissingCalendar =
        state.active.errorCode === 'missingCalendar' && Boolean(nextFields.calendar_id);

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
            error: clearMissingCalendar ? '' : state.active.error,
            errorCode: clearMissingCalendar ? undefined : state.active.errorCode,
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
          return submitEditScopeTimeChange(state, active);
        }
        return executeOpenEdit(state, {
          event: active.selection,
          snapshot: active.snapshot,
          scope: active.scope,
          preferQuickEdit: false,
        });
      }
      if (state.active.kind === 'invite') {
        return executeConfirmInvite(state, state.active, true, newRetryKey);
      }
      if (state.active.kind === 'decline') {
        if (state.active.showNote) {
          return submitDeclineAction(state, state.active, true, state.active.note, newRetryKey);
        }
        return { state, intents: [] };
      }
      if (state.active.kind === 'duplicate') {
        const active = state.active;
        const writable = getWritableCalendars(state.context.calendars);
        if (!active.calendarID || !writable.some((cal) => cal.id === active.calendarID)) {
          return {
            state: {
              ...state,
              active: {
                ...active,
                error: 'Choose a calendar.',
                errorCode: 'missingCalendar',
              },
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
            active: { ...active, error: '', errorCode: undefined, conflictStale: false },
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
      if (
        state.active.kind === 'details' &&
        state.active.proposingCounter &&
        command.reason === 'escape-key'
      ) {
        return {
          state: {
            ...state,
            active: {
              ...state.active,
              proposingCounter: false,
              counterDirty: false,
            },
            ...bumpFocus(state, 'propose-counter-button'),
          },
          intents: [],
        };
      }
      if (state.active.kind === 'invite') {
        return returnFromInvite(state, state.active);
      }
      if (state.active.kind === 'respondScope') {
        if (command.reason === 'close-button') {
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
            ...clearRetryKeys(state, 'respond'),
            ...bumpFocus(state, 'edit-rsvp-button'),
          },
          intents: [],
        };
      }
      if (state.active.kind === 'decline') {
        if (
          state.active.startAction === 'delete' ||
          state.active.error ||
          command.reason === 'close-button'
        ) {
          return closeActiveToIdle(state);
        }
        const focusTarget: FocusTarget =
          state.active.origin === 'delete' ? 'delete-button' : 'edit-rsvp-button';
        return {
          state: {
            ...state,
            active: buildDetailsState(
              state.active.selection,
              state.active.snapshot,
              resolveReturningDetailsStatus(state.context, state.active.snapshot),
              { startActionConsumed: true },
            ),
            ...clearRetryKeys(
              state,
              state.active.origin === 'delete' ? 'declineOnDelete' : 'respond',
            ),
            ...bumpFocus(state, focusTarget),
          },
          intents: [],
        };
      }
      if (state.active.kind === 'gridTimeChangePending') {
        return closeActiveToIdle(state, { clearDeepLink: false });
      }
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
