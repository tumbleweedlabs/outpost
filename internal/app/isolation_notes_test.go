package app_test

import (
	"net/http"
	"net/url"
	"testing"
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
