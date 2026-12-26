package app_test

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func init() {
	registerAdminContentCheck("admin_shared_device_settings", func(t *testing.T, f adminContentFixture) []byte {
		getBody := f.getAdmin(t, "/api/v1/admin/settings")
		var getPayload struct {
			Settings []settings.GeneralSetting `json:"settings"`
		}
		if err := json.Unmarshal(getBody, &getPayload); err != nil {
			t.Fatalf("decode GET /api/v1/admin/settings: %v", err)
		}
		setting, ok := findGeneralSetting(getPayload.Settings, config.AuthSharedDeviceIdleMinutesKey)
		if !ok || setting.Value != float64(config.DefaultSharedDeviceIdleMinutes) {
			t.Fatalf("expected %s=%d in GET /api/v1/admin/settings, got %+v",
				config.AuthSharedDeviceIdleMinutesKey, config.DefaultSharedDeviceIdleMinutes, setting)
		}

		t.Cleanup(func() {
			restoreResp, restoreBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
				"shared_device_idle_minutes": config.DefaultSharedDeviceIdleMinutes,
			}, f.adminCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, restoreResp, restoreBody, http.StatusOK, "")
		})

		patchResp, patchBody := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
			"shared_device_idle_minutes": 45,
		}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, patchResp, patchBody, http.StatusOK, "")

		out := make([]byte, 0, len(getBody)+1+len(patchBody))
		out = append(out, getBody...)
		out = append(out, '\n')
		out = append(out, patchBody...)
		return out
	})
}

type meWithSessionPayload struct {
	ID      string                        `json:"id"`
	Session *httpapi.CurrentSessionStatus `json:"session"`
}

func fetchMeWithSession(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) meWithSessionPayload {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var out meWithSessionPayload
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode GET /api/v1/me: %v (%s)", err, body)
	}
	if out.Session == nil {
		t.Fatalf("GET /api/v1/me omitted session metadata: %s", body)
	}
	return out
}

