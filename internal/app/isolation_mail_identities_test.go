package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for the Sending Identity endpoints that
// take an ID: another Workspace can neither change nor remove an address.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPatch, mailIdentitiesPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailIdentityIsolationTarget(t, f)
				target.payload = map[string]any{
					"display_name":   "Changed",
					"reply_to":       "attacker@example.test",
					"signature_html": "<p>Changed</p>",
				}
				return target
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailIdentitiesPath + "/{id}"}: {
			target:  mailIdentityIsolationTarget,
			allowed: http.StatusNoContent,
		},
	})
}

func mailIdentityIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Personal",
		"email":         "alice@example.test",
		"color":         "#3b82f6",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
	})
	identity := createIdentityHTTP(t, f, f.aliceCookie, map[string]any{
		"account_id":     acct.ID,
		"email":          "hello@example.test",
		"display_name":   "Hello Team",
		"signature_html": "<p>Cheers</p>",
	}, http.StatusCreated, "")
	return isolationTarget{
		id:      identity.ID,
		headers: map[string]string{"If-Match": identity.ETag},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			got := identityByEmail(t, listIdentitiesHTTP(t, f, f.aliceCookie), "hello@example.test")
			if got.ID != identity.ID || got.DisplayName != "Hello Team" || got.ReplyTo != "" || got.ETag != identity.ETag {
				t.Fatalf("cross-Workspace call changed Alice's identity: %+v", got)
			}
		},
	}
}
