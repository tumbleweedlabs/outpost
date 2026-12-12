package drive_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestNoteAttachmentPaths(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	notes := defaultNoteFolder(t, f.TI, f.AliceCookie)
	nested := driveCreateFolder(t, f, notes.ID, "Projects", nil)
	attachments := driveCreateFolder(t, f, notes.ID, "attachments", nil)
	note := createNoteHTTP(t, f, map[string]any{"name": "Plan.md", "parent_id": nested.ID}, nil)
	asset := driveCreateFolder(t, f, attachments.ID, "Assets", nil)
	local := successfulUpload(t, f, asset.ID, "Diagram (v2).png", []byte("fixture"), nil).ID
	external := successfulUpload(t, f, "", "Diagram (v2).png", []byte("fixture"), nil).ID

	type attachment struct {
		ID         string
		Path       string
		WikiTarget string `json:"wiki_target"`
	}
	resolve := func(query url.Values, status int) attachment {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+note.ID+"/attachment?"+query.Encode(), nil, f.AliceCookie, nil)
		code := ""
		if status == http.StatusNotFound {
			code = "not_found"
		}
		apiclient.AssertStatus(t, resp, raw, status, code)
		if status != http.StatusOK {
			return attachment{}
		}
		return apiclient.Decode[attachment](t, raw)
	}
	for _, tc := range []struct{ target, syntax, id string }{
		{"../attachments/Assets/Diagram (v2).png", "relative", local},
		{"diagram (V2).png", "wiki", local},
		{"attachments/Assets/Diagram (v2).png", "wiki", local},
		{"/Diagram (v2).png", "wiki", external},
		{"../../../Diagram (v2).png", "relative", ""},
		{".trash/Diagram (v2).png", "relative", ""},
		{"https://example.test/Diagram.png", "relative", ""},
		{"../attachments/Assets", "relative", ""},
	} {
		status := http.StatusOK
		if tc.id == "" {
			status = http.StatusNotFound
		}
		if got := resolve(url.Values{"target": {tc.target}, "syntax": {tc.syntax}}, status); got.ID != tc.id {
			t.Errorf("%s %q resolved to %+v, want %q", tc.syntax, tc.target, got, tc.id)
		}
	}
	if got := resolve(url.Values{"item_id": {local}}, http.StatusOK); got.Path != "Notes/attachments/Assets/Diagram (v2).png" || got.WikiTarget != "Diagram (v2).png" {
		t.Fatalf("unexpected local attachment link: %+v", got)
	}
	other := successfulUpload(t, f, nested.ID, "Diagram (v2).png", []byte("fixture"), nil).ID
	resolve(url.Values{"target": {"Diagram (v2).png"}, "syntax": {"wiki"}}, http.StatusNotFound)
	if got := resolve(url.Values{"item_id": {other}}, http.StatusOK); got.WikiTarget != "Projects/Diagram (v2).png" {
		t.Fatalf("duplicate filename needs a qualified wikilink: %+v", got)
	}
}

func TestNoteAttachmentSecondaryIDAndPreferences(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	note := createNoteHTTP(t, f, map[string]any{"name": "Plan.md"}, nil)
	foreign := successfulUploadInOtherWorkspace(t, f, uuid.NewString())
	foreignPath := "/api/v1/notes/" + note.ID + "/attachment?"
	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.AliceCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("Alice OAuth exchange returned %d", status)
	}
	for _, actor := range []struct {
		cookie  *http.Cookie
		headers map[string]string
	}{{cookie: f.AliceCookie}, {headers: apiclient.BearerHeader(tokens.Access)}} {
		for _, query := range []url.Values{{"item_id": {foreign.ID}}, {"target": {foreign.Path}, "syntax": {"wiki"}}} {
			resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, foreignPath+query.Encode(), nil, actor.cookie, actor.headers)
			apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
		}
	}
	file := successfulUpload(t, f, "", "Allowed.txt", []byte("fixture"), nil)
	for _, query := range []url.Values{{"item_id": {file.ID}}, {"target": {"../Allowed.txt"}}} {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, foreignPath+query.Encode(), nil, nil, apiclient.BearerHeader(tokens.Access))
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	}

	const preferences = "/api/v1/me/preferences"
	type prefs struct {
		Destination struct {
			Location string
			FolderID string `json:"folder_id"`
		} `json:"notes_attachment_destination"`
		Syntax string `json:"notes_attachment_syntax"`
	}
	get := func(cookie *http.Cookie) prefs {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, preferences, nil, cookie, nil)
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		return apiclient.Decode[prefs](t, raw)
	}
	if got := get(f.AliceCookie); got.Destination.Location != "note_folder" || got.Syntax != "wiki" {
		t.Fatalf("unexpected defaults: %+v", got)
	}
	folder := driveCreateFolder(t, f, "", "Attachment destination", nil)
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, preferences, map[string]any{
		"notes_attachment_destination": map[string]string{"location": "custom", "folder_id": folder.ID},
		"notes_attachment_syntax":      "markdown",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if got := get(f.AliceCookie); got.Destination.Location != "custom" || got.Destination.FolderID != folder.ID || got.Syntax != "markdown" {
		t.Fatalf("preferences did not persist: %+v", got)
	}
	if got := get(f.BobCookie); got.Destination.Location != "note_folder" || got.Syntax != "wiki" {
		t.Fatalf("Alice's preferences reached Bob: %+v", got)
	}
}
