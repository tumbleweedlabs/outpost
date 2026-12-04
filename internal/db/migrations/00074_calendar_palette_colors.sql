-- +goose Up
-- Local Calendars used to start with one shared blue. Give every local
-- Calendar still on that untouched blue, after the first in each Workspace,
-- its own colour from the palette new Calendars use
-- (internal/calendar/palette.go), taking colours the Workspace does not use
-- yet first. A Calendar whose colour, opacity or symbolic colour was set by
-- the User or a CalDAV client keeps it.
CREATE TEMP TABLE calendar_palette (idx INTEGER PRIMARY KEY, color TEXT NOT NULL);
INSERT INTO calendar_palette (idx, color) VALUES
    (0, '#3b82f6'), (1, '#16a34a'), (2, '#ea580c'), (3, '#db2777'),
    (4, '#0d9488'), (5, '#ca8a04'), (6, '#dc2626'), (7, '#64748b');

CREATE TEMP TABLE calendar_recolor AS
WITH defaults AS (
    SELECT id, workspace_id, ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY dav_order, id) - 1 AS position
    FROM calendars
    WHERE lower(color) = '#3b82f6' AND dav_color_alpha = 'FF' AND dav_symbolic_color = ''
        AND sync_connection_id IS NULL
),
free AS (
    SELECT w.workspace_id, p.color, ROW_NUMBER() OVER (PARTITION BY w.workspace_id ORDER BY p.idx) AS position
    FROM (SELECT DISTINCT workspace_id FROM defaults) AS w
    CROSS JOIN calendar_palette AS p
    WHERE p.idx > 0 AND NOT EXISTS (
        SELECT 1 FROM calendars AS c WHERE c.workspace_id = w.workspace_id AND lower(c.color) = p.color
    )
)
SELECT d.id, COALESCE(f.color, (SELECT color FROM calendar_palette WHERE idx = d.position % 8)) AS color
FROM defaults AS d
LEFT JOIN free AS f ON f.workspace_id = d.workspace_id AND f.position = d.position
WHERE d.position > 0;

UPDATE calendars
SET color = (SELECT color FROM calendar_recolor WHERE calendar_recolor.id = calendars.id),
    version = version + 1
WHERE id IN (SELECT id FROM calendar_recolor);

-- Clients following the Workspace change feed pick up the new colours.
INSERT INTO workspace_changes (workspace_id, pillar, resource_type, resource_id, parent_id, op, etag, changed_at)
SELECT c.workspace_id, 'calendar', 'calendar', c.id, NULL, 'upsert',
    '"' || c.id || '-' || c.version || '"', strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z'
FROM calendars AS c
JOIN calendar_recolor AS r ON r.id = c.id
ORDER BY c.workspace_id, c.dav_order, c.id;

DROP TABLE calendar_recolor;
DROP TABLE calendar_palette;

-- +goose Down
-- The palette colours stay: the old shared blue carried no information.
SELECT 1;
