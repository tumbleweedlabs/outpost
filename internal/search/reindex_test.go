package search_test

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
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

func TestReindexTasksMatchesLiveIndexerExactly(t *testing.T) {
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
	wsID := "ws_01965f00-0000-7000-8000-000000000020"
	userID := "usr_01965f00-0000-7000-8000-000000000020"
	bookID := "abk_01965f00-0000-7000-8000-000000000020"
	contactLiveID := "cnt_01965f00-0000-7000-8000-000000000021"
	contactFallbackID := "cnt_01965f00-0000-7000-8000-000000000022"
	contactDeletedID := "cnt_01965f00-0000-7000-8000-000000000023"

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := store.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}
	exec(`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'parity@example.test', 'parityuser', 'Parity User', 'hash', 0, 'active', 'parityuser', ?, ?)`, userID, now, now)
	exec(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now)
	exec(`INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Contacts', 'contacts')`, bookID, wsID)
	// Contact 1: folded + escaped vCard FN with group prefix and quoted parameter colon.
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid, dav_name)
		VALUES (?, ?, ?, 'Grace', 'Hopper', 'Navy', ?, 'uid-1', 'uid-1.vcf')`,
		contactLiveID, wsID, bookID,
		"BEGIN:VCARD\r\nVERSION:3.0\r\nitem1.FN;X-NOTE=\"a:b\":Admiral Grace\\, \r\n Hopper\r\nN:Hopper;Grace;;;\r\nEND:VCARD\r\n",
	)
	// Contact 2: no FN in vCard, falls back to first/last name.
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid, dav_name)
		VALUES (?, ?, ?, 'Alan', 'Turing', 'Bletchley', ?, 'uid-2', 'uid-2.vcf')`,
		contactFallbackID, wsID, bookID,
		"BEGIN:VCARD\r\nVERSION:3.0\r\nN:Turing;Alan;;;\r\nEND:VCARD\r\n",
	)
	// Contact 3: exists at task creation time, then deleted before reindex.
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid, dav_name)
		VALUES (?, ?, ?, 'Ada', 'Lovelace', 'Engine', ?, 'uid-3', 'uid-3.vcf')`,
		contactDeletedID, wsID, bookID,
		"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nEND:VCARD\r\n",
	)

	svc, err := tasks.NewService(tasks.Options{Store: store})
	if err != nil {
		t.Fatalf("tasks.NewService: %v", err)
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := tasks.ProvisionNewTx(ctx, q, clock.RealClock{}, wsID)
		return err
	}); err != nil {
		t.Fatalf("ProvisionNewTx: %v", err)
	}

	createTask := func(params tasks.CreateTaskParams) tasks.TaskResource {
		t.Helper()
		var created tasks.TaskResource
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var cerr error
			created, cerr = svc.CreateTaskTx(ctx, q, wsID, params)
			return cerr
		}); err != nil {
			t.Fatalf("CreateTaskTx %q: %v", params.Title, err)
		}
		return created
	}

	blocker := createTask(tasks.CreateTaskParams{
		Title:       "Blocker task",
		Description: "Plain blocker",
	})

	// Bump counter to test double-digit and triple-digit task numbers too.
	exec(`UPDATE task_counters SET next_number = 12 WHERE workspace_id = ?`, wsID)
	richTask := createTask(tasks.CreateTaskParams{
		Title:       "Parity target",
		Description: "# Plan\n\n- Check **boiler** &amp; valves\n- See [[HiddenNote|Visible Link]]\n",
		Tags:        []string{"Home/Plumbing", "urgent"},
		WaitingOn: []tasks.TaskWaitingOnInput{
			{Kind: tasks.WaitingKindText, Label: "Vendor estimate"},
			{Kind: tasks.WaitingKindContact, TargetID: contactLiveID},
			{Kind: tasks.WaitingKindContact, TargetID: contactFallbackID},
			{Kind: tasks.WaitingKindContact, TargetID: contactDeletedID},
			{Kind: tasks.WaitingKindTask, TargetID: blocker.ID},
			{Kind: tasks.WaitingKindTag, TargetID: "#ops/review"},
		},
	})

	exec(`UPDATE task_counters SET next_number = 105 WHERE workspace_id = ?`, wsID)
	bigNumTask := createTask(tasks.CreateTaskParams{
		Title: "Triple digit task",
	})

	// Delete contact 3 so both live-indexed row and reindexed row rely on last_known_label.
	exec(`DELETE FROM contacts WHERE id = ?`, contactDeletedID)

	type ftsSnapshot struct {
		wsToken, taskID, taskRef, title, tags, desc, waitingOn string
	}
	snapshotAll := func() map[string]ftsSnapshot {
		t.Helper()
		rows, err := store.Reader().QueryContext(ctx, `
			SELECT f.ws_token, f.task_id, f.task_ref, f.title, f.tags, f.description, f.waiting_on
			FROM tasks_fts f
			JOIN tasks_fts_entries e ON e.fts_rowid = f.rowid
			ORDER BY f.task_id ASC`)
		if err != nil {
			t.Fatalf("query tasks_fts: %v", err)
		}
		defer rows.Close()
		out := map[string]ftsSnapshot{}
		for rows.Next() {
			var s ftsSnapshot
			if err := rows.Scan(&s.wsToken, &s.taskID, &s.taskRef, &s.title, &s.tags, &s.desc, &s.waitingOn); err != nil {
				t.Fatalf("scan tasks_fts: %v", err)
			}
			out[s.taskID] = s
		}
		if err := rows.Err(); err != nil {
			t.Fatalf("iterate tasks_fts: %v", err)
		}
		return out
	}

	live := snapshotAll()
	if len(live) != 3 {
		t.Fatalf("expected 3 live-indexed rows, got %d", len(live))
	}

	// Wipe tasks_fts and tasks_fts_entries, then rebuild via search.Reindex.
	exec(`DELETE FROM tasks_fts`)
	exec(`DELETE FROM tasks_fts_entries`)
	res, err := search.Reindex(ctx, search.ReindexOptions{
		Store:  store,
		Pillar: search.PillarTasks,
	})
	if err != nil {
		t.Fatalf("search.Reindex(tasks): %v", err)
	}
	if res.Total != 3 {
		t.Fatalf("Reindex total = %d, want 3", res.Total)
	}

	rebuilt := snapshotAll()
	for _, taskID := range []string{blocker.ID, richTask.ID, bigNumTask.ID} {
		if live[taskID] != rebuilt[taskID] {
			t.Errorf("tasks_fts mismatch for %s:\n  live:    %+v\n  rebuilt: %+v", taskID, live[taskID], rebuilt[taskID])
		}
	}
}
