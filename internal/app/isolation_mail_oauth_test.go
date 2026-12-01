package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation case for starting a Mail OAuth sign-in for an
// existing account (Reconnect): a User in another Workspace cannot start one
// for Alice's account or learn that it exists. Alice's account signs in with
// a password, so she is told it cannot switch to OAuth.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, "/api/v1/mail/oauth/authorizations"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailAccountLiveTestIsolationTarget(t, f)
				resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+target.id, nil, f.aliceCookie, nil)
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				before := decodeIsolation[mail.MailAccountResource](t, body)
				target.payload = map[string]any{"account_id": target.id}
				target.assertUnchanged = func(t *testing.T) {
					t.Helper()
					resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+target.id, nil, f.aliceCookie, nil)
					assertAccountStatus(t, resp, body, http.StatusOK, "")
					if got := decodeIsolation[mail.MailAccountResource](t, body); got.ETag != before.ETag {
						t.Fatalf("cross-Workspace OAuth start changed Alice's account: %+v, was %+v", got, before)
					}
				}
				return target
			},
			allowed: http.StatusUnprocessableEntity,
		},
	})
}
