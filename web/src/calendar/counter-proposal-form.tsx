import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  buildCounterProposalPayload,
  counterSecondsStep,
  createCounterProposalDraft,
  switchCounterDraftScope,
  toggleCounterDraftAllDay,
  updateCounterDraftEnd,
  updateCounterDraftStart,
  validateCounterProposal,
  type CounterOriginalStatus,
  type CounterProposalDraft,
  type CounterProposalPayload,
  type CounterProposalSource,
  type CounterProposalValidationError,
  type CounterScope,
} from './counter-proposal';
import { validEventDuration } from './event-timing';
import './counter-proposal.css';

export function CounterProposalForm({
  id,
  source,
  seriesSource,
  timezone,
  calendarID,
  recurrenceID,
  allowScopeChoice = false,
  occurrenceNote,
  pending = false,
  onSubmit,
  onCancel,
}: {
  id?: string;
  source: CounterProposalSource;
  /** Series master start/end used when switching a recurring proposal to "All events". */
  seriesSource?: CounterProposalSource;
  /** Viewer's IANA time zone (or UTC) used for timed proposals. */
  timezone: string;
  /** Local Calendar to save an unsaved Mail invitation into. */
  calendarID?: string;
  /** Occurrence identity for single-occurrence recurring proposals. */
  recurrenceID?: string;
  /** Show "This event only" vs "All events" choice (Calendar recurring events). */
  allowScopeChoice?: boolean;
  /** Optional guidance note for single-occurrence Mail invitations. */
  occurrenceNote?: string;
  pending?: boolean;
  onSubmit: (payload: CounterProposalPayload) => void;
  onCancel: () => void;
}) {
  const autoID = useId();
  const formID = id ?? `${autoID}-form`;
  const headingID = `${autoID}-heading`;
  const startID = `${autoID}-start`;
  const endID = `${autoID}-end`;
  const allDayID = `${autoID}-all-day`;
  const exclusiveID = `${autoID}-exclusive`;
  const commentID = `${autoID}-comment`;
  const validationID = `${autoID}-validation`;

  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);

  const [draft, setDraft] = useState<CounterProposalDraft>(() =>
    createCounterProposalDraft(source, timezone, 'occurrence'),
  );
  const [validation, setValidation] = useState<CounterProposalValidationError | undefined>();

  const lastValidDurationRef = useRef<{ allDay: boolean; duration: number } | undefined>(undefined);

  useEffect(() => {
    const duration = validEventDuration(draft.start, draft.end, draft.allDay);
    if (duration !== undefined) {
      lastValidDurationRef.current = { allDay: draft.allDay, duration };
    }
  }, [draft.start, draft.end, draft.allDay]);

  useEffect(() => {
    startRef.current?.focus();
  }, []);

  const inputType = draft.allDay ? 'date' : 'datetime-local';

  function commitDraft(next: CounterProposalDraft) {
    setDraft(next);
    if (validation && !validateCounterProposal(next)) {
      setValidation(undefined);
    }
  }

  function handleStartChange(value: string) {
    if (pending) return;
    const currentDuration = validEventDuration(draft.start, draft.end, draft.allDay);
    const preserved =
      currentDuration ??
      (lastValidDurationRef.current?.allDay === draft.allDay ? lastValidDurationRef.current.duration : undefined);
    commitDraft(updateCounterDraftStart(draft, value, preserved));
  }

  function handleEndChange(value: string) {
    if (pending) return;
    commitDraft(updateCounterDraftEnd(draft, value));
  }

  function handleAllDayChange(checked: boolean) {
    if (pending) return;
    commitDraft(toggleCounterDraftAllDay(draft, checked));
  }

  function handleStatusChange(status: CounterOriginalStatus) {
    if (pending) return;
    setDraft((current) => ({ ...current, status }));
  }

  function handleScopeChange(scope: CounterScope) {
    if (pending) return;
    const targetSource = scope === 'series' && seriesSource ? seriesSource : source;
    const next = switchCounterDraftScope(draft, scope, targetSource, timezone);
    const nextDuration = validEventDuration(next.start, next.end, next.allDay);
    lastValidDurationRef.current = nextDuration !== undefined ? { allDay: next.allDay, duration: nextDuration } : undefined;
    commitDraft(next);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const issue = validateCounterProposal(draft);
    if (issue) {
      setValidation(issue);
      if (issue.field === 'start') {
        startRef.current?.focus();
      } else {
        endRef.current?.focus();
      }
      return;
    }
    setValidation(undefined);
    onSubmit(
      buildCounterProposalPayload(draft, {
        calendarID,
        recurrenceID,
      }),
    );
  }

  const endDescribedBy =
    [draft.allDay ? exclusiveID : undefined, validation?.field === 'end' ? validationID : undefined]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <form
      id={formID}
      className="counter-proposal-form"
      aria-labelledby={headingID}
      aria-busy={pending || undefined}
      noValidate
      data-testid="counter-proposal-form"
      onSubmit={handleSubmit}
    >
      <p id={headingID} className="counter-proposal-heading">
        Propose new time
      </p>

      {occurrenceNote && <p className="counter-proposal-hint">{occurrenceNote}</p>}

      {allowScopeChoice && recurrenceID && seriesSource && (
        <fieldset className="counter-proposal-choice-group" disabled={pending}>
          <legend>Applies to</legend>
          <div className="counter-proposal-radios">
            <label className="counter-proposal-radio">
              <input
                type="radio"
                name={`${autoID}-scope`}
                value="occurrence"
                checked={draft.scope === 'occurrence'}
                onChange={() => handleScopeChange('occurrence')}
              />
              <span>This event only</span>
            </label>
            <label className="counter-proposal-radio">
              <input
                type="radio"
                name={`${autoID}-scope`}
                value="series"
                checked={draft.scope === 'series'}
                onChange={() => handleScopeChange('series')}
              />
              <span>All events</span>
            </label>
          </div>
        </fieldset>
      )}

      <div className="counter-proposal-allday">
        <input
          id={allDayID}
          name="all_day"
          type="checkbox"
          checked={draft.allDay}
          disabled={pending}
          onChange={(event) => handleAllDayChange(event.currentTarget.checked)}
        />
        <label htmlFor={allDayID}>All day</label>
      </div>

      <div className="counter-proposal-times">
        <div className="counter-proposal-field">
          <label htmlFor={startID}>Start</label>
          <input
            ref={startRef}
            id={startID}
            name="start"
            type={inputType}
            step={counterSecondsStep(draft.allDay, draft.start)}
            required
            readOnly={pending}
            aria-disabled={pending || undefined}
            value={draft.start}
            aria-invalid={validation?.field === 'start' ? 'true' : 'false'}
            aria-describedby={validation?.field === 'start' ? validationID : undefined}
            onChange={(event) => handleStartChange(event.currentTarget.value)}
          />
        </div>
        <div className="counter-proposal-field">
          <label htmlFor={endID}>End</label>
          <input
            ref={endRef}
            id={endID}
            name="end"
            type={inputType}
            step={counterSecondsStep(draft.allDay, draft.end)}
            required
            readOnly={pending}
            aria-disabled={pending || undefined}
            value={draft.end}
            aria-invalid={validation?.field === 'end' ? 'true' : 'false'}
            aria-describedby={endDescribedBy}
            onChange={(event) => handleEndChange(event.currentTarget.value)}
          />
        </div>
      </div>

      {draft.allDay && (
        <p id={exclusiveID} className="counter-proposal-hint">
          The end date is the first day after the event.
        </p>
      )}

      {validation && (
        <p id={validationID} className="counter-proposal-error" role="alert">
          {validation.message}
        </p>
      )}

      <fieldset className="counter-proposal-choice-group" disabled={pending}>
        <legend>Your answer for the original time</legend>
        <div className="counter-proposal-radios">
          <label className="counter-proposal-radio">
            <input
              type="radio"
              name={`${autoID}-status`}
              value="tentative"
              checked={draft.status === 'tentative'}
              onChange={() => handleStatusChange('tentative')}
            />
            <span>Maybe</span>
          </label>
          <label className="counter-proposal-radio">
            <input
              type="radio"
              name={`${autoID}-status`}
              value="declined"
              checked={draft.status === 'declined'}
              onChange={() => handleStatusChange('declined')}
            />
            <span>Decline</span>
          </label>
        </div>
      </fieldset>

      <div className="counter-proposal-field">
        <label htmlFor={commentID}>Note (optional)</label>
        <textarea
          id={commentID}
          name="comment"
          rows={2}
          maxLength={2000}
          readOnly={pending}
          aria-disabled={pending || undefined}
          value={draft.comment}
          placeholder="Add a note for the organizer"
          onChange={(event) => {
            if (pending) return;
            const comment = event.currentTarget.value;
            setDraft((current) => ({ ...current, comment }));
          }}
        />
      </div>

      <div className="counter-proposal-actions">
        <button type="submit" className="primary-button" aria-disabled={pending || undefined}>
          Send proposal
        </button>
        <button
          type="button"
          className="secondary-button"
          aria-disabled={pending || undefined}
          onClick={() => {
            if (!pending) onCancel();
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
