package app_test

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestTodayUsesLocalDateAndOpensExistingNote(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, time.November, 2, 7, 30, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(start))
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	const yesterday = "2026-11-01.md"
	// Simulate an external note that has yet to be seen by the watcher.
	driveFixtureFile(t, filepath.Join(root, "Notes", yesterday), []byte("Already written.\r\n"))
	open := func() drive.NoteDocument {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		doc := decodeIsolation[drive.NoteDocument](t, body)
		if doc.ID == "" || doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
			t.Fatalf("invalid Today response: %+v", doc)
		}
		return doc
	}
	first := open()
	if first.Name != yesterday || first.Content != "Already written.\r\n" || open().ID != first.ID {
		t.Fatalf("Today did not reuse the external file: %+v", first)
	}
	f.ti.Clock.Advance(time.Hour)
	second := open()
	if second.Name != "2026-11-02.md" || second.Content != "" || second.ID == first.ID || open().ID != second.ID {
		t.Fatalf("Today did not roll over at local midnight: %+v", second)
	}
}

func TestNoteTemplateCreateReplayAndInsert(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 11, 1, 9, 30, 0, 0, time.UTC)))
	folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
	templates := driveCreateFolder(t, f, folder.ID, "Templates", nil)
	outside := createNoteHTTP(t, f, map[string]any{"name": "Outside.md", "content": "Private template"}, nil)
	const source = "# {{title}}\r\n{{date}} at {{time}}\r\n{{unknown}}\r\n"
	starter := createNoteHTTP(t, f, map[string]any{"parent_id": templates.ID, "name": "Starter.md", "content": source}, nil)
	patchNoteTemplatePreferences(t, f, map[string]string{"notes_templates_folder_id": templates.ID})

	payload := map[string]any{"template_id": starter.ID, "time_zone": "America/Los_Angeles"}
	key := map[string]string{"Idempotency-Key": uuid.NewString()}
	created := createNoteHTTP(t, f, payload, key)
	if created.Name != "Untitled.md" || created.Content != "# Untitled\r\n2026-11-01 at 01:30\r\n{{unknown}}\r\n" {
		t.Fatalf("unexpected initial content: %+v", created)
	}
	second := createNoteHTTP(t, f, payload, nil)
	if second.Name != "Untitled 2.md" || !strings.HasPrefix(second.Content, "# Untitled 2\r\n") {
		t.Fatalf("template did not use the final title: %+v", second)
	}
	body := map[string]string{"template_id": starter.ID, "time_zone": "Asia/Kathmandu"}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/"+second.ID+"/template", body, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := decodeIsolation[map[string]string](t, raw)["content"]; got != "# Untitled 2\r\n2026-11-01 at 15:15\r\n{{unknown}}\r\n" {
		t.Fatalf("unexpected insertion: %q", got)
	}
	if got := getNoteHTTP(t, f.ti, f.aliceCookie, second.ID).Content; got != second.Content {
		t.Fatalf("render request changed the stored note: %q", got)
	}
	if got := getNoteHTTP(t, f.ti, f.aliceCookie, starter.ID).Content; got != source {
		t.Fatalf("template bytes changed: %q", got)
	}
	body["template_id"] = outside.ID
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/"+second.ID+"/template", body, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	other := f
	other.aliceCookie = f.bobCookie
	bobNote := createNoteHTTP(t, other, map[string]any{"name": "Bob Target.md"}, nil)
	patchNoteTemplatePreferences(t, other, map[string]string{"notes_templates_folder_id": templates.ID})
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, notesBasePath, payload, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/"+bobNote.ID+"/template", payload, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "Local"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_time_zone")

	patchNoteTemplatePreferences(t, f, map[string]string{"notes_templates_folder_id": ""})
	if replay := createNoteHTTP(t, f, payload, key); replay.ID != created.ID || replay.Content != created.Content {
		t.Fatalf("idempotent replay changed after the template folder was cleared: %+v", replay)
	}
}

func patchNoteTemplatePreferences(t *testing.T, f isolationFixture, patch map[string]string) {
	t.Helper()
	const preferencesPath = "/api/v1/me/preferences"
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, preferencesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, preferencesPath, patch, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
}

