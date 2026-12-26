-- name: InsertCalendarEventTrash :one
INSERT INTO calendar_event_trash (
    id, workspace_id, calendar_id, original_calendar_id, calendar_name, calendar_color, calendar_trash_id,
    trash_kind, trash_reason, parent_event_id, recurrence_id, recurrence_meta_json,
    uid, dav_name, ical, summary,
    starts_at, unresolved_start_zone, ends_at, unresolved_end_zone,
    editable_start, recurring, email_link_json, invitation_json, deleted_at, cancelled_at
) VALUES (
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(calendar_id), sqlc.arg(original_calendar_id),
    sqlc.arg(calendar_name), sqlc.arg(calendar_color), sqlc.arg(calendar_trash_id),
    sqlc.arg(trash_kind),
    CASE WHEN sqlc.arg(trash_reason) <> '' THEN sqlc.arg(trash_reason) ELSE 'delete' END,
    sqlc.arg(parent_event_id), sqlc.arg(recurrence_id), sqlc.arg(recurrence_meta_json),
    sqlc.arg(uid), sqlc.arg(dav_name), sqlc.arg(ical), sqlc.arg(summary),
    sqlc.arg(starts_at), sqlc.arg(unresolved_start_zone), sqlc.arg(ends_at), sqlc.arg(unresolved_end_zone),
    sqlc.arg(editable_start), sqlc.arg(recurring), sqlc.arg(email_link_json), sqlc.arg(invitation_json),
    sqlc.arg(deleted_at), sqlc.arg(cancelled_at)
)
RETURNING *;

-- name: GetCalendarEventTrash :one
SELECT t.id, t.workspace_id, t.calendar_id, t.original_calendar_id,
    CAST(COALESCE(c.name, t.calendar_name) AS TEXT) AS resolved_calendar_name,
    CAST(COALESCE(c.color, t.calendar_color) AS TEXT) AS resolved_calendar_color,
    t.calendar_trash_id, t.trash_kind, t.trash_reason, t.parent_event_id, t.recurrence_id, t.recurrence_meta_json,
    t.uid, t.dav_name, t.ical, t.summary,
    t.starts_at, t.unresolved_start_zone, t.ends_at, t.unresolved_end_zone,
    t.editable_start, t.recurring, t.email_link_json, t.invitation_json, t.deleted_at, t.cancelled_at,
    CAST(COALESCE(c.read_only, 0) AS BOOLEAN) AS calendar_read_only,
    c.sync_connection_id AS calendar_sync_connection_id,
    CAST(COALESCE(sc.kind, '') AS TEXT) AS calendar_sync_kind
FROM calendar_event_trash t
LEFT JOIN calendars c ON c.workspace_id = t.workspace_id AND c.id = t.calendar_id
LEFT JOIN sync_connections sc ON sc.workspace_id = c.workspace_id AND sc.id = c.sync_connection_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.id = sqlc.arg(id)
  AND t.deleted_at > sqlc.arg(cutoff);

-- name: ListCalendarEventTrash :many
SELECT t.id, t.workspace_id, t.calendar_id, t.original_calendar_id,
    CAST(COALESCE(c.name, t.calendar_name) AS TEXT) AS resolved_calendar_name,
    CAST(COALESCE(c.color, t.calendar_color) AS TEXT) AS resolved_calendar_color,
    t.calendar_trash_id, t.trash_kind, t.trash_reason, t.parent_event_id, t.recurrence_id,
    t.uid, t.dav_name, t.ical, t.summary,
    t.starts_at, t.unresolved_start_zone, t.ends_at, t.unresolved_end_zone,
    t.editable_start, t.recurring, t.email_link_json, t.invitation_json, t.deleted_at, t.cancelled_at,
    CAST(COALESCE(c.read_only, 0) AS BOOLEAN) AS calendar_read_only
FROM calendar_event_trash t
LEFT JOIN calendars c ON c.workspace_id = t.workspace_id AND c.id = t.calendar_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.calendar_trash_id IS NULL
  AND t.deleted_at > sqlc.arg(cutoff)
  AND (
      sqlc.arg(after_deleted_at) = ''
      OR t.deleted_at < sqlc.arg(after_deleted_at)
      OR (t.deleted_at = sqlc.arg(after_deleted_at) AND t.id < sqlc.arg(after_id))
  )
ORDER BY t.deleted_at DESC, t.id DESC
LIMIT sqlc.arg(page_limit);

-- name: ListCalendarEventTrashByUID :many
SELECT *
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND uid = sqlc.arg(uid)
  AND calendar_trash_id IS NULL
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY deleted_at DESC, id DESC;

