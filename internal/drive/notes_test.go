package drive_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestNotesBootstrapCaptureAndInlineRename(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	folder := defaultNoteFolder(t, f.TI, f.AliceCookie)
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
	saveHeaders := apiclient.SameOriginHeaders(f.TI)
	saveHeaders["If-Match"] = first.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+first.ID, map[string]string{"content": rawBody}, f.AliceCookie, saveHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	saved := apiclient.Decode[drive.NoteSaveResult](t, body)

	renameHeaders := apiclient.SameOriginHeaders(f.TI)
	renameHeaders["If-Match"] = saved.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+first.ID, map[string]string{"name": "Project Plan.md"}, f.AliceCookie, renameHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	renamed := apiclient.Decode[drive.NoteSaveResult](t, body)
	if renamed.ID != first.ID || renamed.Name != "Project Plan.md" || renamed.Title != "Project Plan" || renamed.Path != "Notes/Project Plan.md" {
		t.Fatalf("unexpected renamed note metadata: %+v", renamed)
	}
	if renamed.ETag == "" || resp.Header.Get("ETag") != renamed.ETag {
		t.Fatalf("rename did not return a fresh live ETag: %+v", renamed)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Notes", "Project Plan.md"), []byte(rawBody))
	if _, err := os.Stat(filepath.Join(root, "Notes", "Untitled.md")); !os.IsNotExist(err) {
		t.Fatalf("old filename still exists after rename: %v", err)
	}

	// Follow-up autosave using the post-rename ETag succeeds cleanly.
	nextBody := rawBody + "Appended line\r\n"
	saveHeaders["If-Match"] = renamed.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+first.ID, map[string]string{"content": nextBody}, f.AliceCookie, saveHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	apiclient.AssertFileBytes(t, filepath.Join(root, "Notes", "Project Plan.md"), []byte(nextBody))

	// Invalid names and collisions return 422 / 409.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+second.ID, map[string]string{"name": "bad:name.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_name")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+second.ID, map[string]string{"name": "no-extension"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_name")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+second.ID, map[string]string{"name": "Project Plan.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
}

func TestNotesDiscoveryExclusionsAndDriveStandaloneRouting(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	notesFolder := defaultNoteFolder(t, f.TI, f.AliceCookie)

	// Seed visible notes, standalone Drive markdown, non-markdown, and excluded tool/hidden files.
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Visible Note.md"), []byte("# Visible\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Projects", "Nested.md"), []byte("# Nested\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Plain.txt"), []byte("not markdown"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", ".hidden.md"), []byte("# Hidden\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", ".secret", "Inside Hidden.md"), []byte("# Secret\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", ".obsidian", "plugins", "demo", "README.md"), []byte("# Obsidian Plugin\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", ".git", "README.md"), []byte("# Git\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", ".stfolder", "marker.md"), []byte("# Syncthing\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", ".DS_Store"), []byte("junk"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "README.md"), []byte("# Standalone Drive Markdown\n"))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}

	resp, body := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	listed := apiclient.Decode[drive.NoteList](t, body)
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
	filesFolder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	readmeItem := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+filesFolder.ID).Items, "README.md")
	standalone := getNoteHTTP(t, f.TI, f.AliceCookie, readmeItem.ID)
	if standalone.ID != readmeItem.ID || standalone.InNoteFolder || standalone.NoteFolderID != "" || standalone.Content != "# Standalone Drive Markdown\n" {
		t.Fatalf("unexpected standalone Drive Markdown document: %+v", standalone)
	}

	// Saving standalone Drive Markdown preserves the same item identity and writes live bytes.
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = standalone.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+readmeItem.ID, map[string]string{"content": "# Updated in Drive\n"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	saved := apiclient.Decode[drive.NoteSaveResult](t, body)
	if saved.ID != readmeItem.ID || saved.InNoteFolder {
		t.Fatalf("unexpected standalone save result: %+v", saved)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "README.md"), []byte("# Updated in Drive\n"))

	// Non-Markdown file in same Workspace is rejected with 422 not_markdown.
	plainItem := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+notesFolder.ID).Items, "Plain.txt")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+plainItem.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "not_markdown")

	// Cross-Workspace POST /api/v1/notes targeting Alice's Note Folder returns 404.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, map[string]any{"parent_id": notesFolder.ID}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "not_found")
}

