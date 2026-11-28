package app_test

import (
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"testing/fstest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"testing"
)

func TestNoteWikilinkResolution(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	local := defaultNoteFolder(t, f.ti, f.aliceCookie)
	other := driveCreateFolder(t, f, "", "Other Notes", nil)
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/folders/"+other.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	projects := driveCreateFolder(t, f, local.ID, "Projects", nil)
	source := createNoteHTTP(t, f, map[string]any{"name": "Plan.md", "parent_id": projects.ID}, nil)
	near := createNoteHTTP(t, f, map[string]any{"name": "Café.md", "content": "---\naliases: [Coffee]\n---\n# First Steps\n"}, nil)
	far := createNoteHTTP(t, f, map[string]any{"name": "Café.md", "parent_id": other.ID}, nil)

	for _, tc := range []struct {
		target, status, id string
		line               int
	}{
		{"CAFE\u0301#first-steps|Start here", "resolved", near.ID, 4},
		{"Coffee", "resolved", near.ID, 0},
		{"Other Notes/Café", "resolved", far.ID, 0},
		{"#Heading", "resolved", source.ID, 0},
		{"Future Note", "missing", "", 0},
		{"../../Outside", "missing", "", 0},
	} {
		t.Run(tc.target, func(t *testing.T) {
			query := url.Values{"target": {tc.target}}
			resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/"+source.ID+"/wikilink?"+query.Encode(), nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, raw, http.StatusOK, "")
			got := decodeIsolation[struct {
				Status    string              `json:"status"`
				Target    struct{ ID string } `json:"target"`
				Line      int                 `json:"heading_line"`
				Creatable bool                `json:"creatable"`
			}](t, raw)
			if got.Status != tc.status || got.Target.ID != tc.id || got.Line != tc.line || got.Creatable != (tc.target == "Future Note") {
				t.Fatalf("unexpected resolution: %+v", got)
			}
		})
	}
}

func TestNoteWikilinkSuggestionsAndCreate(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	notes := defaultNoteFolder(t, f.ti, f.aliceCookie)
	folder := driveCreateFolder(t, f, notes.ID, "Projects", nil)
	other := driveCreateFolder(t, f, notes.ID, "Other", nil)
	source := createNoteHTTP(t, f, map[string]any{"name": "Plan.md", "parent_id": folder.ID}, nil)
	first := createNoteHTTP(t, f, map[string]any{"name": "Leaf.md", "parent_id": folder.ID, "content": "---\naliases: [Green]\n---\n# Growth\n"}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "Leaf.md", "parent_id": other.ID}, nil)

	type suggestion struct {
		Target string
		Label  string
	}
	for query, want := range map[string]suggestion{
		"Green":           {Target: "Projects/Leaf|Green", Label: "Green"},
		"Projects/Leaf#G": {Target: "Projects/Leaf#Growth", Label: "Growth"},
	} {
		values := url.Values{"q": {query}}
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/"+source.ID+"/wikilink-suggestions?"+values.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		got := decodeIsolation[struct{ Items []suggestion }](t, raw)
		if len(got.Items) != 1 || got.Items[0] != want {
			t.Fatalf("suggestions for %q = %+v, want %+v", query, got.Items, want)
		}
	}

	create := func(target string, status int, code string) []byte {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/"+source.ID+"/wikilink", map[string]string{"target": target}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, status, code)
		return raw
	}
	create("Leaf", http.StatusConflict, "wikilink_unavailable")
	create("Green", http.StatusConflict, "wikilink_unavailable")
	create("Projects/Leaf", http.StatusConflict, "wikilink_unavailable")
	got := decodeIsolation[struct{ ID, Path, Content string }](t, create("Future Note#Start|Next", http.StatusCreated, ""))
	if got.Path != "Notes/Projects/Future Note.md" || got.Content != "" || got.ID == first.ID {
		t.Fatalf("unexpected created Note: %+v", got)
	}
	create("Future Note", http.StatusConflict, "wikilink_unavailable")
}

func TestNoteRelatedLinks(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	notes := defaultNoteFolder(t, f.ti, f.aliceCookie)
	folder := driveCreateFolder(t, f, notes.ID, "Projects", nil)
	target := createNoteHTTP(t, f, map[string]any{"name": "Café.md", "content": "---\naliases: [Coffee]\n---\n# First Steps\n"}, nil)
	image := successfulUpload(t, f, notes.ID, "Photo.png", []byte("fixture"), nil)
	content := "\uFEFF---\r\naliases: ['[[Café]]']\r\n---\r\nIntro [[Coffee#First Steps|Start here]].\r\n![[Photo.png|180]]\r\n[Read](<../Caf%C3%A9.md#first-steps> \"a title\")\r\n`[[Café]]` and \\[[Café]]\r\n%% [[Café]] %%\r\n~~~md\r\n[[Café]]\r\n~~~\r\n![[Café#First Steps]]\r\n[[Absent]]"
	source := createNoteHTTP(t, f, map[string]any{"name": "Plan.md", "parent_id": folder.ID, "content": content}, nil)
	type ref struct {
		Note        struct{ ID string }
		Target      *struct{ ID string }
		Excerpt     string
		Line        int
		HeadingLine int `json:"heading_line"`
	}
	read := func(id string) struct{ Backlinks, Outgoing []ref } {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/"+id+"/related", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		return decodeIsolation[struct{ Backlinks, Outgoing []ref }](t, raw)
	}
	out := read(source.ID).Outgoing
	if len(out) != 5 {
		t.Fatalf("outgoing = %+v", out)
	}
	for i, want := range []string{target.ID, image.ID, target.ID, target.ID, ""} {
		got := ""
		if out[i].Target != nil {
			got = out[i].Target.ID
		}
		if got != want {
			t.Errorf("outgoing[%d] = %q, want %q", i, got, want)
		}
	}
	back := read(target.ID).Backlinks
	if len(back) != 3 || back[0].Note.ID != source.ID || back[0].Excerpt != "Intro [[Coffee#First Steps|Start here]]." || back[0].Line != 4 || out[2].HeadingLine != 4 {
		t.Fatalf("backlinks = %+v, outgoing = %+v", back, out)
	}

	resp, raw := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+source.ID, map[string]string{"content": "Quiet now."}, f.aliceCookie, map[string]string{
		"Origin": f.ti.URL, "If-Match": source.ETag,
	})
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := read(target.ID).Backlinks; len(got) != 0 {
		t.Fatalf("edited-away references remain: %+v", got)
	}
}

