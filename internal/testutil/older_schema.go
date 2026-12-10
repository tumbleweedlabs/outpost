package testutil

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

// An upgrade test starts today's Instance on an older schema
// (MigrationsBefore), adds data through it, then upgrades. Today's Instance
// cannot start without the columns its startup code reads, and a real older
// database does not have the ones a later migration adds. startupColumns
// lists those columns. The harness lends each one to an older database while
// today's code runs on it, and takes it back before the upgrade, so the
// migration that really adds it runs against the schema an older release left.
//
// Add an entry when a migration adds a column that the Instance needs to
// start, or that most tests touch while they add data (the job queue, sign-in).
// A missing entry shows up as "no such column" in every upgrade test.
var startupColumns = []startupColumn{
	// Every job query reads these.
	{table: "jobs", column: "cancel_requested_at", definition: "TEXT",
		tableFrom: "crypto_jobs_sync_audit", columnFrom: "admin_jobs"},
	{table: "jobs", column: "cleared_at", definition: "TEXT",
		tableFrom: "crypto_jobs_sync_audit", columnFrom: "admin_jobs_cleared_at"},
	// Mail sync and list queries read these.
	{table: "mail_messages", column: "pre_move_modseq", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_messages", columnFrom: "mail_message_move_modseq"},
	{table: "mail_messages", column: "move_modseq_json", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_message_move_modseq"},
	{table: "mail_messages", column: "pinned_at", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_pin"},
	{table: "mail_messages", column: "auth_dmarc_pass", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (auth_dmarc_pass IN (0, 1))",
		tableFrom: "mail_messages", columnFrom: "mail_auth_results"},
	{table: "mail_messages", column: "auth_bimi_selector", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_auth_results"},
	{table: "mail_messages", column: "auth_sender_verified", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (auth_sender_verified IN (0, 1))",
		tableFrom: "mail_messages", columnFrom: "calendar_auto_apply_mail_invites"},
	{table: "mail_messages", column: "draft_bumped_at", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_thread_drafts_bump"},
	{table: "mail_messages", column: "list_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_rules"},
	{table: "mail_messages", column: "list_unsubscribe", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_rules"},
	{table: "mail_drafts", column: "thread_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_thread_drafts_id"},
	{table: "mail_drafts", column: "calendar_invite_json", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_draft_calendar_invites"},
	{table: "mail_drafts", column: "remote_account_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "remote_folder_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "remote_uidvalidity", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "remote_uid", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "remote_message_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "pending_sync_message_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "calendar_event_state", definition: "TEXT NOT NULL DEFAULT 'none' CHECK (calendar_event_state IN ('none', 'pending', 'created', 'skipped'))",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_draft_calendar_invites"},
	{table: "mail_outbox", column: "calendar_event_ical", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_draft_calendar_invites"},
	{table: "mail_outbox", column: "remote_draft_account_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_folder", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_uidvalidity", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_uid", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_message_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_pending_message_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_identities", column: "new_signature_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_identities", columnFrom: "mail_signatures"},
	{table: "mail_identities", column: "reply_signature_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_identities", columnFrom: "mail_signatures"},
	// Every Contact read sorts or returns by them. A plain stand-in is
	// enough while an older schema is populated; the real keys come with
	// the upgrade.
	{table: "contacts", column: "sort_first", definition: "TEXT COLLATE NOCASE GENERATED ALWAYS AS (coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)) VIRTUAL",
		tableFrom: "local_contacts", columnFrom: "contact_sort_keys"},
	{table: "contacts", column: "sort_last", definition: "TEXT COLLATE NOCASE GENERATED ALWAYS AS (coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)) VIRTUAL",
		tableFrom: "local_contacts", columnFrom: "contact_sort_keys"},
	// Mail Account listing and creation read and write the per-Workspace sort order.
	{table: "mail_accounts", column: "sort_position", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_accounts", columnFrom: "mail_account_order"},
	// Web Push subscription reads and writes read this browser time-zone column.
	{table: "push_subscriptions", column: "timezone", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "web_push", columnFrom: "calendar_reminder_pushes"},
	// Every Task read and write selects this recurrence anchor column.
	{table: "tasks", column: "recurrence_anchor_date", definition: "TEXT",
		tableFrom: "tasks_core", columnFrom: "task_completion_history"},
	// Every Task read and write selects this event-following timezone column.
	{table: "tasks", column: "follow_timezone", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "tasks_core", columnFrom: "tasks_follow_event"},
}

// startupTables is the same loan for whole tables. Creating an account gives
// the new Workspace a Calendar and an Address Book, so today's sign-up code
// writes to both tables. A database from before either existed has neither.
// The harness lends each as the migration that creates it first made it, and
// drops it before the upgrade, with its rows and the change-log entries that
// name them. That matches a real older database: its Workspaces had no
// Calendar or Address Book, and the migration creates the table empty.
var startupTables = []startupTable{
	{table: "calendars", from: "calendar", resourceType: "calendar",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, slug TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, UNIQUE (workspace_id, slug))"},
	{table: "address_books", from: "local_contacts", resourceType: "address_book",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, slug TEXT NOT NULL, UNIQUE (workspace_id, slug))"},
	{table: "push_subscriptions", from: "web_push",
		definition: "(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, session_id TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL, keys_cipher TEXT NOT NULL, device_label TEXT NOT NULL DEFAULT '', timezone TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, last_used_at TEXT, UNIQUE(workspace_id, endpoint))"},
	{table: "task_counters", from: "tasks_core",
		definition: "(workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE, next_number INTEGER NOT NULL DEFAULT 1)"},
	{table: "task_columns", from: "tasks_core", resourceType: "column",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', position TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"},
	{table: "tasks", from: "tasks_core", resourceType: "task",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, task_number INTEGER NOT NULL, parent_id TEXT, column_id TEXT NOT NULL, previous_column_id TEXT, position TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'none', due_date TEXT, due_time TEXT, scheduled_due_date TEXT, scheduled_due_time TEXT, start_date TEXT, recurrence_freq TEXT, recurrence_interval INTEGER NOT NULL DEFAULT 1, recurrence_weekdays TEXT NOT NULL DEFAULT '', show_days_before_due INTEGER, return_date TEXT, reminder_kind TEXT NOT NULL DEFAULT 'none', reminder_offset_minutes INTEGER, reminder_time TEXT, follow_kind TEXT NOT NULL DEFAULT '', follow_event_id TEXT, follow_event_uid TEXT, follow_contact_id TEXT, follow_show_days_before INTEGER, follow_event_deleted INTEGER NOT NULL DEFAULT 0, completed_at TEXT, archived_at TEXT, deleted_at TEXT, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, recurrence_anchor_date TEXT, follow_timezone TEXT NOT NULL DEFAULT '', UNIQUE (workspace_id, task_number))"},
	{table: "mail_draft_remote_deletes", from: "mail_drafts_sync",
		definition: "(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE, folder_name TEXT NOT NULL, uidvalidity INTEGER NOT NULL DEFAULT 0, uid INTEGER NOT NULL DEFAULT 0, message_id_header TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)"},
	{table: "mail_signatures", from: "mail_signatures",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, body_html TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (workspace_id, id))"},
	{table: "mail_rules", from: "mail_rules",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, mail_account_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE, position INTEGER NOT NULL, match_mode TEXT NOT NULL CHECK (match_mode IN ('all', 'any')), conditions_json TEXT NOT NULL, actions_json TEXT NOT NULL, stop_processing BOOLEAN NOT NULL DEFAULT FALSE, match_count INTEGER NOT NULL DEFAULT 0, last_matched_at TEXT, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"},
}

type startupTable struct {
	table      string
	definition string
	// from is the migration that creates the table.
	from string
	// resourceType is what the Workspace change log calls a row of the table.
	resourceType string
}

type startupColumn struct {
	table      string
	column     string
	definition string
	// tableFrom is the migration that creates the table, and columnFrom the
	// one that adds the column.
	tableFrom  string
	columnFrom string
}

// lendStartupColumns makes the database in dataDir fit for today's Instance
// to start on the migrations in fsys. For an older schema it applies the
// migrations and lends the startup columns and tables. For the full schema it
// takes back anything lent earlier, so the upgrade adds it for real.
func lendStartupColumns(t testing.TB, dataDir string, fsys fs.FS, clk clock.Clock) {
	t.Helper()
	if fsys == nil {
		fsys = db.MigrationsFS()
	}
	stems, err := migrationStems(fsys)
	if err != nil {
		// Not a migrations folder the harness understands: the Instance
		// reports what is wrong with it.
		return
	}
	for _, col := range startupColumns {
		if version, ok := stems[col.columnFrom]; ok {
			takeBackColumn(t, dataDir, col, version)
		} else if _, ok := stems[col.tableFrom]; ok {
			lendColumn(t, dataDir, fsys, clk, col)
		}
	}
	for _, table := range startupTables {
		if version, ok := stems[table.from]; ok {
			takeBackTable(t, dataDir, table, version)
		} else {
			lendTable(t, dataDir, fsys, clk, table)
		}
	}
}

func lendTable(t testing.TB, dataDir string, fsys fs.FS, clk clock.Clock, table startupTable) {
	t.Helper()
	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: fsys, Clock: clk})
	if err != nil {
		return // The Instance reports it.
	}
	defer func() { _ = store.Close() }()
	// As in lendColumn: the Instance would run these migrations at start.
	if err := store.Migrate(ctx); err != nil {
		return // A test of a failing migration: the Instance reports it.
	}
	ddl := fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s %s", table.table, table.definition)
	if _, err := store.Writer().ExecContext(ctx, ddl); err != nil {
		t.Fatalf("testutil: lend %s to the older schema: %v", table.table, err)
	}
}

// takeBackTable drops table when the database has it on loan: the table is
// there, and the migration that creates it (version) has not run.
func takeBackTable(t testing.TB, dataDir string, table startupTable, version int64) {
	t.Helper()
	path := filepath.Join(dataDir, "outpost.db")
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return
	}
	ctx := context.Background()
	conn, err := sql.Open("sqlite", path)
	if err != nil {
		return // The Instance reports it.
	}
	defer func() { _ = conn.Close() }()
	var lent int
	if err := conn.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1
		AND NOT EXISTS (SELECT 1 FROM goose_db_version WHERE version_id = ?2 AND is_applied = 1)`,
		table.table, version,
	).Scan(&lent); err != nil || lent == 0 {
		return // No database yet, or the real migration made the table.
	}
	if table.resourceType != "" {
		if _, err := conn.ExecContext(ctx, "DELETE FROM workspace_changes WHERE resource_type = ?", table.resourceType); err != nil {
			t.Fatalf("testutil: take back the %s changes before the upgrade: %v", table.resourceType, err)
		}
	}
	if _, err := conn.ExecContext(ctx, "DROP TABLE "+table.table); err != nil {
		t.Fatalf("testutil: take back %s before the upgrade: %v", table.table, err)
	}
}

func lendColumn(t testing.TB, dataDir string, fsys fs.FS, clk clock.Clock, col startupColumn) {
	t.Helper()
	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: fsys, Clock: clk})
	if err != nil {
		return // The Instance reports it.
	}
	defer func() { _ = store.Close() }()
	// The Instance would run these migrations at start. Running them here
	// first writes the same pre-migration backup and leaves it nothing to do.
	if err := store.Migrate(ctx); err != nil {
		return // A test of a failing migration: the Instance reports it.
	}
	has, err := hasColumn(ctx, store.Writer(), col)
	if err != nil {
		t.Fatalf("testutil: inspect %s.%s: %v", col.table, col.column, err)
	}
	if has {
		return
	}
	ddl := fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", col.table, col.column, col.definition)
	if _, err := store.Writer().ExecContext(ctx, ddl); err != nil {
		t.Fatalf("testutil: lend %s.%s to the older schema: %v", col.table, col.column, err)
	}
}

// takeBackColumn drops col when the database has it on loan: the column is
// there, and the migration that adds it (version) has not run.
func takeBackColumn(t testing.TB, dataDir string, col startupColumn, version int64) {
	t.Helper()
	path := filepath.Join(dataDir, "outpost.db")
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return
	}
	ctx := context.Background()
	conn, err := sql.Open("sqlite", path)
	if err != nil {
		return // The Instance reports it.
	}
	defer func() { _ = conn.Close() }()
	has, err := hasColumn(ctx, conn, col)
	if err != nil || !has {
		return
	}
	var migrated int
	if err := conn.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM goose_db_version WHERE version_id = ? AND is_applied = 1", version,
	).Scan(&migrated); err != nil {
		t.Fatalf("testutil: look up migration %d: %v", version, err)
	}
	if migrated > 0 {
		return // The real migration added the column.
	}
	if _, err := conn.ExecContext(ctx, fmt.Sprintf("ALTER TABLE %s DROP COLUMN %s", col.table, col.column)); err != nil {
		t.Fatalf("testutil: take back %s.%s before the upgrade: %v", col.table, col.column, err)
	}
}

// hasColumn uses table_xinfo, which also lists generated columns.
func hasColumn(ctx context.Context, conn *sql.DB, col startupColumn) (bool, error) {
	var n int
	err := conn.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM pragma_table_xinfo(?) WHERE name = ?", col.table, col.column,
	).Scan(&n)
	return n > 0, err
}

// migrationStems returns the migrations in fsys: each name, without its
// number and extension, and its version.
func migrationStems(fsys fs.FS) (map[string]int64, error) {
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return nil, err
	}
	stems := make(map[string]int64, len(entries))
	for _, entry := range entries {
		number, stem, ok := strings.Cut(strings.TrimSuffix(entry.Name(), ".sql"), "_")
		if !ok {
			return nil, fmt.Errorf("migration %q has no number prefix", entry.Name())
		}
		version, err := strconv.ParseInt(number, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("migration %q: %w", entry.Name(), err)
		}
		stems[stem] = version
	}
	return stems, nil
}
