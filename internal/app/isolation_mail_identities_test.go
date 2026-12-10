package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation cases for the Sending Identity endpoints that
// take an ID: another Workspace can neither change nor remove an address.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPatch, mailIdentitiesPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailIdentityIsolationTarget(t, f)
				sig := createSignatureHTTP(t, f, f.aliceCookie, map[string]any{
					"name":      "Alice Patch Sig",
					"body_html": "<p>Changed</p>",
				}, http.StatusCreated, "")
				target.payload = map[string]any{
					"display_name":       "Changed",
					"reply_to":           "attacker@example.test",
					"new_signature_id":   sig.ID,
					"reply_signature_id": sig.ID,
				}
				return target
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailIdentitiesPath + "/{id}"}: {
			target:  mailIdentityIsolationTarget,
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, mailIdentitiesPath}: {
			// The account a new address belongs to: Bob cannot add one to
			// Alice's account.
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
					"name": "Alice Shared", "email": "alice@example.test", "color": "#3b82f6",
					"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
					"imap_username": "alice@example.test", "imap_password": "alice-secret-password",
				})
				return isolationTarget{
					id:      acct.ID,
					payload: map[string]any{"account_id": acct.ID, "email": "added-by-bob@example.test"},
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						for _, i := range listIdentitiesHTTP(t, f, f.aliceCookie) {
							if i.Email == "added-by-bob@example.test" {
								t.Fatalf("cross-Workspace call added an address to Alice's account: %+v", i)
							}
						}
					},
				}
			},
			allowed: http.StatusCreated,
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
	sig := createSignatureHTTP(t, f, f.aliceCookie, map[string]any{
		"name":      "Alice Cheers",
		"body_html": "<p>Cheers</p>",
	}, http.StatusCreated, "")
	identity := createIdentityHTTP(t, f, f.aliceCookie, map[string]any{
		"account_id":         acct.ID,
		"email":              "hello@example.test",
		"display_name":       "Hello Team",
		"new_signature_id":   sig.ID,
		"reply_signature_id": sig.ID,
	}, http.StatusCreated, "")
	return isolationTarget{
		id:      identity.ID,
		headers: map[string]string{"If-Match": identity.ETag},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			// The cases share one fixture, so look the address up by its
			// own ID: another case may have added and changed one with the
			// same email first.
			var got mail.MailIdentityResource
			for _, i := range listIdentitiesHTTP(t, f, f.aliceCookie) {
				if i.ID == identity.ID {
					got = i
				}
			}
			if got.ID != identity.ID || got.DisplayName != "Hello Team" || got.ReplyTo != "" || got.NewSignatureID != sig.ID || got.ReplySignatureID != sig.ID || got.ETag != identity.ETag {
				t.Fatalf("cross-Workspace call changed Alice's identity: %+v", got)
			}
		},
	}
}

// TestMailIdentitySignatureWorkspaceIsolation verifies that a Workspace cannot
// attach another Workspace's signature ID to its own Sending Identity via
// create or patch, including from an Admin account.
func TestMailIdentitySignatureWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceSig := createSignatureHTTP(t, f, f.aliceCookie, map[string]any{
		"name":      "Alice Secret",
		"body_html": "<p>Alice Secret Sig</p>",
	}, http.StatusCreated, "")
	bobSig := createSignatureHTTP(t, f, f.bobCookie, map[string]any{
		"name":      "Bob Own",
		"body_html": "<p>Bob Own Sig</p>",
	}, http.StatusCreated, "")

	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name": "Bob Mail", "email": "bob@example.test", "color": "#10b981",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "bob@example.test", "imap_password": "bob-secret-password",
	})
	adminAcct := createMailAccountHTTP(t, f, f.adminCookie, map[string]any{
		"name": "Admin Mail", "email": "admin@example.test", "color": "#6366f1",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "admin@example.test", "imap_password": "admin-secret-password",
	})

	bobPrimary := identityByEmail(t, listIdentitiesHTTP(t, f, f.bobCookie), "bob@example.test")
	adminPrimary := identityByEmail(t, listIdentitiesHTTP(t, f, f.adminCookie), "admin@example.test")

	// Cross-workspace signature IDs on POST return 404 and create no identity.
	for _, tc := range []struct {
		name    string
		cookie  *http.Cookie
		acctID  string
		payload map[string]any
	}{
		{"bob new_signature_id", f.bobCookie, bobAcct.ID, map[string]any{"account_id": bobAcct.ID, "email": "x1@example.test", "new_signature_id": aliceSig.ID}},
		{"bob reply_signature_id", f.bobCookie, bobAcct.ID, map[string]any{"account_id": bobAcct.ID, "email": "x2@example.test", "reply_signature_id": aliceSig.ID}},
		{"admin new_signature_id", f.adminCookie, adminAcct.ID, map[string]any{"account_id": adminAcct.ID, "email": "x3@example.test", "new_signature_id": aliceSig.ID}},
		{"admin reply_signature_id", f.adminCookie, adminAcct.ID, map[string]any{"account_id": adminAcct.ID, "email": "x4@example.test", "reply_signature_id": aliceSig.ID}},
	} {
		t.Run("create/"+tc.name, func(t *testing.T) {
			createIdentityHTTP(t, f, tc.cookie, tc.payload, http.StatusNotFound, "not_found")
		})
	}

	// Cross-workspace signature IDs on PATCH return 404 and leave the identity untouched.
	for _, tc := range []struct {
		name     string
		cookie   *http.Cookie
		identity mail.MailIdentityResource
		payload  map[string]any
	}{
		{"bob new_signature_id", f.bobCookie, bobPrimary, map[string]any{"new_signature_id": aliceSig.ID}},
		{"bob reply_signature_id", f.bobCookie, bobPrimary, map[string]any{"reply_signature_id": aliceSig.ID}},
		{"admin new_signature_id", f.adminCookie, adminPrimary, map[string]any{"new_signature_id": aliceSig.ID}},
		{"admin reply_signature_id", f.adminCookie, adminPrimary, map[string]any{"reply_signature_id": aliceSig.ID}},
	} {
		t.Run("patch/"+tc.name, func(t *testing.T) {
			headers := sameOriginHeaders(f.ti)
			headers["If-Match"] = tc.identity.ETag
			resp, raw := doJSONReq(t, f.ti, http.MethodPatch, mailIdentitiesPath+"/"+tc.identity.ID, tc.payload, tc.cookie, headers)
			assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
		})
	}

	// Neither Bob nor Admin acquired any alias or signature reference.
	if list := listIdentitiesHTTP(t, f, f.bobCookie); len(list) != 1 || list[0].NewSignatureID != "" || list[0].ReplySignatureID != "" {
		t.Fatalf("Bob identities changed after cross-workspace attempts: %+v", list)
	}
	if list := listIdentitiesHTTP(t, f, f.adminCookie); len(list) != 1 || list[0].NewSignatureID != "" || list[0].ReplySignatureID != "" {
		t.Fatalf("Admin identities changed after cross-workspace attempts: %+v", list)
	}

	// Bob can attach his own Workspace signature cleanly.
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = bobPrimary.ETag
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, mailIdentitiesPath+"/"+bobPrimary.ID, map[string]any{
		"new_signature_id":   bobSig.ID,
		"reply_signature_id": bobSig.ID,
	}, f.bobCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	updated := decodeIsolation[mail.MailIdentityResource](t, raw)
	if updated.NewSignatureID != bobSig.ID || updated.ReplySignatureID != bobSig.ID || updated.NewSignatureText != "Bob Own Sig" {
		t.Fatalf("updated Bob primary = %+v", updated)
	}
}
