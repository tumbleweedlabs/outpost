package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for saving attachments to Drive.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailMessagesPath + "/{id}/parts/{part_id}/save-to-drive"}: {
			target:  mailSaveToDriveIsolationTarget,
			allowed: http.StatusCreated,
		},
		{http.MethodPost, mailMessagesPath + "/{id}/attachments/save-to-drive"}: {
			target:  mailSaveToDriveIsolationTarget,
			allowed: http.StatusCreated,
		},
	})
}

// mailSaveToDriveIsolationTarget targets an attachment of Alice's message,
// saved to the top of her Drive.
func mailSaveToDriveIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := mailPartIsolationTarget(t, f)
	target.payload = map[string]any{}
	return target
}
