package app_test

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func init() {
	registerAdminContentCheck("admin_browser_cache_settings", func(t *testing.T, f adminContentFixture) []byte {
		// Flip Alice's Workspace preference first so this check verifies Alice's
		// Workspace preference does not leak into or alter Admin settings.
		aliceResp, aliceBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
			"browser_cache_enabled": false,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, aliceResp, aliceBody, http.StatusOK, "")

		getBody := f.getAdmin(t, "/api/v1/admin/settings")
		var getPayload struct {
			Settings []settings.GeneralSetting `json:"settings"`
		}
		if err := json.Unmarshal(getBody, &getPayload); err != nil {
			t.Fatalf("decode GET /api/v1/admin/settings: %v", err)
		}
		setting, ok := findGeneralSetting(getPayload.Settings, config.BrowserCacheEnabledKey)
		if !ok || setting.Value != true {
			t.Fatalf("expected %s=true in GET /api/v1/admin/settings, got %+v", config.BrowserCacheEnabledKey, setting)
		}

		t.Cleanup(func() {
			restoreResp, restoreBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
				"browser_cache_enabled": true,
			}, f.adminCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, restoreResp, restoreBody, http.StatusOK, "")
			restoreAliceResp, restoreAliceBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
				"browser_cache_enabled": true,
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, restoreAliceResp, restoreAliceBody, http.StatusOK, "")
		})

		patchResp, patchBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
			"browser_cache_enabled": false,
		}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, patchResp, patchBody, http.StatusOK, "")

		out := make([]byte, 0, len(getBody)+1+len(patchBody))
		out = append(out, getBody...)
		out = append(out, '\n')
		out = append(out, patchBody...)
		return out
	})
}