func loginCookieWithSharedDevice(t *testing.T, ti *testutil.TestInstance, identifier, password string, shared bool) (*http.Cookie, httpapi.SessionResponse) {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier":    identifier,
		"password":      password,
		"shared_device": shared,
	}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cookie := findCookie(resp, apiclient.SessionCookieName(ti))
	if cookie == nil || cookie.Value == "" {
		t.Fatalf("login did not emit %s cookie: %v", apiclient.SessionCookieName(ti), resp.Header.Values("Set-Cookie"))
	}
	var payload struct {
		Session *httpapi.SessionResponse `json:"session"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || payload.Session == nil {
		t.Fatalf("decode login session: err=%v body=%s", err, body)
	}
	return cookie, *payload.Session
}

func TestSharedDeviceSessionInteractiveOnlySlidingAndAbsoluteCap(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)
	start := f.ti.Clock.Now().UTC()

	// Personal session keeps 30d/90d lifetime and shared_device=false.
	personalMe := fetchMeWithSession(t, f.ti, f.aliceCookie)
	if personalMe.Session.SharedDevice {
		t.Fatalf("personal session unexpectedly marked shared_device=true: %+v", personalMe.Session)
	}
	if personalMe.Session.IdleTimeoutSeconds != int((30 * 24 * time.Hour).Seconds()) {
		t.Fatalf("personal idle_timeout_seconds = %d, want %d", personalMe.Session.IdleTimeoutSeconds, int((30 * 24 * time.Hour).Seconds()))
	}

	// Shared Device Session starts with 30m idle timeout and 8h absolute cap.
	sharedCookie, sharedSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	if !sharedSess.SharedDevice {
		t.Fatalf("login response session.shared_device = false, want true")
	}
	wantInitialIdle := start.Add(30 * time.Minute)
	wantAbs := start.Add(auth.SharedDeviceSessionMaxDuration)
	if !sharedSess.IdleExpiresAt.Equal(wantInitialIdle) {
		t.Fatalf("initial idle_expires_at = %v, want %v", sharedSess.IdleExpiresAt, wantInitialIdle)
	}
	if !sharedSess.AbsoluteExpiresAt.Equal(wantAbs) {
		t.Fatalf("initial absolute_expires_at = %v, want %v", sharedSess.AbsoluteExpiresAt, wantAbs)
	}

	me := fetchMeWithSession(t, f.ti, sharedCookie)
	if !me.Session.SharedDevice || me.Session.ID != sharedSess.ID || me.Session.IdleTimeoutSeconds != 1800 {
		t.Fatalf("GET /api/v1/me session = %+v, want shared=true id=%q timeout=1800", me.Session, sharedSess.ID)
	}
	if !me.Session.IdleExpiresAt.Equal(wantInitialIdle) || !me.Session.AbsoluteExpiresAt.Equal(wantAbs) {
		t.Fatalf("GET /api/v1/me deadlines = (%v, %v), want (%v, %v)", me.Session.IdleExpiresAt, me.Session.AbsoluteExpiresAt, wantInitialIdle, wantAbs)
	}

	// Verify /api/v1/me/sessions and /api/v1/me/devices expose shared_device=true.
	sessResp, sessBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/sessions", nil, sharedCookie, nil)
	assertAccountStatus(t, sessResp, sessBody, http.StatusOK, "")
	var sessPage struct {
		Items []httpapi.SessionResponse `json:"items"`
	}
	if err := json.Unmarshal(sessBody, &sessPage); err != nil {
		t.Fatalf("decode sessions: %v", err)
	}
	foundSharedSession := false
	for _, s := range sessPage.Items {
		if s.ID == sharedSess.ID && s.SharedDevice && s.Current {
			foundSharedSession = true
		}
	}
	if !foundSharedSession {
		t.Fatalf("GET /api/v1/me/sessions missing current shared_device session %q: %+v", sharedSess.ID, sessPage.Items)
	}

	devResp, devBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/devices", nil, sharedCookie, nil)
	assertAccountStatus(t, devResp, devBody, http.StatusOK, "")
	var devPage struct {
		Items []httpapi.DeviceResponse `json:"items"`
	}
	if err := json.Unmarshal(devBody, &devPage); err != nil {
		t.Fatalf("decode devices: %v", err)
	}
	foundSharedDevice := false
	for _, d := range devPage.Items {
		if d.ID == sharedSess.ID && d.SharedDevice && d.IsCurrent {
			foundSharedDevice = true
		}
	}
	if !foundSharedDevice {
		t.Fatalf("GET /api/v1/me/devices missing current shared_device %q: %+v", sharedSess.ID, devPage.Items)
	}

	// Advance 20 minutes and hit SSE + background/sync/polling endpoints + background-tagged App fetch.
	// NONE of them may slide idle_expires_at forward.
	f.ti.Clock.Advance(20 * time.Minute)

	// Open and immediately close SSE stream /api/v1/events.
	sseCtx, sseCancel := context.WithCancel(t.Context())
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, f.ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	sseReq.AddCookie(sharedCookie)
	sseResp, err := f.ti.Client.Do(sseReq)
	if err != nil {
		t.Fatalf("GET /api/v1/events: %v", err)
	}
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/events status = %d, want 200", sseResp.StatusCode)
	}
	sseCancel()
	_ = sseResp.Body.Close()

	remFrom := f.ti.Clock.Now().UTC().Format(time.RFC3339)
	remThrough := f.ti.Clock.Now().UTC().Add(time.Hour).Format(time.RFC3339)
	remQuery := "?from=" + remFrom + "&through=" + remThrough + "&timezone=UTC"
	nonInteractiveCalls := []struct {
		method  string
		path    string
		body    any
		headers map[string]string
	}{
		{http.MethodGet, "/api/v1/sync/changes?since=0", nil, nil},
		{http.MethodGet, "/api/v1/calendar/reminders" + remQuery, nil, nil},
		{http.MethodGet, "/api/v1/tasks/reminders" + remQuery, nil, nil},
		{http.MethodGet, "/api/v1/me/storage/usage", nil, nil},
		{http.MethodGet, "/api/v1/drive/watch", nil, nil},
		{http.MethodGet, "/api/v1/me", nil, nil},
		{http.MethodGet, "/api/v1/me/capabilities", nil, nil},
		{http.MethodGet, "/api/v1/notes", nil, nil},
		{http.MethodGet, "/api/v1/notes", nil, map[string]string{auth.HeaderActivity: auth.ActivityBackground}},
		{http.MethodPost, "/api/v1/push/notifications/status", map[string]any{"references": []string{"pnf_00000000-0000-7000-8000-000000000000"}}, sameOriginHeaders(f.ti)},
	}
	for _, tc := range nonInteractiveCalls {
		resp, body := doJSONReq(t, f.ti, tc.method, tc.path, tc.body, sharedCookie, tc.headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		check := fetchMeWithSession(t, f.ti, sharedCookie)
		if !check.Session.IdleExpiresAt.Equal(wantInitialIdle) {
			t.Fatalf("non-interactive %s %s slid idle_expires_at to %v, want unchanged %v", tc.method, tc.path, check.Session.IdleExpiresAt, wantInitialIdle)
		}
	}
	// Service worker notification ref lookup (even on 404 for unknown ref) must not slide idle_expires_at.
	swResp, _ := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/push/notifications/pnf_00000000-0000-7000-8000-000000000000", nil, sharedCookie, nil)
	if swResp.StatusCode == http.StatusUnauthorized {
		t.Fatalf("service worker push ref check unexpectedly returned 401")
	}
	if check := fetchMeWithSession(t, f.ti, sharedCookie); !check.Session.IdleExpiresAt.Equal(wantInitialIdle) {
		t.Fatalf("service worker push ref GET slid idle_expires_at to %v, want unchanged %v", check.Session.IdleExpiresAt, wantInitialIdle)
	}

	// Interactive-tagged App read slides idle_expires_at to now + 30m.
	interactiveAt := f.ti.Clock.Now().UTC()
	notesResp, notesBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/notes", nil, sharedCookie, map[string]string{
		auth.HeaderActivity: auth.ActivityInteractive,
	})
	assertAccountStatus(t, notesResp, notesBody, http.StatusOK, "")
	wantSlid1 := interactiveAt.Add(30 * time.Minute)
	meAfterInteractive := fetchMeWithSession(t, f.ti, sharedCookie)
	if !meAfterInteractive.Session.IdleExpiresAt.Equal(wantSlid1) {
		t.Fatalf("interactive GET /api/v1/notes idle_expires_at = %v, want %v", meAfterInteractive.Session.IdleExpiresAt, wantSlid1)
	}

	// Explicit interactive keepalive POST /api/v1/auth/shared-session/activity ("Stay signed in") slides idle_expires_at.
	f.ti.Clock.Advance(25 * time.Minute)
	actAt := f.ti.Clock.Now().UTC()
	actResp, actBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/activity", nil, sharedCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, actResp, actBody, http.StatusOK, "")
	var actStatus httpapi.CurrentSessionStatus
	if err := json.Unmarshal(actBody, &actStatus); err != nil {
		t.Fatalf("decode /shared-session/activity: %v (%s)", err, actBody)
	}
	wantSlid2 := actAt.Add(30 * time.Minute)
	if !actStatus.SharedDevice || !actStatus.IdleExpiresAt.Equal(wantSlid2) || !actStatus.AbsoluteExpiresAt.Equal(wantAbs) {
		t.Fatalf("/shared-session/activity = %+v, want shared=true idle=%v abs=%v", actStatus, wantSlid2, wantAbs)
	}

	// Idle expiration after 30 minutes of inactivity rejects with 401.
	f.ti.Clock.Advance(30 * time.Minute)
	expiredResp, expiredBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, sharedCookie, nil)
	assertAccountStatus(t, expiredResp, expiredBody, http.StatusUnauthorized, "unauthenticated")

	// 8-hour absolute cap: continuous interactive activity every 20 minutes slides
	// up to capStart+8h and expires hard at capStart+8h.
	capStart := f.ti.Clock.Now().UTC()
	capCookie, capSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	capAbs := capStart.Add(auth.SharedDeviceSessionMaxDuration)
	if !capSess.AbsoluteExpiresAt.Equal(capAbs) {
		t.Fatalf("cap session absolute_expires_at = %v, want %v", capSess.AbsoluteExpiresAt, capAbs)
	}

	for step := 1; step <= 23; step++ { // 23 * 20m = 7h40m
		f.ti.Clock.Advance(20 * time.Minute)
		now := f.ti.Clock.Now().UTC()
		r, b := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/activity", nil, capCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, r, b, http.StatusOK, "")
		var st httpapi.CurrentSessionStatus
		if err := json.Unmarshal(b, &st); err != nil {
			t.Fatalf("decode activity step %d: %v", step, err)
		}
		wantIdle := now.Add(30 * time.Minute)
		if wantIdle.After(capAbs) {
			wantIdle = capAbs
		}
		if !st.IdleExpiresAt.Equal(wantIdle) {
			t.Fatalf("step %d (t+%dm): idle_expires_at = %v, want %v (capped at %v)", step, step*20, st.IdleExpiresAt, wantIdle, capAbs)
		}
	}

	// At +7h59m, still valid; at +8h00m, hard-expired even though last activity was 19m ago.
	f.ti.Clock.Advance(19 * time.Minute)
	stillOKResp, stillOKBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, capCookie, nil)
	assertAccountStatus(t, stillOKResp, stillOKBody, http.StatusOK, "")

	f.ti.Clock.Advance(1 * time.Minute)
	capDoneResp, capDoneBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, capCookie, nil)
	assertAccountStatus(t, capDoneResp, capDoneBody, http.StatusUnauthorized, "unauthenticated")

	// Personal session created at test start is still valid after >9 hours!
	personalStillOK, personalStillBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, f.aliceCookie, nil)
	assertAccountStatus(t, personalStillOK, personalStillBody, http.StatusOK, "")
}

func TestSharedDeviceCloseGraceBeaconAndReloadCancellation(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)
	headers := sameOriginHeaders(f.ti)

	// 1. Last-tab close beacon revokes the Shared Device Session after 15 seconds.
	sharedCookie, sharedSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	closeResp, closeBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, sharedCookie, headers)
	assertAccountStatus(t, closeResp, closeBody, http.StatusNoContent, "")

	// At +14s (still inside grace window), another session still sees it listed as active.
	f.ti.Clock.Advance(14 * time.Second)
	listResp, listBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/sessions", nil, f.aliceCookie, nil)
	assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
	if !strings.Contains(string(listBody), sharedSess.ID) {
		t.Fatalf("at +14s expected shared session %s to still be active in /api/v1/me/sessions", sharedSess.ID)
	}

	// At +15s (grace elapsed), it drops out of active sessions/devices and rejects requests with 401.
	f.ti.Clock.Advance(1 * time.Second)
	listAfterResp, listAfterBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/sessions", nil, f.aliceCookie, nil)
	assertAccountStatus(t, listAfterResp, listAfterBody, http.StatusOK, "")
	if strings.Contains(string(listAfterBody), sharedSess.ID) {
		t.Fatalf("at +15s closed shared session %s still listed in /api/v1/me/sessions: %s", sharedSess.ID, listAfterBody)
	}
	devAfterResp, devAfterBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/devices", nil, f.aliceCookie, nil)
	assertAccountStatus(t, devAfterResp, devAfterBody, http.StatusOK, "")
	if strings.Contains(string(devAfterBody), sharedSess.ID) {
		t.Fatalf("at +15s closed shared session %s still listed in /api/v1/me/devices: %s", sharedSess.ID, devAfterBody)
	}

	deadResp, deadBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, sharedCookie, nil)
	assertAccountStatus(t, deadResp, deadBody, http.StatusUnauthorized, "unauthenticated")

	// Verify audit log recorded shared_device_closed revocation.
	actResp, actBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/security/activity", nil, f.aliceCookie, nil)
	assertAccountStatus(t, actResp, actBody, http.StatusOK, "")
	if !strings.Contains(string(actBody), "shared_device_closed") {
		t.Fatalf("expected shared_device_closed audit entry after close-grace revocation: %s", actBody)
	}

	// 2. Reload / sibling tab speaking within 15 seconds cancels close-grace revocation
	// WITHOUT extending idle_expires_at when the cancelling request is non-interactive (GET /api/v1/me).
	reloadCookie, reloadSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	origIdle := reloadSess.IdleExpiresAt

	r1, b1 := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, reloadCookie, headers)
	assertAccountStatus(t, r1, b1, http.StatusNoContent, "")

	f.ti.Clock.Advance(10 * time.Second)
	meReload := fetchMeWithSession(t, f.ti, reloadCookie)
	if !meReload.Session.IdleExpiresAt.Equal(origIdle) {
		t.Fatalf("reload GET /api/v1/me slid idle_expires_at to %v, want unchanged %v", meReload.Session.IdleExpiresAt, origIdle)
	}

	// Advance another 20s (30s past close beacon) -> session survives because reload cancelled grace!
	f.ti.Clock.Advance(20 * time.Second)
	meSurvived := fetchMeWithSession(t, f.ti, reloadCookie)
	if meSurvived.Session.ID != reloadSess.ID {
		t.Fatalf("session did not survive after reload cancellation: %+v", meSurvived.Session)
	}

	// 3. Sibling tab speaking via SSE (/api/v1/events) within 15s also cancels close-grace without sliding idle.
	sseCookie, sseSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	sseOrigIdle := sseSess.IdleExpiresAt
	r2, b2 := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, sseCookie, headers)
	assertAccountStatus(t, r2, b2, http.StatusNoContent, "")

	f.ti.Clock.Advance(8 * time.Second)
	sseCtx, sseCancel := context.WithCancel(t.Context())
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, f.ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	sseReq.AddCookie(sseCookie)
	sseResp, err := f.ti.Client.Do(sseReq)
	if err != nil {
		t.Fatalf("GET /api/v1/events: %v", err)
	}
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("SSE sibling reconnect status = %d, want 200", sseResp.StatusCode)
	}
	sseCancel()
	_ = sseResp.Body.Close()

	f.ti.Clock.Advance(20 * time.Second)
	sseCheck := fetchMeWithSession(t, f.ti, sseCookie)
	if !sseCheck.Session.IdleExpiresAt.Equal(sseOrigIdle) {
		t.Fatalf("SSE cancel slid idle_expires_at to %v, want %v", sseCheck.Session.IdleExpiresAt, sseOrigIdle)
	}

	// 4. PruneExpiredAuthState runs full teardown (push subscriptions + audit log) and deletes expired closing sessions.
	pruneCookie, pruneSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	// Attach a push subscription bound to pruneSess so we prove teardown deletes it.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO push_subscriptions (id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, timezone)
		 VALUES ('psb_shared_prune_1', ?, ?, ?, 'https://fcm.googleapis.com/fcm/send/shared-prune', 'cipher', 'Shared Chrome', ?, 'UTC')`,
		f.alice.ID, f.alice.WorkspaceID, pruneSess.ID, f.ti.Clock.Now().UTC().Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("seed push_subscription for pruneSess: %v", err)
	}
	r3, b3 := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, pruneCookie, headers)
	assertAccountStatus(t, r3, b3, http.StatusNoContent, "")
	f.ti.Clock.Advance(auth.SharedDeviceCloseGraceDuration)
	if _, err := f.ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState: %v", err)
	}
	var remaining int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM sessions WHERE id = ?`, pruneSess.ID).Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("pruned closing session count = (%d, %v), want 0", remaining, err)
	}
	var remainingPush int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM push_subscriptions WHERE session_id = ?`, pruneSess.ID).Scan(&remainingPush); err != nil || remainingPush != 0 {
		t.Fatalf("pruned closing session push_subscriptions count = (%d, %v), want 0", remainingPush, err)
	}

	// 4b. SweepExpiredSharedDeviceSessions tears down expired closing and idle sessions + push subscriptions.
	sweepCookie, sweepSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO push_subscriptions (id, user_id, workspace_id, session_id, endpoint, keys_cipher, device_label, created_at, timezone)
		 VALUES ('psb_shared_sweep_1', ?, ?, ?, 'https://fcm.googleapis.com/fcm/send/shared-sweep', 'cipher', 'Shared Sweep', ?, 'UTC')`,
		f.alice.ID, f.alice.WorkspaceID, sweepSess.ID, f.ti.Clock.Now().UTC().Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("seed push_subscription for sweepSess: %v", err)
	}
	rSweep, bSweep := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, sweepCookie, headers)
	assertAccountStatus(t, rSweep, bSweep, http.StatusNoContent, "")
	f.ti.Clock.Advance(auth.SharedDeviceCloseGraceDuration)
	assertSessionSweptRevoked(t, f.ti, sweepSess.ID, sweepCookie, "closing grace")
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM push_subscriptions WHERE session_id = ?`, sweepSess.ID).Scan(&remainingPush); err != nil || remainingPush != 0 {
		t.Fatalf("swept closing session push_subscriptions count = (%d, %v), want 0", remainingPush, err)
	}

	// 4c. Service worker push calls and same-tab pagehide keepalive requests MUST NOT cancel the close beacon.
	raceCookie, _ := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	sameTabHeaders := sameOriginHeaders(f.ti)
	sameTabHeaders[auth.HeaderTabID] = "tab-closing-1"
	rRace, bRace := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, raceCookie, sameTabHeaders)
	assertAccountStatus(t, rRace, bRace, http.StatusNoContent, "")

	f.ti.Clock.Advance(5 * time.Second)
	// Same closing tab's in-flight keepalive mutation does not cancel its own close beacon.
	rSameTab, bSameTab := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{}, raceCookie, sameTabHeaders)
	assertAccountStatus(t, rSameTab, bSameTab, http.StatusOK, "")
	// Service worker push status sweep does not cancel close beacon.
	rSW, bSW := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/push/notifications/status", map[string]any{"references": []string{"pnf_00000000-0000-7000-8000-000000000000"}}, raceCookie, headers)
	assertAccountStatus(t, rSW, bSW, http.StatusOK, "")

	f.ti.Clock.Advance(10 * time.Second) // +15s total
	rDead, bDead := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, raceCookie, nil)
	assertAccountStatus(t, rDead, bDead, http.StatusUnauthorized, "unauthenticated")

	// 4d. Out-of-order reload/close race: if a reloaded tab already opened a live SSE stream
	// before the old tab's delayed close beacon arrived, the live SSE stream prevents revocation at +15s.
	orderCookie, _ := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	liveCtx, liveCancel := context.WithCancel(t.Context())
	defer liveCancel()
	liveReq, err := http.NewRequestWithContext(liveCtx, http.MethodGet, f.ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	liveReq.AddCookie(orderCookie)
	liveResp, err := f.ti.Client.Do(liveReq)
	if err != nil {
		t.Fatalf("open live SSE before delayed beacon: %v", err)
	}
	defer liveResp.Body.Close()
	if liveResp.StatusCode != http.StatusOK {
		t.Fatalf("live SSE status = %d, want 200", liveResp.StatusCode)
	}
	// Old tab's delayed close beacon arrives after the new tab's SSE stream is already open.
	rDelayed, bDelayed := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, orderCookie, headers)
	assertAccountStatus(t, rDelayed, bDelayed, http.StatusNoContent, "")
	f.ti.Clock.Advance(auth.SharedDeviceCloseGraceDuration + time.Second)
	// Live reloaded tab survives!
	_ = fetchMeWithSession(t, f.ti, orderCookie)
	liveCancel()

	// 5. Personal sessions are never revoked by the close beacon.
	r4, b4 := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, f.aliceCookie, headers)
	assertAccountStatus(t, r4, b4, http.StatusNoContent, "")
	f.ti.Clock.Advance(60 * time.Second)
	personalAfter := fetchMeWithSession(t, f.ti, f.aliceCookie)
	if personalAfter.Session.SharedDevice {
		t.Fatalf("personal session mutated by close beacon: %+v", personalAfter.Session)
	}

	// 6. Cross-origin / missing-CSRF requests to /closing and /activity are rejected with 403 csrf_failed.
	csrfResp, csrfBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, reloadCookie, nil)
	assertAccountStatus(t, csrfResp, csrfBody, http.StatusForbidden, "csrf_failed")
	csrfActResp, csrfActBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/activity", nil, reloadCookie, nil)
	assertAccountStatus(t, csrfActResp, csrfActBody, http.StatusForbidden, "csrf_failed")

	// 7. OAuth Bearer tokens are rejected on browser-session-only /closing and /activity endpoints.
	oauthForm := oauthCode(t, f.ti, f.aliceCookie, "workspace:read workspace:write offline_access")
	st, toks := oauthPost(t, f.ti, "token", oauthForm)
	if st != http.StatusOK || toks.Access == "" {
		t.Fatalf("oauth token = (%d, %+v)", st, toks)
	}
	bearerCloseResp, bearerCloseBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, nil, bearer(toks.Access))
	assertAccountStatus(t, bearerCloseResp, bearerCloseBody, http.StatusUnauthorized, "unauthenticated")
	bearerActResp, bearerActBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/shared-session/activity", nil, nil, bearer(toks.Access))
	assertAccountStatus(t, bearerActResp, bearerActBody, http.StatusUnauthorized, "unauthenticated")
	// Bearer GET /api/v1/me omits session metadata cleanly.
	bearerMeResp, bearerMeBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(toks.Access))
	assertAccountStatus(t, bearerMeResp, bearerMeBody, http.StatusOK, "")
	var bearerMe meWithSessionPayload
	if err := json.Unmarshal(bearerMeBody, &bearerMe); err != nil || bearerMe.Session != nil {
		t.Fatalf("Bearer GET /api/v1/me session = %+v (err=%v), want nil", bearerMe.Session, err)
	}
}

