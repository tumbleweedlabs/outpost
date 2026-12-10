package drive_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestNotesListPinnedFilterSortingPreviewAndPagination(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	subfolder := driveCreateFolder(t, f, root.ID, "Projects", nil)

	// Create notes across root and nested folder. UUIDv7 creation order:
	// alpha (oldest) < charlie < bravo < unpinned (newest).
	alpha := createNoteHTTP(t, f, map[string]any{
		"name":    "Alpha.md",
		"content": "---\nsecret: yaml\n---\n# Alpha\n\nAlpha pinned preview.\n",
	}, nil)
	charlie := createNoteHTTP(t, f, map[string]any{
		"name":      "Charlie.md",
		"parent_id": subfolder.ID,
		"content":   "# Charlie\n\nCharlie pinned preview.\n",
	}, nil)
	bravo := createNoteHTTP(t, f, map[string]any{
		"name":    "Bravo.md",
		"content": "# Bravo\n\nBravo pinned preview.\n",
	}, nil)
	unpinned := createNoteHTTP(t, f, map[string]any{
		"name":    "Unpinned.md",
		"content": "# Unpinned\n\nShould not appear in pinned=true.\n",
	}, nil)

	// Set distinct mtimes so modified order differs from created and name:
	// modified DESC: charlie > alpha > bravo
	// created DESC:  bravo > charlie > alpha
	// name ASC:      alpha < bravo < charlie
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	base := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	for relPath, mtime := range map[string]time.Time{
		alpha.Path:    base.Add(2 * time.Hour),
		charlie.Path:  base.Add(3 * time.Hour),
		bravo.Path:    base.Add(1 * time.Hour),
		unpinned.Path: base.Add(4 * time.Hour),
	} {
		if err := os.Chtimes(filepath.Join(storage, relPath), mtime, mtime); err != nil {
			t.Fatalf("chtimes %s: %v", relPath, err)
		}
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}

	// Empty pinned listing before pinning anything.
	resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"?pinned=true")
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if empty := apiclient.Decode[drive.NoteList](t, raw); len(empty.Items) != 0 || empty.HasMore {
		t.Fatalf("expected empty pinned list before pinning, got %+v", empty)
	}

	// Pin alpha, charlie, and bravo (leave unpinned unpinned).
	for _, id := range []string{alpha.ID, charlie.ID, bravo.ID} {
		resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+id+"/pin",
			map[string]bool{"pinned": true}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	}

	// Bob pinning his own note must not leak into Alice's pinned list.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath,
		map[string]any{"name": "BobPinned.md"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
	bobNote := apiclient.Decode[drive.NoteDocument](t, raw)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+bobNote.ID+"/pin",
		map[string]bool{"pinned": true}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")

	collectPaged := func(sort string) ([]drive.ListedNote, string) {
		t.Helper()
		var got []drive.ListedNote
		var firstCursor string
		cursor := ""
		for {
			query := url.Values{"pinned": {"true"}, "sort": {sort}, "preview": {"true"}, "limit": {"1"}}
			if cursor != "" {
				query.Set("cursor", cursor)
			}
			resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?"+query.Encode(), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
			page := apiclient.Decode[drive.NoteList](t, raw)
			got = append(got, page.Items...)
			if len(got) > 4 {
				t.Fatalf("sort %s paginated too many items: %+v", sort, got)
			}
			if !page.HasMore {
				break
			}
			if firstCursor == "" && page.NextCursor != nil {
				firstCursor = *page.NextCursor
			}
			cursor = *page.NextCursor
		}
		return got, firstCursor
	}

	for _, tc := range []struct {
		sort string
		want []string
	}{
		{"modified", []string{charlie.ID, alpha.ID, bravo.ID}},
		{"name", []string{alpha.ID, bravo.ID, charlie.ID}},
		{"created", []string{bravo.ID, charlie.ID, alpha.ID}},
	} {
		items, firstCursor := collectPaged(tc.sort)
		gotIDs := make([]string, len(items))
		for i, item := range items {
			gotIDs[i] = item.ID
			if !item.Pinned {
				t.Fatalf("sort %s returned unpinned note: %+v", tc.sort, item)
			}
			if !strings.Contains(item.PreviewMarkdown, "pinned preview.") {
				t.Fatalf("sort %s missing preview for %s: %q", tc.sort, item.Title, item.PreviewMarkdown)
			}
		}
		if !slices.Equal(gotIDs, tc.want) {
			t.Fatalf("pinned=true sort=%s returned %v, want %v", tc.sort, gotIDs, tc.want)
		}
		// A cursor scoped to pinned=true must be rejected when reused on pinned=false.
		if firstCursor == "" {
			t.Fatalf("expected non-empty pagination cursor for sort %s", tc.sort)
		}
		badQuery := url.Values{"sort": {tc.sort}, "preview": {"true"}, "limit": {"1"}, "cursor": {firstCursor}}
		resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?"+badQuery.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_cursor")
	}
}

