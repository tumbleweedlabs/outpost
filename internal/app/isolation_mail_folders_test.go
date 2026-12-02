package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for the Mail folder-role endpoints.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailAccountsPath + "/{id}/folder-roles"}: {
			target:  mailAccountIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPut, mailAccountsPath + "/{id}/folder-roles"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailAccountIsolationTarget(t, f)
				target.payload = map[string]any{
					"overrides": []map[string]any{{"role": "spam", "folder_id": ""}},
				}
				return target
			},
			allowed: http.StatusOK,
		},
	})
}