func TestSharedDevicePreservedThroughPasswordTOTPMFAAndOIDC(t *testing.T) {
	t.Parallel()

	idp := newOIDCProvider(t)
	ti := testutil.NewTestInstance(t, testutil.WithOIDCHTTPClient(idp.server.Client()))
	const password = "correct horse battery staple"

	_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	// Enroll TOTP on admin.
	enrollResp, enrollBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/enroll", nil, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, enrollResp, enrollBody, http.StatusOK, "")
	var enrollOut struct {
		Secret string `json:"secret"`
	}
	if err := json.Unmarshal(enrollBody, &enrollOut); err != nil {
		t.Fatalf("decode enroll: %v", err)
	}
	code0, err := auth.ComputeTOTPCode(enrollOut.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	confirmResp, confirmBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/me/security/totp/confirm", map[string]string{"code": code0}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, confirmResp, confirmBody, http.StatusOK, "")

	// 1. Two-step TOTP MFA handoff preserves shared_device=true without re-sending it on /login/totp.
	step1Resp, step1Body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier":    "admin@example.test",
		"password":      password,
		"shared_device": true,
	}, nil, nil)
	assertAccountStatus(t, step1Resp, step1Body, http.StatusOK, "")
	var step1 struct {
		MFARequired bool   `json:"mfa_required"`
		MFAToken    string `json:"mfa_token"`
	}
	if err := json.Unmarshal(step1Body, &step1); err != nil || !step1.MFARequired || step1.MFAToken == "" {
		t.Fatalf("unexpected MFA step 1 response: %s", step1Body)
	}
	ti.Clock.Advance(30 * time.Second)
	code1, err := auth.ComputeTOTPCode(enrollOut.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	mfaAt := ti.Clock.Now().UTC()
	step2Resp, step2Body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login/totp", map[string]string{
		"mfa_token": step1.MFAToken,
		"code":      code1,
	}, nil, nil)
	assertAccountStatus(t, step2Resp, step2Body, http.StatusOK, "")
	mfaCookie := assertSessionOnlyCookie(t, step2Resp, apiclient.SessionCookieName(ti), true)
	mfaMe := fetchMeWithSession(t, ti, mfaCookie)
	if !mfaMe.Session.SharedDevice || !mfaMe.Session.IdleExpiresAt.Equal(mfaAt.Add(30*time.Minute)) || !mfaMe.Session.AbsoluteExpiresAt.Equal(mfaAt.Add(8*time.Hour)) {
		t.Fatalf("two-step TOTP shared_device session = %+v, want shared=true 30m/8h from %v", mfaMe.Session, mfaAt)
	}

	// 2. Inline TOTP MFA preserves shared_device=true.
	ti.Clock.Advance(30 * time.Second)
	code2, err := auth.ComputeTOTPCode(enrollOut.Secret, ti.Clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	inlineAt := ti.Clock.Now().UTC()
	inlineResp, inlineBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/login", map[string]any{
		"identifier":    "admin@example.test",
		"password":      password,
		"totp_code":     code2,
		"shared_device": true,
	}, nil, nil)
	assertAccountStatus(t, inlineResp, inlineBody, http.StatusOK, "")
	inlineCookie := assertSessionOnlyCookie(t, inlineResp, apiclient.SessionCookieName(ti), true)
	inlineMe := fetchMeWithSession(t, ti, inlineCookie)
	if !inlineMe.Session.SharedDevice || !inlineMe.Session.IdleExpiresAt.Equal(inlineAt.Add(30*time.Minute)) {
		t.Fatalf("inline TOTP shared_device session = %+v", inlineMe.Session)
	}

	// 3. OIDC start/callback preserves shared_device=1 and shared_device=true, keeps
	// shared_device=0/omitted personal, and rejects invalid shared_device query values.
	patchResp, patchBody := doJSONReq(t, ti, http.MethodPatch, oidcSettings, map[string]any{
		"login_mode":    "hybrid",
		"issuer":        idp.server.URL,
		"client_id":     "outpost",
		"client_secret": oidcClientSecret,
		"display_name":  "Test IdP",
	}, adminCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, patchResp, patchBody, http.StatusOK, "")
	markOIDCTested(t, ti)

	claims := map[string]any{"sub": "shared-oidc-sub", "email": "admin@example.test", "email_verified": true}
	linkFlow := idp.start(t, ti, oidcLink+"/link", adminCookie)
	linkResp, linkBody := idp.finish(t, ti, linkFlow, adminCookie, claims)
	assertAccountStatus(t, linkResp, linkBody, http.StatusFound, "")

	for _, param := range []string{"1", "true"} {
		flow := idp.start(t, ti, oidcStart+"?shared_device="+param, nil)
		oidcAt := ti.Clock.Now().UTC()
		cbResp, cbBody := idp.finish(t, ti, flow, nil, claims)
		assertAccountStatus(t, cbResp, cbBody, http.StatusFound, "")
		oidcCookie := assertSessionOnlyCookie(t, cbResp, apiclient.SessionCookieName(ti), true)
		oidcMe := fetchMeWithSession(t, ti, oidcCookie)
		if !oidcMe.Session.SharedDevice || !oidcMe.Session.IdleExpiresAt.Equal(oidcAt.Add(30*time.Minute)) || !oidcMe.Session.AbsoluteExpiresAt.Equal(oidcAt.Add(8*time.Hour)) {
			t.Fatalf("OIDC shared_device=%s session = %+v, want shared=true 30m/8h from %v", param, oidcMe.Session, oidcAt)
		}
	}

	personalFlow := idp.start(t, ti, oidcStart+"?shared_device=0", nil)
	personalCBResp, personalCBBody := idp.finish(t, ti, personalFlow, nil, claims)
	assertAccountStatus(t, personalCBResp, personalCBBody, http.StatusFound, "")
	personalOIDCCookie := assertPersistentCookie(t, personalCBResp, apiclient.SessionCookieName(ti), true, 89*24*time.Hour, 91*24*time.Hour)
	personalOIDCMe := fetchMeWithSession(t, ti, personalOIDCCookie)
	if personalOIDCMe.Session.SharedDevice {
		t.Fatalf("OIDC shared_device=0 produced shared session: %+v", personalOIDCMe.Session)
	}

	badResp, badBody := doJSONReq(t, ti, http.MethodGet, oidcStart+"?shared_device=maybe", nil, nil, nil)
	assertAccountStatus(t, badResp, badBody, http.StatusBadRequest, "oidc_invalid_request")
}