func TestNotesConditionalAutosaveDirectEdit412PreservesExternalBytes(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

	note := createNoteHTTP(t, f, map[string]any{"name": "Conflict Target.md", "content": "initial version\n"}, nil)
	diskPath := filepath.Join(root, "Notes", "Conflict Target.md")

	// Missing If-Match returns 428 Precondition Required.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "no header\n"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionRequired, "if_match_required")

	// Malformed If-Match returns 422.
	badHeaders := apiclient.SameOriginHeaders(f.TI)
	badHeaders["If-Match"] = "weak-etag"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "bad header\n"}, f.AliceCookie, badHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_if_match")

	// Direct external edit on disk with NO watcher scan/event in between.
	externalBytes := []byte("external obsidian edit\nwith untouched details\n")
	if err := os.WriteFile(diskPath, externalBytes, 0o640); err != nil {
		t.Fatal(err)
	}

	// Stale autosave MUST return 412 against live storage and preserve external bytes untouched.
	staleHeaders := apiclient.SameOriginHeaders(f.TI)
	staleHeaders["If-Match"] = note.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "stale browser draft\n"}, f.AliceCookie, staleHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	conflict := apiclient.Decode[struct {
		ETag        string `json:"etag"`
		CurrentETag string `json:"current_etag"`
		UpdatedAt   string `json:"updated_at"`
	}](t, body)
	if conflict.ETag == "" || conflict.CurrentETag != conflict.ETag || resp.Header.Get("ETag") != conflict.ETag || conflict.UpdatedAt == "" {
		t.Fatalf("412 conflict did not return live ETag metadata: %+v, header=%q", conflict, resp.Header.Get("ETag"))
	}
	apiclient.AssertFileBytes(t, diskPath, externalBytes)

	// Stale inline rename with old If-Match ALSO returns 412 and preserves external file untouched.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+note.ID, map[string]string{"name": "Renamed Stale.md"}, f.AliceCookie, staleHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	apiclient.AssertFileBytes(t, diskPath, externalBytes)

	// Reload latest returns live external bytes + live ETag, allowing subsequent save to succeed.
	reloaded := getNoteHTTP(t, f.TI, f.AliceCookie, note.ID)
	if reloaded.Content != string(externalBytes) || reloaded.ETag != conflict.ETag {
		t.Fatalf("reload latest did not return external bytes and live ETag: %+v", reloaded)
	}
	freshHeaders := apiclient.SameOriginHeaders(f.TI)
	freshHeaders["If-Match"] = reloaded.ETag
	afterReload := string(externalBytes) + "browser edit after reload\n"
	if err := os.Chmod(diskPath, 0o644); err != nil {
		t.Fatal(err)
	}
	reloaded = getNoteHTTP(t, f.TI, f.AliceCookie, note.ID)
	freshHeaders["If-Match"] = reloaded.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": afterReload}, f.AliceCookie, freshHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	apiclient.AssertFileBytes(t, diskPath, []byte(afterReload))
	if info, err := os.Stat(diskPath); err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("autosave did not preserve file mode 0644: info=%v err=%v", info, err)
	}
}

