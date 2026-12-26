import type { FormEvent, ReactNode, Ref } from 'react';
import './invitation-rsvp.css';

export const INVITATION_DECLINE_CALDAV_NOTE =
  'Outpost asks your CalDAV server not to notify the organizer, though some CalDAV servers still send notifications.';

export interface InvitationDeclineTestIDs {
  panel?: string;
  noSMTP?: string;
  send?: string;
  withNote?: string;
  noteBox?: string;
  noteInput?: string;
  noteSubmit?: string;
  silent?: string;
  caldavNote?: string;
  cancel?: string;
}

/**
 * Shared compact answered-RSVP status pill + "Edit RSVP" button row used by
 * both Calendar EventDialog and Mail InviteCard (ADR-0038).
 */
export function InvitationAnsweredRow({
  status,
  statusLabel,
  statusID,
  statusTestID,
  canEdit = true,
  editing,
  editPanelID,
  editButtonRef,
  editTestID,
  pending = false,
  onToggleEdit,
  trailing,
}: {
  status?: string;
  statusLabel: string;
  statusID?: string;
  statusTestID?: string;
  canEdit?: boolean;
  editing: boolean;
  editPanelID: string;
  editButtonRef?: Ref<HTMLButtonElement>;
  editTestID?: string;
  pending?: boolean;
  onToggleEdit: () => void;
  trailing?: ReactNode;
}) {
  return (
    <div className="ui-rsvp-summary">
      <div className="ui-rsvp-status-row">
        <span
          id={statusID}
          className="ui-rsvp-status"
          data-status={status}
          data-testid={statusTestID}
        >
          {statusLabel}
        </span>
        {canEdit && (
          <button
            ref={editButtonRef}
            type="button"
            className="secondary-button ui-rsvp-edit-btn"
            aria-expanded={editing}
            aria-controls={editing ? editPanelID : undefined}
            data-testid={editTestID}
            disabled={pending}
            onClick={onToggleEdit}
          >
            Edit RSVP
          </button>
        )}
      </div>
      {trailing}
    </div>
  );
}

/**
 * Shared Outlook-style three-choice invitation decline controls (Decline & send,
 * Decline with a note… with 2,000-character inline textarea, Decline without
 * notifying, no-SMTP notice, and CalDAV Server advisory) used inside both
 * Calendar EventDialog and Mail InviteCard (ADR-0038).
 */
export function InvitationDeclineChoices({
  noteID,
  canNotify,
  noSMTPNote,
  isCalDAVSynced = false,
  pending,
  showNote,
  note,
  noteRef,
  onToggleNote,
  onNoteChange,
  onDeclineSend,
  onDeclineSilent,
  testIDs = {},
}: {
  noteID: string;
  canNotify: boolean;
  noSMTPNote?: string;
  isCalDAVSynced?: boolean;
  pending: boolean;
  showNote: boolean;
  note: string;
  noteRef?: Ref<HTMLTextAreaElement>;
  onToggleNote: () => void;
  onNoteChange: (value: string) => void;
  onDeclineSend: () => void;
  onDeclineSilent: () => void;
  testIDs?: InvitationDeclineTestIDs;
}) {
  return (
    <>
      {!canNotify && noSMTPNote && (
        <p className="ui-decline-inline-note" role="note" data-testid={testIDs.noSMTP}>
          {noSMTPNote}
        </p>
      )}
      <div className="ui-decline-options" role="group" aria-label="Decline options">
        <button
          type="button"
          className="secondary-button ui-decline-option-btn"
          data-testid={testIDs.send}
          disabled={pending || !canNotify}
          onClick={onDeclineSend}
        >
          Decline &amp; send
        </button>
        <button
          type="button"
          className="secondary-button ui-decline-option-btn"
          data-testid={testIDs.withNote}
          aria-expanded={showNote}
          disabled={pending || !canNotify}
          onClick={onToggleNote}
        >
          Decline with a note…
        </button>
        {showNote && canNotify && (
          <div className="ui-decline-note-box" data-testid={testIDs.noteBox}>
            <div className="ui-decline-field">
              <label htmlFor={noteID}>Note to organizer</label>
              <textarea
                ref={noteRef}
                id={noteID}
                name="comment"
                rows={3}
                maxLength={2000}
                readOnly={pending}
                aria-disabled={pending || undefined}
                placeholder="Add an optional note…"
                data-testid={testIDs.noteInput}
                value={note}
                onChange={(event) => {
                  if (!pending) onNoteChange(event.currentTarget.value);
                }}
              />
            </div>
            <div className="ui-decline-note-actions">
              <button
                type="submit"
                className="primary-button"
                data-tone="danger"
                data-testid={testIDs.noteSubmit}
                disabled={pending}
              >
                Send decline
              </button>
            </div>
          </div>
        )}
        <button
          type="button"
          className="secondary-button ui-decline-option-btn"
          data-testid={testIDs.silent}
          disabled={pending}
          onClick={onDeclineSilent}
        >
          Decline without notifying
        </button>
        {isCalDAVSynced && (
          <p className="ui-decline-inline-note" role="note" data-testid={testIDs.caldavNote}>
            {INVITATION_DECLINE_CALDAV_NOTE}
          </p>
        )}
      </div>
    </>
  );
}

/**
 * Self-contained inline decline form panel wrapping InvitationDeclineChoices
 * with a heading, Trash retention description, and Cancel button.
 */
export function InvitationDeclinePanel({
  id,
  headingID,
  noteID,
  heading,
  description,
  canNotify,
  noSMTPNote,
  isCalDAVSynced = false,
  pending,
  showNote,
  note,
  noteRef,
  onToggleNote,
  onNoteChange,
  onDeclineSend,
  onDeclineNoteSubmit,
  onDeclineSilent,
  onCancel,
  testIDs = {},
}: {
  id: string;
  headingID: string;
  noteID: string;
  heading: string;
  description: string;
  canNotify: boolean;
  noSMTPNote?: string;
  isCalDAVSynced?: boolean;
  pending: boolean;
  showNote: boolean;
  note: string;
  noteRef?: Ref<HTMLTextAreaElement>;
  onToggleNote: () => void;
  onNoteChange: (value: string) => void;
  onDeclineSend: () => void;
  onDeclineNoteSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onDeclineSilent: () => void;
  onCancel: () => void;
  testIDs?: InvitationDeclineTestIDs;
}) {
  return (
    <form
      id={id}
      className="ui-decline-panel"
      aria-labelledby={headingID}
      aria-busy={pending || undefined}
      data-testid={testIDs.panel}
      onSubmit={onDeclineNoteSubmit}
    >
      <div className="ui-decline-panel-header">
        <p id={headingID} className="ui-decline-heading">
          {heading}
        </p>
        <p className="ui-decline-description">{description}</p>
      </div>
      <InvitationDeclineChoices
        noteID={noteID}
        canNotify={canNotify}
        noSMTPNote={noSMTPNote}
        isCalDAVSynced={isCalDAVSynced}
        pending={pending}
        showNote={showNote}
        note={note}
        noteRef={noteRef}
        onToggleNote={onToggleNote}
        onNoteChange={onNoteChange}
        onDeclineSend={onDeclineSend}
        onDeclineSilent={onDeclineSilent}
        testIDs={testIDs}
      />
      <div className="ui-decline-footer">
        <button
          type="button"
          className="secondary-button"
          data-testid={testIDs.cancel}
          disabled={pending}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