func TestAdminSharedDeviceIdleTimeoutValidationAndEnforcement(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Non-admin is refused with 403 admin_required.
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"shared_device_idle_minutes": 15,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")

	// Expired step-up is refused with 403 step_up_required.
	f.ti.Clock.Advance(auth.StepUpWindow + time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"shared_device_idle_minutes": 15,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// Out-of-range values (<5 or >120) are rejected with 422.
	for _, invalid := range []int{-1, 0, 4, 121, 500} {
		r, b := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
			"shared_device_idle_minutes": invalid,
		}, f.adminCookie, headers)
		if r.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("PATCH shared_device_idle_minutes=%d status = %d, want 422 (body=%s)", invalid, r.StatusCode, b)
		}
	}

	// Boundary values 120 and 5 succeed.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"shared_device_idle_minutes": 120,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	t0 := f.ti.Clock.Now().UTC()
	sharedCookie, sharedSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	if !sharedSess.IdleExpiresAt.Equal(t0.Add(120 * time.Minute)) {
		t.Fatalf("120m policy idle_expires_at = %v, want %v", sharedSess.IdleExpiresAt, t0.Add(120*time.Minute))
	}

	// Lowering timeout from 120m to 20m immediately clamps idle_expires_at in /me, /me/sessions, and /me/devices.
	f.ti.Clock.Advance(6 * time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"shared_device_idle_minutes": 20,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	wantClamped := t0.Add(20 * time.Minute)
	clampedMe := fetchMeWithSession(t, f.ti, sharedCookie)
	if !clampedMe.Session.IdleExpiresAt.Equal(wantClamped) {
		t.Fatalf("clamped /me idle_expires_at = %v, want %v", clampedMe.Session.IdleExpiresAt, wantClamped)
	}
	listSessResp, listSessBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/sessions", nil, sharedCookie, nil)
	assertAccountStatus(t, listSessResp, listSessBody, http.StatusOK, "")
	var clampedSessions struct {
		Items []httpapi.SessionResponse `json:"items"`
	}
	if err := json.Unmarshal(listSessBody, &clampedSessions); err != nil {
		t.Fatalf("decode clamped sessions: %v", err)
	}
	for _, s := range clampedSessions.Items {
		if s.ID == sharedSess.ID && !s.IdleExpiresAt.Equal(wantClamped) {
			t.Fatalf("clamped /me/sessions idle_expires_at = %v, want %v", s.IdleExpiresAt, wantClamped)
		}
	}
	listDevResp, listDevBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/devices", nil, sharedCookie, nil)
	assertAccountStatus(t, listDevResp, listDevBody, http.StatusOK, "")
	var clampedDevices struct {
		Items []httpapi.DeviceResponse `json:"items"`
	}
	if err := json.Unmarshal(listDevBody, &clampedDevices); err != nil {
		t.Fatalf("decode clamped devices: %v", err)
	}
	for _, d := range clampedDevices.Items {
		if d.ID == sharedSess.ID && (d.IdleExpiresAt == nil || !d.IdleExpiresAt.Equal(wantClamped)) {
			t.Fatalf("clamped /me/devices idle_expires_at = %v, want %v", d.IdleExpiresAt, wantClamped)
		}
	}

	// Lowering timeout further to 5m immediately expires the 6-minute-idle session
	// (including rejecting mobile pairing code redemption from that session).
	pairHeaders := sameOriginHeaders(f.ti)
	pairHeaders[auth.HeaderActivity] = auth.ActivityBackground
	pairResp, pairBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/me/security/mobile-pairing", nil, sharedCookie, pairHeaders)
	assertAccountStatus(t, pairResp, pairBody, http.StatusCreated, "")
	var pairOut struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(pairBody, &pairOut); err != nil || pairOut.Code == "" {
		t.Fatalf("decode mobile pairing code: %v (%s)", err, pairBody)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"shared_device_idle_minutes": 5,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	exchResp, exchBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/mobile-pairing/exchange", map[string]any{
		"code":                     pairOut.Code,
		"mobile_protocol_revision": 1,
	}, nil, nil)
	assertAccountStatus(t, exchResp, exchBody, http.StatusUnauthorized, "invalid_pairing_code")

	tightenedResp, tightenedBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, sharedCookie, nil)
	assertAccountStatus(t, tightenedResp, tightenedBody, http.StatusUnauthorized, "unauthenticated")

	// New Shared Device Session under 5m policy gets idle_timeout_seconds=300 and expires at +5m.
	t1 := f.ti.Clock.Now().UTC()
	shortCookie, shortSess := loginCookieWithSharedDevice(t, f.ti, "alice@example.test", isolationPassword, true)
	if !shortSess.IdleExpiresAt.Equal(t1.Add(5 * time.Minute)) {
		t.Fatalf("5m policy idle_expires_at = %v, want %v", shortSess.IdleExpiresAt, t1.Add(5*time.Minute))
	}
	shortMe := fetchMeWithSession(t, f.ti, shortCookie)
	if shortMe.Session.IdleTimeoutSeconds != 300 {
		t.Fatalf("5m policy idle_timeout_seconds = %d, want 300", shortMe.Session.IdleTimeoutSeconds)
	}

	// Env-locked setting returns 409 managed_by_config and enforces env value.
	lockedTI := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AUTH_SHARED_DEVICE_IDLE_MINUTES": "15",
	}))
	_, lockedAdmin := setupAdminHTTP(t, lockedTI, "admin@example.test", "admin", isolationPassword)
	stepUpAccount(t, lockedTI, lockedAdmin, isolationPassword)
	lockedPatchResp, lockedPatchBody := doJSONReq(t, lockedTI, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"shared_device_idle_minutes": 20,
	}, lockedAdmin, sameOriginHeaders(lockedTI))
	assertAccountStatus(t, lockedPatchResp, lockedPatchBody, http.StatusConflict, "managed_by_config")

	lockedSharedCookie, _ := loginCookieWithSharedDevice(t, lockedTI, "admin@example.test", isolationPassword, true)
	lockedMe := fetchMeWithSession(t, lockedTI, lockedSharedCookie)
	if lockedMe.Session.IdleTimeoutSeconds != 900 {
		t.Fatalf("env-locked 15m idle_timeout_seconds = %d, want 900", lockedMe.Session.IdleTimeoutSeconds)
	}
}