func TestTodayConcurrentStarterAndSettings(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithStartTime(time.Date(2026, 3, 8, 10, 15, 0, 0, time.UTC)))
	folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
	daily := driveCreateFolder(t, f, folder.ID, "Daily", nil)
	templates := driveCreateFolder(t, f, "", "Templates", nil)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	starterPath := filepath.Join(root, "Templates", "Daily.md")
	driveFixtureFile(t, starterPath, []byte("# {{title}}\n{{date}} {{time}}\n"))
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	starter := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+templates.ID).Items, "Daily.md")
	patchNoteTemplatePreferences(t, f, map[string]string{
		"notes_templates_folder_id": templates.ID, "notes_daily_folder_id": daily.ID, "notes_daily_template_id": starter.ID,
	})
	open := func() drive.NoteDocument {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[drive.NoteDocument](t, body)
	}
	const parallel = 8
	start := make(chan struct{})
	results := make(chan drive.NoteDocument, parallel)
	var ready sync.WaitGroup
	for range parallel {
		ready.Go(func() {
			<-start
			results <- open()
		})
	}
	close(start)
	ready.Wait()
	close(results)
	var id string
	for doc := range results {
		if id == "" {
			id = doc.ID
		}
		if doc.ID != id || doc.ParentID != daily.ID || doc.Path != "Notes/Daily/2026-03-08.md" || doc.Content != "# 2026-03-08\n2026-03-08 03:15\n" {
			t.Errorf("unexpected concurrent Today response: %+v", doc)
		}
	}
	entries, err := os.ReadDir(filepath.Join(root, "Notes", "Daily"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected one Daily Note, got %v (%v)", entries, err)
	}
	if err := os.Remove(starterPath); err != nil {
		t.Fatal(err)
	}
	if again := open(); again.ID != id {
		t.Fatalf("opening Today with the starter gone changed its identity: %+v", again)
	}
	f.ti.Clock.Advance(24 * time.Hour)
	if blank := open(); blank.Name != "2026-03-09.md" || blank.Content != "" || blank.ID == id {
		t.Fatalf("missing starter did not fall back to a blank Daily Note: %+v", blank)
	}

	bobFolder := defaultNoteFolder(t, f.ti, f.bobCookie)
	patchNoteTemplatePreferences(t, f, map[string]string{"notes_daily_folder_id": bobFolder.ID})
	resp, body := doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/today", map[string]string{}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "daily_note_folder_unavailable")
}

func TestS3DailyNoteUsesConditionalCreateAndPlainTemplates(t *testing.T) {
	t.Parallel()
	const bucket = "daily-notes-bucket"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Vault/Templates/Starter.md", []byte("# {{title}}\r\n{{date}} {{time}}\r\n"), time.Time{})
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(time.Date(2026, 3, 7, 8, 30, 0, 0, time.UTC)))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Vault")
	templates := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+vault.ID).Items, "Templates")
	starter := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+templates.ID).Items, "Starter.md")
	resp, body := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/folders/"+vault.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	patchNoteTemplatePreferences(t, f, map[string]string{
		"notes_templates_folder_id": templates.ID, "notes_daily_folder_id": vault.ID, "notes_daily_template_id": starter.ID,
	})
	open := func() drive.NoteDocument {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[drive.NoteDocument](t, body)
	}
	const key = "ws/Vault/2026-03-07.md"
	s3.BeforeWrite(http.MethodPut, key, func() {
		s3.Put(bucket, key, []byte("Externally created.\r\n"), time.Time{})
	})
	first := open()
	if first.ID == "" || first.Content != "Externally created.\r\n" || open().ID != first.ID {
		t.Fatalf("Today did not open the competing S3 object: %+v", first)
	}

	f.ti.Clock.Advance(24 * time.Hour)
	const seed = "# 2026-03-08\r\n2026-03-08 00:30\r\n"
	second := open()
	if second.Content != seed || second.Name != "2026-03-08.md" || second.ID == first.ID || open().ID != second.ID {
		t.Fatalf("unexpected new S3 Daily Note: %+v", second)
	}
	if raw, _ := s3.Object(bucket, "ws/Vault/2026-03-08.md"); string(raw) != seed {
		t.Fatalf("stored S3 Note bytes differ: %q", raw)
	}

	// Use the same external template for a separate Note and for insertion.
	created := createNoteHTTP(t, f, map[string]any{"name": "Project.md", "template_id": starter.ID}, nil)
	if created.Content != "# Project\r\n2026-03-08 08:30\r\n" {
		t.Fatalf("unexpected S3 template expansion: %+v", created)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, notesBasePath,
		map[string]string{"name": "Project.md", "template_id": starter.ID}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "already_exists")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, notesBasePath,
		map[string]string{"name": "Project.md", "content": "Must not overwrite."}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "already_exists")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, notesBasePath+"/"+second.ID,
		map[string]string{"name": "Project.md"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "already_exists")
	if data, _ := s3.Object(bucket, "ws/Vault/Project.md"); string(data) != created.Content {
		t.Fatalf("a filename collision changed the original object: %q", data)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/"+first.ID+"/template",
		map[string]string{"template_id": starter.ID}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[map[string]string](t, body)["content"]; got != "# 2026-03-07\r\n2026-03-08 08:30\r\n" {
		t.Fatalf("unexpected S3 template insertion: %q", got)
	}

	// A provider that stops honoring write conditions may still serve Notes.
	s3.IgnoreWriteConditions()
	f.ti.Clock.Advance(2 * time.Hour)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/rescan", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	driveUploadEventually(t, "S3 capabilities change to read-only", func() bool {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[struct {
			Drive struct {
				ReadOnly bool `json:"read_only"`
			}
		}](t, body).Drive.ReadOnly
	})
	if existing := open(); existing.ID != second.ID || existing.Content != seed {
		t.Fatalf("read-only Today did not open the existing Note: %+v", existing)
	}
	f.ti.Clock.Advance(24 * time.Hour)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"},
		f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "storage_read_only")
	if _, found := s3.Object(bucket, "ws/Vault/2026-03-09.md"); found {
		t.Fatal("Today wrote to a read-only Storage Backend")
	}
}
