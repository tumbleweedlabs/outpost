-- +goose Up
-- Local Calendars used to start with one shared blue. Give every local
-- Calendar still on that blue, after the first in each Workspace, its own
-- colour from the palette new Calendars use (internal/calendar/palette.go).
-- A Calendar whose colour the User changed keeps it.
WITH ranked AS (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY dav_order, id) - 1 AS position
    FROM calendars
    WHERE lower(color) = '#3b82f6' AND sync_connection_id IS NULL
)
UPDATE calendars
SET color = CASE (SELECT position FROM ranked WHERE ranked.id = calendars.id) % 8
        WHEN 0 THEN '#3b82f6'
        WHEN 1 THEN '#16a34a'
        WHEN 2 THEN '#ea580c'
        WHEN 3 THEN '#db2777'
        WHEN 4 THEN '#0d9488'
        WHEN 5 THEN '#ca8a04'
        WHEN 6 THEN '#dc2626'
        ELSE '#64748b'
    END,
    dav_color_alpha = 'FF',
    dav_symbolic_color = '',
    version = version + 1
WHERE id IN (SELECT id FROM ranked WHERE position > 0);

-- +goose Down
-- The palette colours stay: the old shared blue carried no information.
SELECT 1;