func TestS3NoteLinksProjectOnCommit(t *testing.T) {
	t.Parallel()
	const bucket = "notes-bucket"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	s3.Put(bucket, "ws/Vault/", nil, time.Time{})
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.ti, f.adminCookie, f.alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Vault")
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/folders/"+vault.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	target := createNoteHTTP(t, f, map[string]any{"name": "Remote.md", "parent_id": vault.ID, "content": "# Heading"}, nil)
	source := createNoteHTTP(t, f, map[string]any{"name": "From.md", "parent_id": vault.ID, "content": "[[Remote#Heading]]"}, nil)
	getLinks := func() []drive.RelatedNoteLink {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/"+source.ID+"/related", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		return decodeIsolation[drive.RelatedNoteLinks](t, raw).Outgoing
	}
	if got := getLinks(); len(got) != 1 || got[0].Target == nil || got[0].Target.ID != target.ID || got[0].HeadingLine != 1 {
		t.Fatalf("committed S3 links = %+v", got)
	}
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = source.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+source.ID, map[string]string{"content": "[[Future]]"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if got := getLinks(); len(got) != 1 || got[0].Destination != "Future" || got[0].Target != nil {
		t.Fatalf("updated S3 links = %+v", got)
	}
}

func TestNoteLinksUpgradeAndExternalRename(t *testing.T) {
	t.Parallel()
	migrations := fstest.MapFS{}
	for _, entry := range mustReadDir(t, db.MigrationsFS()) {
		if entry.Name() >= "00019_" {
			continue
		}
		raw, err := fs.ReadFile(db.MigrationsFS(), entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		migrations[entry.Name()] = &fstest.MapFile{Data: raw}
	}
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := setupAdminHTTP(t, older, "links-upgrade@example.test", "links-upgrade", isolationPassword)
	f := isolationFixture{ti: older, aliceCookie: cookie}
	target := createNoteHTTP(t, f, map[string]any{"name": "Notebook.md"}, nil)
	contents := "[[Notebook]]\n[Label][destination]\n\n[destination]: <Notebook.md> \"Title\"\n"
	source := createNoteHTTP(t, f, map[string]any{"name": "Links.md", "content": contents}, nil)
	root := older.WorkspaceStoragePath(t, user.WorkspaceID)
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	read := func(id string) drive.RelatedNoteLinks {
		t.Helper()
		resp, raw := driveGetAfterIndex(t, upgraded, cookie, notesBasePath+"/"+id+"/related")
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		return decodeIsolation[drive.RelatedNoteLinks](t, raw)
	}
	linked := read(target.ID).Backlinks
	if len(linked) != 2 || linked[0].Line != 1 || linked[1].Line != 2 || linked[0].Note.ID != source.ID {
		t.Fatalf("upgrade did not backfill the existing Note links: %+v", linked)
	}
	oldPath := filepath.Join(root, filepath.FromSlash(target.Path))
	if err := os.Rename(oldPath, filepath.Join(filepath.Dir(oldPath), "Moved.md")); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, 10*time.Second, "external rename changes link resolution", func() bool {
		out := read(source.ID).Outgoing
		return len(out) == 2 && out[0].Target == nil && out[1].Target == nil
	})
	if got := getNoteHTTP(t, upgraded, cookie, target.ID); got.Name != "Moved.md" {
		t.Fatalf("external move did not preserve identity: %+v", got)
	}
	if got := getNoteHTTP(t, upgraded, cookie, source.ID); got.Content != contents {
		t.Fatal("an external move rewrote the referring Markdown")
	}
}

func TestNoteLinkContentIsScopedForBearerReads(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	secret := createNoteHTTP(t, f, map[string]any{"name": "Private Target.md"}, nil)
	createNoteHTTP(t, f, map[string]any{"name": "Private Source.md", "content": "Private excerpt [[Private Target]]"}, nil)
	client := isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}
	source := createNoteHTTP(t, client, map[string]any{"name": "Own Source.md", "content": "[[Private Target]]"}, nil)
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("Bearer exchange returned %d", status)
	}
	for _, suffix := range []string{"/related", "/wikilink?target=Private", "/wikilink-suggestions?q=Private"} {
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/"+secret.ID+suffix, nil, nil, bearer(tokens.Access))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/"+source.ID+"/related", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	got := decodeIsolation[drive.RelatedNoteLinks](t, raw)
	if len(got.Backlinks) != 0 || len(got.Outgoing) != 1 || got.Outgoing[0].Target != nil {
		t.Fatalf("related links crossed Workspaces: %+v", got)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"/"+source.ID+"/wikilink-suggestions?q=Private", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if suggestions := decodeIsolation[drive.WikilinkSuggestions](t, raw); len(suggestions.Items) != 0 {
		t.Fatalf("suggestions crossed Workspaces: %+v", suggestions)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, notesBasePath+"/"+source.ID+"/wikilink", map[string]string{"target": "Private Target"}, nil, bearer(tokens.Access))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("read-only Bearer could attempt creation: %d %s", resp.StatusCode, raw)
	}
}
