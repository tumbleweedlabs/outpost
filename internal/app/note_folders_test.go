package app_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestNoteFolderRegistrationLifecycle(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	defaultFolder := defaultNoteFolder(t, f.ti, f.aliceCookie)
	vault := driveCreateFolder(t, f, "", "Vault", nil)
	nested := driveCreateFolder(t, f, vault.ID, "Nested", nil)
	tool := driveCreateFolder(t, f, vault.ID, ".private", nil)
	headers := sameOriginHeaders(f.ti)
	mutate := func(method, suffix string, payload any, status int, code string) {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, method, notesBasePath+suffix, payload, f.aliceCookie, headers)
		assertAccountStatus(t, resp, raw, status, code)
	}
	list := func(want ...string) {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/folders", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		folders := decodeIsolation[drive.NoteFolderList](t, raw).Items
		got := make([]string, 0, len(folders))
		for _, folder := range folders {
			got = append(got, folder.ID)
		}
		if folders == nil || !slices.Equal(got, want) {
			t.Fatalf("folder order = %v, want %v", got, want)
		}
	}

	trashDriveSelection(t, f, vault.ID)
	mutate(http.MethodPut, "/folders/"+vault.ID, nil, http.StatusNotFound, "not_found")
	mutate(http.MethodPut, "/folders/"+nested.ID, nil, http.StatusNotFound, "not_found")
	restoreDriveItem(t, f, vault.ID)
	list(defaultFolder.ID)

	mutate(http.MethodPut, "/folders/"+tool.ID, nil, http.StatusNotFound, "")
	mutate(http.MethodPut, "/folders/"+nested.ID, nil, http.StatusNoContent, "")
	mutate(http.MethodPut, "/folders/"+vault.ID, nil, http.StatusConflict, "note_folder_overlap")
	mutate(http.MethodDelete, "/folders/"+nested.ID, nil, http.StatusNoContent, "")
	mutate(http.MethodPut, "/folders/"+vault.ID, nil, http.StatusNoContent, "")
	mutate(http.MethodPut, "/folders/"+nested.ID, nil, http.StatusConflict, "note_folder_overlap")
	mutate(http.MethodPut, "/folders/"+vault.ID, nil, http.StatusNoContent, "")
	list(defaultFolder.ID, vault.ID)
	mutate(http.MethodPatch, "/folders/"+vault.ID, map[string]int{"position": 0}, http.StatusNoContent, "")
	list(vault.ID, defaultFolder.ID)

	// A Drive move can nest existing registered roots without destroying
	// either registration. Notes uses the outer root until they separate.
	driveTransfer(t, f, defaultFolder.ID, "move", []string{vault.ID})
	list(defaultFolder.ID)
	driveTransfer(t, f, "", "move", []string{vault.ID})
	list(vault.ID, defaultFolder.ID)

	capture := createNoteHTTP(t, f, map[string]any{"content": "kept verbatim\r\n"}, nil)
	if capture.ParentID != vault.ID {
		t.Fatalf("capture destination = %q, want first registered folder %q", capture.ParentID, vault.ID)
	}
	inside := createNoteHTTP(t, f, map[string]any{"parent_id": nested.ID}, nil)
	mutate(http.MethodPut, "/folders/"+inside.ID, nil, http.StatusNotFound, "")
	mutate(http.MethodDelete, "/folders/"+defaultFolder.ID, nil, http.StatusNoContent, "")
	mutate(http.MethodDelete, "/folders/"+vault.ID, nil, http.StatusNoContent, "")
	list()
	if doc := getNoteHTTP(t, f.ti, f.aliceCookie, capture.ID); doc.InNoteFolder || doc.Content != capture.Content {
		t.Fatalf("unregistered Markdown should open standalone with original bytes: %+v", doc)
	}
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	if bytes, err := os.ReadFile(filepath.Join(root, capture.Path)); err != nil || string(bytes) != capture.Content {
		t.Fatalf("unregister changed stored bytes: %q, %v", bytes, err)
	}
	mutate(http.MethodPost, "", map[string]any{}, http.StatusConflict, "no_note_folder")

	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	resp, raw := driveGetAfterIndex(t, f.ti, f.aliceCookie, notesBasePath+"/folders")
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if folders := decodeIsolation[drive.NoteFolderList](t, raw).Items; folders == nil || len(folders) != 0 {
		t.Fatalf("restart restored an intentionally removed registration: %+v", folders)
	}
}