func TestBrowserCacheTwoLevelPrecedenceAndCapabilitiesHTTP(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	readCaps := func(cookie *http.Cookie) (browserCache bool, caps []string) {
		t.Helper()
		r, b := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, cookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		var payload struct {
			Features struct {
				BrowserCache bool `json:"browser_cache"`
			} `json:"features"`
			Capabilities []string `json:"capabilities"`
		}
		if err := json.Unmarshal(b, &payload); err != nil {
			t.Fatalf("decode /api/v1/me/capabilities: %v (%s)", err, b)
		}
		return payload.Features.BrowserCache, payload.Capabilities
	}

	readPrefs := func(cookie *http.Cookie) settings.Preferences {
		t.Helper()
		r, b := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		var prefs settings.Preferences
		if err := json.Unmarshal(b, &prefs); err != nil {
			t.Fatalf("decode /api/v1/me/preferences: %v (%s)", err, b)
		}
		return prefs
	}

	// Non-admin is refused with 403 admin_required.
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"browser_cache_enabled": false,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")

	// Admin with expired step-up is refused with 403 step_up_required.
	f.ti.Clock.Advance(auth.StepUpWindow + time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"browser_cache_enabled": false,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// 1. Defaults: capabilities features.browser_cache=true; Alice and Bob both effective=true.
	allowed, initialCaps := readCaps(f.aliceCookie)
	if !allowed {
		t.Fatal("initial features.browser_cache = false, want true")
	}
	if !slices.Contains(initialCaps, "shared_device_sessions") {
		t.Fatalf("capabilities %v missing shared_device_sessions", initialCaps)
	}
	alicePrefs := readPrefs(f.aliceCookie)
	bobPrefs := readPrefs(f.bobCookie)
	if !alicePrefs.BrowserCacheEnabled || !alicePrefs.BrowserCacheEffective {
		t.Fatalf("initial alice prefs = (enabled=%v effective=%v), want (true, true)",
			alicePrefs.BrowserCacheEnabled, alicePrefs.BrowserCacheEffective)
	}
	if !bobPrefs.BrowserCacheEnabled || !bobPrefs.BrowserCacheEffective {
		t.Fatalf("initial bob prefs = (enabled=%v effective=%v), want (true, true)",
			bobPrefs.BrowserCacheEnabled, bobPrefs.BrowserCacheEffective)
	}

	// 2. Bob disables caching on his own account: Bob effective=false, Alice unaffected, features.browser_cache stays true.
	bobPatchHeaders := sameOriginHeaders(f.ti)
	bobPatchHeaders["If-Match"] = bobPrefs.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"browser_cache_enabled": false,
	}, f.bobCookie, bobPatchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobPrefs = apiclient.Decode[settings.Preferences](t, body)
	if bobPrefs.BrowserCacheEnabled || bobPrefs.BrowserCacheEffective {
		t.Fatalf("bob after self-disable = (enabled=%v effective=%v), want (false, false)",
			bobPrefs.BrowserCacheEnabled, bobPrefs.BrowserCacheEffective)
	}
	alicePrefs = readPrefs(f.aliceCookie)
	if !alicePrefs.BrowserCacheEnabled || !alicePrefs.BrowserCacheEffective {
		t.Fatalf("alice affected by bob preference: (enabled=%v effective=%v)",
			alicePrefs.BrowserCacheEnabled, alicePrefs.BrowserCacheEffective)
	}
	if allowed, _ := readCaps(f.bobCookie); !allowed {
		t.Fatal("features.browser_cache flipped false after user-only toggle, want true")
	}

	// 3. Admin disables Instance browser caching: features.browser_cache=false, capabilities list unchanged,
	// Alice's saved preference stays true while browser_cache_effective becomes false (Admin override wins).
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"browser_cache_enabled": false,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	allowed, capsAfterDisable := readCaps(f.aliceCookie)
	if allowed {
		t.Fatal("features.browser_cache = true after Admin disable, want false")
	}
	if !slices.Equal(capsAfterDisable, initialCaps) {
		t.Fatalf("capabilities changed on Admin toggle: got %v, want %v", capsAfterDisable, initialCaps)
	}
	alicePrefs = readPrefs(f.aliceCookie)
	if !alicePrefs.BrowserCacheEnabled || alicePrefs.BrowserCacheEffective {
		t.Fatalf("alice under Admin disable = (enabled=%v effective=%v), want (true, false)",
			alicePrefs.BrowserCacheEnabled, alicePrefs.BrowserCacheEffective)
	}

	// Even if Alice explicitly PATCHes browser_cache_enabled=true while Admin has disabled it,
	// Admin override keeps browser_cache_effective=false.
	alicePatchHeaders := sameOriginHeaders(f.ti)
	alicePatchHeaders["If-Match"] = alicePrefs.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"browser_cache_enabled": true,
	}, f.aliceCookie, alicePatchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	alicePrefs = apiclient.Decode[settings.Preferences](t, body)
	if !alicePrefs.BrowserCacheEnabled || alicePrefs.BrowserCacheEffective {
		t.Fatalf("alice patch true under Admin disable = (enabled=%v effective=%v), want (true, false)",
			alicePrefs.BrowserCacheEnabled, alicePrefs.BrowserCacheEffective)
	}

	// 4. Admin re-enables Instance browser caching: Alice returns to effective=true,
	// while Bob's saved opt-out remains enabled=false, effective=false.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"browser_cache_enabled": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if allowed, _ := readCaps(f.aliceCookie); !allowed {
		t.Fatal("features.browser_cache = false after Admin re-enable, want true")
	}
	alicePrefs = readPrefs(f.aliceCookie)
	bobPrefs = readPrefs(f.bobCookie)
	if !alicePrefs.BrowserCacheEnabled || !alicePrefs.BrowserCacheEffective {
		t.Fatalf("alice after Admin re-enable = (enabled=%v effective=%v), want (true, true)",
			alicePrefs.BrowserCacheEnabled, alicePrefs.BrowserCacheEffective)
	}
	if bobPrefs.BrowserCacheEnabled || bobPrefs.BrowserCacheEffective {
		t.Fatalf("bob after Admin re-enable = (enabled=%v effective=%v), want (false, false)",
			bobPrefs.BrowserCacheEnabled, bobPrefs.BrowserCacheEffective)
	}

	// 5. Config-locked OUTPOST_BROWSER_CACHE_ENABLED=false reports features.browser_cache=false
	// and rejects Admin PATCH with 409 managed_by_config.
	lockedTI := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_BROWSER_CACHE_ENABLED": "false",
	}))
	_, lockedAdmin := setupAdminHTTP(t, lockedTI, "admin@example.test", "admin", isolationPassword)
	stepUpAccount(t, lockedTI, lockedAdmin, isolationPassword)

	capResp, capBody := doJSONReq(t, lockedTI, http.MethodGet, "/api/v1/me/capabilities", nil, lockedAdmin, nil)
	assertAccountStatus(t, capResp, capBody, http.StatusOK, "")
	var lockedCaps struct {
		Features struct {
			BrowserCache bool `json:"browser_cache"`
		} `json:"features"`
	}
	if err := json.Unmarshal(capBody, &lockedCaps); err != nil {
		t.Fatalf("decode locked capabilities: %v", err)
	}
	if lockedCaps.Features.BrowserCache {
		t.Fatal("locked OUTPOST_BROWSER_CACHE_ENABLED=false reported features.browser_cache=true")
	}

	patchResp, patchBody := doJSONReq(t, lockedTI, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"browser_cache_enabled": true,
	}, lockedAdmin, sameOriginHeaders(lockedTI))
	assertAccountStatus(t, patchResp, patchBody, http.StatusConflict, "managed_by_config")
}

