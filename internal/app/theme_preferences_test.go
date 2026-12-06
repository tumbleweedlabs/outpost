package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

func TestThemePreferencesRoundTrip(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const path = "/api/v1/me/preferences"

	getPrefs := func(cookie *http.Cookie) settings.Preferences {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[settings.Preferences](t, body)
	}

	themes := []string{
		"graphite", "cobalt", "crimson", "stone", "evergreen", "tokyo-night", "catppuccin", "nordic",
		"starship", "retro-82", "lumon", "jade-horse", "hackerman", "ethereal",
	}
	modes := []string{"light", "dark", "system"}

	prefs := getPrefs(f.aliceCookie)
	if prefs.Theme != "graphite" || prefs.Mode != "system" {
		t.Fatalf("initial preferences = (%q, %q), want (graphite, system)", prefs.Theme, prefs.Mode)
	}

	for i, theme := range themes {
		mode := modes[i%len(modes)]
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = prefs.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{
			"theme": theme,
			"mode":  mode,
		}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		patched := decodeIsolation[settings.Preferences](t, body)
		if patched.Theme != theme || patched.Mode != mode {
			t.Fatalf("PATCH theme=%q mode=%q returned (%q, %q)", theme, mode, patched.Theme, patched.Mode)
		}
		got := getPrefs(f.aliceCookie)
		if got.Theme != theme || got.Mode != mode {
			t.Fatalf("GET after PATCH theme=%q mode=%q returned (%q, %q)", theme, mode, got.Theme, got.Mode)
		}
		prefs = got
	}

	// Unknown or renamed theme IDs are rejected with 422 without changing the saved theme.
	for _, invalid := range []string{"nord", "nordic-frost", "retro82", "not-a-theme"} {
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{
			"theme": invalid,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		if resp.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("PATCH invalid theme %q = %d, want 422; body=%s", invalid, resp.StatusCode, body)
		}
	}
	if got := getPrefs(f.aliceCookie); got.Theme != "ethereal" {
		t.Fatalf("invalid theme PATCH mutated stored theme to %q, want ethereal", got.Theme)
	}

	// Other users keep their own defaults.
	if bob := getPrefs(f.bobCookie); bob.Theme != "graphite" {
		t.Fatalf("Bob theme = %q, want graphite", bob.Theme)
	}
}
