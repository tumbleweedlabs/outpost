package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for sessions and App Passwords.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, sessionPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cookie, id := f.loginAlice(t)
				return isolationTarget{id: id, assertUnchanged: func(t *testing.T) {
					resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
					assertAccountStatus(t, resp, body, http.StatusOK, "")
				}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPatch, appPasswordPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				credential, _ := f.createAppPassword(t, f.aliceCookie, "before rename", "")
				return isolationTarget{
					id: credential.ID, payload: map[string]string{"label": "after rename"},
					assertUnchanged: func(t *testing.T) { f.assertAppPasswordUnchanged(t, credential.AppPassword) },
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, appPasswordPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				credential, _ := f.createAppPassword(t, f.aliceCookie, "before revoke", "")
				return isolationTarget{
					id:              credential.ID,
					assertUnchanged: func(t *testing.T) { f.assertAppPasswordUnchanged(t, credential.AppPassword) },
				}
			},
			allowed: http.StatusNoContent,
		},
	})
}
