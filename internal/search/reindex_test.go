package search_test

import (
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/search"
)

func TestPillarTasksParsingAndRequirements(t *testing.T) {
	t.Parallel()

	p, err := search.ParsePillar("tasks")
	if err != nil || p != search.PillarTasks {
		t.Fatalf("ParsePillar(tasks) = (%q, %v), want (%q, nil)", p, err, search.PillarTasks)
	}
	p, err = search.ParsePillar("  TASKS  ")
	if err != nil || p != search.PillarTasks {
		t.Fatalf("ParsePillar(  TASKS  ) = (%q, %v), want (%q, nil)", p, err, search.PillarTasks)
	}
	if _, err := search.ParsePillar("unknown"); err == nil || !strings.Contains(err.Error(), "tasks") {
		t.Fatalf("ParsePillar(unknown) err = %v, want error mentioning tasks", err)
	}

	all, err := search.PillarsToRun(search.PillarAll)
	if err != nil {
		t.Fatalf("PillarsToRun(all): %v", err)
	}
	wantAll := []search.Pillar{
		search.PillarDrive,
		search.PillarNotes,
		search.PillarCalendar,
		search.PillarContacts,
		search.PillarMail,
		search.PillarTasks,
	}
	if !slices.Equal(all, wantAll) {
		t.Fatalf("PillarsToRun(all) = %v, want %v", all, wantAll)
	}

	single, err := search.PillarsToRun(search.PillarTasks)
	if err != nil || !slices.Equal(single, []search.Pillar{search.PillarTasks}) {
		t.Fatalf("PillarsToRun(tasks) = (%v, %v), want [%s]", single, err, search.PillarTasks)
	}

	if search.NeedsDrive(search.PillarTasks) {
		t.Fatal("NeedsDrive(PillarTasks) = true, want false")
	}
	if !search.NeedsDrive(search.PillarAll) || !search.NeedsDrive(search.PillarDrive) || !search.NeedsDrive(search.PillarNotes) {
		t.Fatal("expected NeedsDrive true for all/drive/notes")
	}
}

func TestReindexTasksPillarWithoutDriveStripsMarkdown(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	store, err := db.Open(ctx, db.OpenOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}

	now := "2026-12-01T12:00:00.000000Z"
	wsID := "ws_01965f00-0000-7000-8000-000000000010"
	userID := "usr_01965f00-0000-7000-8000-000000000010"
	colID := "col_01965f00-0000-7000-8000-000000000010"
	taskID := "tsk_01965f00-0000-7000-8000-000000000010"

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := store.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}
	exec(`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'sr@example.test', 'sruser', 'SR User', 'hash', 0, 'active', 'sruser', ?, ?)`, userID, now, now)
	exec(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now)
	exec(`INSERT INTO task_columns (id, workspace_id, name, role, position, version, created_at, updated_at)
		VALUES (?, ?, 'Inbox', 'inbox', 'C', 1, ?, ?)`, colID, wsID, now, now)
	exec(`INSERT INTO tasks (id, workspace_id, task_number, column_id, position, title, description, created_at, updated_at)
		VALUES (?, ?, 7, ?, 'C', 'Inspect roof', '## Notes\n\nCheck **shingles** and [[HiddenTarget|Visible Roof Label]]', ?, ?)`,
		taskID, wsID, colID, now, now)

	res, err := search.Reindex(ctx, search.ReindexOptions{
		Store:  store,
		Drive:  nil,
		Pillar: search.PillarTasks,
	})
	if err != nil {
		t.Fatalf("Reindex(tasks): %v", err)
	}
	if res.Pillar != search.PillarTasks || len(res.Pillars) != 1 || res.Pillars[0].Pillar != search.PillarTasks || res.Pillars[0].Items != 1 || res.Total != 1 {
		t.Fatalf("unexpected Reindex result: %+v", res)
	}

	var desc string
	if err := store.Reader().QueryRowContext(ctx, `SELECT description FROM tasks_fts WHERE task_id = ?`, taskID).Scan(&desc); err != nil {
		t.Fatalf("read tasks_fts description: %v", err)
	}
	if strings.Contains(desc, "**") || strings.Contains(desc, "HiddenTarget") || !strings.Contains(desc, "Visible Roof Label") || !strings.Contains(desc, "shingles") {
		t.Fatalf("expected plain-text description from tasks projection, got %q", desc)
	}
}