type sharedDeviceSSEReader struct {
	t        *testing.T
	cancel   context.CancelFunc
	lines    chan string
	observed []string
	errMu    sync.Mutex
	scanErr  error
}

func openSharedDeviceSSEStream(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) *sharedDeviceSSEReader {
	t.Helper()
	streamCtx, cancel := context.WithCancel(t.Context())
	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	req.AddCookie(cookie)
	resp, err := ti.Client.Do(req)
	if err != nil {
		cancel()
		t.Fatalf("GET /api/v1/events: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		cancel()
		t.Fatalf("GET /api/v1/events status = %d, want 200", resp.StatusCode)
	}

	r := &sharedDeviceSSEReader{
		t:      t,
		cancel: cancel,
		lines:  make(chan string, 64),
	}
	t.Cleanup(func() {
		cancel()
		_ = resp.Body.Close()
	})

	go func() {
		defer close(r.lines)
		defer resp.Body.Close()
		sc := bufio.NewScanner(resp.Body)
		for sc.Scan() {
			select {
			case r.lines <- sc.Text():
			case <-streamCtx.Done():
				return
			}
		}
		if err := sc.Err(); err != nil && streamCtx.Err() == nil {
			r.errMu.Lock()
			r.scanErr = err
			r.errMu.Unlock()
		}
	}()
	return r
}

func (r *sharedDeviceSSEReader) scanError() error {
	r.errMu.Lock()
	defer r.errMu.Unlock()
	return r.scanErr
}

func (r *sharedDeviceSSEReader) waitForLine(wantSubstr string, forbidden ...string) string {
	r.t.Helper()
	for {
		select {
		case line, ok := <-r.lines:
			if !ok {
				r.t.Fatalf("SSE stream closed before seeing %q (scanErr=%v); observed lines: %q", wantSubstr, r.scanError(), r.observed)
			}
			r.observed = append(r.observed, line)
			for _, bad := range forbidden {
				if strings.Contains(line, bad) {
					r.t.Fatalf("SSE stream unexpectedly emitted %q while waiting for %q; observed lines: %q", line, wantSubstr, r.observed)
				}
			}
			if strings.Contains(line, wantSubstr) {
				return line
			}
		case <-r.t.Context().Done():
			r.t.Fatalf("context cancelled waiting for SSE line containing %q (err=%v); observed lines: %q", wantSubstr, r.t.Context().Err(), r.observed)
		}
	}
}

func (r *sharedDeviceSSEReader) waitClosed(forbidden ...string) {
	r.t.Helper()
	for {
		select {
		case line, ok := <-r.lines:
			if !ok {
				if err := r.scanError(); err != nil {
					r.t.Fatalf("SSE scanner error before EOF: %v; observed lines: %q", err, r.observed)
				}
				return
			}
			r.observed = append(r.observed, line)
			for _, bad := range forbidden {
				if strings.Contains(line, bad) {
					r.t.Fatalf("SSE stream unexpectedly emitted %q before closing; observed lines: %q", line, r.observed)
				}
			}
		case <-r.t.Context().Done():
			r.t.Fatalf("context cancelled waiting for SSE stream to close (err=%v); observed lines: %q", r.t.Context().Err(), r.observed)
		}
	}
}

func TestSharedDeviceSSERearmsOnInteractiveSlideAndExpiresWhenIdle(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AUTH_SHARED_DEVICE_IDLE_MINUTES": "10",
	}))
	_, _ = setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	sharedCookie, _ := loginCookieWithSharedDevice(t, ti, "admin@example.test", isolationPassword, true)

	stream := openSharedDeviceSSEStream(t, ti, sharedCookie)

	// Wait for initial connected comment frame so timers are armed.
	stream.waitForLine(": connected")

	// Advance +6m and drain the ping emitted during that jump BEFORE sliding, so
	// subsequent assertions cannot be satisfied by a stale buffered ping.
	ti.Clock.Advance(6 * time.Minute)
	stream.waitForLine(": ping")

	// Send interactive activity at +6m so idle_expires_at slides from +10m to +16m.
	actResp, actBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/shared-session/activity", nil, sharedCookie, sameOriginHeaders(ti))
	assertAccountStatus(t, actResp, actBody, http.StatusOK, "")

	// Advance past original +10m deadline to +11m: SSE MUST NOT emit auth.expired;
	// instead it re-arms to +16m and delivers a fresh keepalive ping.
	ti.Clock.Advance(5 * time.Minute) // now +11m
	stream.waitForLine(": ping", "auth.expired", "auth.revoked")

	// Advance to +16m without further interactive activity -> SSE emits auth.expired and closes cleanly.
	ti.Clock.Advance(5 * time.Minute) // now +16m
	stream.waitForLine("event: auth.expired", "auth.revoked")
	stream.waitClosed("auth.revoked")
}

