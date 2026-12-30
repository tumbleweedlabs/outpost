import {
  areEditorFieldsDirty,
  buildCreateEventBody,
  buildEditPatchBody,
  validateEditor,
  type EditorValidationIssue,
} from './draft';
import { evaluateSaveInvitationAsk } from './invitations';
import { isCalendarEventReadOnly } from './rules';
import type { CalendarEventSessionState, FocusTarget } from './types';

export type PhoneBackEditVariant = 'quick' | 'create' | 'edit';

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
  | { kind: 'validation-error'; issue: EditorValidationIssue; rearmBack: true }
  | { kind: 'confirm-invite'; from: PhoneBackEditVariant; rearmBack: true }
  | { kind: 'auto-save'; from: PhoneBackEditVariant; rearmBack: true };

/**
 * Private Phone look Back action resolver for the Web Calendar Event Session.
 *
 * Covers the full Phone Back matrix:
 * - While pending: stays open and re-arms Back.
 * - On confirmation/scope sheets (`delete`, `editScope`, `duplicate`, `decline`, `respondScope`):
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
 *   - Steps into attendee email confirmation when saving would email guests.
 *   - Otherwise auto-saves and keeps Back armed until the async save closes.
 */
export function resolvePhoneBackAction(state: CalendarEventSessionState): PhoneBackDecision {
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
          issue: { field: 'start-time', focusTarget: 'start-time' },
          rearmBack: true,
        };
      }
      if (!fields.allDay && !active.inputValidity.end) {
        return {
          kind: 'validation-error',
          issue: { field: 'end-time', focusTarget: 'end-time' },
          rearmBack: true,
        };
      }

      const dirty = areEditorFieldsDirty(fields, active.phoneBackBaseline);
      if (!dirty) {
        return { kind: 'close-clean', clearDraft: true, rearmBack: false };
      }

      const issue = validateEditor(active, { checkTimeInputs: false });
      if (issue) {
        return { kind: 'validation-error', issue, rearmBack: true };
      }

      const recurrenceID = active.selection === 'new' ? undefined : active.selection.recurrence_id;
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
      const needsInviteConfirm = Boolean(
        ask && !(ask.senders.status === 'ready' && ask.senders.senders.length === 0),
      );

      if (needsInviteConfirm) {
        return { kind: 'confirm-invite', from: active.variant, rearmBack: true };
      }

      return { kind: 'auto-save', from: active.variant, rearmBack: true };
    }
  }
}
