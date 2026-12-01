package app_test

import (
	"bytes"
	"net"
	"net/http"
	"strconv"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

const mailAccountsPath = "/api/v1/mail/accounts"

// Cross-Workspace isolation cases for Mail Account endpoints taking an ID.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailAccountsPath + "/{id}"}: {
			target:  mailAccountIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPatch, mailAccountsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailAccountIsolationTarget(t, f)
				target.payload = map[string]any{
					"name":            "Renamed Account",
					"color":           "#10b981",
					"saves_sent_mail": true,
				}
				return target
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailAccountsPath + "/{id}/test"}: {
			target:  mailAccountLiveTestIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func mailAccountLiveTestIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{EnablePlain: true})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	if _, err := fake.AddAccount("alice@example.test", "alice-secret-password"); err != nil {
		t.Fatalf("fakemail.AddAccount: %v", err)
	}
	_, portStr, err := net.SplitHostPort(fake.PlainAddr())
	if err != nil {
		t.Fatalf("SplitHostPort: %v", err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatalf("Atoi: %v", err)
	}
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Bridge",
		"email":         "alice@example.test",
		"color":         "#3b82f6",
		"imap_host":     "127.0.0.1",
		"imap_port":     port,
		"imap_security": "local_bridge",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
	})
	return isolationTarget{
		id: acct.ID,
	}
}

func mailAccountIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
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
	return isolationTarget{
		id: acct.ID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+acct.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			got := decodeIsolation[mail.MailAccountResource](t, body)
			if got.Name != "Alice Personal" || got.Color != "#3b82f6" || got.SavesSentMail || got.HasPinnedCert {
				t.Fatalf("cross-Workspace call mutated Alice's Mail Account: %+v", got)
			}
		},
	}
}

func createMailAccountHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]any) mail.MailAccountResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[mail.MailAccountResource](t, body)
}

func TestMailAccountsListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceSecret := "alice-ultra-secret-pw-991"
	bobSecret := "bob-ultra-secret-pw-882"

	aliceAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Work",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": aliceSecret,
	})
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Personal",
		"email":         "bob@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": bobSecret,
	})

	for name, tc := range map[string]struct {
		cookie   *http.Cookie
		wantID   string
		forbidID string
	}{
		"alice": {cookie: f.aliceCookie, wantID: aliceAcct.ID, forbidID: bobAcct.ID},
		"bob":   {cookie: f.bobCookie, wantID: bobAcct.ID, forbidID: aliceAcct.ID},
		"admin": {cookie: f.adminCookie, wantID: "", forbidID: aliceAcct.ID},
	} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath, nil, tc.cookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if tc.wantID != "" && !bytes.Contains(body, []byte(tc.wantID)) {
				t.Fatalf("%s list missing own account %s: %s", name, tc.wantID, string(body))
			}
			if bytes.Contains(body, []byte(tc.forbidID)) {
				t.Fatalf("%s list leaked other Workspace account %s: %s", name, tc.forbidID, string(body))
			}
			if name == "admin" && bytes.Contains(body, []byte(bobAcct.ID)) {
				t.Fatalf("admin list leaked Bob's account %s", bobAcct.ID)
			}
			if bytes.Contains(body, []byte(aliceSecret)) || bytes.Contains(body, []byte(bobSecret)) {
				t.Fatalf("%s list leaked a credential", name)
			}
		})
	}
}
