package drive

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// notesExplainPlanDB wraps *sql.DB as a sqlcgen.DBTX and captures the real
// SQLite EXPLAIN QUERY PLAN for every sqlc-generated query executed through it.
type notesExplainPlanDB struct {
	db    *sql.DB
	plans []string
}

func (e *notesExplainPlanDB) recordPlan(ctx context.Context, query string, args ...any) error {
	planRows, err := e.db.QueryContext(ctx, "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		return err
	}
	defer func() { _ = planRows.Close() }()

	var details []string
	for planRows.Next() {
		var rowID, parent, notUsed int
		var detail string
		if err := planRows.Scan(&rowID, &parent, &notUsed, &detail); err != nil {
			return err
		}
		details = append(details, detail)
	}
	if err := planRows.Err(); err != nil {
		return err
	}
	e.plans = append(e.plans, strings.Join(details, "\n"))
	return nil
}

func (e *notesExplainPlanDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return e.db.ExecContext(ctx, query, args...)
}

func (e *notesExplainPlanDB) PrepareContext(ctx context.Context, query string) (*sql.Stmt, error) {
	return e.db.PrepareContext(ctx, query)
}

func (e *notesExplainPlanDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := e.recordPlan(ctx, query, args...); err != nil {
		return nil, err
	}
	return e.db.QueryContext(ctx, query, args...)
}

func (e *notesExplainPlanDB) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	_ = e.recordPlan(ctx, query, args...)
	return e.db.QueryRowContext(ctx, query, args...)
}

func seedNotesQueryPlanWorkspace(t *testing.T, store *db.Store) (wsID, notesFolderID, subFolderID string, noteIDs []string) {
	t.Helper()
	ctx := t.Context()
	userID := id.MustNew(id.PrefixUser)
	wsID = userID
	notesFolderID = id.MustNew(id.PrefixItem)
	subFolderID = id.MustNew(id.PrefixItem)
	filesFolderID := id.MustNew(id.PrefixItem)

	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "notes-plan@example.test", Username: "notesplan", Status: "active", StorageSlug: "notesplan",
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: wsID, UserID: userID}); err != nil {
			return err
		}
		insertItem := func(itemID, relPath, parentID, name, kind, class string, modifiedNs, missingSince int64) error {
			_, execErr := q.DB().ExecContext(ctx, `
				INSERT INTO drive_items (
					id, workspace_id, rel_path, parent_id, name, kind,
					size_bytes, modified_ns, classification, local_version, missing_since
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				itemID, wsID, relPath, parentID, name, kind, 128, modifiedNs, class, "v1:128:1", missingSince)
			return execErr
		}
		if err := insertItem(notesFolderID, "Notes", "", "Notes", "folder", visible, 1000, 0); err != nil {
			return err
		}
		if err := insertItem(subFolderID, "Notes/Projects", notesFolderID, "Projects", "folder", visible, 1000, 0); err != nil {
			return err
		}
		if err := insertItem(filesFolderID, "Files", "", "Files", "folder", visible, 1000, 0); err != nil {
			return err
		}

		// Seed a realistic multi-thousand-row mix (2,000 Notes + 5,000 non-note
		// Drive files) so production PRAGMA optimize statistics exercise real
		// planner cost comparisons against sqlite_autoindex_drive_items_2.
		const (
			rootNoteCount = 1500
			subNoteCount  = 500
			totalNotes    = rootNoteCount + subNoteCount
		)
		stmt, err := q.DB().PrepareContext(ctx, `
			INSERT INTO drive_items (
				id, workspace_id, rel_path, parent_id, name, kind,
				size_bytes, modified_ns, classification, local_version, missing_since
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return err
		}
		defer func() { _ = stmt.Close() }()

		noteIDs = make([]string, 0, totalNotes)
		for i := range totalNotes {
			nid := id.MustNew(id.PrefixItem)
			noteIDs = append(noteIDs, nid)
			parent := notesFolderID
			name := fmt.Sprintf("Note-%04d.md", i)
			rel := "Notes/" + name
			if i >= rootNoteCount {
				parent = subFolderID
				name = fmt.Sprintf("Sub-%04d.MD", i)
				rel = "Notes/Projects/" + name
			}
			if _, err := stmt.ExecContext(ctx, nid, wsID, rel, parent, name, "file", 128, int64(2000+i), visible, "v1:128:1", 0); err != nil {
				return err
			}
		}
		// Pin one note and tag one note.
		if _, err := q.InsertNotePin(ctx, sqlcgen.InsertNotePinParams{WorkspaceID: wsID, ItemID: noteIDs[0]}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO note_metadata (workspace_id, item_id, content_version, title, headings, tags, aliases)
			VALUES (?, ?, 'v1:128:1', 'Tagged', '[]', '["work"]', '[]')`, wsID, noteIDs[1]); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO note_tag_paths (workspace_id, item_id, path) VALUES (?, ?, 'work')`, wsID, noteIDs[1]); err != nil {
			return err
		}

		// Non-note Drive files (binary/text files, standalone .md outside Notes/,
		// non-.md attachments inside Notes/, hidden/missing/trashed .md files).
		for i := range 5000 {
			name := fmt.Sprintf("document-%04d.pdf", i)
			if _, err := stmt.ExecContext(ctx,
				id.MustNew(id.PrefixItem),
				wsID,
				"Files/"+name,
				filesFolderID,
				name,
				"file", 128, int64(10000+i), visible, "v1:128:1", 0,
			); err != nil {
				return err
			}
		}
		if err := insertItem(id.MustNew(id.PrefixItem), "Files/README.md", filesFolderID, "README.md", "file", visible, 4000, 0); err != nil {
			return err
		}
		if err := insertItem(id.MustNew(id.PrefixItem), "Notes/diagram.png", notesFolderID, "diagram.png", "file", visible, 4001, 0); err != nil {
			return err
		}
		if err := insertItem(id.MustNew(id.PrefixItem), "Notes/.hidden.md", notesFolderID, ".hidden.md", "file", hidden, 4002, 0); err != nil {
			return err
		}
		if err := insertItem(id.MustNew(id.PrefixItem), "Notes/Gone.md", notesFolderID, "Gone.md", "file", visible, 4003, 1); err != nil {
			return err
		}
		if err := insertItem(id.MustNew(id.PrefixItem), ".trash/Deleted.md", "", "Deleted.md", "file", visible, 4004, 0); err != nil {
			return err
		}
		if err := insertItem(id.MustNew(id.PrefixItem), "Notes/.md", notesFolderID, ".md", "file", visible, 4005, 0); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		t.Fatalf("seed notes query plan workspace: %v", err)
	}
	if err := store.Optimize(ctx); err != nil {
		t.Fatalf("store.Optimize: %v", err)
	}
	return wsID, notesFolderID, subFolderID, noteIDs
}

