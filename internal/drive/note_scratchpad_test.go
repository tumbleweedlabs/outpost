package drive_test

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func openScratchpadHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) drive.NoteDocument {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodPost, notesBasePath+"/scratchpad", nil, cookie, apiclient.SameOriginHeaders(ti))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("unexpected Cache-Control: %q", resp.Header.Get("Cache-Control"))
	}
	doc := apiclient.Decode[drive.NoteDocument](t, body)
	if doc.ID == "" || doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("invalid Scratchpad response: %+v (ETag header=%q)", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func getPreferencesHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) settings.Preferences {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[settings.Preferences](t, body)
}

func listNotesHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) drive.NoteList {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, notesBasePath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[drive.NoteList](t, body)
}

func TestScratchpadCreatePinIdempotentRenameAndRecreate(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	folder := defaultNoteFolder(t, f.TI, f.AliceCookie)
	other := createNoteHTTP(t, f, map[string]any{"name": "Alpha.md", "content": "# Alpha\n"}, nil)

	// First call creates Notes/Scratchpad.md, pins it in note_pins, and stores notes_scratchpad_id.
	first := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if first.Name != "Scratchpad.md" || first.Path != "Notes/Scratchpad.md" || first.ParentID != folder.ID || !first.InNoteFolder {
		t.Fatalf("unexpected first Scratchpad: %+v", first)
	}
	prefs := getPreferencesHTTP(t, f.TI, f.AliceCookie)
	if prefs.NotesScratchpadID != first.ID {
		t.Fatalf("notes_scratchpad_id = %q, want %q", prefs.NotesScratchpadID, first.ID)
	}
	notes := listNotesHTTP(t, f.TI, f.AliceCookie)
	if len(notes.Items) < 2 || notes.Items[0].ID != first.ID || !notes.Items[0].Pinned {
		t.Fatalf("expected Scratchpad to appear first as pinned in Notes list, got %+v", notes.Items)
	}
	if other.ID == first.ID {
		t.Fatal("Scratchpad collided with unrelated note")
	}

	// Saving content and calling again returns the updated content with the same ID and no prefs ETag bump.
	saveHeaders := apiclient.SameOriginHeaders(f.TI)
	saveHeaders["If-Match"] = first.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+first.ID, map[string]string{
		"content": "Quick thought\n",
	}, f.AliceCookie, saveHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")

	again := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if again.ID != first.ID || again.Content != "Quick thought\n" {
		t.Fatalf("repeated Scratchpad open = %+v, want id=%s content=%q", again, first.ID, "Quick thought\n")
	}
	if afterAgain := getPreferencesHTTP(t, f.TI, f.AliceCookie); afterAgain.ETag != prefs.ETag {
		t.Fatalf("idempotent Scratchpad open bumped preferences ETag: %q -> %q", prefs.ETag, afterAgain.ETag)
	}

	// Renaming inside Notes/ still resolves via notes_scratchpad_id without creating a duplicate file.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+first.ID, map[string]string{
		"name": "Quick Pad.md",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	renamed := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if renamed.ID != first.ID || renamed.Name != "Quick Pad.md" || renamed.Content != "Quick thought\n" {
		t.Fatalf("renamed Scratchpad did not resolve by notes_scratchpad_id: %+v", renamed)
	}

	// User unpinning the existing Scratchpad is respected while notes_scratchpad_id still resolves.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+first.ID+"/pin", map[string]bool{
		"pinned": false,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	_ = openScratchpadHTTP(t, f.TI, f.AliceCookie)
	for _, item := range listNotesHTTP(t, f.TI, f.AliceCookie).Items {
		if item.ID == first.ID && item.Pinned {
			t.Fatalf("opening an already-resolved Scratchpad re-pinned it after user unpinned")
		}
	}

	// Trashing the Scratchpad causes the next call to recreate a fresh pinned Notes/Scratchpad.md.
	trashDriveSelection(t, f, first.ID)
	afterTrash := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if afterTrash.ID == first.ID || afterTrash.Name != "Scratchpad.md" || afterTrash.Content != "" {
		t.Fatalf("Scratchpad after trash = %+v, want fresh empty Scratchpad.md (old id=%s)", afterTrash, first.ID)
	}
	if p := getPreferencesHTTP(t, f.TI, f.AliceCookie); p.NotesScratchpadID != afterTrash.ID {
		t.Fatalf("notes_scratchpad_id after trash = %q, want %q", p.NotesScratchpadID, afterTrash.ID)
	}
	if list := listNotesHTTP(t, f.TI, f.AliceCookie); len(list.Items) == 0 || list.Items[0].ID != afterTrash.ID || !list.Items[0].Pinned {
		t.Fatalf("recreated Scratchpad after trash is not pinned: %+v", list.Items)
	}

	// Permanently deleting the Scratchpad causes the next call to recreate it cleanly.
	trashDriveSelection(t, f, afterTrash.ID)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, driveTrashPath+"/"+afterTrash.ID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	afterPermDelete := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if afterPermDelete.ID == afterTrash.ID || afterPermDelete.Name != "Scratchpad.md" {
		t.Fatalf("Scratchpad after permanent delete = %+v, want fresh Scratchpad.md", afterPermDelete)
	}
	if p := getPreferencesHTTP(t, f.TI, f.AliceCookie); p.NotesScratchpadID != afterPermDelete.ID {
		t.Fatalf("notes_scratchpad_id after permanent delete = %q, want %q", p.NotesScratchpadID, afterPermDelete.ID)
	}
	if list := listNotesHTTP(t, f.TI, f.AliceCookie); len(list.Items) == 0 || list.Items[0].ID != afterPermDelete.ID || !list.Items[0].Pinned {
		t.Fatalf("recreated Scratchpad after permanent delete is not pinned: %+v", list.Items)
	}

	// Externally deleting Notes/Scratchpad.md on disk (before scan) still recreates cleanly.
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	if err := os.Remove(filepath.Join(root, "Notes", "Scratchpad.md")); err != nil {
		t.Fatalf("remove Scratchpad.md externally: %v", err)
	}
	afterExternalDelete := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if afterExternalDelete.ID == afterPermDelete.ID || afterExternalDelete.Name != "Scratchpad.md" {
		t.Fatalf("Scratchpad after external delete = %+v, want fresh Scratchpad.md", afterExternalDelete)
	}
	if p := getPreferencesHTTP(t, f.TI, f.AliceCookie); p.NotesScratchpadID != afterExternalDelete.ID {
		t.Fatalf("notes_scratchpad_id after external delete = %q, want %q", p.NotesScratchpadID, afterExternalDelete.ID)
	}
	if list := listNotesHTTP(t, f.TI, f.AliceCookie); len(list.Items) == 0 || list.Items[0].ID != afterExternalDelete.ID || !list.Items[0].Pinned {
		t.Fatalf("recreated Scratchpad after external delete is not pinned: %+v", list.Items)
	}

	// Moving the Scratchpad outside registered Note Folders causes the next call to create a fresh Scratchpad in Notes/.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"item_ids":  []string{afterExternalDelete.ID},
		"operation": "move",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	afterMoveOut := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if afterMoveOut.ID == afterExternalDelete.ID || afterMoveOut.Path != "Notes/Scratchpad.md" || !afterMoveOut.InNoteFolder {
		t.Fatalf("Scratchpad after moving outside Notes = %+v, want fresh Notes/Scratchpad.md", afterMoveOut)
	}
	if p := getPreferencesHTTP(t, f.TI, f.AliceCookie); p.NotesScratchpadID != afterMoveOut.ID {
		t.Fatalf("notes_scratchpad_id after moving outside Notes = %q, want %q", p.NotesScratchpadID, afterMoveOut.ID)
	}
}

