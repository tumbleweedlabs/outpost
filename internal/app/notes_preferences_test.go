package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

func TestNotesEditorWidthPreferencesRoundTrip(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const path = "/api/v1/me/preferences"

	getPrefs := func(cookie *http.Cookie) settings.Preferences {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[settings.Preferences](t, body)
	}

	prefs := getPrefs(f.aliceCookie)
	if prefs.NotesEditorWidth != "standard" {
		t.Fatalf("initial notes_editor_width = %q, want standard", prefs.NotesEditorWidth)
	}

	for _, width := range []string{"wide", "full", "standard", "wide"} {
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = prefs.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{
			"notes_editor_width": width,
		}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		patched := decodeIsolation[settings.Preferences](t, body)
		if patched.NotesEditorWidth != width {
			t.Fatalf("PATCH notes_editor_width=%q returned %q", width, patched.NotesEditorWidth)
		}
		got := getPrefs(f.aliceCookie)
		if got.NotesEditorWidth != width {
			t.Fatalf("GET after PATCH notes_editor_width=%q returned %q", width, got.NotesEditorWidth)
		}
		prefs = got
	}

	// Invalid values are rejected with 422 without changing the saved preference.
	for _, invalid := range []string{"", "narrow", "WIDE", "full-width", "extra"} {
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{
			"notes_editor_width": invalid,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		if resp.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("PATCH invalid notes_editor_width=%q = %d, want 422; body=%s", invalid, resp.StatusCode, body)
		}
	}
	if got := getPrefs(f.aliceCookie); got.NotesEditorWidth != "wide" {
		t.Fatalf("invalid PATCH mutated notes_editor_width to %q, want wide", got.NotesEditorWidth)
	}

	// Other Workspaces keep their own default.
	if bob := getPrefs(f.bobCookie); bob.NotesEditorWidth != "standard" {
		t.Fatalf("Bob notes_editor_width = %q, want standard", bob.NotesEditorWidth)
	}
}
