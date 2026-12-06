package drive_test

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
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func TestTodayUsesLocalDateAndOpensExistingNote(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, time.November, 2, 7, 30, 0, 0, time.UTC)
	f := newDriveFixture(t, testutil.WithStartTime(start))
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	const yesterday = "2026-11-01.md"
	// Simulate an external note that has yet to be seen by the watcher.
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", yesterday), []byte("Already written.\r\n"))
	open := func() drive.NoteDocument {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		doc := apiclient.Decode[drive.NoteDocument](t, body)
		if doc.ID == "" || doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
			t.Fatalf("invalid Today response: %+v", doc)
		}
		return doc
	}
	first := open()
	if first.Name != yesterday || first.Content != "Already written.\r\n" || open().ID != first.ID {
		t.Fatalf("Today did not reuse the external file: %+v", first)
	}
	f.TI.Clock.Advance(time.Hour)
	second := open()
	if second.Name != "2026-11-02.md" || second.Content != "" || second.ID == first.ID || open().ID != second.ID {
		t.Fatalf("Today did not roll over at local midnight: %+v", second)
	}
}

func TestNoteTemplateCreateReplayAndInsert(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t, testutil.WithStartTime(time.Date(2026, 11, 1, 9, 30, 0, 0, time.UTC)))
	folder := defaultNoteFolder(t, f.TI, f.AliceCookie)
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
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+second.ID+"/template", body, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if got := apiclient.Decode[map[string]string](t, raw)["content"]; got != "# Untitled 2\r\n2026-11-01 at 15:15\r\n{{unknown}}\r\n" {
		t.Fatalf("unexpected insertion: %q", got)
	}
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, second.ID).Content; got != second.Content {
		t.Fatalf("render request changed the stored note: %q", got)
	}
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, starter.ID).Content; got != source {
		t.Fatalf("template bytes changed: %q", got)
	}
	body["template_id"] = outside.ID
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+second.ID+"/template", body, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	other := f
	other.AliceCookie = f.BobCookie
	bobNote := createNoteHTTP(t, other, map[string]any{"name": "Bob Target.md"}, nil)
	patchNoteTemplatePreferences(t, other, map[string]string{"notes_templates_folder_id": templates.ID})
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, payload, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+bobNote.ID+"/template", payload, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "Local"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_time_zone")

	patchNoteTemplatePreferences(t, f, map[string]string{"notes_templates_folder_id": ""})
	if replay := createNoteHTTP(t, f, payload, key); replay.ID != created.ID || replay.Content != created.Content {
		t.Fatalf("idempotent replay changed after the template folder was cleared: %+v", replay)
	}
}

func TestTodayConcurrentStarterAndSettings(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t, testutil.WithStartTime(time.Date(2026, 3, 8, 10, 15, 0, 0, time.UTC)))
	folder := defaultNoteFolder(t, f.TI, f.AliceCookie)
	daily := driveCreateFolder(t, f, folder.ID, "Daily", nil)
	templates := driveCreateFolder(t, f, "", "Templates", nil)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	starterPath := filepath.Join(root, "Templates", "Daily.md")
	apiclient.WriteFixtureFile(t, starterPath, []byte("# {{title}}\n{{date}} {{time}}\n"))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	starter := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+templates.ID).Items, "Daily.md")
	patchNoteTemplatePreferences(t, f, map[string]string{
		"notes_templates_folder_id": templates.ID, "notes_daily_folder_id": daily.ID, "notes_daily_template_id": starter.ID,
	})
	open := func() drive.NoteDocument {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		return apiclient.Decode[drive.NoteDocument](t, body)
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
	f.TI.Clock.Advance(24 * time.Hour)
	if blank := open(); blank.Name != "2026-03-09.md" || blank.Content != "" || blank.ID == id {
		t.Fatalf("missing starter did not fall back to a blank Daily Note: %+v", blank)
	}

	bobFolder := defaultNoteFolder(t, f.TI, f.BobCookie)
	patchNoteTemplatePreferences(t, f, map[string]string{"notes_daily_folder_id": bobFolder.ID})
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/today", map[string]string{}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "daily_note_folder_unavailable")
}

