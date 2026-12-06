-- +goose Up
CREATE TABLE task_columns (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '' CHECK (role IN ('', 'inbox', 'done')),
    position TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX idx_task_columns_workspace_pos
    ON task_columns (workspace_id, position ASC, id ASC);

CREATE UNIQUE INDEX idx_task_columns_workspace_role
    ON task_columns (workspace_id, role)
    WHERE role <> '';

CREATE TABLE task_counters (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    next_number INTEGER NOT NULL DEFAULT 1 CHECK (next_number >= 1)
);

CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    task_number INTEGER NOT NULL CHECK (task_number >= 1),
    parent_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    column_id TEXT NOT NULL REFERENCES task_columns(id) ON DELETE RESTRICT,
    previous_column_id TEXT REFERENCES task_columns(id) ON DELETE SET NULL,
    position TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'none' CHECK (priority IN ('none', 'low', 'medium', 'high')),
    due_date TEXT,
    due_time TEXT,
    scheduled_due_date TEXT,
    scheduled_due_time TEXT,
    start_date TEXT,
    recurrence_freq TEXT CHECK (recurrence_freq IS NULL OR recurrence_freq IN ('daily', 'weekly', 'monthly', 'yearly')),
    recurrence_interval INTEGER NOT NULL DEFAULT 1 CHECK (recurrence_interval >= 1),
    recurrence_weekdays TEXT NOT NULL DEFAULT '',
    show_days_before_due INTEGER,
    return_date TEXT,
    reminder_kind TEXT NOT NULL DEFAULT 'none' CHECK (reminder_kind IN ('none', 'at_time', 'minutes_before', 'days_before', 'on_day', 'day_before')),
    reminder_offset_minutes INTEGER,
    reminder_time TEXT,
    follow_kind TEXT NOT NULL DEFAULT '' CHECK (follow_kind IN ('', 'event', 'birthday')),
    follow_event_id TEXT,
    follow_event_uid TEXT,
    follow_contact_id TEXT,
    follow_show_days_before INTEGER,
    follow_event_deleted INTEGER NOT NULL DEFAULT 0 CHECK (follow_event_deleted IN (0, 1)),
    completed_at TEXT,
    archived_at TEXT,
    deleted_at TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, task_number)
);

CREATE INDEX idx_tasks_workspace_column_pos
    ON tasks (workspace_id, column_id, position ASC, id ASC);

CREATE INDEX idx_tasks_workspace_parent_pos
    ON tasks (workspace_id, parent_id, position ASC, id ASC);

CREATE INDEX idx_tasks_workspace_due
    ON tasks (workspace_id, due_date);

CREATE INDEX idx_tasks_workspace_completed
    ON tasks (workspace_id, completed_at);

CREATE INDEX idx_tasks_workspace_archived
    ON tasks (workspace_id, archived_at);

CREATE INDEX idx_tasks_workspace_deleted
    ON tasks (workspace_id, deleted_at);

CREATE INDEX idx_tasks_workspace_follow_event_uid
    ON tasks (workspace_id, follow_event_uid)
    WHERE follow_event_uid IS NOT NULL;

CREATE INDEX idx_tasks_workspace_follow_contact
    ON tasks (workspace_id, follow_contact_id)
    WHERE follow_contact_id IS NOT NULL;

-- Backfill monotonic T- counter and default 4 Columns (Inbox, To Do, In Progress, Done)
-- for every existing Workspace on upgrade, using valid col_<uuidv7> identifiers.
INSERT INTO task_counters (workspace_id, next_number)
SELECT w.id, 1
FROM workspaces w
WHERE NOT EXISTS (
    SELECT 1 FROM task_counters tc WHERE tc.workspace_id = w.id
);

INSERT INTO task_columns (id, workspace_id, name, role, position, version, created_at, updated_at)
SELECT
    'col_' ||
        lower(hex(randomblob(4))) || '-' ||
        lower(hex(randomblob(2))) || '-' ||
        '7' || substr(lower(hex(randomblob(2))), 2, 3) || '-' ||
        substr('89ab', (random() & 3) + 1, 1) || substr(lower(hex(randomblob(2))), 2, 3) || '-' ||
        lower(hex(randomblob(6))),
    w.id,
    d.name,
    d.role,
    d.position,
    1,
    strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'),
    strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')
FROM workspaces w
CROSS JOIN (
    SELECT 'Inbox' AS name, 'inbox' AS role, 'C' AS position
    UNION ALL SELECT 'To Do', '', 'P'
    UNION ALL SELECT 'In Progress', '', 'b'
    UNION ALL SELECT 'Done', 'done', 'o'
) d
WHERE NOT EXISTS (
    SELECT 1 FROM task_columns tc WHERE tc.workspace_id = w.id
);

INSERT INTO workspace_changes (workspace_id, pillar, resource_type, resource_id, parent_id, op, etag, changed_at)
SELECT
    tc.workspace_id,
    'tasks',
    'column',
    tc.id,
    NULL,
    'upsert',
    '"' || tc.id || '-' || tc.version || '"',
    tc.created_at
FROM task_columns tc
WHERE NOT EXISTS (
    SELECT 1 FROM workspace_changes wc
    WHERE wc.workspace_id = tc.workspace_id
      AND wc.pillar = 'tasks'
      AND wc.resource_type = 'column'
      AND wc.resource_id = tc.id
)
ORDER BY tc.workspace_id, tc.position, tc.id;

-- +goose Down
DROP INDEX IF EXISTS idx_tasks_workspace_follow_contact;
DROP INDEX IF EXISTS idx_tasks_workspace_follow_event_uid;
DROP INDEX IF EXISTS idx_tasks_workspace_deleted;
DROP INDEX IF EXISTS idx_tasks_workspace_archived;
DROP INDEX IF EXISTS idx_tasks_workspace_completed;
DROP INDEX IF EXISTS idx_tasks_workspace_due;
DROP INDEX IF EXISTS idx_tasks_workspace_parent_pos;
DROP INDEX IF EXISTS idx_tasks_workspace_column_pos;
DROP TABLE IF EXISTS tasks;
DROP TABLE IF EXISTS task_counters;
DROP INDEX IF EXISTS idx_task_columns_workspace_role;
DROP INDEX IF EXISTS idx_task_columns_workspace_pos;
DROP TABLE IF EXISTS task_columns;