func TestNoteRecoveryCreatesWithoutReplacingDriveMarkdown(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	live := filepath.Join(root, "Files", "Draft.md")
	if err := os.WriteFile(live, []byte("new external file\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	draft := "\uFEFF---\r\ntitle: Before # preserve\r\n---\r\n\n[[Keep|alias]]"
	request := map[string]any{"parent_id": files.ID, "name": "Draft.md", "content": draft, "drive_destination": true}
	status, bobWrite := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read workspace:write"))
	if status != http.StatusOK {
		t.Fatalf("test Bearer exchange returned %d", status)
	}
	for _, credentials := range []struct {
		cookie  *http.Cookie
		headers map[string]string
	}{
		{f.BobCookie, apiclient.SameOriginHeaders(f.TI)},
		{nil, apiclient.BearerHeader(bobWrite.Access)},
	} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, request, credentials.cookie, credentials.headers)
		apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, request, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	apiclient.AssertFileBytes(t, live, []byte("new external file\n"))

	request["auto_number"] = true
	headers := map[string]string{"Idempotency-Key": uuid.NewString()}
	recovered := createNoteHTTP(t, f, request, headers)
	if recovered.InNoteFolder || recovered.Path != "Files/Draft 2.md" || recovered.Content != draft {
		t.Fatalf("unexpected recovered Markdown: %+v", recovered)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, filepath.FromSlash(recovered.Path)), []byte(draft))
	replay := createNoteHTTP(t, f, request, headers)
	if replay.ID != recovered.ID {
		t.Fatalf("retry created a second recovery copy: %s", replay.ID)
	}

	delete(request, "parent_id")
	request["name"] = "Recovered at root.md"
	atRoot := createNoteHTTP(t, f, request, nil)
	if atRoot.InNoteFolder || atRoot.ParentID != "" || atRoot.Path != "Recovered at root.md" {
		t.Fatalf("recovery did not use the Drive root: %+v", atRoot)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, atRoot.Path), []byte(draft))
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

	f := newDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)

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
			apiclient.WriteFixtureFile(t, diskPath, raw)
			if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
				t.Fatal(err)
			}

			notesFolder := defaultNoteFolder(t, f.TI, f.AliceCookie)
			item := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+notesFolder.ID).Items, entry.File)
			loaded := getNoteHTTP(t, f.TI, f.AliceCookie, item.ID)
			if !bytes.Equal([]byte(loaded.Content), raw) {
				t.Fatalf("GET /api/v1/notes/%s altered fixture bytes", entry.File)
			}

			// Verbatim save preserves every byte identically.
			headers := apiclient.SameOriginHeaders(f.TI)
			headers["If-Match"] = loaded.ETag
			resp, body := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+item.ID, map[string]string{"content": loaded.Content}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
			saved := apiclient.Decode[drive.NoteSaveResult](t, body)
			apiclient.AssertFileBytes(t, diskPath, raw)

			// Targeted append preserves all original bytes (frontmatter, BOM, comments, line endings) untouched.
			eol := "\n"
			if entry.LineEnding == "CRLF" {
				eol = "\r\n"
			}
			edited := loaded.Content + eol + "Surgical edit line" + eol
			headers["If-Match"] = saved.ETag
			resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+item.ID, map[string]string{"content": edited}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
			after := getNoteHTTP(t, f.TI, f.AliceCookie, item.ID)
			if !strings.HasPrefix(after.Content, string(raw)) || after.Content != edited {
				t.Fatalf("surgical save mutated untouched prefix bytes for %s", entry.File)
			}
		})
	}
}

