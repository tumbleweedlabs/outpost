package app_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const notesBasePath = "/api/v1/notes"

func defaultNoteFolder(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) drive.NoteFolder {
	t.Helper()
	resp, body := driveGetAfterIndex(t, ti, cookie, notesBasePath+"/folders")
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	list := decodeIsolation[drive.NoteFolderList](t, body)
	if len(list.Items) == 0 {
		t.Fatal("expected default Notes folder to be registered for provisioned Workspace")
	}
	return list.Items[0]
}

func createNoteHTTP(t *testing.T, f isolationFixture, payload map[string]any, extraHeaders map[string]string) drive.NoteDocument {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	for k, v := range extraHeaders {
		headers[k] = v
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, notesBasePath, payload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	doc := decodeIsolation[drive.NoteDocument](t, body)
	if doc.ID == "" || doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("invalid created note response: %+v, ETag header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func getNoteHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, id string) drive.NoteDocument {
	t.Helper()
	resp, body := driveGetAfterIndex(t, ti, cookie, notesBasePath+"/"+id)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doc := decodeIsolation[drive.NoteDocument](t, body)
	if doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("missing or mismatched ETag on getNote: %+v, header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func TestNotesBootstrapCaptureAndInlineRename(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)

	folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
	if folder.Name != "Notes" || folder.Path != "Notes" {
		t.Fatalf("unexpected default Note Folder: %+v", folder)
	}

	// Immediate capture creates Untitled.md, and idempotent retry replays without duplicate.
	idemKey := uuid.NewString()
	first := createNoteHTTP(t, f, map[string]any{}, map[string]string{"Idempotency-Key": idemKey})
	if first.Name != "Untitled.md" || first.Title != "Untitled" || !first.InNoteFolder || first.NoteFolderID != folder.ID {
		t.Fatalf("unexpected first captured note: %+v", first)
	}
	replay := createNoteHTTP(t, f, map[string]any{}, map[string]string{"Idempotency-Key": idemKey})
	if replay.ID != first.ID || replay.Name != first.Name {
		t.Fatalf("idempotent create did not replay original note: %+v vs %+v", replay, first)
	}

	// Second capture auto-numbers to Untitled 2.md, third to Untitled 3.md.
	second := createNoteHTTP(t, f, map[string]any{}, nil)
	if second.Name != "Untitled 2.md" || second.Title != "Untitled 2" {
		t.Fatalf("expected Untitled 2.md, got %+v", second)
	}
	third := createNoteHTTP(t, f, map[string]any{}, nil)
	if third.Name != "Untitled 3.md" || third.Title != "Untitled 3" {
		t.Fatalf("expected Untitled 3.md, got %+v", third)
	}

	// Save exact CRLF + frontmatter bytes, then rename inline without rewriting body.
	rawBody := "---\r\ntitle: \"Keep Me\" # inline comment\r\n---\r\n\r\nUntouched _body_ *line*.\r\n"
	saveHeaders := sameOriginHeaders(f.ti)
	saveHeaders["If-Match"] = first.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+first.ID, map[string]string{"content": rawBody}, f.aliceCookie, saveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	saved := decodeIsolation[drive.NoteSaveResult](t, body)

	renameHeaders := sameOriginHeaders(f.ti)
	renameHeaders["If-Match"] = saved.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, notesBasePath+"/"+first.ID, map[string]string{"name": "Project Plan.md"}, f.aliceCookie, renameHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	renamed := decodeIsolation[drive.NoteSaveResult](t, body)
	if renamed.ID != first.ID || renamed.Name != "Project Plan.md" || renamed.Title != "Project Plan" || renamed.Path != "Notes/Project Plan.md" {
		t.Fatalf("unexpected renamed note metadata: %+v", renamed)
	}
	if renamed.ETag == "" || resp.Header.Get("ETag") != renamed.ETag {
		t.Fatalf("rename did not return a fresh live ETag: %+v", renamed)
	}
	assertDriveBytes(t, filepath.Join(root, "Notes", "Project Plan.md"), []byte(rawBody))
	if _, err := os.Stat(filepath.Join(root, "Notes", "Untitled.md")); !os.IsNotExist(err) {
		t.Fatalf("old filename still exists after rename: %v", err)
	}

	// Follow-up autosave using the post-rename ETag succeeds cleanly.
	nextBody := rawBody + "Appended line\r\n"
	saveHeaders["If-Match"] = renamed.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+first.ID, map[string]string{"content": nextBody}, f.aliceCookie, saveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	assertDriveBytes(t, filepath.Join(root, "Notes", "Project Plan.md"), []byte(nextBody))

	// Invalid names and collisions return 422 / 409.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, notesBasePath+"/"+second.ID, map[string]string{"name": "bad:name.md"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_name")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, notesBasePath+"/"+second.ID, map[string]string{"name": "no-extension"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_name")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, notesBasePath+"/"+second.ID, map[string]string{"name": "Project Plan.md"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "already_exists")
}

func TestNotesDiscoveryExclusionsAndDriveStandaloneRouting(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	notesFolder := defaultNoteFolder(t, f.ti, f.aliceCookie)

	// Seed visible notes, standalone Drive markdown, non-markdown, and excluded tool/hidden files.
	driveFixtureFile(t, filepath.Join(root, "Notes", "Visible Note.md"), []byte("# Visible\n"))
	driveFixtureFile(t, filepath.Join(root, "Notes", "Projects", "Nested.md"), []byte("# Nested\n"))
	driveFixtureFile(t, filepath.Join(root, "Notes", "Plain.txt"), []byte("not markdown"))
	driveFixtureFile(t, filepath.Join(root, "Notes", ".hidden.md"), []byte("# Hidden\n"))
	driveFixtureFile(t, filepath.Join(root, "Notes", ".secret", "Inside Hidden.md"), []byte("# Secret\n"))
	driveFixtureFile(t, filepath.Join(root, "Notes", ".obsidian", "plugins", "demo", "README.md"), []byte("# Obsidian Plugin\n"))
	driveFixtureFile(t, filepath.Join(root, "Notes", ".git", "README.md"), []byte("# Git\n"))
	driveFixtureFile(t, filepath.Join(root, "Notes", ".stfolder", "marker.md"), []byte("# Syncthing\n"))
	driveFixtureFile(t, filepath.Join(root, "Notes", ".DS_Store"), []byte("junk"))
	driveFixtureFile(t, filepath.Join(root, "Files", "README.md"), []byte("# Standalone Drive Markdown\n"))
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}

	resp, body := driveGetAfterIndex(t, f.ti, f.aliceCookie, notesBasePath)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	listed := decodeIsolation[drive.NoteList](t, body)
	if len(listed.Items) != 2 {
		t.Fatalf("expected exactly 2 visible notes in default Note Folder, got %+v", listed.Items)
	}
	seenPaths := map[string]bool{}
	for _, item := range listed.Items {
		seenPaths[item.Path] = true
		if item.NoteFolderID != notesFolder.ID {
			t.Fatalf("unexpected note_folder_id on %+v", item)
		}
	}
	if !seenPaths["Notes/Visible Note.md"] || !seenPaths["Notes/Projects/Nested.md"] {
		t.Fatalf("unexpected notes listing: %+v", seenPaths)
	}

	// Drive item ID is identical to Notes item ID, and standalone Drive .md routes to Drive (in_note_folder=false).
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	readmeItem := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+filesFolder.ID).Items, "README.md")
	standalone := getNoteHTTP(t, f.ti, f.aliceCookie, readmeItem.ID)
	if standalone.ID != readmeItem.ID || standalone.InNoteFolder || standalone.NoteFolderID != "" || standalone.Content != "# Standalone Drive Markdown\n" {
		t.Fatalf("unexpected standalone Drive Markdown document: %+v", standalone)
	}

	// Saving standalone Drive Markdown preserves the same item identity and writes live bytes.
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = standalone.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+readmeItem.ID, map[string]string{"content": "# Updated in Drive\n"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	saved := decodeIsolation[drive.NoteSaveResult](t, body)
	if saved.ID != readmeItem.ID || saved.InNoteFolder {
		t.Fatalf("unexpected standalone save result: %+v", saved)
	}
	assertDriveBytes(t, filepath.Join(root, "Files", "README.md"), []byte("# Updated in Drive\n"))

	// Non-Markdown file in same Workspace is rejected with 422 not_markdown.
	plainItem := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+notesFolder.ID).Items, "Plain.txt")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/"+plainItem.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "not_markdown")

	// Cross-Workspace POST /api/v1/notes targeting Alice's Note Folder returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, notesBasePath, map[string]any{"parent_id": notesFolder.ID}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
}