func TestScratchpadConcurrentAndExternalAdoption(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)

	// Concurrent opens create exactly one Scratchpad.md and all callers get the same ID.
	type openResult struct {
		resp *http.Response
		body []byte
		err  error
	}
	const parallel = 8
	start := make(chan struct{})
	results := make(chan openResult, parallel)
	headers := apiclient.SameOriginHeaders(f.TI)
	var wg sync.WaitGroup
	for range parallel {
		wg.Go(func() {
			<-start
			req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.TI.URL+notesBasePath+"/scratchpad", nil)
			if err != nil {
				results <- openResult{err: err}
				return
			}
			req.AddCookie(f.AliceCookie)
			for k, v := range headers {
				req.Header.Set(k, v)
			}
			resp, err := f.TI.Client.Do(req)
			if err != nil {
				results <- openResult{err: err}
				return
			}
			body, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			results <- openResult{resp: resp, body: body, err: readErr}
		})
	}
	close(start)
	wg.Wait()
	close(results)

	var gotID string
	for res := range results {
		if res.err != nil {
			t.Fatalf("concurrent Scratchpad request failed: %v", res.err)
		}
		apiclient.AssertStatus(t, res.resp, res.body, http.StatusOK, "")
		doc := apiclient.Decode[drive.NoteDocument](t, res.body)
		if doc.ID == "" || doc.ETag == "" || res.resp.Header.Get("ETag") != doc.ETag {
			t.Fatalf("invalid concurrent Scratchpad response: %+v", doc)
		}
		if gotID == "" {
			gotID = doc.ID
		}
		if doc.ID != gotID || doc.Path != "Notes/Scratchpad.md" {
			t.Errorf("unexpected concurrent Scratchpad response: %+v (want id=%s)", doc, gotID)
		}
	}
	entries, err := os.ReadDir(filepath.Join(f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID), "Notes"))
	if err != nil || len(entries) != 1 || entries[0].Name() != "Scratchpad.md" {
		t.Fatalf("expected single Scratchpad.md in Notes, got %v (%v)", entries, err)
	}
	if p := getPreferencesHTTP(t, f.TI, f.AliceCookie); p.NotesScratchpadID != gotID {
		t.Fatalf("notes_scratchpad_id = %q, want %q", p.NotesScratchpadID, gotID)
	}
	if list := listNotesHTTP(t, f.TI, f.AliceCookie); len(list.Items) != 1 || !list.Items[0].Pinned {
		t.Fatalf("expected single pinned Scratchpad, got %+v", list.Items)
	}

	// Pre-existing external Notes/Scratchpad.md (not yet scanned, no saved ID) is adopted, preserved, and pinned.
	bobRoot := f.TI.WorkspaceStoragePath(t, f.Bob.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(bobRoot, "Notes", "Scratchpad.md"), []byte("External scratch\r\n"))
	adopted := openScratchpadHTTP(t, f.TI, f.BobCookie)
	if adopted.Name != "Scratchpad.md" || adopted.Content != "External scratch\r\n" {
		t.Fatalf("did not adopt external Scratchpad.md: %+v", adopted)
	}
	if p := getPreferencesHTTP(t, f.TI, f.BobCookie); p.NotesScratchpadID != adopted.ID {
		t.Fatalf("Bob notes_scratchpad_id = %q, want %q", p.NotesScratchpadID, adopted.ID)
	}
	if list := listNotesHTTP(t, f.TI, f.BobCookie); len(list.Items) != 1 || list.Items[0].ID != adopted.ID || !list.Items[0].Pinned {
		t.Fatalf("adopted Scratchpad is not pinned: %+v", list.Items)
	}
}