func TestNotesMetadataTagsRefreshAcrossSavesAndExternalChanges(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	folder := defaultNoteFolder(t, f.TI, f.AliceCookie)
	content := "\xef\xbb\xbf---\r\ntitle: \"Indexed title\" # keep\r\ntags: [Project/Alpha, project/beta]\r\naliases:\r\n  - Another name\r\n---\r\n# Heading\r\n\r\nSetext heading\r\n--------------\r\n\r\n#project/alpha #local\r\n\r\n`#code` %% #comment %% \\#escaped [[Other#fragment]]\r\n\r\n~~~\r\n# Not a heading #fenced\r\n~~~\r\n"
	doc := createNoteHTTP(t, f, map[string]any{"name": "Metadata.md", "content": content}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "Second.md", "content": "#project/gamma"}, nil)

	type tag struct {
		Path  string `json:"path"`
		Count int    `json:"count"`
	}
	path := notesBasePath + "/tags"
	tags := func(cookie *http.Cookie, headers map[string]string) []tag {
		t.Helper()
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, cookie, headers)
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		return apiclient.Decode[struct{ Items []tag }](t, body).Items
	}
	if got := tags(f.AliceCookie, nil); !slices.Equal(got, []tag{
		{"local", 1}, {"project", 2}, {"project/alpha", 1}, {"project/beta", 1}, {"project/gamma", 1},
	}) {
		t.Fatalf("unexpected nested tag counts: %+v", got)
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path+"?limit=2", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	tagPage := apiclient.Decode[drive.NoteTagList](t, body)
	if len(tagPage.Items) != 2 || !tagPage.HasMore || tagPage.NextCursor == nil {
		t.Fatalf("expected a paginated tag list: %+v", tagPage)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, path+"?cursor="+url.QueryEscape(*tagPage.NextCursor), nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")
	if got := tags(f.BobCookie, nil); len(got) != 0 {
		t.Fatalf("another Workspace received tags: %+v", got)
	}
	if got := tags(f.AdminCookie, nil); len(got) != 0 {
		t.Fatalf("Admin received tags from another Workspace: %+v", got)
	}
	status, bobToken := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	if status != http.StatusOK {
		t.Fatalf("test Bearer exchange returned %d", status)
	}
	if got := tags(nil, apiclient.BearerHeader(bobToken.Access)); len(got) != 0 {
		t.Fatalf("another Workspace received tags via Bearer: %+v", got)
	}

	list := func(query string) drive.NoteList {
		t.Helper()
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+query, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		return apiclient.Decode[drive.NoteList](t, body)
	}
	if got := list("?tag=PROJECT%2FALPHA&parent_id=" + folder.ID); len(got.Items) != 1 || got.Items[0].ID != doc.ID {
		t.Fatalf("tag filter did not find the tagged note: %+v", got)
	}
	page := list("?tag=project&limit=1")
	if len(page.Items) != 1 || !page.HasMore || page.NextCursor == nil || len(list("?tag=project&limit=1&cursor="+url.QueryEscape(*page.NextCursor)).Items) != 1 {
		t.Fatalf("parent tag matches must paginate: %+v", page)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?tag=local&cursor="+url.QueryEscape(*page.NextCursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+doc.ID+"/metadata", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	metadata := apiclient.Decode[struct {
		Title    string
		Aliases  []string
		Headings []struct {
			Text string
			Line int
		}
	}](t, body)
	if metadata.Title != "Indexed title" || !slices.Equal(metadata.Aliases, []string{"Another name"}) ||
		len(metadata.Headings) != 2 || metadata.Headings[0].Text != "Heading" || metadata.Headings[0].Line != 7 ||
		metadata.Headings[1].Text != "Setext heading" || metadata.Headings[1].Line != 9 {
		t.Fatalf("unexpected parsed metadata: %+v", metadata)
	}

	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = doc.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+doc.ID, map[string]any{"content": "# Saved\n\n#saved"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := list("?tag=saved").Items; len(got) != 1 || got[0].ID != doc.ID || len(list("?tag=local").Items) != 0 {
		t.Fatalf("save did not replace tag membership: %+v", got)
	}

	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	notePath := filepath.Join(root, filepath.FromSlash(doc.Path))
	if err := os.WriteFile(notePath, []byte("---\ntags: [External/New]\n---\n# Updated elsewhere\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, "external tag refresh", func() bool {
		got := list("?tag=external").Items
		return len(got) == 1 && got[0].ID == doc.ID && len(list("?tag=saved").Items) == 0
	})
	if err := os.Remove(notePath); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, "external tag removal", func() bool {
		return len(list("?tag=external").Items) == 0
	})

}

func TestNotesMetadataUpgradeIndexesExistingObsidianFile(t *testing.T) {
	t.Parallel()
	migrations := testutil.MigrationsBefore(t, "note_metadata")
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := apiclient.SetupAdmin(t, older, "existing@example.test", "existing", testPassword)
	rootFolder := driveItemNamed(t, listDrive(t, older, cookie, "").Items, "Notes")
	if _, err := older.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO note_folders (workspace_id, item_id) VALUES (?, ?)", user.WorkspaceID, rootFolder.ID); err != nil {
		t.Fatal(err)
	}
	source, err := os.ReadFile("../../testdata/obsidian/01-lf-frontmatter-ofm.md")
	if err != nil {
		t.Fatal(err)
	}
	f := driveFixture{TI: older, AliceCookie: cookie}
	doc := createNoteHTTP(t, f, map[string]any{"name": "Existing.md", "content": string(source)}, nil)
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	resp, body := driveGetAfterIndex(t, upgraded, cookie, notesBasePath+"?tag=architecture")
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	items := apiclient.Decode[drive.NoteList](t, body).Items
	if len(items) != 1 || items[0].ID != doc.ID {
		t.Fatalf("upgrade failed to index the existing note under its original identity: %+v", items)
	}
	if got := getNoteHTTP(t, upgraded, cookie, doc.ID).Content; got != string(source) {
		t.Fatal("metadata upgrade changed existing Markdown bytes")
	}
}
