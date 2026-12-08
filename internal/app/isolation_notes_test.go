package app_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

// Cross-Workspace isolation cases for Notes, including the Notes preferences
// that name a Drive folder.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, notesSearchPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
				return isolationTarget{id: folder.ID, query: url.Values{"q": {"example"}}}
			},
			queryID: "folder_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				notes := defaultNoteFolder(t, f.ti, f.aliceCookie)
				return isolationTarget{id: notes.ID}
			},
			queryID: "parent_id",
			allowed: http.StatusOK,
		},
		{http.MethodPut, notesBasePath + "/{id}/pin"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Pin.md"}, nil)
				return isolationTarget{id: note.ID, payload: map[string]bool{"pinned": true}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodGet, notesBasePath + "/{id}/metadata"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Metadata.md", "content": "# Private heading"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/related"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Links.md", "content": "[[Private target]]"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/wikilink"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Resolve.md"}, nil)
				return isolationTarget{id: note.ID, query: url.Values{"target": {"#Private"}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/wikilink-suggestions"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Suggest.md"}, nil)
				return isolationTarget{id: note.ID, query: url.Values{"q": {"Isolation"}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, notesBasePath + "/{id}/wikilink"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Create From Link.md"}, nil)
				return isolationTarget{id: note.ID, payload: map[string]string{"target": "Isolation Created"}}
			},
			allowed: http.StatusCreated,
		},
		{http.MethodGet, notesBasePath + "/{id}/attachment"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Attachment.md"}, nil)
				file := successfulUpload(t, f, "", "attachment.txt", []byte("private"), nil)
				return isolationTarget{id: note.ID, query: url.Values{"item_id": {file.ID}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, "/api/v1/me/preferences"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveCreateFolder(t, f, "", "Attachment destination", nil)
				return isolationTarget{id: folder.ID, payload: map[string]any{
					"notes_attachment_destination": map[string]string{"location": "custom", "folder_id": folder.ID},
				}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Read.md", "content": "# Secret\n"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, notesBasePath + "/{id}/template"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
				templates := driveCreateFolder(t, f, folder.ID, "Isolation Templates", nil)
				template := createNoteHTTP(t, f, map[string]any{"parent_id": templates.ID, "name": "Template.md", "content": "# {{title}}"}, nil)
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Target.md"}, nil)
				patchNoteTemplatePreferences(t, f, map[string]string{"notes_templates_folder_id": templates.ID})
				return isolationTarget{id: note.ID, payload: map[string]string{"template_id": template.ID}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPut, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Write.md", "content": "original\n"}, nil)
				return isolationTarget{
					id:      note.ID,
					payload: map[string]string{"content": "updated\n"},
					headers: map[string]string{"If-Match": note.ETag},
					assertUnchanged: func(t *testing.T) {
						got := getNoteHTTP(t, f.ti, f.aliceCookie, note.ID)
						if got.Content != "original\n" {
							t.Fatalf("denied note save mutated bytes: %q", got.Content)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Rename.md", "content": "untouched\n"}, nil)
				return isolationTarget{
					id:      note.ID,
					payload: map[string]string{"name": "Isolation Renamed.md"},
					headers: map[string]string{"If-Match": note.ETag},
					assertUnchanged: func(t *testing.T) {
						got := getNoteHTTP(t, f.ti, f.aliceCookie, note.ID)
						if got.Name != "Isolation Rename.md" || got.Content != "untouched\n" {
							t.Fatalf("denied note rename mutated note: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

func TestNotesScratchpadWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const scratchpadPath = notesBasePath + "/scratchpad"

	// Unauthenticated GET and PUT are rejected.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{"content": "anon"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Alice reads her Scratchpad and saves private content.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceInit := decodeIsolation[drive.ScratchpadDocument](t, body)
	if aliceInit.ETag == "" || aliceInit.Content != "" {
		t.Fatalf("unexpected initial Alice Scratchpad: %+v", aliceInit)
	}

	saveHeaders := sameOriginHeaders(f.ti)
	saveHeaders["If-Match"] = aliceInit.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{
		"content": "Alice private scratchpad\n",
	}, f.aliceCookie, saveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceSaved := decodeIsolation[drive.ScratchpadDocument](t, body)

	// Bob and Admin only see their own empty Scratchpad and cannot overwrite Alice's.
	for name, cookie := range map[string]*http.Cookie{
		"other user": f.bobCookie,
		"admin":      f.adminCookie,
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		pad := decodeIsolation[drive.ScratchpadDocument](t, body)
		if pad.Content != "" || pad.ETag == aliceSaved.ETag {
			t.Fatalf("%s leaked Alice's Scratchpad: %+v", name, pad)
		}

		// Attempting to write using Alice's ETag fails with 412 against their own Scratchpad.
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = aliceSaved.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{
			"content": name + " attempt",
		}, cookie, h)
		assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

		// Writing against their own ETag isolates cleanly to their own Workspace.
		h["If-Match"] = pad.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{
			"content": name + " own scratchpad\n",
		}, cookie, h)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}

	// Alice's Scratchpad remains untouched.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceCheck := decodeIsolation[drive.ScratchpadDocument](t, body)
	if aliceCheck.Content != "Alice private scratchpad\n" || aliceCheck.ETag != aliceSaved.ETag {
		t.Fatalf("Alice Scratchpad was mutated: %+v", aliceCheck)
	}

	// Read-only OAuth scope (workspace:read) can GET Scratchpad but cannot PUT Scratchpad.
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth exchange returned %d", status)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if oauthGet := decodeIsolation[drive.ScratchpadDocument](t, body); oauthGet.Content != "Alice private scratchpad\n" {
		t.Fatalf("workspace:read GET Scratchpad = %+v", oauthGet)
	}
	putHeaders := bearer(tokens.Access)
	putHeaders["If-Match"] = aliceSaved.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{
		"content": "oauth read-only write",
	}, nil, putHeaders)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	// Deleting a User removes their private on-disk Scratchpad file while
	// leaving other Users' Scratchpad files untouched.
	aliceFile := filepath.Join(f.ti.DataDir, "scratchpads", f.alice.WorkspaceID+".md")
	bobFile := filepath.Join(f.ti.DataDir, "scratchpads", f.bob.WorkspaceID+".md")
	if _, err := os.Stat(aliceFile); err != nil {
		t.Fatalf("expected Alice Scratchpad file at %s before delete: %v", aliceFile, err)
	}
	if _, err := os.Stat(bobFile); err != nil {
		t.Fatalf("expected Bob Scratchpad file at %s before delete: %v", bobFile, err)
	}

	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.alice.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	if _, err := os.Stat(aliceFile); !os.IsNotExist(err) {
		t.Fatalf("Alice Scratchpad file still exists after user deletion: err=%v", err)
	}
	if _, err := os.Stat(bobFile); err != nil {
		t.Fatalf("deleting Alice removed Bob's Scratchpad file: %v", err)
	}
}
