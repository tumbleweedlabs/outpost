package app_test

import (
	"io/fs"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestProtectedNotesTree(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := defaultNoteFolder(t, f.ti, f.aliceCookie)
	items := listDrive(t, f.ti, f.aliceCookie, "").Items
	if len(items) != 1 || items[0].ID != root.ID || items[0].Name != "Notes" {
		t.Fatalf("fresh Workspace root = %+v", items)
	}

	resp, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(root.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusConflict, "protected_notes")
	assertProtectedNotesRenameAndMove(t, f, root)
}

func assertProtectedNotesRenameAndMove(t *testing.T, f isolationFixture, root drive.NoteFolder) {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+root.ID, map[string]string{"name": "Renamed"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusConflict, "protected_notes")
	destination := driveCreateFolder(t, f, "", "Destination", nil)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(destination.ID, "move", []string{root.ID}), f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusConflict, "protected_notes")
}

func TestNotesTreeReportsCaseEquivalentCollision(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	attached := t.TempDir()
	driveFixtureFile(t, filepath.Join(attached, "notes", "Existing.md"), []byte("keep"))
	resp, raw := putWorkspaceStorage(t, f.ti, f.adminCookie, adminUserPath+"/"+f.alice.ID+"/storage", attached)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = driveGetAfterIndex(t, f.ti, f.aliceCookie, notesBasePath+"/folders")
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	status := decodeIsolation[drive.NoteFolderList](t, raw)
	if len(status.Items) != 0 || !strings.Contains(status.Unavailable, "Notes/") || !strings.Contains(status.Unavailable, "occupied") {
		t.Fatalf("Notes status = %+v", status)
	}
	items := listDrive(t, f.ti, f.aliceCookie, "").Items
	if len(items) != 1 || items[0].Name != "notes" {
		t.Fatalf("case-equivalent folder was duplicated or renamed: %+v", items)
	}
}

func TestNotesTreeUpgradePreservesOutsideFiles(t *testing.T) {
	t.Parallel()
	migrations := fstest.MapFS{}
	for _, entry := range mustReadDir(t, db.MigrationsFS()) {
		if entry.Name() >= "00021_" {
			continue
		}
		raw, err := fs.ReadFile(db.MigrationsFS(), entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		migrations[entry.Name()] = &fstest.MapFile{Data: raw}
	}
	f := newIsolationFixture(t, testutil.WithMigrationsFS(migrations))
	root := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Notes")

	legacy := driveCreateFolder(t, f, "", "Legacy", nil)
	storage := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	body := []byte("# Existing note\r\n")
	driveFixtureFile(t, filepath.Join(storage, "Legacy", "Existing.md"), body)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO note_folders (workspace_id, item_id) VALUES (?, ?)", f.alice.WorkspaceID, legacy.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(f.ti.DataDir))
	headers := sameOriginHeaders(f.ti)
	resp, raw := driveGetAfterIndex(t, f.ti, f.aliceCookie, notesBasePath+"/folders")
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	folders := decodeIsolation[drive.NoteFolderList](t, raw)
	if !slices.Equal(folders.FormerFolders, []string{"Legacy"}) || len(folders.Items) != 1 || folders.Items[0].ID != root.ID {
		t.Fatalf("Notes folder status = %+v", folders)
	}

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(legacy.ID, root.ID), f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusConflict, "protected_notes")
	assertDriveBytes(t, filepath.Join(storage, "Legacy", "Existing.md"), body)
	legacyFile := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+legacy.ID).Items, "Existing.md")
	if doc := getNoteHTTP(t, f.ti, f.aliceCookie, legacyFile.ID); doc.InNoteFolder || doc.Content != string(body) {
		t.Fatalf("legacy Markdown should open standalone with its original contents: %+v", doc)
	}

	driveTransfer(t, f, root.ID, "move", []string{legacy.ID})
	child := createNoteHTTP(t, f, map[string]any{"parent_id": legacy.ID, "name": "Child.md"}, nil)
	if child.Path != "Notes/Legacy/Child.md" {
		t.Fatalf("nested note path = %q", child.Path)
	}
	assertDriveBytes(t, filepath.Join(storage, "Notes", "Legacy", "Existing.md"), body)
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

	for _, tc := range []struct {
		method  string
		path    string
		payload any
	}{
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

func TestWorkspaceS3NotesTree(t *testing.T) {
	t.Parallel()
	const bucket = "notes-tree"
	writable := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	readOnly := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	readOnly.FailWrite(http.MethodPut, "*", http.StatusForbidden)
	readOnly.Put(bucket, "existing/Notes/Nested/Entry.md", []byte("# Read only"), time.Time{})
	readOnly.Put(bucket, "missing/Keep.txt", []byte("keep"), time.Time{})

	for _, tc := range []struct {
		name, prefix, reason string
		server               *fakeS3Server
	}{
		{name: "read existing", prefix: "existing", server: readOnly},
		{name: "read missing", prefix: "missing", server: readOnly, reason: "lacks Write permission"},
		{name: "create missing", prefix: "create", server: writable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newIsolationFixture(t, testutil.WithS3HTTPClient(tc.server.Client()))
			if tc.server == readOnly {
				attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, tc.server, bucket, tc.prefix, true)
			} else {
				attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, tc.server, bucket, tc.prefix)
			}
			resp, raw := driveGetAfterIndex(t, f.ti, f.aliceCookie, notesBasePath+"/folders")
			assertAccountStatus(t, resp, raw, http.StatusOK, "")
			status := decodeIsolation[drive.NoteFolderList](t, raw)
			if tc.reason != "" {
				if len(status.Items) != 0 || !strings.Contains(status.Unavailable, "s3://"+bucket+"/"+tc.prefix+"/Notes/") ||
					!strings.Contains(status.Unavailable, tc.reason) {
					t.Fatalf("Notes status = %+v", status)
				}
				return
			}
			if len(status.Items) != 1 || status.Items[0].Path != "Notes" {
				t.Fatalf("Notes status = %+v", status)
			}
			if tc.server == writable {
				root := status.Items[0]
				assertProtectedNotesRenameAndMove(t, f, root)
				if _, exists := writable.Object(bucket, tc.prefix+"/Notes/"); !exists {
					t.Fatal("Notes folder was not created in S3")
				}
				other := driveCreateFolder(t, f, "", "Other", nil)
				resp, raw = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(other.ID, root.ID), f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, resp, raw, http.StatusConflict, "protected_notes")
				if _, exists := writable.Object(bucket, tc.prefix+"/Other/"); !exists {
					t.Fatal("mixed Trash removed an ordinary folder")
				}
			}
		})
	}
}