func TestS3DailyNoteUsesConditionalCreateAndPlainTemplates(t *testing.T) {
	t.Parallel()
	const bucket = "daily-notes-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/Templates/Starter.md", []byte("# {{title}}\r\n{{date}} {{time}}\r\n"), time.Time{})
	f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(time.Date(2026, 3, 7, 8, 30, 0, 0, time.UTC)))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	templates := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+vault.ID).Items, "Templates")
	starter := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+templates.ID).Items, "Starter.md")
	patchNoteTemplatePreferences(t, f, map[string]string{
		"notes_templates_folder_id": templates.ID, "notes_daily_folder_id": vault.ID, "notes_daily_template_id": starter.ID,
	})
	open := func() drive.NoteDocument {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		return apiclient.Decode[drive.NoteDocument](t, body)
	}
	const key = "ws/Notes/2026-03-07.md"
	s3.BeforeWrite(http.MethodPut, key, func() {
		s3.Put(bucket, key, []byte("Externally created.\r\n"), time.Time{})
	})
	first := open()
	if first.ID == "" || first.Content != "Externally created.\r\n" || open().ID != first.ID {
		t.Fatalf("Today did not open the competing S3 object: %+v", first)
	}

	f.TI.Clock.Advance(24 * time.Hour)
	const seed = "# 2026-03-08\r\n2026-03-08 00:30\r\n"
	second := open()
	if second.Content != seed || second.Name != "2026-03-08.md" || second.ID == first.ID || open().ID != second.ID {
		t.Fatalf("unexpected new S3 Daily Note: %+v", second)
	}
	if raw, _ := s3.Object(bucket, "ws/Notes/2026-03-08.md"); string(raw) != seed {
		t.Fatalf("stored S3 Note bytes differ: %q", raw)
	}

	// Use the same external template for a separate Note and for insertion.
	created := createNoteHTTP(t, f, map[string]any{"name": "Project.md", "template_id": starter.ID}, nil)
	if created.Content != "# Project\r\n2026-03-08 08:30\r\n" {
		t.Fatalf("unexpected S3 template expansion: %+v", created)
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath,
		map[string]string{"name": "Project.md", "template_id": starter.ID}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath,
		map[string]string{"name": "Project.md", "content": "Must not overwrite."}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+second.ID,
		map[string]string{"name": "Project.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	if data, _ := s3.Object(bucket, "ws/Notes/Project.md"); string(data) != created.Content {
		t.Fatalf("a filename collision changed the original object: %q", data)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+first.ID+"/template",
		map[string]string{"template_id": starter.ID}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := apiclient.Decode[map[string]string](t, body)["content"]; got != "# 2026-03-07\r\n2026-03-08 08:30\r\n" {
		t.Fatalf("unexpected S3 template insertion: %q", got)
	}

	// A provider that stops accepting writes may still serve Notes.
	s3.FailWrite(http.MethodPut, "*", http.StatusForbidden)
	f.TI.Clock.Advance(2 * time.Hour)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/rescan", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusAccepted, "")
	eventuallyDrive(t, "S3 capabilities change to read-only", func() bool {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me/capabilities", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		return apiclient.Decode[struct {
			Drive struct {
				ReadOnly bool `json:"read_only"`
			}
		}](t, body).Drive.ReadOnly
	})
	if existing := open(); existing.ID != second.ID || existing.Content != seed {
		t.Fatalf("read-only Today did not open the existing Note: %+v", existing)
	}
	f.TI.Clock.Advance(24 * time.Hour)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"},
		f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusForbidden, "storage_read_only")
	if _, found := s3.Object(bucket, "ws/Notes/2026-03-09.md"); found {
		t.Fatal("Today wrote to a read-only Storage Backend")
	}
}
