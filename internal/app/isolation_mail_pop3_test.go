package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation case for a POP3 account's server retention.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPatch, mailAccountsPath + "/{id}/pop3"}: {
			target:  mailPOP3IsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func mailPOP3IsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice POP3",
		"email":         "alice@example.test",
		"color":         "#3b82f6",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
	})
	return isolationTarget{
		id: acct.ID,
		payload: map[string]any{
			"retention":             "immediate",
			"retention_days":        7,
			"delete_on_empty_trash": true,
		},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+acct.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			got := decodeIsolation[mail.MailAccountResource](t, body)
			if got.Protocol != "pop3" || got.POP3 == nil || got.POP3.Retention != "keep" || got.POP3.DeleteOnEmptyTrash {
				t.Fatalf("cross-Workspace call changed Alice's POP3 retention: %+v", got.POP3)
			}
		},
	}
}