func TestNotesListingCountingAndBatchQueryPlans(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})
	wsID, notesFolderID, subFolderID, noteIDs := seedNotesQueryPlanWorkspace(t, store)

	batchSample := noteIDs[:25]
	rawBatchIDs, err := json.Marshal(batchSample)
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name           string
		run            func(context.Context, *sqlcgen.Queries) error
		wantSubstrings []string
		forbid         []string
	}{
		{
			name: "list_notes_default",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				rows, err := q.ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
					HasTagFilter: 0,
					TagPathsJson: "[]",
					WorkspaceID:  wsID,
					PinFirst:     1,
					SortBy:       "modified",
					PageSize:     51,
				})
				if err != nil {
					return err
				}
				if len(rows) != 51 {
					return fmt.Errorf("got %d notes, want 51", len(rows))
				}
				return nil
			},
			wantSubstrings: []string{"COVERING INDEX drive_items_notes"},
			forbid:         []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name", "CORRELATED SCALAR SUBQUERY 1"},
		},
		{
			name: "list_notes_recent",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				rows, err := q.ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
					HasTagFilter: 0,
					TagPathsJson: "[]",
					WorkspaceID:  wsID,
					PinFirst:     0,
					SortBy:       "modified",
					PageSize:     51,
				})
				if err != nil {
					return err
				}
				if len(rows) != 51 {
					return fmt.Errorf("got %d notes, want 51", len(rows))
				}
				return nil
			},
			wantSubstrings: []string{"COVERING INDEX drive_items_notes"},
			forbid:         []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name", "CORRELATED SCALAR SUBQUERY 1"},
		},
		{
			name: "list_notes_subfolder_recursive",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				rows, err := q.ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
					HasTagFilter:      0,
					TagPathsJson:      "[]",
					WorkspaceID:       wsID,
					ParentID:          subFolderID,
					FilterPrefixStart: "Notes/Projects/",
					FilterPrefixEnd:   "Notes/Projects0",
					PinFirst:          1,
					SortBy:            "modified",
					PageSize:          51,
				})
				if err != nil {
					return err
				}
				if len(rows) != 51 {
					return fmt.Errorf("got %d subfolder notes, want 51", len(rows))
				}
				return nil
			},
			wantSubstrings: []string{"COVERING INDEX drive_items_notes"},
			forbid:         []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name", "CORRELATED SCALAR SUBQUERY 1"},
		},
		{
			name: "list_notes_subfolder_direct",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				rows, err := q.ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
					HasTagFilter: 0,
					TagPathsJson: "[]",
					WorkspaceID:  wsID,
					ParentID:     notesFolderID,
					Direct:       1,
					PinFirst:     1,
					SortBy:       "modified",
					PageSize:     51,
				})
				if err != nil {
					return err
				}
				if len(rows) != 51 {
					return fmt.Errorf("got %d direct root notes, want 51", len(rows))
				}
				return nil
			},
			wantSubstrings: []string{"COVERING INDEX drive_items_notes"},
			forbid:         []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name", "CORRELATED SCALAR SUBQUERY 1"},
		},
		{
			name: "list_notes_tag_filtered",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				rows, err := q.ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
					HasTagFilter: 1,
					TagPathsJson: `["work"]`,
					WorkspaceID:  wsID,
					PinFirst:     1,
					SortBy:       "modified",
					PageSize:     51,
				})
				if err != nil {
					return err
				}
				if len(rows) != 1 || rows[0].DriveItem.ID != noteIDs[1] {
					return fmt.Errorf("got %d tagged notes, want 1 (%s)", len(rows), noteIDs[1])
				}
				return nil
			},
			wantSubstrings: []string{"COVERING INDEX drive_items_notes"},
			forbid:         []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name", "CORRELATED SCALAR SUBQUERY 1"},
		},
		{
			name: "list_notes_pinned_only",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				rows, err := q.ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
					HasTagFilter: 0,
					TagPathsJson: "[]",
					WorkspaceID:  wsID,
					PinnedOnly:   1,
					PinFirst:     1,
					SortBy:       "modified",
					PageSize:     51,
				})
				if err != nil {
					return err
				}
				if len(rows) != 1 || rows[0].DriveItem.ID != noteIDs[0] {
					return fmt.Errorf("got %d pinned notes, want 1 (%s)", len(rows), noteIDs[0])
				}
				return nil
			},
			wantSubstrings: []string{"SEARCH "},
			forbid:         []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name"},
		},
		{
			name: "count_notes_by_parent",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				rows, err := q.CountNotesByParent(ctx, wsID)
				if err != nil {
					return err
				}
				got := make(map[string]int64, len(rows))
				for _, r := range rows {
					got[r.ParentID] = r.NoteCount
				}
				if len(got) != 2 || got[notesFolderID] != 1500 || got[subFolderID] != 500 {
					return fmt.Errorf("counts = %+v, want {%s:1500 %s:500}", got, notesFolderID, subFolderID)
				}
				return nil
			},
			wantSubstrings: []string{"COVERING INDEX drive_items_notes"},
			forbid:         []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name", "CORRELATED SCALAR SUBQUERY 1"},
		},
		{
			name: "count_pinned_notes",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				count, err := q.CountPinnedNotes(ctx, wsID)
				if err != nil {
					return err
				}
				if count != 1 {
					return fmt.Errorf("pinned count = %d, want 1", count)
				}
				return nil
			},
			wantSubstrings: []string{"sqlite_autoindex_note_pins_1"},
			forbid:         []string{"SCAN drive_items", "SCAN i", "visible_drive_items_by_folded_name"},
		},
		{
			name: "list_visible_drive_items_by_ids",
			run: func(ctx context.Context, q *sqlcgen.Queries) error {
				rows, err := q.ListVisibleDriveItemsByIDs(ctx, sqlcgen.ListVisibleDriveItemsByIDsParams{
					WorkspaceID: wsID,
					IdsJson:     string(rawBatchIDs),
				})
				if err != nil {
					return err
				}
				if len(rows) != len(batchSample) {
					return fmt.Errorf("got %d batch items, want %d", len(rows), len(batchSample))
				}
				return nil
			},
			wantSubstrings: []string{"SEARCH drive_items USING INDEX sqlite_autoindex_drive_items_3 (workspace_id=? AND id=?)"},
			forbid:         []string{"SCAN drive_items"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := &notesExplainPlanDB{db: store.Reader()}
			q := sqlcgen.New(recorder)
			if err := tc.run(t.Context(), q); err != nil {
				t.Fatalf("%s query failed: %v", tc.name, err)
			}
			if len(recorder.plans) != 1 {
				t.Fatalf("%s captured %d query plans, want 1", tc.name, len(recorder.plans))
			}
			plan := recorder.plans[0]
			for _, want := range tc.wantSubstrings {
				if !strings.Contains(plan, want) {
					t.Errorf("%s plan missing %q:\n%s", tc.name, want, plan)
				}
			}
			for _, bad := range tc.forbid {
				if strings.Contains(plan, bad) {
					t.Errorf("%s plan unexpectedly contained %q:\n%s", tc.name, bad, plan)
				}
			}
		})
	}

	// Verify active_note_folders gate still hides notes when the Notes folder is missing.
	if _, err := store.Writer().ExecContext(t.Context(),
		`UPDATE drive_items SET missing_since = 1 WHERE workspace_id = ? AND id = ?`, wsID, notesFolderID); err != nil {
		t.Fatal(err)
	}
	rows, err := store.Queries().ListNotesInRegisteredFolders(t.Context(), sqlcgen.ListNotesInRegisteredFoldersParams{
		HasTagFilter: 0, TagPathsJson: "[]", WorkspaceID: wsID, PinFirst: 1, SortBy: "modified", PageSize: 51,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 0 {
		t.Fatalf("expected 0 notes when Notes folder is missing, got %d", len(rows))
	}
	counts, err := store.Queries().CountNotesByParent(t.Context(), wsID)
	if err != nil {
		t.Fatal(err)
	}
	if len(counts) != 0 {
		t.Fatalf("expected 0 parent counts when Notes folder is missing, got %+v", counts)
	}
	pinnedCount, err := store.Queries().CountPinnedNotes(t.Context(), wsID)
	if err != nil {
		t.Fatal(err)
	}
	if pinnedCount != 0 {
		t.Fatalf("expected 0 pinned count when Notes folder is missing, got %d", pinnedCount)
	}
}