-- name: GetTrashedDeclinedEventByID :one
SELECT *
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND trash_kind = 'event'
  AND trash_reason = 'decline'
  AND calendar_trash_id IS NULL
  AND deleted_at > sqlc.arg(cutoff);

-- name: FindTrashedDeclinedEventByCalendarUID :one
SELECT *
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid)
  AND trash_kind = 'event'
  AND trash_reason = 'decline'
  AND calendar_trash_id IS NULL
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY deleted_at DESC, id DESC
LIMIT 1;

-- name: UpdateCalendarEventTrashPayload :exec
UPDATE calendar_event_trash
SET ical = sqlc.arg(ical),
    summary = sqlc.arg(summary),
    starts_at = sqlc.arg(starts_at),
    unresolved_start_zone = sqlc.arg(unresolved_start_zone),
    ends_at = sqlc.arg(ends_at),
    unresolved_end_zone = sqlc.arg(unresolved_end_zone),
    editable_start = sqlc.arg(editable_start),
    recurring = sqlc.arg(recurring),
    recurrence_meta_json = CASE WHEN sqlc.arg(recurrence_meta_json) <> '' THEN sqlc.arg(recurrence_meta_json) ELSE recurrence_meta_json END,
    cancelled_at = sqlc.arg(cancelled_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: MarkCalendarEventTrashCancelled :exec
UPDATE calendar_event_trash
SET ical = sqlc.arg(ical),
    recurrence_meta_json = CASE WHEN sqlc.arg(recurrence_meta_json) <> '' THEN sqlc.arg(recurrence_meta_json) ELSE recurrence_meta_json END,
    cancelled_at = sqlc.arg(cancelled_at)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id);

-- name: ListCalendarEventTrashByCalendarTrash :many
SELECT *
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_trash_id = sqlc.arg(calendar_trash_id)
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY id ASC;

-- name: ListCalendarEventTrashPreviewByCalendarTrash :many
SELECT *
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_trash_id = sqlc.arg(calendar_trash_id)
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY starts_at ASC, id ASC
LIMIT sqlc.arg(page_limit);

-- name: SyncCalendarEventTrashCalendarMeta :exec
UPDATE calendar_event_trash
SET calendar_name = sqlc.arg(calendar_name),
    calendar_color = sqlc.arg(calendar_color)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND calendar_trash_id IS NULL;

-- name: RelinkIndependentCalendarEventTrashOnCalendarRestore :many
UPDATE calendar_event_trash
SET calendar_id = sqlc.arg(new_calendar_id),
    original_calendar_id = sqlc.arg(new_calendar_id),
    calendar_name = sqlc.arg(calendar_name),
    calendar_color = sqlc.arg(calendar_color)
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_trash_id IS NULL
  AND calendar_id IS NULL
  AND original_calendar_id = sqlc.arg(old_calendar_id)
RETURNING id;

-- name: ListCalendarEventTrashIDsByCalendarTrash :many
SELECT id FROM calendar_event_trash
WHERE workspace_id = ? AND calendar_trash_id = ?
ORDER BY id ASC;

-- name: DeleteCalendarEventTrash :execrows
DELETE FROM calendar_event_trash WHERE workspace_id = ? AND id = ?;

-- name: ListCalendarEventTrashIDsInWorkspace :many
SELECT id FROM calendar_event_trash WHERE workspace_id = ? ORDER BY id ASC;

-- name: GetCalendarEventTrashByIDForLink :one
SELECT id, calendar_id, calendar_trash_id, uid, summary, starts_at, recurring, deleted_at
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND id = sqlc.arg(id)
  AND deleted_at > sqlc.arg(cutoff);

-- name: FindCalendarEventTrashByUIDForLink :one
SELECT id, calendar_id, calendar_trash_id, uid, summary, starts_at, recurring, deleted_at
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND uid = sqlc.arg(uid)
  AND trash_kind = 'event'
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY deleted_at DESC, id DESC
LIMIT 1;

-- name: CountIndependentCalendarEventTrashInWorkspace :one
SELECT count(*) FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_trash_id IS NULL
  AND deleted_at > sqlc.arg(cutoff);

-- name: CountNonExpiredCalendarTrashInWorkspace :one
SELECT count(*) FROM calendar_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND deleted_at > sqlc.arg(cutoff);

-- name: EmptyCalendarEventTrash :execrows
DELETE FROM calendar_event_trash WHERE workspace_id = ?;

