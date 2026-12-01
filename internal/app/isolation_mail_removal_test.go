package app_test

import "net/http"

// Cross-Workspace isolation case for removing a Mail Account.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, mailAccountsPath + "/{id}"}: {
			target:  mailAccountIsolationTarget,
			allowed: http.StatusNoContent,
		},
	})
}
