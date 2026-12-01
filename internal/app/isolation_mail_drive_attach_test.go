package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation case for attaching a Drive file to a draft.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailDraftsPath + "/{id}/attachments/from-drive"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				draft := mailDraftIsolationTarget(t, f)
				item := successfulUpload(t, f, "", "brief.txt", []byte("Alice's brief"), nil)
				draft.payload = map[string]any{"item_id": item.ID}
				return draft
			},
			allowed: http.StatusCreated,
		},
	})
}