-- name: ListExpiredCalendarEventTrash :many
SELECT t.id, t.workspace_id FROM calendar_event_trash t
WHERE t.deleted_at <= sqlc.arg(cutoff)
   OR t.calendar_trash_id IN (
       SELECT ct.id FROM calendar_trash ct WHERE ct.deleted_at <= sqlc.arg(cutoff)
   )
ORDER BY t.deleted_at ASC, t.id ASC;

-- name: DeleteExpiredCalendarEventTrash :execrows
DELETE FROM calendar_event_trash WHERE deleted_at <= ?;

-- name: InsertCalendarTrash :one
INSERT INTO calendar_trash (
    id, workspace_id, name, slug, color, hidden, dav_exposed,
    dav_color_alpha, dav_symbolic_color, dav_order, deleted_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetCalendarTrash :one
SELECT ct.*,
    (SELECT count(*) FROM calendar_event_trash t
     WHERE t.workspace_id = ct.workspace_id
       AND t.calendar_trash_id = ct.id
       AND t.deleted_at > sqlc.arg(cutoff)) AS event_count
FROM calendar_trash ct
WHERE ct.workspace_id = sqlc.arg(workspace_id)
  AND ct.id = sqlc.arg(id)
  AND ct.deleted_at > sqlc.arg(cutoff);

-- name: ListCalendarTrash :many
SELECT ct.*,
    (SELECT count(*) FROM calendar_event_trash t
     WHERE t.workspace_id = ct.workspace_id
       AND t.calendar_trash_id = ct.id
       AND t.deleted_at > sqlc.arg(cutoff)) AS event_count
FROM calendar_trash ct
WHERE ct.workspace_id = sqlc.arg(workspace_id)
  AND ct.deleted_at > sqlc.arg(cutoff)
  AND (
      sqlc.arg(after_deleted_at) = ''
      OR ct.deleted_at < sqlc.arg(after_deleted_at)
      OR (ct.deleted_at = sqlc.arg(after_deleted_at) AND ct.id < sqlc.arg(after_id))
  )
ORDER BY ct.deleted_at DESC, ct.id DESC
LIMIT sqlc.arg(page_limit);

-- name: DeleteCalendarTrash :execrows
DELETE FROM calendar_trash WHERE workspace_id = ? AND id = ?;

-- name: ListCalendarTrashIDsInWorkspace :many
SELECT id FROM calendar_trash WHERE workspace_id = ? ORDER BY id ASC;

-- name: EmptyCalendarTrash :execrows
DELETE FROM calendar_trash WHERE workspace_id = ?;

-- name: ListExpiredCalendarTrash :many
SELECT id, workspace_id FROM calendar_trash
WHERE deleted_at <= ?
ORDER BY deleted_at ASC, id ASC;

-- name: DeleteExpiredCalendarTrash :execrows
DELETE FROM calendar_trash WHERE deleted_at <= ?;

-- name: ListCalendarEventsForTrash :many
SELECT * FROM calendar_events
WHERE workspace_id = ? AND calendar_id = ?
ORDER BY id ASC;

-- name: DeleteCalendar :exec
DELETE FROM calendars WHERE workspace_id = ? AND id = ?;

-- name: CreateRestoredCalendar :one
INSERT INTO calendars (
    id, workspace_id, slug, name, color, hidden, dav_exposed,
    dav_color_alpha, dav_symbolic_color, dav_order
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (workspace_id, slug) DO NOTHING
RETURNING *;

-- name: FindFallbackWritableCalendar :one
SELECT * FROM calendars
WHERE workspace_id = ?
  AND read_only = FALSE
  AND sync_connection_id IS NULL
ORDER BY
    CASE WHEN slug = 'calendar' THEN 0 ELSE 1 END ASC,
    id ASC
LIMIT 1;

-- name: CalendarEventDAVNameInUse :one
SELECT EXISTS (
    SELECT 1 FROM calendar_events
    WHERE calendar_id = sqlc.arg(calendar_id)
      AND coalesce(dav_name, id || '.ics') = sqlc.arg(name)
);

-- name: GetCalendarEventInvitationRaw :one
SELECT * FROM calendar_event_invitations
WHERE workspace_id = ? AND event_id = ?;

-- name: GetCalendarSyncKind :one
SELECT CAST(COALESCE(sc.kind, '') AS TEXT) AS sync_kind
FROM calendars c
LEFT JOIN sync_connections sc ON sc.workspace_id = c.workspace_id AND sc.id = c.sync_connection_id
WHERE c.workspace_id = ? AND c.id = ?;

-- name: ListTrashedDeclinedOccurrencesByCalendarUID :many
SELECT *
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid)
  AND trash_kind = 'occurrence'
  AND trash_reason = 'decline'
  AND calendar_trash_id IS NULL
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY recurrence_id ASC, id ASC;

-- name: ListActiveTrashedDeclinedOccurrencesByCalendarUID :many
SELECT *
FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid)
  AND trash_kind = 'occurrence'
  AND trash_reason = 'decline'
  AND cancelled_at = ''
  AND calendar_trash_id IS NULL
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY recurrence_id ASC, id ASC;

