package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation case for Reconnect: a User in another Workspace
// can neither sign Alice's account in again nor learn that it exists.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailAccountsPath + "/{id}/reconnect"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailAccountLiveTestIsolationTarget(t, f)
				resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+target.id, nil, f.aliceCookie, nil)
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				before := decodeIsolation[mail.MailAccountResource](t, body)
				target.payload = map[string]any{"imap_password": "alice-secret-password"}
				target.assertUnchanged = func(t *testing.T) {
					t.Helper()
					resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+target.id, nil, f.aliceCookie, nil)
					assertAccountStatus(t, resp, body, http.StatusOK, "")
					if got := decodeIsolation[mail.MailAccountResource](t, body); got.ETag != before.ETag {
						t.Fatalf("cross-Workspace Reconnect changed Alice's account: %+v, was %+v", got, before)
					}
				}
				return target
			},
			allowed: http.StatusOK,
		},
	})
}
