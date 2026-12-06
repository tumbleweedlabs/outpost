-- +goose Up
-- Standalone FTS5 index for Tasks and Subtasks (ADR-0010, ADR-0028).
-- One row per row in tasks (including archived and trashed rows so in:archive
-- and in:trash work), maintained synchronously inside every task write
-- transaction and purged on permanent delete or Workspace/User deletion.
CREATE VIRTUAL TABLE tasks_fts USING fts5(
    ws_token,
    task_id UNINDEXED,
    task_ref,
    title,
    tags,
    description,
    waiting_on,
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
);

CREATE TABLE tasks_fts_entries (
    fts_rowid INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE
);

-- Delete the search document even when a Task, parent Task, or Workspace
-- cascades the delete (including DeleteUser). Writers do not have to
-- coordinate a second transaction.
-- +goose StatementBegin
CREATE TRIGGER delete_tasks_fts_entry AFTER DELETE ON tasks_fts_entries
BEGIN
    DELETE FROM tasks_fts WHERE rowid = OLD.fts_rowid;
END;
-- +goose StatementEnd

-- Backfill any existing tasks present before this migration.
INSERT INTO tasks_fts_entries (task_id)
SELECT id FROM tasks;

INSERT INTO tasks_fts (rowid, ws_token, task_id, task_ref, title, tags, description, waiting_on)
SELECT
    e.fts_rowid,
    'ws' || lower(hex(t.workspace_id)),
    t.id,
    CASE
        WHEN t.task_number < 10 THEN 'T-0' || t.task_number || ' T-' || t.task_number
        ELSE 'T-' || t.task_number
    END,
    t.title,
    '',
    outpost_task_description_plain_text(t.description),
    ''
FROM tasks t
JOIN tasks_fts_entries e ON e.task_id = t.id;

-- +goose Down
DROP TRIGGER IF EXISTS delete_tasks_fts_entry;
DROP TABLE IF EXISTS tasks_fts_entries;
DROP TABLE IF EXISTS tasks_fts;