func TestSharedDeviceSSELiveStreamSurvivesPassedCloseDeadlineAndStillExpiresOnIdleAndCap(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AUTH_SHARED_DEVICE_IDLE_MINUTES": "10",
	}))
	_, _ = setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	headers := sameOriginHeaders(ti)

	sharedCookie, sharedSess := loginCookieWithSharedDevice(t, ti, "admin@example.test", isolationPassword, true)

	// Sibling tab calls GET /me and opens SSE BEFORE the closing tab's delayed
	// beacon commits closing_deadline_at.
	_ = fetchMeWithSession(t, ti, sharedCookie)

	stream := openSharedDeviceSSEStream(t, ti, sharedCookie)
	stream.waitForLine(": connected")

	// Delayed close beacon from closing sibling commits AFTER SSE is open.
	closeResp, closeBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, sharedCookie, headers)
	assertAccountStatus(t, closeResp, closeBody, http.StatusNoContent, "")

	// Advance +25s (past BOTH the 15s closing_deadline_at AND the 25s SSE ping check).
	// The live SSE stream must NOT emit auth.expired; it must clear the stale
	// closing_deadline_at and emit a keepalive ping.
	ti.Clock.Advance(25 * time.Second)
	stream.waitForLine(": ping", "auth.expired", "auth.revoked")

	// Stale closing_deadline_at was cleared and session remains active.
	var closingDeadline string
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COALESCE(closing_deadline_at, '') FROM sessions WHERE id = ?`, sharedSess.ID,
	).Scan(&closingDeadline); err != nil {
		t.Fatalf("query closing_deadline_at: %v", err)
	}
	if closingDeadline != "" {
		t.Fatalf("closing_deadline_at = %q after live SSE ping, want cleared", closingDeadline)
	}
	_ = fetchMeWithSession(t, ti, sharedCookie)

	// Idle expiry at +10m MUST still terminate the live SSE stream!
	ti.Clock.Advance(10 * time.Minute)
	stream.waitForLine("event: auth.expired", "auth.revoked")
	stream.waitClosed("auth.revoked")

	// 8-hour absolute cap MUST still terminate a live SSE stream even with active pings/activity.
	capCookie, _ := loginCookieWithSharedDevice(t, ti, "admin@example.test", isolationPassword, true)
	capStream := openSharedDeviceSSEStream(t, ti, capCookie)
	capStream.waitForLine(": connected")

	// Slide interactively every 8 minutes up to 7h52m, then advance to 8h00m.
	for step := 0; step < 59; step++ {
		ti.Clock.Advance(8 * time.Minute)
		r, b := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/shared-session/activity", nil, capCookie, headers)
		assertAccountStatus(t, r, b, http.StatusOK, "")
	}
	ti.Clock.Advance(8 * time.Minute) // now +8h00m
	capStream.waitForLine("event: auth.expired", "auth.revoked")
	capStream.waitClosed("auth.revoked")
}

func TestSharedDeviceSSESweeperEmitsAuthExpiredBeforeTimer(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AUTH_SHARED_DEVICE_IDLE_MINUTES": "30",
	}))
	_, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", isolationPassword)
	headers := sameOriginHeaders(ti)

	// 1. Force SweepExpiredSharedDeviceSessions to reap an expired shared-device
	// session while its live SSE stream's expiryTimer (+30m) and pingTicker (+25s)
	// remain unarmed on the frozen clock: client MUST receive event: auth.expired
	// (never auth.revoked or premature EOF).
	sharedCookie, sharedSess := loginCookieWithSharedDevice(t, ti, "admin@example.test", isolationPassword, true)
	stream := openSharedDeviceSSEStream(t, ti, sharedCookie)
	stream.waitForLine(": connected")

	expiredAt := db.FormatTime(ti.Clock.Now().UTC().Add(-time.Second))
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE sessions SET idle_expires_at = ? WHERE id = ?`, expiredAt, sharedSess.ID,
	); err != nil {
		t.Fatalf("backdate idle_expires_at: %v", err)
	}

	swept, err := ti.Instance.Auth().SweepExpiredSharedDeviceSessions(t.Context())
	if err != nil || swept != 1 {
		t.Fatalf("SweepExpiredSharedDeviceSessions = (%d, %v), want (1, nil)", swept, err)
	}

	stream.waitForLine("event: auth.expired", "auth.revoked")
	stream.waitForLine(`"reason":"shared_device_expired"`, "auth.revoked")
	stream.waitClosed("auth.revoked")

	// 2. Explicit revocation of a live shared-device session still emits auth.revoked.
	revokedCookie, revokedSess := loginCookieWithSharedDevice(t, ti, "admin@example.test", isolationPassword, true)
	revStream := openSharedDeviceSSEStream(t, ti, revokedCookie)
	revStream.waitForLine(": connected")

	delResp, delBody := doJSONReq(t, ti, http.MethodDelete, "/api/v1/me/sessions/"+revokedSess.ID, nil, adminCookie, headers)
	assertAccountStatus(t, delResp, delBody, http.StatusNoContent, "")

	revStream.waitForLine("event: auth.revoked", "auth.expired")
	revStream.waitForLine(`"reason":"session_revoked"`, "auth.expired")
	revStream.waitClosed("auth.expired")
}

