package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for an attachment's preview metadata and
// for downloading every attachment as a .zip.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailMessagesPath + "/{id}/parts/{part_id}/metadata"}: {
			target:  mailPartIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, mailMessagesPath + "/{id}/attachments.zip"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				return isolationTarget{id: mailPartIsolationTarget(t, f).id}
			},
			allowed: http.StatusOK,
		},
	})
}
