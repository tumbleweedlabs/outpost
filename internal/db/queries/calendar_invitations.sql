-- name: ListCalendarEventsByUID :many
-- Every saved copy of an event with this UID, in any of the Workspace's Calendars.
SELECT * FROM calendar_events WHERE workspace_id = ? AND uid = ? ORDER BY id;

-- name: UpsertCalendarEventInvitation :exec
INSERT INTO calendar_event_invitations (event_id, workspace_id, mail_account_id, attendee_address, message_id_header, references_json, created_at, updated_at)
VALUES (sqlc.arg(event_id), sqlc.arg(workspace_id), sqlc.arg(mail_account_id), sqlc.arg(attendee_address), sqlc.arg(message_id_header), sqlc.arg(references_json), sqlc.arg(now), sqlc.arg(now))
ON CONFLICT (event_id) DO UPDATE SET
    mail_account_id = excluded.mail_account_id,
    attendee_address = excluded.attendee_address,
    message_id_header = excluded.message_id_header,
    references_json = excluded.references_json,
    updated_at = excluded.updated_at
WHERE calendar_event_invitations.workspace_id = excluded.workspace_id;

-- name: GetCalendarEventInvitation :one
SELECT i.*, a.email AS account_email, a.smtp_host AS account_smtp_host
FROM calendar_event_invitations i
JOIN mail_accounts a ON a.id = i.mail_account_id AND a.workspace_id = i.workspace_id
WHERE i.workspace_id = ? AND i.event_id = ?;

-- name: ListWorkspaceCalendarEventInvitations :many
SELECT i.event_id, i.attendee_address
FROM calendar_event_invitations i
JOIN mail_accounts a ON a.id = i.mail_account_id AND a.workspace_id = i.workspace_id
WHERE i.workspace_id = ?;

-- name: UpsertCalendarInvitationCancellation :exec
INSERT INTO calendar_invitation_cancellations (workspace_id, uid, organizer_address, sequence, stamp, created_at)
VALUES (sqlc.arg(workspace_id), sqlc.arg(uid), sqlc.arg(organizer_address), sqlc.arg(sequence), sqlc.arg(stamp), sqlc.arg(now))
ON CONFLICT (workspace_id, uid) DO UPDATE SET
    organizer_address = excluded.organizer_address,
    sequence = excluded.sequence,
    stamp = excluded.stamp,
    created_at = excluded.created_at;

-- name: GetCalendarInvitationCancellation :one
SELECT * FROM calendar_invitation_cancellations WHERE workspace_id = ? AND uid = ?;

-- name: UpsertCalendarCounterDecision :exec
INSERT INTO calendar_counter_decisions (
    workspace_id, event_uid, recurrence_id, attendee_address, stamp, message_id_header, decision, created_at, updated_at
)
VALUES (
    sqlc.arg(workspace_id), sqlc.arg(event_uid), sqlc.arg(recurrence_id), sqlc.arg(attendee_address), sqlc.arg(stamp),
    sqlc.arg(message_id_header), sqlc.arg(decision), sqlc.arg(now), sqlc.arg(now)
)
ON CONFLICT (workspace_id, event_uid, recurrence_id, attendee_address, stamp) DO UPDATE SET
    message_id_header = CASE WHEN excluded.message_id_header <> '' THEN excluded.message_id_header ELSE calendar_counter_decisions.message_id_header END,
    decision = excluded.decision,
    updated_at = excluded.updated_at;

-- name: GetCalendarCounterDecision :one
SELECT * FROM calendar_counter_decisions
WHERE workspace_id = ?
  AND event_uid = ?
  AND recurrence_id = ?
  AND attendee_address = ?
  AND stamp = ?;

-- name: GetCalendarCounterDecisionByMessageID :one
SELECT * FROM calendar_counter_decisions
WHERE workspace_id = ?
  AND message_id_header = ?
  AND message_id_header <> ''
  AND event_uid = ?
ORDER BY updated_at DESC
LIMIT 1;

-- name: UpsertCalendarAutoAppliedInvitation :exec
INSERT INTO calendar_auto_applied_invitations (
    workspace_id, event_uid, recurrence_id, method, sender_address, sequence, stamp, message_id_header, applied_at
)
VALUES (
    sqlc.arg(workspace_id), sqlc.arg(event_uid), sqlc.arg(recurrence_id), sqlc.arg(method),
    sqlc.arg(sender_address), sqlc.arg(sequence), sqlc.arg(stamp), sqlc.arg(message_id_header), sqlc.arg(now)
)
ON CONFLICT (workspace_id, event_uid, recurrence_id, method, sender_address, sequence, stamp) DO UPDATE SET
    message_id_header = CASE WHEN excluded.message_id_header <> '' THEN excluded.message_id_header ELSE calendar_auto_applied_invitations.message_id_header END,
    applied_at = excluded.applied_at;

-- name: GetCalendarAutoAppliedInvitation :one
SELECT * FROM calendar_auto_applied_invitations
WHERE workspace_id = ?
  AND event_uid = ?
  AND recurrence_id = ?
  AND method = ?
  AND sender_address = ?
  AND sequence = ?
  AND stamp = ?;

-- name: GetCalendarAutoAppliedInvitationByMessageID :one
SELECT * FROM calendar_auto_applied_invitations
WHERE workspace_id = ?
  AND message_id_header = ?
  AND message_id_header <> ''
  AND event_uid = ?
  AND recurrence_id = ?
  AND method = ?
  AND sender_address = ?
ORDER BY applied_at DESC
LIMIT 1;
