import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import { DatePicker } from '../components/ui/date-picker';
import { Popover } from '../components/ui/popover';
import { Sheet } from '../components/ui/sheet';
import { TimeCombobox } from '../components/ui/time-combobox';
import { clockTimeToMinutes, minutesToClockTime } from '../lib/clock-time';
import { useIsPhone } from '../lib/phone';
import { isShellNavigationEvent } from '../shell/chrome';
import { formatDate, type CalendarResource, type TimeFormat } from './dates';
import {
  applyQuickStartChange,
  isPhoneQuickCreateSheetDirty,
  resolveQuickEndChange,
  validateQuickTiming,
  type CalendarEventSessionState,
  type CalendarSessionCommand,
  type CalendarSessionIntent,
  type QuickTimingValidationError,
} from './event-session';
import { LocationAutocomplete, type LocationAutocompleteHandle } from './location-autocomplete';
import { appendDismissedTitleLocationKey } from './location-logic';
import { calendarColor } from './schedule';
import type { CreateDraft } from './shared-rules';
import { TitleLocationChip } from './title-location-chip';

export type { CreateDraft };

/**
 * The short event form shared by creating on the grid and editing in the
 * event popover: title, start and end, calendar and All day.
 */
export function QuickEventForm({
  draft,
  calendars,
  format,
  pending,
  error,
  label,
  titleRef,
  pickDay = false,
  untouchedTiming,
  validateRef,
  externalTimingError,
  managedValidation = false,
  onChange,
  onFieldChange,
  onStartChange,
  onEndChange,
  onAllDayChange,
  onDismissTitleLocation,
  onStartTimeValidityChange,
  onEndTimeValidityChange,
  onSubmit,
  onMore,
  onCancel,
}: {
  draft: CreateDraft;
  calendars: readonly CalendarResource[];
  format: TimeFormat;
  pending: boolean;
  error: string;
  label: string;
  titleRef: RefObject<HTMLInputElement | null>;
  /** Shows the day as a date field, for a new event that did not start on the grid. */
  pickDay?: boolean;
  /** Original timing when quick-editing an existing event so untouched zero-duration events can still save title/calendar edits. */
  untouchedTiming?: Pick<CreateDraft, 'day' | 'start' | 'end' | 'allDay'>;
  /** Optional ref populated with a pre-submit validation callback (used by standalone callers). */
  validateRef?: RefObject<(() => boolean) | null>;
  /** Session-managed timing validation error (overrides local validation state when `managedValidation` is true). */
  externalTimingError?: QuickTimingValidationError;
  /** When true, timing validation and focus cues are owned by the Event Session. */
  managedValidation?: boolean;
  onChange?: (draft: CreateDraft) => void;
  onFieldChange?: (
    patch: Partial<
      Pick<CreateDraft, 'summary' | 'location' | 'day' | 'calendar_id' | 'dismissedTitleLocations'>
    >,
  ) => void;
  onStartChange?: (start: number) => void;
  onEndChange?: (end: number) => void;
  onAllDayChange?: (allDay: boolean) => void;
  onDismissTitleLocation?: (key: string) => void;
  onStartTimeValidityChange?: (valid: boolean) => void;
  onEndTimeValidityChange?: (valid: boolean) => void;
  onSubmit: () => void;
  onMore: () => void;
  /** Shown as a Cancel button when given. */
  onCancel?: () => void;
}) {
  const fieldId = useId();
  const dateId = `${fieldId}-date`;
  const dateLabelId = `${fieldId}-date-label`;
  const startId = `${fieldId}-start`;
  const endId = `${fieldId}-end`;
  const timingErrorId = `${fieldId}-timing-error`;
  const startTimeWrapRef = useRef<HTMLDivElement>(null);
  const endTimeWrapRef = useRef<HTMLDivElement>(null);
  const locationRef = useRef<LocationAutocompleteHandle>(null);
  const startValidRef = useRef(true);
  const endValidRef = useRef(true);
  const [localTimingError, setLocalTimingError] = useState<
    QuickTimingValidationError | undefined
  >();
  // Track desired duration independently from midnight clamping for standalone callers.
  const desiredDurationRef = useRef<number>(draft.end > draft.start ? draft.end - draft.start : 60);
  const lastOwnRangeRef = useRef<{ start: number; end: number }>({
    start: draft.start,
    end: draft.end,
  });
  const calendar = calendars.find(({ id }) => id === draft.calendar_id);
  const timingError = managedValidation ? externalTimingError : localTimingError;

  const updateField = (
    patch: Partial<
      Pick<CreateDraft, 'summary' | 'location' | 'day' | 'calendar_id' | 'dismissedTitleLocations'>
    >,
  ) => {
    if (onFieldChange) {
      onFieldChange(patch);
    } else {
      onChange?.({ ...draft, ...patch });
    }
  };

  useEffect(() => {
    if (managedValidation) return;
    if (
      draft.start !== lastOwnRangeRef.current.start ||
      draft.end !== lastOwnRangeRef.current.end
    ) {
      lastOwnRangeRef.current = { start: draft.start, end: draft.end };
      if (draft.end > draft.start) {
        desiredDurationRef.current = draft.end - draft.start;
      }
    }
  }, [draft.start, draft.end, managedValidation]);

  useEffect(() => {
    if (managedValidation) return;
    if (draft.allDay) {
      startValidRef.current = true;
      endValidRef.current = true;
      setLocalTimingError(undefined);
    } else if (
      localTimingError &&
      !validateQuickTiming({ allDay: draft.allDay, start: draft.start, end: draft.end })
    ) {
      setLocalTimingError(undefined);
    }
  }, [draft.allDay, draft.start, draft.end, localTimingError, managedValidation]);

  function setStart(start: number) {
    if (onStartChange) {
      onStartChange(start);
      return;
    }
    const next = applyQuickStartChange(start, desiredDurationRef.current);
    if (!next) return;
    lastOwnRangeRef.current = next;
    onChange?.({ ...draft, ...next });
  }

  function setEnd(end: number) {
    if (onEndChange) {
      onEndChange(end);
      return;
    }
    const next = resolveQuickEndChange(end, draft.start);
    if (next > draft.start) {
      desiredDurationRef.current = next - draft.start;
    }
    lastOwnRangeRef.current = { start: draft.start, end: next };
    onChange?.({ ...draft, end: next });
  }

  const timingUnchanged = Boolean(
    untouchedTiming &&
    draft.day === untouchedTiming.day &&
    draft.allDay === untouchedTiming.allDay &&
    draft.start === untouchedTiming.start &&
    draft.end === untouchedTiming.end,
  );

  function validateBeforeSubmit(): boolean {
    if (managedValidation) return true;
    if (!draft.allDay && !startValidRef.current) {
      startTimeWrapRef.current
        ?.querySelector<HTMLInputElement>('input.time-combobox-input')
        ?.focus();
      return false;
    }
    if (!draft.allDay && !endValidRef.current) {
      endTimeWrapRef.current?.querySelector<HTMLInputElement>('input.time-combobox-input')?.focus();
      return false;
    }
    if (!timingUnchanged) {
      const issue = validateQuickTiming(draft);
      if (issue) {
        setLocalTimingError(issue);
        const wrap = issue.field === 'start' ? startTimeWrapRef.current : endTimeWrapRef.current;
        wrap?.querySelector<HTMLInputElement>('input.time-combobox-input')?.focus();
        return false;
      }
    }
    setLocalTimingError(undefined);
    return true;
  }

  useLayoutEffect(() => {
    if (!validateRef) return;
    validateRef.current = validateBeforeSubmit;
    return () => {
      if (validateRef.current === validateBeforeSubmit) validateRef.current = null;
    };
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (!validateBeforeSubmit()) return;
    onSubmit();
  }

  const startClock = minutesToClockTime(draft.start);
  const endClock = minutesToClockTime(draft.end, { allowMidnightEnd: true });

  return (
    <form onSubmit={submit} aria-busy={pending}>
      <fieldset disabled={pending} className="calendar-event-fields" aria-label={label}>
        <label>
          Event title
          <input
            ref={titleRef}
            required
            value={draft.summary}
            maxLength={255}
            placeholder="New event"
            enterKeyHint="done"
            onChange={(event) => updateField({ summary: event.currentTarget.value })}
          />
        </label>
        <TitleLocationChip
          title={draft.summary}
          location={draft.location ?? ''}
          calendarId={draft.calendar_id}
          dismissedKeys={draft.dismissedTitleLocations}
          disabled={pending}
          onAccept={(place) => {
            updateField({ location: place });
            locationRef.current?.focusAndSuggest(place);
          }}
          onDismissKey={(key) => {
            if (onDismissTitleLocation) {
              onDismissTitleLocation(key);
            } else {
              updateField({
                dismissedTitleLocations: appendDismissedTitleLocationKey(
                  draft.dismissedTitleLocations,
                  key,
                ),
              });
            }
          }}
          onAfterDismiss={() => {
            titleRef.current?.focus();
          }}
        />
        <LocationAutocomplete
          ref={locationRef}
          compact
          value={draft.location ?? ''}
          disabled={pending}
          testID="calendar-quick-location"
          onChange={(location) => updateField({ location })}
        />
        {pickDay ? (
          <div className="calendar-field">
            <label id={dateLabelId} htmlFor={dateId}>
              Date
            </label>
            <DatePicker
              id={dateId}
              labelledBy={dateLabelId}
              popoverLabel="Choose date"
              value={draft.day}
              disabled={pending}
              size="compact"
              testID="calendar-quick-date"
              onChange={(nextDay) => {
                if (nextDay) updateField({ day: nextDay });
              }}
            />
          </div>
        ) : (
          <p className="calendar-quick-day">
            {formatDate(draft.day, { weekday: 'long', month: 'long', day: 'numeric' })}
          </p>
        )}
        {!draft.allDay && (
          <div className="calendar-quick-times">
            <div ref={startTimeWrapRef} className="calendar-field">
              <label htmlFor={startId}>Start</label>
              <TimeCombobox
                id={startId}
                popupLabel="Start time options"
                value={startClock}
                timeFormat={format}
                stepMinutes={30}
                required
                disabled={pending}
                invalid={timingError?.field === 'start'}
                describedBy={timingError?.field === 'start' ? timingErrorId : undefined}
                size="compact"
                testID="calendar-quick-start"
                onValidityChange={(valid) => {
                  startValidRef.current = valid;
                  onStartTimeValidityChange?.(valid);
                }}
                onChange={(next) => {
                  const parsed = clockTimeToMinutes(next);
                  if (parsed !== undefined) setStart(parsed);
                }}
              />
            </div>
            <span className="calendar-quick-times-sep" aria-hidden="true">
              –
            </span>
            <div ref={endTimeWrapRef} className="calendar-field">
              <label htmlFor={endId}>End</label>
              <TimeCombobox
                id={endId}
                popupLabel="End time options"
                value={endClock}
                timeFormat={format}
                stepMinutes={15}
                referenceMinutes={draft.start}
                showDuration
                allowMidnightEnd
                required
                disabled={pending}
                invalid={timingError?.field === 'end'}
                describedBy={timingError?.field === 'end' ? timingErrorId : undefined}
                size="compact"
                testID="calendar-quick-end"
                onValidityChange={(valid) => {
                  endValidRef.current = valid;
                  onEndTimeValidityChange?.(valid);
                }}
                onChange={(next) => {
                  const parsed = clockTimeToMinutes(next, { allowMidnightEnd: true });
                  if (parsed !== undefined) setEnd(parsed);
                }}
              />
            </div>
          </div>
        )}
        {timingError && (
          <p
            id={timingErrorId}
            className="calendar-event-error"
            role="alert"
            data-testid="calendar-quick-timing-error"
          >
            {timingError.message}
          </p>
        )}
        <div className="calendar-quick-row">
          <label className="calendar-quick-calendar">
            <span
              className="calendar-swatch"
              style={calendarColor(calendar?.color ?? 'transparent')}
              aria-hidden="true"
            />
            <span className="sr-only">Calendar</span>
            <select
              value={draft.calendar_id}
              onChange={(event) => updateField({ calendar_id: event.currentTarget.value })}
            >
              {calendars.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="calendar-event-all-day">
            <input
              type="checkbox"
              checked={draft.allDay}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                if (onAllDayChange) {
                  onAllDayChange(checked);
                } else {
                  onChange?.({ ...draft, allDay: checked });
                }
              }}
            />{' '}
            All day
          </label>
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="calendar-event-actions">
          <button className="secondary-button" type="button" onClick={onMore}>
            More options
          </button>
          {onCancel && (
            <button className="secondary-button" type="button" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button className="primary-button" type="submit">
            Save
          </button>
        </div>
      </fieldset>
    </form>
  );
}

/**
 * The popover beside a draft on the time grid, or a bottom sheet on a phone.
 * Bound as a thin view adapter over the Web Calendar Event Session: Enter saves,
 * Escape cancels, clicking away keeps a titled draft as an event and drops an
 * untitled one, and `replacePrompt` stays guarded without unmounting the draft.
 */
export function QuickCreate({
  session,
  dispatch,
  calendars,
  format,
  pending,
  showDay = false,
  anchor,
}: {
  session: CalendarEventSessionState;
  dispatch: (command: CalendarSessionCommand) => CalendarSessionIntent[];
  calendars: readonly CalendarResource[];
  format: TimeFormat;
  pending: boolean;
  showDay?: boolean;
  anchor?: HTMLElement | null;
}) {
  const active =
    session.active.kind === 'quickForm' && session.active.variant === 'create'
      ? session.active
      : null;
  const draft = active?.draft;
  const title = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [portalMountTick, setPortalMountTick] = useState(0);
  const lastFocusedSeqRef = useRef(0);
  // A saved draft or "More options" hands focus elsewhere; the page/editor owns it.
  const keepFocusElsewhere = useRef(false);
  const isPhone = useIsPhone();
  const dirty = pending || isPhoneQuickCreateSheetDirty(session);

  const setContainerNode = useCallback((node: HTMLDivElement | null) => {
    const wasMounted = containerRef.current !== null;
    containerRef.current = node;
    if (node && !wasMounted) {
      setPortalMountTick((tick) => tick + 1);
    }
  }, []);

  const focusCue = session.focusCue;
  useLayoutEffect(() => {
    if (!active || !containerRef.current || !focusCue || focusCue.seq === lastFocusedSeqRef.current)
      return;
    lastFocusedSeqRef.current = focusCue.seq;
    const root: ParentNode = containerRef.current;
    let target: HTMLElement | null = null;
    if (focusCue.target === 'title') {
      target = title.current;
    } else if (focusCue.target === 'start-time') {
      target = root.querySelector<HTMLElement>('[data-testid="calendar-quick-start"]');
    } else if (focusCue.target === 'end-time') {
      target = root.querySelector<HTMLElement>('[data-testid="calendar-quick-end"]');
    } else if (focusCue.target === 'error') {
      target = root.querySelector<HTMLElement>('[role="alert"]');
    }
    target?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run only when portal content mounts or a new focusCue seq arrives, never on field edits
  }, [Boolean(active), portalMountTick, focusCue?.seq]);

  const resolveAnchor = useCallback(() => {
    const pad = 8;
    const target =
      document.querySelector<HTMLElement>('.calendar-draft') ??
      (anchor?.isConnected ? anchor : null);
    if (!target) {
      return new DOMRect(window.innerWidth / 2 - 176, 96, 352, 0);
    }
    const rect = target.getBoundingClientRect();
    const scroller = target.closest<HTMLElement>('.calendar-time-scroll');
    const scrollerRect = scroller?.getBoundingClientRect();
    const headerHeight =
      scroller?.querySelector<HTMLElement>('.calendar-time-header')?.offsetHeight ?? 0;
    const minY = Math.max(pad, scrollerRect ? scrollerRect.top + headerHeight : pad);
    const maxY = Math.min(
      window.innerHeight - pad,
      scrollerRect ? scrollerRect.bottom : window.innerHeight - pad,
    );
    const clampedTop = Math.min(Math.max(rect.top, minY), Math.max(minY, maxY - 1));
    const clampedBottom = Math.min(Math.max(rect.bottom, clampedTop + 1), maxY);
    const clampedLeft = Math.min(
      Math.max(rect.left, pad),
      Math.max(pad, window.innerWidth - pad - 1),
    );
    const clampedRight = Math.min(Math.max(rect.right, clampedLeft + 1), window.innerWidth - pad);
    return new DOMRect(
      clampedLeft,
      clampedTop,
      clampedRight - clampedLeft,
      clampedBottom - clampedTop,
    );
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- draft timing fields intentionally invalidate resolveAnchor identity so Popover repositions when the draft block moves
  }, [anchor, draft?.day, draft?.start, draft?.end, draft?.allDay]);

  if (!active || !draft) return null;

  const save = () => {
    const intents = dispatch({ type: 'submit' });
    if (intents.some((intent) => intent.kind === 'optimisticQuickCreate')) {
      keepFocusElsewhere.current = true;
    }
  };
  const openMore = () => {
    keepFocusElsewhere.current = true;
    dispatch({ type: 'expandToFullEditor' });
  };
  const cancel = () => {
    keepFocusElsewhere.current = false;
    dispatch({ type: 'dismiss', reason: 'cancel' });
  };

  function closed(open: boolean, reason?: string, event?: Event) {
    if (open || pending || session.replacePrompt !== null) return;
    // Clicking or focusing the Workspace Header or Navigation Rail preserves the
    // draft for cross-Pillar navigation rather than auto-saving or dropping it.
    if (isShellNavigationEvent(reason, event)) return;
    if (reason === 'escape-key') {
      keepFocusElsewhere.current = false;
      dispatch({ type: 'dismiss', reason: 'escape-key' });
      return;
    }
    const intents = dispatch({ type: 'clickAway' });
    if (intents.some((intent) => intent.kind === 'optimisticQuickCreate')) {
      keepFocusElsewhere.current = true;
    } else if (!draft?.summary.trim()) {
      keepFocusElsewhere.current = false;
    }
  }

  function closePhoneSheet() {
    if (pending || session.replacePrompt !== null) return false;
    cancel();
  }

  const form = (
    <div ref={setContainerNode}>
      <QuickEventForm
        key={session.activeInstanceID}
        label="New event"
        titleRef={title}
        draft={draft}
        calendars={calendars}
        format={format}
        pending={pending}
        error={active.error}
        externalTimingError={active.timingError}
        managedValidation
        pickDay={isPhone || showDay}
        onFieldChange={(patch) => dispatch({ type: 'updateQuickField', patch })}
        onStartChange={(start) => dispatch({ type: 'setQuickStart', start })}
        onEndChange={(end) => dispatch({ type: 'setQuickEnd', end })}
        onAllDayChange={(allDay) => dispatch({ type: 'setQuickAllDay', allDay })}
        onDismissTitleLocation={(key) => dispatch({ type: 'dismissQuickTitleLocation', key })}
        onStartTimeValidityChange={(valid) =>
          dispatch({ type: 'setTimeInputValidity', field: 'start', valid })
        }
        onEndTimeValidityChange={(valid) =>
          dispatch({ type: 'setTimeInputValidity', field: 'end', valid })
        }
        onSubmit={save}
        onCancel={
          isPhone
            ? () => {
                if (!pending) cancel();
              }
            : undefined
        }
        onMore={openMore}
      />
    </div>
  );
  if (isPhone)
    return (
      <Sheet
        title="New event"
        testID="calendar-quick-create"
        phoneForm="sheet"
        dirty={dirty}
        initialFocus={title}
        finalFocus={() => !keepFocusElsewhere.current}
        close={closePhoneSheet}
      >
        {form}
      </Sheet>
    );
  return (
    <Popover
      label="New event"
      open
      anchor={resolveAnchor}
      side="right"
      align="start"
      sticky
      collisionAvoidance={{ side: 'flip', align: 'shift' }}
      initialFocus={title}
      finalFocus={() => !keepFocusElsewhere.current}
      onOpenChange={closed}
      className="calendar-quick-create"
      testID="calendar-quick-create"
    >
      {form}
    </Popover>
  );
}