func TestSharedDevicePendingOIDCAndProviderOAuthSurvivesCloseBeacon(t *testing.T) {
	t.Parallel()

	idp := newOIDCProvider(t)
	ti := testutil.NewTestInstance(t,
		testutil.WithOIDCHTTPClient(idp.server.Client()),
		testutil.WithEnv(map[string]string{
			"OUTPOST_AUTH_SHARED_DEVICE_IDLE_MINUTES": "10",
		}),
	)
	const password = "correct horse battery staple"
	adminUser, adminCookie := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)
	headers := sameOriginHeaders(ti)

	// Configure OIDC and link admin account.
	patchResp, patchBody := doJSONReq(t, ti, http.MethodPatch, oidcSettings, map[string]any{
		"login_mode":    "hybrid",
		"issuer":        idp.server.URL,
		"client_id":     "outpost",
		"client_secret": oidcClientSecret,
		"display_name":  "Test IdP",
	}, adminCookie, headers)
	assertAccountStatus(t, patchResp, patchBody, http.StatusOK, "")
	markOIDCTested(t, ti)

	claims := map[string]any{"sub": "shared-redirect-sub", "email": "admin@example.test", "email_verified": true}
	linkFlow := idp.start(t, ti, oidcLink+"/link", adminCookie)
	linkResp, linkBody := idp.finish(t, ti, linkFlow, adminCookie, claims)
	assertAccountStatus(t, linkResp, linkBody, http.StatusFound, "")

	// 1. OIDC step-up redirect: browser navigates away -> pagehide sends closing beacon ->
	// user spends 30s at IdP (>15s grace) -> sweep & prune defer revocation -> callback succeeds!
	oidcSharedCookie, _ := loginCookieWithSharedDevice(t, ti, "admin@example.test", password, true)
	stepUpFlow := idp.start(t, ti, "/api/v1/auth/oidc/step-up", oidcSharedCookie)

	closeResp, closeBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, oidcSharedCookie, headers)
	assertAccountStatus(t, closeResp, closeBody, http.StatusNoContent, "")

	ti.Clock.Advance(30 * time.Second)
	swept, err := ti.Instance.Auth().SweepExpiredSharedDeviceSessions(t.Context())
	if err != nil || swept != 0 {
		t.Fatalf("SweepExpiredSharedDeviceSessions during active OIDC step-up = (%d, %v), want (0, nil)", swept, err)
	}
	if _, err := ti.Instance.Auth().PruneExpiredAuthState(t.Context()); err != nil {
		t.Fatalf("PruneExpiredAuthState during active OIDC step-up: %v", err)
	}

	stepUpClaims := map[string]any{
		"sub":            "shared-redirect-sub",
		"email":          "admin@example.test",
		"email_verified": true,
		"auth_time":      ti.Clock.Now().UTC().Unix(),
	}
	cbResp, cbBody := idp.finish(t, ti, stepUpFlow, oidcSharedCookie, stepUpClaims)
	assertAccountStatus(t, cbResp, cbBody, http.StatusFound, "")
	_ = fetchMeWithSession(t, ti, oidcSharedCookie)
	logoutResp, logoutBody := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, oidcSharedCookie, headers)
	assertAccountStatus(t, logoutResp, logoutBody, http.StatusNoContent, "")

	// 2. Abandoned OIDC flow: once the 5m OIDC flow expires, normal close revocation resumes!
	abandonedCookie, abandonedSess := loginCookieWithSharedDevice(t, ti, "admin@example.test", password, true)
	_ = idp.start(t, ti, "/api/v1/auth/oidc/step-up", abandonedCookie)
	rAb, bAb := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, abandonedCookie, headers)
	assertAccountStatus(t, rAb, bAb, http.StatusNoContent, "")

	ti.Clock.Advance(6 * time.Minute) // past 5m OIDC flow lifetime, still inside 10m idle timeout
	assertSessionSweptRevoked(t, ti, abandonedSess.ID, abandonedCookie, "after abandoned OIDC flow expired")

	// 3. Pending Sync/Mail provider OAuth grant protects session >15s past pagehide,
	// while idle timeout STILL revokes the session even if the 15m grant hasn't expired.
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO sync_oauth_applications (id, provider, name, authorization_url, token_url, client_id)
		 VALUES ('soa_test_1', 'google', 'Google Test', 'https://accounts.google.com/o/oauth2/v2/auth', 'https://oauth2.googleapis.com/token', 'cid')`,
	); err != nil {
		t.Fatalf("seed sync_oauth_applications: %v", err)
	}

	oauthSharedCookie, oauthSharedSess := loginCookieWithSharedDevice(t, ti, "admin@example.test", password, true)
	grantExpires := ti.Clock.Now().UTC().Add(15 * time.Minute).Format(time.RFC3339Nano)
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO sync_oauth_grants (id, workspace_id, application_id, state_hash, verifier_cipher, token_cipher, expires_at, purpose)
		 VALUES ('sog_test_1', ?, 'soa_test_1', 'pending_state_hash_1', 'ver', '', ?, 'mail')`,
		adminUser.WorkspaceID, grantExpires,
	); err != nil {
		t.Fatalf("seed sync_oauth_grants: %v", err)
	}

	rOAuthClose, bOAuthClose := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, oauthSharedCookie, headers)
	assertAccountStatus(t, rOAuthClose, bOAuthClose, http.StatusNoContent, "")

	ti.Clock.Advance(45 * time.Second)
	swept, err = ti.Instance.Auth().SweepExpiredSharedDeviceSessions(t.Context())
	if err != nil || swept != 0 {
		t.Fatalf("SweepExpiredSharedDeviceSessions during pending Mail OAuth grant = (%d, %v), want (0, nil)", swept, err)
	}
	// Session survives callback return and cancels closing_deadline_at.
	_ = fetchMeWithSession(t, ti, oauthSharedCookie)

	// Once grant is completed (token_cipher non-empty, state_hash='used:...'), closing beacon revokes at +15s.
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE sync_oauth_grants SET token_cipher = 'sealed', state_hash = 'used:sog_test_1' WHERE id = 'sog_test_1'`,
	); err != nil {
		t.Fatalf("mark grant used: %v", err)
	}
	rDoneClose, bDoneClose := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, oauthSharedCookie, headers)
	assertAccountStatus(t, rDoneClose, bDoneClose, http.StatusNoContent, "")
	ti.Clock.Advance(auth.SharedDeviceCloseGraceDuration)
	assertSessionSweptRevoked(t, ti, oauthSharedSess.ID, oauthSharedCookie, "after completed OAuth grant")

	// Idle timeout (10m) MUST still revoke even when a 15m provider OAuth grant is still pending.
	idleCookie, idleSess := loginCookieWithSharedDevice(t, ti, "admin@example.test", password, true)
	grantExpires2 := ti.Clock.Now().UTC().Add(15 * time.Minute).Format(time.RFC3339Nano)
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO sync_oauth_grants (id, workspace_id, application_id, state_hash, verifier_cipher, token_cipher, expires_at, purpose)
		 VALUES ('sog_test_2', ?, 'soa_test_1', 'pending_state_hash_2', 'ver', '', ?, 'sync')`,
		adminUser.WorkspaceID, grantExpires2,
	); err != nil {
		t.Fatalf("seed sync_oauth_grants 2: %v", err)
	}
	rIdleClose, bIdleClose := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/shared-session/closing", nil, idleCookie, headers)
	assertAccountStatus(t, rIdleClose, bIdleClose, http.StatusNoContent, "")
	ti.Clock.Advance(10 * time.Minute)
	assertSessionSweptRevoked(t, ti, idleSess.ID, idleCookie, "on idle expiry with pending grant")
}

