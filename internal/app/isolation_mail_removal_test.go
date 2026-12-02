package app_test

import "net/http"

// Cross-Workspace isolation cases for removing a Mail Account and previewing removal.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailAccountsPath + "/{id}/removal-preview"}: {
			target:  mailAccountIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailAccountsPath + "/{id}"}: {
			target:  mailAccountIsolationTarget,
			allowed: http.StatusNoContent,
		},
	})
}
