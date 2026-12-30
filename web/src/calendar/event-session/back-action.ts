import {
  areEditorFieldsDirty,
  buildCreateEventBody,
  buildEditPatchBody,
  validateEditorNumericBounds,
} from './draft';
import { evaluateSaveInvitationAsk } from './invitations';
import { isCalendarEventReadOnly } from './rules';
import { validateEventDraftTiming } from './timing';
import type {
  CalendarEventSessionState,
  EventTimingValidationError,
  FocusTarget,
  NumericBoundsIssue,
} from './types';

export type PhoneBackEditVariant = 'quick' | 'create' | 'edit';

export interface PhoneBackExtensionOptions {
  /** Optional explicit override; when omitted, computed automatically from session state. */
  needsInviteConfirm?: boolean;
}

export type PhoneBackDecision =
  | { kind: 'stay'; rearmBack: true }
  | { kind: 'close-clean'; clearDraft: boolean; rearmBack: false }
  | {
      kind: 'return-to-details';
      cancelledAction: 'edit' | 'delete' | 'respond';
      focusTarget: FocusTarget;
      rearmBack: false;
    }
  | { kind: 'return-from-invite'; rearmBack: true }
  | {
      kind: 'validation-error';
      field:
        | 'summary'
        | 'start-time'
        | 'end-time'
        | 'start'
        | 'end'
        | 'recurrence-until'
        | 'recurrence-interval'
        | 'recurrence-count'
        | 'alarm'
        | 'calendar';
      focusTarget: FocusTarget;
      focusKey?: number;
      message?: string;
      timingError?: EventTimingValidationError;
      numericError?: NumericBoundsIssue;
      rearmBack: true;
    }
  | { kind: 'confirm-invite'; from: PhoneBackEditVariant; rearmBack: true }
  | { kind: 'auto-save'; from: PhoneBackEditVariant; rearmBack: true };

/**
 * Private Phone look Back action resolver for the Web Calendar Event Session.
 *
 * Covers the full non-invitation Phone Back matrix:
 * - While pending: stays open and re-arms Back.
 * - On confirmation/scope sheets (`delete`, `editScope`, `duplicate`):
 *   closes cleanly to `idle` for direct-delete (`startAction === 'delete'`),
 *   grid-drag `editScope` (`timeChange`), `duplicate`, or error states;
 *   otherwise returns to `details` with the originating button focused.
 * - On an editing page (`editor`):
 *   - Closes cleanly when read-only.
 *   - Rejects unparsed `TimeCombobox` `inputValidity` even before draft state commits.
 *   - Closes cleanly without saving when untouched against `phoneBackBaseline`
 *     (which includes external Mail seeds while omitting quick-create "More options" text).
 *   - Validates required title, required calendar, start/end ordering (skipping
 *     untouched zero-duration edits), recurrence end date, and reminder/recurrence
 *     numeric bounds with exact `focusCue`.
 *   - Steps into attendee email confirmation when #1664 sets `needsInviteConfirm`.
 *   - Otherwise auto-saves and keeps Back armed until the async save closes.
 */
