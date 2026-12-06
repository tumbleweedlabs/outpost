package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

// Mail cross-Workspace isolation cases live in per-area files named
// isolation_mail_<area>_test.go (for example isolation_mail_accounts_test.go,
// isolation_mail_messages_test.go, isolation_mail_drafts_test.go). Each file
// registers its endpoints via registerIsolationCases in init() so parallel
// Mail tickets do not collide on a single isolation file.
//
// PATCH /api/v1/me/preferences is already registered in isolation_notes_test.go;
// this file verifies cross-Workspace isolation for Mail preference ID references.
func TestMailPreferencesCalendarIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceCal := createCalendarHTTP(t, f)

	for name, cookie := range map[string]*http.Cookie{
		"other user": f.bobCookie,
		"admin":      f.adminCookie,
	} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
				"mail_invite_calendar_id": aliceCal.ID,
			}, cookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

			checkResp, checkBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
			assertAccountStatus(t, checkResp, checkBody, http.StatusOK, "")
			prefs := decodeIsolation[settings.Preferences](t, checkBody)
			if prefs.MailInviteCalendarID != "" {
				t.Fatalf("%s persisted Alice's Calendar ID: %q", name, prefs.MailInviteCalendarID)
			}
		})
	}
}

func TestMailPreferencesStartupAccountIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Startup",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
	})

	for name, cookie := range map[string]*http.Cookie{
		"other user": f.bobCookie,
		"admin":      f.adminCookie,
	} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
				"mail_startup_account_id": aliceAcct.ID,
			}, cookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

			checkResp, checkBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
			assertAccountStatus(t, checkResp, checkBody, http.StatusOK, "")
			prefs := decodeIsolation[settings.Preferences](t, checkBody)
			if prefs.MailStartupAccountID != "" {
				t.Fatalf("%s persisted Alice's Mail Account ID: %q", name, prefs.MailStartupAccountID)
			}
		})
	}
}

func TestMailPreferencesDefaultCalendarIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceCal := createCalendarHTTP(t, f)

	for name, cookie := range map[string]*http.Cookie{
		"other user": f.bobCookie,
		"admin":      f.adminCookie,
	} {
		t.Run(name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
				"calendar_default_id": aliceCal.ID,
			}, cookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

			checkResp, checkBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
			assertAccountStatus(t, checkResp, checkBody, http.StatusOK, "")
			prefs := decodeIsolation[settings.Preferences](t, checkBody)
			if prefs.CalendarDefaultID != "" {
				t.Fatalf("%s persisted Alice's Default Calendar ID: %q", name, prefs.CalendarDefaultID)
			}
		})
	}
}
