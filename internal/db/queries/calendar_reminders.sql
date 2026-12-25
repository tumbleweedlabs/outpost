-- Unfold the marker for imported content before rejecting a candidate.
-- Alarms in a subscribed feed belong to the feed's author. They stay in the
-- payload but do not notify the User until the Calendar is detached.
-- name: ListCalendarReminderSources :many
SELECT * FROM calendar_events
WHERE calendar_events.workspace_id = sqlc.arg(workspace_id)
    AND calendar_events.id >= sqlc.arg(after_id)
    AND (calendar_events.id > sqlc.arg(after_id) OR sqlc.arg(resume_series))
    AND NOT EXISTS (
        SELECT 1 FROM calendars c
        WHERE c.id = calendar_events.calendar_id AND c.sync_connection_id IS NOT NULL
    )
    AND (calendar_events.recurring = 1 OR (calendar_events.starts_at < sqlc.arg(latest_start)
        AND (calendar_events.ends_at >= sqlc.arg(earliest_end) OR calendar_events.ends_at = '')))
    AND (calendar_events.ical LIKE '%BEGIN:VALARM%'
        OR ((instr(calendar_events.ical, char(10, 32)) > 0 OR instr(calendar_events.ical, char(10, 9)) > 0)
            AND instr(upper(replace(replace(replace(replace(calendar_events.ical, char(13, 10, 32), ''), char(13, 10, 9), ''),
                char(10, 32), ''), char(10, 9), '')), 'BEGIN:VALARM') > 0))
ORDER BY calendar_events.id LIMIT sqlc.arg(page_size);