func TestNotesOrganizeAndPersistView(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := defaultNoteFolder(t, f.ti, f.aliceCookie)
	subfolder := driveCreateFolder(t, f, root.ID, "Research", nil)
	otherFolder := driveCreateFolder(t, f, "", "Outside", nil)
	zulu := createNoteHTTP(t, f, map[string]any{"name": "Zulu.md"}, nil)
	alpha := createNoteHTTP(t, f, map[string]any{"name": "Alpha.md"}, nil)
	child := createNoteHTTP(t, f, map[string]any{"name": "Child.md", "parent_id": subfolder.ID}, nil)
	// Change Zulu after Alpha was created to distinguish Modified from Created.
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = zulu.ETag
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+zulu.ID, map[string]string{"content": "edited"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	assertOrder := func(sort string, want ...string) {
		t.Helper()
		var got []string
		cursor := ""
		for {
			query := url.Values{"parent_id": {root.ID}, "direct": {"true"}, "sort": {sort}, "limit": {"1"}}
			if cursor != "" {
				query.Set("cursor", cursor)
			}
			resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?"+query.Encode(), nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, raw, http.StatusOK, "")
			page := decodeIsolation[drive.NoteList](t, raw)
			for _, note := range page.Items {
				got = append(got, note.ID)
			}
			if len(got) > len(want) {
				t.Fatalf("sort %s returned extra notes: %v", sort, got)
			}
			if !page.HasMore {
				break
			}
			cursor = *page.NextCursor
		}
		if !slices.Equal(got, want) {
			t.Fatalf("sort %s returned %v, want %v", sort, got, want)
		}
	}

	assertOrder("modified", zulu.ID, alpha.ID)
	assertOrder("name", alpha.ID, zulu.ID)
	assertOrder("created", alpha.ID, zulu.ID)
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+zulu.ID+"/pin", map[string]bool{"pinned": true}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	assertOrder("name", zulu.ID, alpha.ID)

	moved := driveTransfer(t, f, subfolder.ID, "move", []string{zulu.ID})
	if len(moved) != 1 || moved[0].ID != zulu.ID {
		t.Fatalf("move lost note identity: %+v", moved)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?parent_id="+subfolder.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	notes := decodeIsolation[drive.NoteList](t, raw).Items
	if len(notes) != 2 || notes[0].ID != zulu.ID || notes[1].ID != child.ID {
		t.Fatalf("moved pinned note should lead nested listing: %+v", notes)
	}
	const preferencesPath = "/api/v1/me/preferences"
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, preferencesPath,
		map[string]string{"notes_layout": "comfortable", "notes_sort": "created"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	resp, raw = driveGetAfterIndex(t, f.ti, f.aliceCookie, notesBasePath+"?parent_id="+subfolder.ID)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	notes = decodeIsolation[drive.NoteList](t, raw).Items
	if len(notes) != 2 || !notes[0].Pinned || notes[0].ID != zulu.ID {
		t.Fatalf("pin did not survive restarting: %+v", notes)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, preferencesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if prefs := decodeIsolation[auth.Preferences](t, raw); prefs.NotesLayout != "comfortable" || prefs.NotesSort != "created" {
		t.Fatalf("Notes preferences did not survive restarting: %+v", prefs)
	}
	driveTransfer(t, f, otherFolder.ID, "move", []string{zulu.ID})
	if doc := getNoteHTTP(t, f.ti, f.aliceCookie, zulu.ID); doc.InNoteFolder {
		t.Fatalf("note moved outside registration should open in Drive: %+v", doc)
	}
}

func TestNotesMetadataBearerScope(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
	note := createNoteHTTP(t, f, map[string]any{"name": "Private.md"}, nil)
	aliceReadStatus, aliceRead := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, "workspace:read"))
	bobWriteStatus, bobWrite := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read workspace:write"))
	if aliceReadStatus != http.StatusOK || bobWriteStatus != http.StatusOK {
		t.Fatalf("test Bearer exchanges returned %d and %d", aliceReadStatus, bobWriteStatus)
	}

	folderPath := notesBasePath + "/folders/" + folder.ID
	for _, tc := range []struct {
		method  string
		path    string
		payload any
	}{
		{http.MethodPut, folderPath, nil},
		{http.MethodPatch, folderPath, map[string]int{"position": 0}},
		{http.MethodDelete, folderPath, nil},
		{http.MethodPut, notesBasePath + "/" + note.ID + "/pin", map[string]bool{"pinned": true}},
	} {
		resp, raw := doJSONReq(t, f.ti, tc.method, tc.path, tc.payload, nil, bearer(aliceRead.Access))
		assertAccountStatus(t, resp, raw, http.StatusForbidden, "insufficient_scope")
		resp, raw = doJSONReq(t, f.ti, tc.method, tc.path, tc.payload, nil, bearer(bobWrite.Access))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	listPath := notesBasePath + "?preview=true&parent_id=" + folder.ID
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, listPath, nil, nil, bearer(bobWrite.Access))
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, listPath, nil, nil, bearer(aliceRead.Access))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	items := decodeIsolation[drive.NoteList](t, raw).Items
	if len(items) != 1 || items[0].ID != note.ID || items[0].Pinned {
		t.Fatalf("denied mutations changed the owner's notes: %+v", items)
	}
}