func TestNoteFoldersPinnedCountExclusions(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	root := defaultNoteFolder(t, f.TI, f.AliceCookie)
	subfolder := driveCreateFolder(t, f, root.ID, "Work", nil)
	outside := driveCreateFolder(t, f, "", "Outside", nil)
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	getPinnedCount := func() int64 {
		t.Helper()
		resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"/folders")
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		return apiclient.Decode[drive.NoteFolderList](t, raw).PinnedCount
	}
	listPinnedIDs := func() []string {
		t.Helper()
		resp, raw := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"?pinned=true")
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		items := apiclient.Decode[drive.NoteList](t, raw).Items
		ids := make([]string, len(items))
		for i, item := range items {
			ids[i] = item.ID
		}
		return ids
	}
	pinNote := func(cookie *http.Cookie, itemID string, pinned bool) {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+itemID+"/pin",
			map[string]bool{"pinned": pinned}, cookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	}

	if got := getPinnedCount(); got != 0 {
		t.Fatalf("initial pinned_count = %d, want 0", got)
	}

	liveRoot := createNoteHTTP(t, f, map[string]any{"name": "Keep.md", "content": "# Keep\n"}, nil)
	toTrash := createNoteHTTP(t, f, map[string]any{"name": "TrashMe.md", "parent_id": subfolder.ID}, nil)
	toMoveOut := createNoteHTTP(t, f, map[string]any{"name": "MoveOut.md", "parent_id": subfolder.ID}, nil)
	toHide := createNoteHTTP(t, f, map[string]any{"name": "HideMe.md"}, nil)

	// Seed a hidden Markdown file inside Notes/ and another user's pinned note.
	apiclient.WriteFixtureFile(t, filepath.Join(storage, "Notes", ".secret.md"), []byte("# Secret\n"))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting hidden file: %v", err)
	}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath,
		map[string]any{"name": "Bob.md"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusCreated, "")
	bobNote := apiclient.Decode[drive.NoteDocument](t, raw)
	pinNote(f.BobCookie, bobNote.ID, true)

	for _, id := range []string{liveRoot.ID, toTrash.ID, toMoveOut.ID, toHide.ID} {
		pinNote(f.AliceCookie, id, true)
	}
	if got := getPinnedCount(); got != 4 {
		t.Fatalf("pinned_count after pinning 4 live notes = %d, want 4", got)
	}

	// 1. Exclude trashed note (stale note_pins row remains in SQLite).
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath,
		trashSelection(toTrash.ID), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNoContent, "")
	if got := getPinnedCount(); got != 3 {
		t.Fatalf("pinned_count after trashing 1 pinned note = %d, want 3", got)
	}

	// 2. Exclude note moved outside Notes/ (stale note_pins row remains in SQLite).
	driveTransfer(t, f, outside.ID, "move", []string{toMoveOut.ID})
	if got := getPinnedCount(); got != 2 {
		t.Fatalf("pinned_count after moving 1 pinned note outside Notes/ = %d, want 2", got)
	}

	// 3. Exclude hidden/missing notes: renaming a pinned note to a dotfile leaves
	// its original row hidden or missing, and attaching a stale pin row directly
	// to a live dotfile (classification='hidden', missing_since=0) specifically
	// exercises the classification='visible' exclusion.
	if err := os.Rename(filepath.Join(storage, toHide.Path), filepath.Join(storage, "Notes", ".HideMe.md")); err != nil {
		t.Fatalf("rename to hidden file: %v", err)
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting after hiding note: %v", err)
	}
	var secretID, secretClass string
	var secretMissing int64
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT id, classification, missing_since FROM drive_items WHERE workspace_id = ? AND rel_path = 'Notes/.secret.md'`,
		f.Alice.WorkspaceID,
	).Scan(&secretID, &secretClass, &secretMissing); err != nil {
		t.Fatalf("lookup hidden .secret.md item: %v", err)
	}
	if secretClass != "hidden" || secretMissing != 0 {
		t.Fatalf(".secret.md classification=%q missing_since=%d, want hidden / 0", secretClass, secretMissing)
	}
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO note_pins(workspace_id, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
		f.Alice.WorkspaceID, secretID,
	); err != nil {
		t.Fatalf("insert stale pin row for hidden note: %v", err)
	}
	if got := getPinnedCount(); got != 1 {
		t.Fatalf("pinned_count after hiding pinned notes = %d, want 1", got)
	}

	// Confirm stale note_pins rows still exist in SQLite so we verified the SQL filter, not row deletion.
	var totalPinRows int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM note_pins WHERE workspace_id = ?`, f.Alice.WorkspaceID,
	).Scan(&totalPinRows); err != nil {
		t.Fatalf("count raw note_pins rows: %v", err)
	}
	if totalPinRows < 4 {
		t.Fatalf("expected stale note_pins rows to remain for exclusion check, got %d", totalPinRows)
	}

	// Only liveRoot remains in both pinned_count and GET /api/v1/notes?pinned=true.
	if got := listPinnedIDs(); !slices.Equal(got, []string{liveRoot.ID}) {
		t.Fatalf("pinned=true IDs = %v, want [%s]", got, liveRoot.ID)
	}

	// Unpinning the last live note brings pinned_count to 0.
	pinNote(f.AliceCookie, liveRoot.ID, false)
	if got := getPinnedCount(); got != 0 {
		t.Fatalf("pinned_count after unpinning last live note = %d, want 0", got)
	}
	if got := listPinnedIDs(); len(got) != 0 {
		t.Fatalf("pinned=true IDs after unpinning all = %v, want empty", got)
	}
}