-- name: DeleteTrashedDeclinedOccurrencesByCalendarUID :many
DELETE FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid)
  AND trash_kind = 'occurrence'
  AND trash_reason = 'decline'
  AND calendar_trash_id IS NULL
RETURNING id;

-- name: DeleteTrashedDeclinedOccurrenceByCalendarUIDRecurrence :many
DELETE FROM calendar_event_trash
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid)
  AND recurrence_id = sqlc.arg(recurrence_id)
  AND trash_kind = 'occurrence'
  AND trash_reason = 'decline'
  AND calendar_trash_id IS NULL
RETURNING id;

-- name: GetCalendarEventTrashForPurge :one
SELECT t.id, t.workspace_id, t.calendar_id, t.uid, t.trash_kind, t.trash_reason,
    t.parent_event_id, t.recurrence_id, t.ical, t.recurrence_meta_json,
    c.sync_connection_id AS calendar_sync_connection_id,
    CAST(COALESCE(
        CASE
            WHEN t.trash_kind = 'event' THEN (
                SELECT o.href FROM dav_objects o
                JOIN dav_collections dc ON dc.id = o.collection_id
                WHERE dc.workspace_id = t.workspace_id
                  AND dc.calendar_id = t.calendar_id
                  AND o.trash_event_id = t.id
                LIMIT 1
            )
            WHEN t.trash_kind = 'occurrence' THEN COALESCE(
                (SELECT o.href FROM dav_objects o
                 JOIN dav_collections dc ON dc.id = o.collection_id
                 WHERE dc.workspace_id = t.workspace_id
                   AND dc.calendar_id = t.calendar_id
                   AND o.event_id = t.parent_event_id
                   AND t.parent_event_id <> ''
                 LIMIT 1),
                (SELECT o.href FROM dav_objects o
                 JOIN dav_collections dc ON dc.id = o.collection_id
                 JOIN calendar_events e ON e.id = o.event_id AND e.workspace_id = t.workspace_id
                 WHERE dc.workspace_id = t.workspace_id
                   AND dc.calendar_id = t.calendar_id
                   AND e.calendar_id = t.calendar_id
                   AND e.uid = t.uid
                 LIMIT 1)
            )
            ELSE ''
        END,
        ''
    ) AS TEXT) AS dav_href
FROM calendar_event_trash t
LEFT JOIN calendars c ON c.workspace_id = t.workspace_id AND c.id = t.calendar_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.id = sqlc.arg(id);

-- name: ListSyncedDeclinedTrashForEmpty :many
SELECT t.id, t.workspace_id, t.calendar_id, t.uid, t.trash_kind, t.trash_reason,
    t.parent_event_id, t.recurrence_id, t.ical, t.recurrence_meta_json,
    CAST(COALESCE(
        CASE
            WHEN t.trash_kind = 'event' THEN (
                SELECT o.href FROM dav_objects o
                JOIN dav_collections dc ON dc.id = o.collection_id
                WHERE dc.workspace_id = t.workspace_id
                  AND dc.calendar_id = t.calendar_id
                  AND o.trash_event_id = t.id
                LIMIT 1
            )
            WHEN t.trash_kind = 'occurrence' THEN COALESCE(
                (SELECT o.href FROM dav_objects o
                 JOIN dav_collections dc ON dc.id = o.collection_id
                 WHERE dc.workspace_id = t.workspace_id
                   AND dc.calendar_id = t.calendar_id
                   AND o.event_id = t.parent_event_id
                   AND t.parent_event_id <> ''
                 LIMIT 1),
                (SELECT o.href FROM dav_objects o
                 JOIN dav_collections dc ON dc.id = o.collection_id
                 JOIN calendar_events e ON e.id = o.event_id AND e.workspace_id = t.workspace_id
                 WHERE dc.workspace_id = t.workspace_id
                   AND dc.calendar_id = t.calendar_id
                   AND e.calendar_id = t.calendar_id
                   AND e.uid = t.uid
                 LIMIT 1)
            )
            ELSE ''
        END,
        ''
    ) AS TEXT) AS dav_href