// assertSessionSweptRevoked triggers SweepExpiredSharedDeviceSessions and verifies
// the target session is revoked in the DB and rejected by /api/v1/me. It does not
// assert swept == 1 because the periodic maintenance.sweep_shared_device_sessions
// job shares ti.Clock and may already have swept the session when the clock crossed
// a 1-minute tick boundary.
func assertSessionSweptRevoked(t *testing.T, ti *testutil.TestInstance, sessionID string, cookie *http.Cookie, label string) {
	t.Helper()
	if _, err := ti.Instance.Auth().SweepExpiredSharedDeviceSessions(t.Context()); err != nil {
		t.Fatalf("SweepExpiredSharedDeviceSessions (%s): %v", label, err)
	}
	var revokedAt sql.NullString
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `SELECT revoked_at FROM sessions WHERE id = ?`, sessionID).Scan(&revokedAt); err != nil {
		t.Fatalf("query session revoked_at (%s): %v", label, err)
	}
	if !revokedAt.Valid || revokedAt.String == "" {
		t.Fatalf("session %s revoked_at = %q (valid=%v) after sweep (%s), want non-empty", sessionID, revokedAt.String, revokedAt.Valid, label)
	}
	deadResp, deadBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	assertAccountStatus(t, deadResp, deadBody, http.StatusUnauthorized, "unauthenticated")
}