func TestNotesConditionalAutosaveDirectEdit412PreservesExternalBytes(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)

	note := createNoteHTTP(t, f, map[string]any{"name": "Conflict Target.md", "content": "initial version\n"}, nil)
	diskPath := filepath.Join(root, "Notes", "Conflict Target.md")

	// Missing If-Match returns 428 Precondition Required.
	resp, body := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "no header\n"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusPreconditionRequired, "if_match_required")

	// Malformed If-Match returns 422.
	badHeaders := sameOriginHeaders(f.ti)
	badHeaders["If-Match"] = "weak-etag"
	resp, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "bad header\n"}, f.aliceCookie, badHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_if_match")

	// Direct external edit on disk with NO watcher scan/event in between.
	externalBytes := []byte("external obsidian edit\nwith untouched details\n")
	if err := os.WriteFile(diskPath, externalBytes, 0o640); err != nil {
		t.Fatal(err)
	}

	// Stale autosave MUST return 412 against live storage and preserve external bytes untouched.
	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = note.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "stale browser draft\n"}, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	conflict := decodeIsolation[struct {
		ETag        string `json:"etag"`
		CurrentETag string `json:"current_etag"`
		UpdatedAt   string `json:"updated_at"`
	}](t, body)
	if conflict.ETag == "" || conflict.CurrentETag != conflict.ETag || resp.Header.Get("ETag") != conflict.ETag || conflict.UpdatedAt == "" {
		t.Fatalf("412 conflict did not return live ETag metadata: %+v, header=%q", conflict, resp.Header.Get("ETag"))
	}
	assertDriveBytes(t, diskPath, externalBytes)

	// Stale inline rename with old If-Match ALSO returns 412 and preserves external file untouched.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, notesBasePath+"/"+note.ID, map[string]string{"name": "Renamed Stale.md"}, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	assertDriveBytes(t, diskPath, externalBytes)

	// Reload latest returns live external bytes + live ETag, allowing subsequent save to succeed.
	reloaded := getNoteHTTP(t, f.ti, f.aliceCookie, note.ID)
	if reloaded.Content != string(externalBytes) || reloaded.ETag != conflict.ETag {
		t.Fatalf("reload latest did not return external bytes and live ETag: %+v", reloaded)
	}
	freshHeaders := sameOriginHeaders(f.ti)
	freshHeaders["If-Match"] = reloaded.ETag
	afterReload := string(externalBytes) + "browser edit after reload\n"
	if err := os.Chmod(diskPath, 0o644); err != nil {
		t.Fatal(err)
	}
	reloaded = getNoteHTTP(t, f.ti, f.aliceCookie, note.ID)
	freshHeaders["If-Match"] = reloaded.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": afterReload}, f.aliceCookie, freshHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	assertDriveBytes(t, diskPath, []byte(afterReload))
	if info, err := os.Stat(diskPath); err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("autosave did not preserve file mode 0644: info=%v err=%v", info, err)
	}
}