FROM calendar_event_trash t
JOIN calendars c ON c.workspace_id = t.workspace_id AND c.id = t.calendar_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.calendar_trash_id IS NULL
  AND t.trash_reason = 'decline'
  AND t.trash_kind IN ('event', 'occurrence')
  AND c.sync_connection_id IS NOT NULL
ORDER BY t.id ASC;

-- name: ListExpiredSyncedDeclinedTrash :many
SELECT t.id, t.workspace_id, t.calendar_id, t.uid, t.trash_kind, t.trash_reason,
    t.parent_event_id, t.recurrence_id, t.ical, t.recurrence_meta_json,
    CAST(COALESCE(
        CASE
            WHEN t.trash_kind = 'event' THEN (
                SELECT o.href FROM dav_objects o
                JOIN dav_collections dc ON dc.id = o.collection_id
                WHERE dc.workspace_id = t.workspace_id
                  AND dc.calendar_id = t.calendar_id
                  AND o.trash_event_id = t.id
                LIMIT 1
            )
            WHEN t.trash_kind = 'occurrence' THEN COALESCE(
                (SELECT o.href FROM dav_objects o
                 JOIN dav_collections dc ON dc.id = o.collection_id
                 WHERE dc.workspace_id = t.workspace_id
                   AND dc.calendar_id = t.calendar_id
                   AND o.event_id = t.parent_event_id
                   AND t.parent_event_id <> ''
                 LIMIT 1),
                (SELECT o.href FROM dav_objects o
                 JOIN dav_collections dc ON dc.id = o.collection_id
                 JOIN calendar_events e ON e.id = o.event_id AND e.workspace_id = t.workspace_id
                 WHERE dc.workspace_id = t.workspace_id
                   AND dc.calendar_id = t.calendar_id
                   AND e.calendar_id = t.calendar_id
                   AND e.uid = t.uid
                 LIMIT 1)
            )
            ELSE ''
        END,
        ''
    ) AS TEXT) AS dav_href
FROM calendar_event_trash t
JOIN calendars c ON c.workspace_id = t.workspace_id AND c.id = t.calendar_id
WHERE t.deleted_at <= sqlc.arg(cutoff)
  AND t.calendar_trash_id IS NULL
  AND t.trash_reason = 'decline'
  AND t.trash_kind IN ('event', 'occurrence')
  AND c.sync_connection_id IS NOT NULL
ORDER BY t.deleted_at ASC, t.id ASC;

-- name: UpsertCalendarDeclineSuppression :exec
INSERT INTO calendar_decline_suppressions (
    workspace_id, calendar_id, uid, recurrence_id, override_ical, dav_href, suppressed_at
) VALUES (
    sqlc.arg(workspace_id), sqlc.arg(calendar_id), sqlc.arg(uid), sqlc.arg(recurrence_id),
    sqlc.arg(override_ical), sqlc.arg(dav_href), sqlc.arg(suppressed_at)
)
ON CONFLICT (workspace_id, calendar_id, uid, recurrence_id) DO UPDATE SET
    override_ical = CASE WHEN excluded.override_ical <> '' THEN excluded.override_ical ELSE calendar_decline_suppressions.override_ical END,
    dav_href = CASE WHEN excluded.dav_href <> '' THEN excluded.dav_href ELSE calendar_decline_suppressions.dav_href END,
    suppressed_at = excluded.suppressed_at;

-- name: GetCalendarDeclineSuppression :one
SELECT *
FROM calendar_decline_suppressions
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid)
  AND recurrence_id = sqlc.arg(recurrence_id);

-- name: ListCalendarDeclineOccurrenceSuppressions :many
SELECT *
FROM calendar_decline_suppressions
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid)
  AND recurrence_id <> ''
ORDER BY recurrence_id ASC;

-- name: ListCalendarDeclineSuppressionsByCalendar :many
SELECT *
FROM calendar_decline_suppressions
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
ORDER BY uid ASC, recurrence_id ASC;

-- name: DeleteCalendarDeclineSuppression :exec
DELETE FROM calendar_decline_suppressions
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid)
  AND recurrence_id = sqlc.arg(recurrence_id);

-- name: DeleteCalendarDeclineSuppressionsByUID :exec
DELETE FROM calendar_decline_suppressions
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND uid = sqlc.arg(uid);

-- name: DeleteCalendarDeclineSuppressionsByHref :exec
DELETE FROM calendar_decline_suppressions
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id)
  AND dav_href = sqlc.arg(dav_href)
  AND dav_href <> '';

-- name: DeleteCalendarDeclineSuppressionsByCalendar :exec
DELETE FROM calendar_decline_suppressions
WHERE workspace_id = sqlc.arg(workspace_id)
  AND calendar_id = sqlc.arg(calendar_id);
