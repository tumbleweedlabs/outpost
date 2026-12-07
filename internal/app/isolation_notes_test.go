package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/settings"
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
	const prefsPath = "/api/v1/me/preferences"

	// Unauthenticated request is rejected.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, scratchpadPath, nil, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Alice opens her Scratchpad and writes private content.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, scratchpadPath, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	alicePad := decodeIsolation[drive.NoteDocument](t, body)
	if alicePad.ID == "" || alicePad.Path != "Notes/Scratchpad.md" {
		t.Fatalf("unexpected Alice Scratchpad: %+v", alicePad)
	}
	saveHeaders := sameOriginHeaders(f.ti)
	saveHeaders["If-Match"] = alicePad.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+alicePad.ID, map[string]string{
		"content": "Alice private scratchpad\n",
	}, f.aliceCookie, saveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Bob and Admin cannot point their notes_scratchpad_id preference at Alice's Scratchpad.
	for name, cookie := range map[string]*http.Cookie{
		"other user": f.bobCookie,
		"admin":      f.adminCookie,
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, prefsPath, map[string]any{
			"notes_scratchpad_id": alicePad.ID,
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

		resp, body = doJSONReq(t, f.ti, http.MethodGet, prefsPath, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		if prefs := decodeIsolation[settings.Preferences](t, body); prefs.NotesScratchpadID != "" {
			t.Fatalf("%s persisted Alice's notes_scratchpad_id: %q", name, prefs.NotesScratchpadID)
		}
	}

	// Defense-in-depth: even if Bob's stored preferences row directly contains Alice's note ID,
	// POST /api/v1/notes/scratchpad ignores it and creates Bob's own isolated Scratchpad.
	rawForeignPrefs, err := json.Marshal(map[string]any{"notes_scratchpad_id": alicePad.ID})
	if err != nil {
		t.Fatalf("marshal foreign prefs: %v", err)
	}
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: f.bob.WorkspaceID,
			Document:    string(rawForeignPrefs),
			Revision:    1,
			UpdatedAt:   db.FormatTime(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)),
		})
	}); err != nil {
		t.Fatalf("seed bob foreign scratchpad preference: %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, scratchpadPath, nil, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobPad := decodeIsolation[drive.NoteDocument](t, body)
	if bobPad.ID == "" || bobPad.ID == alicePad.ID || bobPad.Content != "" {
		t.Fatalf("Bob Scratchpad leaked or collided with Alice's: %+v (alice=%s)", bobPad, alicePad.ID)
	}

	// Admin also gets an isolated Scratchpad.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, scratchpadPath, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	adminPad := decodeIsolation[drive.NoteDocument](t, body)
	if adminPad.ID == "" || adminPad.ID == alicePad.ID || adminPad.ID == bobPad.ID || adminPad.Content != "" {
		t.Fatalf("Admin Scratchpad leaked or collided: %+v", adminPad)
	}

	// Alice's Scratchpad remains untouched.
	aliceCheck := getNoteHTTP(t, f.ti, f.aliceCookie, alicePad.ID)
	if aliceCheck.Content != "Alice private scratchpad\n" {
		t.Fatalf("Alice Scratchpad was mutated: %q", aliceCheck.Content)
	}

	// Read-only OAuth scope (workspace:read) cannot invoke POST /api/v1/notes/scratchpad.
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth exchange returned %d", status)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, scratchpadPath, nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")
}