func TestS3ScratchpadReadOnlyOpensExistingAndRejectsMissing(t *testing.T) {
	t.Parallel()
	const bucket = "scratchpad-s3-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "alice/Notes/Scratchpad.md", []byte("Existing S3 scratch\r\n"), time.Time{})
	s3.Put(bucket, "bob/Notes/Keep.md", []byte("Keep folder present\n"), time.Time{})

	f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(time.Date(2026, 3, 7, 8, 30, 0, 0, time.UTC)))

	// Attach Alice's S3 workspace as read-only while Scratchpad.md already exists in S3 (notes_scratchpad_id unset).
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "alice", true)
	// Attach Bob's S3 workspace as read-only with NO Scratchpad.md in S3.
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Bob.ID, s3, bucket, "bob", true)

	// Block all S3 writes to prove read-only Scratchpad open never writes to S3.
	s3.FailWrite(http.MethodPut, "*", http.StatusForbidden)

	// Alice opens existing Scratchpad on read-only S3 even with notes_scratchpad_id unset.
	aliceDoc := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if aliceDoc.Name != "Scratchpad.md" || aliceDoc.Content != "Existing S3 scratch\r\n" {
		t.Fatalf("read-only S3 did not open existing Scratchpad: %+v", aliceDoc)
	}
	if p := getPreferencesHTTP(t, f.TI, f.AliceCookie); p.NotesScratchpadID != aliceDoc.ID {
		t.Fatalf("Alice notes_scratchpad_id = %q, want %q", p.NotesScratchpadID, aliceDoc.ID)
	}
	if list := listNotesHTTP(t, f.TI, f.AliceCookie); len(list.Items) == 0 || list.Items[0].ID != aliceDoc.ID || !list.Items[0].Pinned {
		t.Fatalf("read-only S3 Scratchpad was not pinned in DB: %+v", list.Items)
	}

	// Second call resolves directly by notes_scratchpad_id on read-only S3.
	aliceAgain := openScratchpadHTTP(t, f.TI, f.AliceCookie)
	if aliceAgain.ID != aliceDoc.ID || aliceAgain.Content != "Existing S3 scratch\r\n" {
		t.Fatalf("second read-only S3 Scratchpad open = %+v, want id=%s", aliceAgain, aliceDoc.ID)
	}

	// Bob has no Scratchpad on his read-only S3 workspace -> 403 storage_read_only without writing to S3.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/scratchpad", nil, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusForbidden, "storage_read_only")
	if _, found := s3.Object(bucket, "bob/Notes/Scratchpad.md"); found {
		t.Fatal("Scratchpad wrote to a read-only S3 Storage Backend")
	}
}