func TestObsidianFixtureCorpusRoundTripPreservesExactBytes(t *testing.T) {
	t.Parallel()
	type fixtureEntry struct {
		File               string `json:"file"`
		LineEnding         string `json:"lineEnding"`
		HasFrontmatter     bool   `json:"hasFrontmatter"`
		HasTrailingNewline bool   `json:"hasTrailingNewline"`
		HasBOM             bool   `json:"hasBOM"`
	}
	type fixtureManifest struct {
		Fixtures []fixtureEntry `json:"fixtures"`
	}

	corpusDir := filepath.Join("..", "..", "testdata", "obsidian")
	manifestBytes, err := os.ReadFile(filepath.Join(corpusDir, "manifest.json"))
	if err != nil {
		t.Fatalf("read shared Obsidian fixture manifest: %v", err)
	}
	var manifest fixtureManifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		t.Fatalf("parse shared Obsidian fixture manifest: %v", err)
	}
	if len(manifest.Fixtures) == 0 {
		t.Fatal("shared Obsidian fixture corpus is empty")
	}

	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)

	for _, entry := range manifest.Fixtures {
		t.Run(entry.File, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(corpusDir, entry.File))
			if err != nil {
				t.Fatalf("read fixture %s: %v", entry.File, err)
			}
			// Verify fixture invariants themselves so corpus never drifts silently.
			switch entry.LineEnding {
			case "CRLF":
				if !bytes.Contains(raw, []byte("\r\n")) || bytes.Contains(bytes.ReplaceAll(raw, []byte("\r\n"), nil), []byte("\n")) {
					t.Fatalf("fixture %s is not pure CRLF", entry.File)
				}
			case "MIXED":
				if !bytes.Contains(raw, []byte("\r\n")) || !bytes.Contains(bytes.ReplaceAll(raw, []byte("\r\n"), nil), []byte("\n")) {
					t.Fatalf("fixture %s does not mix CRLF and LF", entry.File)
				}
			default:
				if bytes.Contains(raw, []byte("\r\n")) {
					t.Fatalf("fixture %s unexpectedly contains CRLF", entry.File)
				}
			}
			if entry.HasBOM != bytes.HasPrefix(raw, []byte{0xef, 0xbb, 0xbf}) {
				t.Fatalf("fixture %s BOM mismatch", entry.File)
			}
			hasTrailing := bytes.HasSuffix(raw, []byte("\n"))
			if entry.HasTrailingNewline != hasTrailing {
				t.Fatalf("fixture %s trailing newline mismatch", entry.File)
			}

			// Place raw fixture bytes directly in Notes/ and scan, then round-trip through Notes HTTP API.
			diskPath := filepath.Join(root, "Notes", entry.File)
			driveFixtureFile(t, diskPath, raw)
			if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
				t.Fatal(err)
			}

			notesFolder := defaultNoteFolder(t, f.ti, f.aliceCookie)
			item := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+notesFolder.ID).Items, entry.File)
			loaded := getNoteHTTP(t, f.ti, f.aliceCookie, item.ID)
			if !bytes.Equal([]byte(loaded.Content), raw) {
				t.Fatalf("GET /api/v1/notes/%s altered fixture bytes", entry.File)
			}

			// Verbatim save preserves every byte identically.
			headers := sameOriginHeaders(f.ti)
			headers["If-Match"] = loaded.ETag
			resp, body := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+item.ID, map[string]string{"content": loaded.Content}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			saved := decodeIsolation[drive.NoteSaveResult](t, body)
			assertDriveBytes(t, diskPath, raw)

			// Targeted append preserves all original bytes (frontmatter, BOM, comments, line endings) untouched.
			eol := "\n"
			if entry.LineEnding == "CRLF" {
				eol = "\r\n"
			}
			edited := loaded.Content + eol + "Surgical edit line" + eol
			headers["If-Match"] = saved.ETag
			resp, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+item.ID, map[string]string{"content": edited}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			after := getNoteHTTP(t, f.ti, f.aliceCookie, item.ID)
			if !strings.HasPrefix(after.Content, string(raw)) || after.Content != edited {
				t.Fatalf("surgical save mutated untouched prefix bytes for %s", entry.File)
			}
		})
	}
}
