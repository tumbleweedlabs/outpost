-- Unfold the marker for imported content before rejecting a candidate.
-- name: ListCalendarReminderSources :many
SELECT * FROM calendar_events
WHERE workspace_id = sqlc.arg(workspace_id)
    AND (id > sqlc.arg(after_id) OR (id = sqlc.arg(after_id) AND sqlc.arg(resume_series)))
    AND (recurring = 1 OR (starts_at < sqlc.arg(latest_start) AND (ends_at >= sqlc.arg(earliest_end) OR ends_at = '')))
    AND (ical LIKE '%BEGIN:VALARM%'
        OR ((instr(ical, char(10, 32)) > 0 OR instr(ical, char(10, 9)) > 0)
            AND instr(upper(replace(replace(replace(replace(ical, char(13, 10, 32), ''), char(13, 10, 9), ''),
                char(10, 32), ''), char(10, 9), '')), 'BEGIN:VALARM') > 0))
ORDER BY id LIMIT sqlc.arg(page_size);