func TestBrowserCacheLiveSSEInvalidationAdminAndUserHTTP(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	// Open two tabs for Alice and one tab for Bob.
	aliceTab1Resp, aliceTab1 := openSSEWithCookie(t, f.ti, ctx, "/api/v1/events", f.aliceCookie)
	defer aliceTab1Resp.Body.Close()
	aliceTab2Resp, aliceTab2 := openSSEWithCookie(t, f.ti, ctx, "/api/v1/events?pillars=mail", f.aliceCookie)
	defer aliceTab2Resp.Body.Close()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, ctx, "/api/v1/events", f.bobCookie)
	defer bobResp.Body.Close()

	// 1. Alice disables browser caching in her preferences -> BOTH of Alice's tabs receive
	// browser_cache.invalidated (reason=user_disabled) without closing their streams or affecting Bob.
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"browser_cache_enabled": false,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	for name, reader := range map[string]*bufio.Reader{"aliceTab1": aliceTab1, "aliceTab2": aliceTab2} {
		ev := waitForSSEEvent(t, reader, sse.EventBrowserCacheInvalidated, func(ev sse.BrowserCacheInvalidatedEvent) bool {
			return ev.Reason == sse.BrowserCacheInvalidatedUserDisabled
		})
		if ev.Reason != sse.BrowserCacheInvalidatedUserDisabled {
			t.Fatalf("%s received unexpected reason %q", name, ev.Reason)
		}
	}

	// Re-enabling Alice's preference does NOT emit browser_cache.invalidated, and her session stays valid.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"browser_cache_enabled": true,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// 2. Admin disables Instance browser caching -> fans out browser_cache.invalidated (reason=admin_disabled)
	// to ALL active User streams (both Alice tabs AND Bob) immediately without signing anyone out.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"browser_cache_enabled": false,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Assert Bob's very first browser_cache.invalidated event is admin_disabled (proving Bob never
	// received Alice's earlier user_disabled event).
	bobEv := waitForSSEEvent[sse.BrowserCacheInvalidatedEvent](t, bobReader, sse.EventBrowserCacheInvalidated, nil)
	if bobEv.Reason != sse.BrowserCacheInvalidatedAdminDisabled {
		t.Fatalf("bob first browser_cache.invalidated = %+v, want reason=%q", bobEv, sse.BrowserCacheInvalidatedAdminDisabled)
	}
	// Assert Alice's tabs also receive admin_disabled directly next (no extra event from her re-enable).
	for name, reader := range map[string]*bufio.Reader{"aliceTab1": aliceTab1, "aliceTab2": aliceTab2} {
		ev := waitForSSEEvent[sse.BrowserCacheInvalidatedEvent](t, reader, sse.EventBrowserCacheInvalidated, nil)
		if ev.Reason != sse.BrowserCacheInvalidatedAdminDisabled {
			t.Fatalf("%s next browser_cache.invalidated = %+v, want reason=%q", name, ev, sse.BrowserCacheInvalidatedAdminDisabled)
		}
	}

	// 3. Prove sessions remain signed in AND live SSE streams remain open after cache invalidation.
	meResp, meBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, f.aliceCookie, nil)
	assertAccountStatus(t, meResp, meBody, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"theme": "cobalt",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	waitForSSEEvent(t, aliceTab1, sse.EventItemChanged, func(ev sse.ItemChangedEvent) bool {
		return ev.Pillar == "settings" && ev.ResourceType == "preferences"
	})

	// 3b. First-connect race protection: a new tab connecting AFTER Admin disabled
	// caching immediately receives browser_cache.invalidated (reason=admin_disabled)
	// on open, so a tab that fetched capabilities before the toggle cannot miss it.
	lateAdminTabResp, lateAdminTab := openSSEWithCookie(t, f.ti, ctx, "/api/v1/events", f.aliceCookie)
	defer lateAdminTabResp.Body.Close()
	lateAdminEv := waitForSSEEvent[sse.BrowserCacheInvalidatedEvent](t, lateAdminTab, sse.EventBrowserCacheInvalidated, nil)
	if lateAdminEv.Reason != sse.BrowserCacheInvalidatedAdminDisabled {
		t.Fatalf("late-connecting tab under Admin disable = %+v, want reason=%q", lateAdminEv, sse.BrowserCacheInvalidatedAdminDisabled)
	}

	// Re-enable Instance caching while Bob opts out, then open a fresh Bob tab:
	// the new tab immediately receives browser_cache.invalidated (reason=user_disabled).
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"browser_cache_enabled": true,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"browser_cache_enabled": false,
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	lateUserTabResp, lateUserTab := openSSEWithCookie(t, f.ti, ctx, "/api/v1/events", f.bobCookie)
	defer lateUserTabResp.Body.Close()
	lateUserEv := waitForSSEEvent[sse.BrowserCacheInvalidatedEvent](t, lateUserTab, sse.EventBrowserCacheInvalidated, nil)
	if lateUserEv.Reason != sse.BrowserCacheInvalidatedUserDisabled {
		t.Fatalf("late-connecting tab under User disable = %+v, want reason=%q", lateUserEv, sse.BrowserCacheInvalidatedUserDisabled)
	}

	// 4. Disabling via outpost.toml + ReloadConfig also fans out browser_cache.invalidated.
	reloadCtx, reloadCancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer reloadCancel()
	tomlPath := filepath.Join(t.TempDir(), "outpost.toml")
	if err := os.WriteFile(tomlPath, []byte(""), 0o600); err != nil {
		t.Fatalf("write empty outpost.toml: %v", err)
	}
	reloadTI := testutil.NewTestInstance(t, testutil.WithTOMLPath(tomlPath))
	_, reloadAdmin := setupAdminHTTP(t, reloadTI, "admin@example.test", "admin", isolationPassword)
	reloadResp, reloadReader := openSSEWithCookie(t, reloadTI, reloadCtx, "/api/v1/events", reloadAdmin)
	defer reloadResp.Body.Close()

	if err := os.WriteFile(tomlPath, []byte("[browser_cache]\nenabled = false\n"), 0o600); err != nil {
		t.Fatalf("write outpost.toml: %v", err)
	}
	if err := reloadTI.Instance.ReloadConfig(reloadCtx); err != nil {
		t.Fatalf("ReloadConfig: %v", err)
	}
	reloadEv := waitForSSEEvent[sse.BrowserCacheInvalidatedEvent](t, reloadReader, sse.EventBrowserCacheInvalidated, nil)
	if reloadEv.Reason != sse.BrowserCacheInvalidatedAdminDisabled {
		t.Fatalf("ReloadConfig browser_cache.invalidated = %+v, want reason=%q", reloadEv, sse.BrowserCacheInvalidatedAdminDisabled)
	}
}