export function resolvePhoneBackAction(
  state: CalendarEventSessionState,
  options: PhoneBackExtensionOptions = {},
): PhoneBackDecision {
  if (state.pendingOp !== null) {
    return { kind: 'stay', rearmBack: true };
  }

  const { active, context } = state;

  switch (active.kind) {
    case 'idle':
    case 'details':
    case 'duplicate':
    case 'gridTimeChangePending':
      return { kind: 'close-clean', clearDraft: false, rearmBack: false };

    case 'invite':
      if (active.returnState !== null) {
        return { kind: 'return-from-invite', rearmBack: true };
      }
      return { kind: 'close-clean', clearDraft: false, rearmBack: false };

    case 'respondScope':
      return {
        kind: 'return-to-details',
        cancelledAction: 'respond',
        focusTarget: 'edit-rsvp-button',
        rearmBack: false,
      };

    case 'decline':
      if (active.startAction === 'delete' || Boolean(active.error)) {
        return { kind: 'close-clean', clearDraft: false, rearmBack: false };
      }
      return {
        kind: 'return-to-details',
        cancelledAction: active.origin === 'delete' ? 'delete' : 'respond',
        focusTarget: active.origin === 'delete' ? 'delete-button' : 'edit-rsvp-button',
        rearmBack: false,
      };

    case 'delete':
      if (active.startAction === 'delete' || Boolean(active.error)) {
        return { kind: 'close-clean', clearDraft: false, rearmBack: false };
      }
      return {
        kind: 'return-to-details',
        cancelledAction: 'delete',
        focusTarget: 'delete-button',
        rearmBack: false,
      };

    case 'editScope':
      if (Boolean(active.timeChange) || Boolean(active.error)) {
        return { kind: 'close-clean', clearDraft: false, rearmBack: false };
      }
      return {
        kind: 'return-to-details',
        cancelledAction: 'edit',
        focusTarget: 'edit-button',
        rearmBack: false,
      };

    case 'quickForm':
      if (active.variant === 'edit') {
        return {
          kind: 'return-to-details',
          cancelledAction: 'edit',
          focusTarget: 'edit-button',
          rearmBack: false,
        };
      }
      return { kind: 'close-clean', clearDraft: true, rearmBack: false };

    case 'editor': {
      const eventCalendarID =
        active.variant === 'edit'
          ? (active.snapshot?.calendar_id ??
            (active.selection !== 'new' ? active.selection.calendar_id : ''))
          : '';
      const readOnly =
        active.variant === 'edit' && isCalendarEventReadOnly(eventCalendarID, context.calendars);
      if (readOnly) {
        return { kind: 'close-clean', clearDraft: true, rearmBack: false };
      }

      const { fields } = active;

      if (!fields.allDay && !active.inputValidity.start) {
        return {
          kind: 'validation-error',
          field: 'start-time',
          focusTarget: 'start-time',
          rearmBack: true,
        };
      }
      if (!fields.allDay && !active.inputValidity.end) {
        return {
          kind: 'validation-error',
          field: 'end-time',
          focusTarget: 'end-time',
          rearmBack: true,
        };
      }

      const dirty = areEditorFieldsDirty(fields, active.phoneBackBaseline);
      if (!dirty) {
        return { kind: 'close-clean', clearDraft: true, rearmBack: false };
      }

      if (fields.summary.trim() === '') {
        return {
          kind: 'validation-error',
          field: 'summary',
          focusTarget: 'title',
          message: 'Enter an event title.',
          rearmBack: true,
        };
      }

      const recurrenceID = active.selection === 'new' ? undefined : active.selection.recurrence_id;
      const scoped = Boolean(active.snapshot?.recurring && recurrenceID);
      const calendarRequired = !scoped || active.scope !== 'occurrence';
      if (calendarRequired && !fields.calendar_id) {
        return {
          kind: 'validation-error',
          field: 'calendar',
          focusTarget: 'calendar',
          message: 'Choose a calendar.',
          rearmBack: true,
        };
      }

      const timingUntouched =
        active.variant === 'edit' &&
        fields.allDay === active.dirtyBaseline.allDay &&
        fields.start === active.dirtyBaseline.start &&
        fields.end === active.dirtyBaseline.end;

      if (!timingUntouched) {
        const timingError = validateEventDraftTiming(fields);
        if (timingError) {
          const startDate = fields.start.slice(0, 10);
          const endDate = fields.end.slice(0, 10);
          const sameTimedDay =
            !fields.allDay && Boolean(startDate && (!endDate || endDate === startDate));
          const focusTarget: FocusTarget =
            timingError.field === 'start' ? 'start-date' : sameTimedDay ? 'end-time' : 'end-date';
          return {
            kind: 'validation-error',
            field: timingError.field,
            focusTarget,
            timingError,
            rearmBack: true,
          };
        }
      }

      if (
        fields.recurrence?.until &&
        fields.start &&
        fields.recurrence.until < fields.start.slice(0, 10)
      ) {
        return {
          kind: 'validation-error',
          field: 'recurrence-until',
          focusTarget: 'recurrence-until',
          message: 'Last repeat date must be on or after the start date.',
          rearmBack: true,
        };
      }

      const numericError = validateEditorNumericBounds(fields);
      if (numericError) {
        const focusTarget: FocusTarget =
          numericError.field === 'alarm' ? 'alarm' : numericError.field;
        return {
          kind: 'validation-error',
          field: numericError.field,
          focusTarget,
          ...(numericError.field === 'alarm' ? { focusKey: numericError.key } : {}),
          message: numericError.message,
          numericError,
          rearmBack: true,
        };
      }

      let needsInviteConfirm = options.needsInviteConfirm;
      if (needsInviteConfirm === undefined) {
        const body: Record<string, unknown> =
          active.variant === 'edit' && active.snapshot
            ? (buildEditPatchBody(
                fields,
                active.dirtyBaseline,
                active.snapshot,
                active.scope,
                recurrenceID,
              ) as Record<string, unknown>)
            : (buildCreateEventBody(fields) as Record<string, unknown>);
        const ask =
          active.variant === 'edit' && Object.keys(body).length === 0
            ? undefined
            : evaluateSaveInvitationAsk({
                action: active.variant === 'edit' ? 'edit' : 'create',
                context,
                calendarID: fields.calendar_id,
                draft: fields,
                snapshot: active.snapshot,
                scope: active.scope,
                recurrenceID,
                body,
              });
        needsInviteConfirm = Boolean(
          ask && !(ask.senders.status === 'ready' && ask.senders.senders.length === 0),
        );
      }

      if (needsInviteConfirm) {
        return { kind: 'confirm-invite', from: active.variant, rearmBack: true };
      }

      return { kind: 'auto-save', from: active.variant, rearmBack: true };
    }
  }
}
