package app_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

func TestClientProtocolDistinctMobileAndDrivePolicies(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(
		t,
		testutil.WithMobileProtocolPolicy(func() version.ClientProtocolPolicy {
			return version.ClientProtocolPolicy{Current: 4, Min: 2, Warn: 3}
		}),
		testutil.WithDriveProtocolPolicy(func() version.ClientProtocolPolicy {
			return version.ClientProtocolPolicy{Current: 6, Min: 4, Warn: 5}
		}),
	)

	// 1. GET /api/v1/meta reports each client track's distinct revisions without swapping.
	metaResp, rawMeta := doJSONReq(t, ti, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, metaResp, rawMeta, http.StatusOK, "")

	var meta struct {
		MobileProtocolRevision     int `json:"mobile_protocol_revision"`
		MinMobileProtocolRevision  int `json:"min_mobile_protocol_revision"`
		WarnMobileProtocolRevision int `json:"warn_mobile_protocol_revision"`
		DriveProtocolRevision      int `json:"drive_protocol_revision"`
		MinDriveProtocolRevision   int `json:"min_drive_protocol_revision"`
		WarnDriveProtocolRevision  int `json:"warn_drive_protocol_revision"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatalf("decode /api/v1/meta: %v (%s)", err, rawMeta)
	}
	if meta.MobileProtocolRevision != 4 || meta.MinMobileProtocolRevision != 2 || meta.WarnMobileProtocolRevision != 3 {
		t.Fatalf("/api/v1/meta mobile revisions = {%d %d %d}, want {4 2 3}",
			meta.MobileProtocolRevision, meta.MinMobileProtocolRevision, meta.WarnMobileProtocolRevision)
	}
	if meta.DriveProtocolRevision != 6 || meta.MinDriveProtocolRevision != 4 || meta.WarnDriveProtocolRevision != 5 {
		t.Fatalf("/api/v1/meta drive revisions = {%d %d %d}, want {6 4 5}",
			meta.DriveProtocolRevision, meta.MinDriveProtocolRevision, meta.WarnDriveProtocolRevision)
	}

	// 2. Stale mobile header (rev 1 < mobile min 2) returns 426 with mobile's min only.
	mobResp, mobBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "1",
	})
	assertAccountStatus(t, mobResp, mobBody, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	if cc := mobResp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("mobile 426 Cache-Control = %q, want no-store", cc)
	}
	var mobMap map[string]any
	if err := json.Unmarshal(mobBody, &mobMap); err != nil {
		t.Fatalf("decode mobile 426 body: %v (%s)", err, mobBody)
	}
	if mobMap["min_mobile_protocol_revision"] != float64(2) {
		t.Fatalf("mobile 426 min_mobile_protocol_revision = %v, want 2 (body=%s)", mobMap["min_mobile_protocol_revision"], mobBody)
	}
	if _, hasDriveMin := mobMap["min_drive_protocol_revision"]; hasDriveMin {
		t.Fatalf("mobile 426 unexpectedly included min_drive_protocol_revision: %s", mobBody)
	}

	// 3. Stale Drive header (rev 3 < Drive min 4, though >= mobile min 2) returns 426 with Drive's min only.
	driveResp, driveBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		httpapi.HeaderDriveProtocolRevision: "3",
	})
	assertAccountStatus(t, driveResp, driveBody, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	if cc := driveResp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("drive 426 Cache-Control = %q, want no-store", cc)
	}
	var driveMap map[string]any
	if err := json.Unmarshal(driveBody, &driveMap); err != nil {
		t.Fatalf("decode drive 426 body: %v (%s)", err, driveBody)
	}
	if driveMap["min_drive_protocol_revision"] != float64(4) {
		t.Fatalf("drive 426 min_drive_protocol_revision = %v, want 4 (body=%s)", driveMap["min_drive_protocol_revision"], driveBody)
	}
	if _, hasMobileMin := driveMap["min_mobile_protocol_revision"]; hasMobileMin {
		t.Fatalf("drive 426 unexpectedly included min_mobile_protocol_revision: %s", driveBody)
	}

	// 4. Mobile rev 3 satisfies mobile min 2 (even though it is below Drive min 4)
	// and reaches authentication instead of returning 426.
	mobOKResp, mobOKBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "3",
	})
	assertAccountStatus(t, mobOKResp, mobOKBody, http.StatusUnauthorized, "unauthenticated")
}

func oauthRawRequest(t *testing.T, ti *testutil.TestInstance, method, path string, form url.Values, cookies []*http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if form != nil {
		bodyReader = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(t.Context(), method, ti.URL+path, bodyReader)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, path, err)
	}
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := *ti.Client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("do request %s %s: %v", method, path, err)
	}
	raw, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read response %s %s: %v", method, path, err)
	}
	return resp, raw
}

func assertOAuthJSONError(t *testing.T, label string, resp *http.Response, raw []byte, wantStatus int, wantErr string, wantMinField string, wantMinVal int) {
	t.Helper()
	if resp.StatusCode != wantStatus {
		t.Fatalf("%s: status = %d, want %d; Location=%q body=%s", label, resp.StatusCode, wantStatus, resp.Header.Get("Location"), raw)
	}
	if loc := resp.Header.Get("Location"); loc != "" {
		t.Fatalf("%s: expected direct JSON response without Location redirect, got Location=%q", label, loc)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("%s: Cache-Control = %q, want no-store", label, cc)
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("%s: decode JSON error: %v (%s)", label, err, raw)
	}
	if payload["error"] != wantErr {
		t.Fatalf("%s: error = %v, want %q (body=%s)", label, payload["error"], wantErr, raw)
	}
	if wantMinField != "" {
		if payload[wantMinField] != float64(wantMinVal) {
			t.Fatalf("%s: %s = %v, want %d (body=%s)", label, wantMinField, payload[wantMinField], wantMinVal, raw)
		}
		otherField := "min_drive_protocol_revision"
		if wantMinField == "min_drive_protocol_revision" {
			otherField = "min_mobile_protocol_revision"
		}
		if _, leaked := payload[otherField]; leaked {
			t.Fatalf("%s: unexpectedly included %s in %s", label, otherField, raw)
		}
	}
}

func TestClientProtocolOAuthSymmetricOptionalAndCrossClientChecks(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(
		t,
		testutil.WithMobileProtocolPolicy(func() version.ClientProtocolPolicy {
			return version.ClientProtocolPolicy{Current: 4, Min: 2, Warn: 3}
		}),
		testutil.WithDriveProtocolPolicy(func() version.ClientProtocolPolicy {
			return version.ClientProtocolPolicy{Current: 6, Min: 4, Warn: 5}
		}),
	)
	const password = "correct horse battery staple"
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", password)

	// Enable MCP and seed a registered MCP OAuth client so both desktop and MCP
	// non-mobile clients are exercised symmetrically.
	stepUpAccount(t, ti, session, password)
	resp, body := doJSONReq(t, ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.ReadOnlyMCPPermissions(),
	}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, session, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	const (
		mcpClientID = "mcp-sym-proto"
		mcpRedirect = "http://127.0.0.1:49171/callback"
	)
	seedRegisteredMCPOAuthClient(t, ti, mcpClientID, "Symmetric Protocol Assistant", []string{"http://127.0.0.1/callback"}, []string{"authorization_code", "refresh_token"})
	mcpResource := auth.CanonicalMCPResourceURL(ti.URL)

	mcpAuthQuery := func() url.Values {
		q := oauthAuthorization(auth.ScopeMCP)
		q.Set("client_id", mcpClientID)
		q.Set("redirect_uri", mcpRedirect)
		q.Set("resource", mcpResource)
		return q
	}

	// 1. Non-mobile OAuth clients (desktop and MCP) sending stale or malformed
	// mobile signals are rejected symmetrically on BOTH /authorize (direct JSON,
	// even with verified registered redirect URIs) and /token; valid mobile
	// signals and omitted signals succeed cleanly.
	nonMobileClients := []struct {
		name      string
		clientID  string
		authQuery func() url.Values
		issueCode func(t *testing.T) url.Values
	}{
		{
			name:      "desktop",
			clientID:  "outpost-desktop",
			authQuery: func() url.Values { return oauthAuthorization("workspace:read offline_access") },
			issueCode: func(t *testing.T) url.Values { return oauthCode(t, ti, session, "workspace:read offline_access") },
		},
		{
			name:      "mcp",
			clientID:  mcpClientID,
			authQuery: mcpAuthQuery,
			issueCode: func(t *testing.T) url.Values {
				code, _ := authorizeMCPOAuthCode(t, ti, session, ti.URL, mcpClientID, mcpRedirect, auth.ScopeMCP, mcpResource, "mcp-state")
				return url.Values{
					"grant_type":    {"authorization_code"},
					"client_id":     {mcpClientID},
					"redirect_uri":  {mcpRedirect},
					"code":          {code},
					"code_verifier": {oauthVerifier},
					"resource":      {mcpResource},
				}
			},
		},
	}

	for _, client := range nonMobileClients {
		// Stale mobile signal via param and header on /authorize -> direct JSON 426.
		qStaleParam := client.authQuery()
		qStaleParam.Set(httpapi.ParamMobileProtocolRevision, "1")
		r, b := oauthRawRequest(t, ti, http.MethodGet, auth.OAuthAuthorizePath+"?"+qStaleParam.Encode(), nil, []*http.Cookie{session}, nil)
		assertOAuthJSONError(t, client.name+" authorize stale mobile param", r, b, http.StatusUpgradeRequired, httpapi.CodeAppTooOld, "min_mobile_protocol_revision", 2)

		qStaleHdr := client.authQuery()
		r, b = oauthRawRequest(t, ti, http.MethodGet, auth.OAuthAuthorizePath+"?"+qStaleHdr.Encode(), nil, []*http.Cookie{session}, map[string]string{
			httpapi.HeaderMobileProtocolRevision: "1",
		})
		assertOAuthJSONError(t, client.name+" authorize stale mobile header", r, b, http.StatusUpgradeRequired, httpapi.CodeAppTooOld, "min_mobile_protocol_revision", 2)

		// Malformed mobile signal via param and header on /authorize -> direct JSON 400.
		qBadParam := client.authQuery()
		qBadParam.Set(httpapi.ParamMobileProtocolRevision, "bad")
		r, b = oauthRawRequest(t, ti, http.MethodGet, auth.OAuthAuthorizePath+"?"+qBadParam.Encode(), nil, []*http.Cookie{session}, nil)
		assertOAuthJSONError(t, client.name+" authorize malformed mobile param", r, b, http.StatusBadRequest, "invalid_request", "", 0)

		r, b = oauthRawRequest(t, ti, http.MethodGet, auth.OAuthAuthorizePath+"?"+client.authQuery().Encode(), nil, []*http.Cookie{session}, map[string]string{
			httpapi.HeaderMobileProtocolRevision: "01",
		})
		assertOAuthJSONError(t, client.name+" authorize malformed mobile header", r, b, http.StatusBadRequest, "invalid_request", "", 0)

		// Valid mobile signal on /authorize proceeds to /oauth/consent.
		qValid := client.authQuery()
		qValid.Set(httpapi.ParamMobileProtocolRevision, "2")
		r, b = oauthRawRequest(t, ti, http.MethodGet, auth.OAuthAuthorizePath+"?"+qValid.Encode(), nil, []*http.Cookie{session}, nil)
		if r.StatusCode != http.StatusFound || !strings.HasPrefix(r.Header.Get("Location"), "/oauth/consent?") {
			t.Fatalf("%s authorize valid mobile param = (%d, Location=%q, body=%s), want 302 /oauth/consent", client.name, r.StatusCode, r.Header.Get("Location"), b)
		}

		// Stale & malformed mobile signals on /token -> direct JSON 426 / 400 without consuming code.
		tokenForm := client.issueCode(t)
		staleForm := url.Values{}
		for k, v := range tokenForm {
			staleForm[k] = append([]string(nil), v...)
		}
		staleForm.Set(httpapi.ParamMobileProtocolRevision, "1")
		r, b = oauthRawRequest(t, ti, http.MethodPost, auth.OAuthTokenPath, staleForm, nil, nil)
		assertOAuthJSONError(t, client.name+" token stale mobile param", r, b, http.StatusUpgradeRequired, httpapi.CodeAppTooOld, "min_mobile_protocol_revision", 2)

		r, b = oauthRawRequest(t, ti, http.MethodPost, auth.OAuthTokenPath, tokenForm, nil, map[string]string{
			httpapi.HeaderMobileProtocolRevision: "1",
		})
		assertOAuthJSONError(t, client.name+" token stale mobile header", r, b, http.StatusUpgradeRequired, httpapi.CodeAppTooOld, "min_mobile_protocol_revision", 2)

		badForm := url.Values{}
		for k, v := range tokenForm {
			badForm[k] = append([]string(nil), v...)
		}
		badForm.Set(httpapi.ParamMobileProtocolRevision, "bad")
		r, b = oauthRawRequest(t, ti, http.MethodPost, auth.OAuthTokenPath, badForm, nil, nil)
		assertOAuthJSONError(t, client.name+" token malformed mobile param", r, b, http.StatusBadRequest, "invalid_request", "", 0)

		// Valid mobile header on /token succeeds using the unconsumed code.
		r, b = oauthRawRequest(t, ti, http.MethodPost, auth.OAuthTokenPath, tokenForm, nil, map[string]string{
			httpapi.HeaderMobileProtocolRevision: "2",
		})
		if r.StatusCode != http.StatusOK {
			t.Fatalf("%s token valid mobile header = %d, want 200; body=%s", client.name, r.StatusCode, b)
		}

		// Omitted mobile signals continue to work end-to-end.
		omittedForm := client.issueCode(t)
		r, b = oauthRawRequest(t, ti, http.MethodPost, auth.OAuthTokenPath, omittedForm, nil, nil)
		if r.StatusCode != http.StatusOK {
			t.Fatalf("%s token omitted mobile signal = %d, want 200; body=%s", client.name, r.StatusCode, b)
		}
	}

	// 2. Cross-client mismatches in BOTH directions return identical direct JSON
	// status codes and min_*_protocol_revision fields on /authorize (never 302
	// even with verified registered redirect URIs) and /token.
	crossCases := []struct {
		name           string
		authQuery      url.Values
		authHeaders    map[string]string
		tokenForm      url.Values
		tokenHeaders   map[string]string
		wantMinField   string
		wantMinRev     int
	}{
		{
			name: "drive client with stale mobile param",
			authQuery: func() url.Values {
				q := driveOAuthAuthorization(driveIPv4Redirect, "drive:read")
				q.Del(httpapi.ParamDriveProtocolRevision)
				q.Set(httpapi.ParamMobileProtocolRevision, "1")
				return q
			}(),
			tokenForm: url.Values{
				"grant_type":                        {"authorization_code"},
				"client_id":                         {auth.ClientIDDrive},
				"redirect_uri":                      {driveIPv4Redirect},
				"code":                              {"unused-code"},
				"code_verifier":                     {oauthVerifier},
				httpapi.ParamMobileProtocolRevision: {"1"},
			},
			wantMinField: "min_mobile_protocol_revision",
			wantMinRev:   2,
		},
		{
			name: "drive client with stale mobile header",
			authQuery: func() url.Values {
				q := driveOAuthAuthorization(driveIPv4Redirect, "drive:read")
				q.Del(httpapi.ParamDriveProtocolRevision)
				return q
			}(),
			authHeaders: map[string]string{httpapi.HeaderMobileProtocolRevision: "1"},
			tokenForm: url.Values{
				"grant_type":    {"authorization_code"},
				"client_id":     {auth.ClientIDDrive},
				"redirect_uri":  {driveIPv4Redirect},
				"code":          {"unused-code"},
				"code_verifier": {oauthVerifier},
			},
			tokenHeaders: map[string]string{httpapi.HeaderMobileProtocolRevision: "1"},
			wantMinField: "min_mobile_protocol_revision",
			wantMinRev:   2,
		},
		{
			name: "mobile client with stale drive param",
			authQuery: func() url.Values {
				q := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read")
				q.Del(httpapi.ParamMobileProtocolRevision)
				q.Set(httpapi.ParamDriveProtocolRevision, "3")
				return q
			}(),
			tokenForm: url.Values{
				"grant_type":                       {"authorization_code"},
				"client_id":                        {auth.ClientIDMobile},
				"redirect_uri":                     {mobileStoreRedirect},
				"code":                             {"unused-code"},
				"code_verifier":                    {oauthVerifier},
				httpapi.ParamDriveProtocolRevision: {"3"},
			},
			wantMinField: "min_drive_protocol_revision",
			wantMinRev:   4,
		},
		{
			name: "mobile client with stale drive header",
			authQuery: func() url.Values {
				q := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read")
				q.Del(httpapi.ParamMobileProtocolRevision)
				return q
			}(),
			authHeaders: map[string]string{httpapi.HeaderDriveProtocolRevision: "3"},
			tokenForm: url.Values{
				"grant_type":    {"authorization_code"},
				"client_id":     {auth.ClientIDMobile},
				"redirect_uri":  {mobileStoreRedirect},
				"code":          {"unused-code"},
				"code_verifier": {oauthVerifier},
			},
			tokenHeaders: map[string]string{httpapi.HeaderDriveProtocolRevision: "3"},
			wantMinField: "min_drive_protocol_revision",
			wantMinRev:   4,
		},
	}

	for _, tc := range crossCases {
		rAuth, bAuth := oauthRawRequest(t, ti, http.MethodGet, auth.OAuthAuthorizePath+"?"+tc.authQuery.Encode(), nil, []*http.Cookie{session}, tc.authHeaders)
		assertOAuthJSONError(t, tc.name+" /authorize", rAuth, bAuth, http.StatusUpgradeRequired, httpapi.CodeAppTooOld, tc.wantMinField, tc.wantMinRev)

		rTok, bTok := oauthRawRequest(t, ti, http.MethodPost, auth.OAuthTokenPath, tc.tokenForm, nil, tc.tokenHeaders)
		assertOAuthJSONError(t, tc.name+" /token", rTok, bTok, http.StatusUpgradeRequired, httpapi.CodeAppTooOld, tc.wantMinField, tc.wantMinRev)
	}

	// 3. Multi-client signal conflict on /authorize with verified registered
	// redirect URIs MUST return direct JSON 400 invalid_request (never 302).
	for _, conflictCase := range []struct {
		name    string
		query   url.Values
		headers map[string]string
	}{
		{
			name: "mobile registered redirect with mobile param + drive header",
			query: func() url.Values {
				q := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read")
				q.Set(httpapi.ParamMobileProtocolRevision, "2")
				return q
			}(),
			headers: map[string]string{httpapi.HeaderDriveProtocolRevision: "4"},
		},
		{
			name: "drive registered redirect with drive param + mobile param",
			query: func() url.Values {
				q := driveOAuthAuthorization(driveIPv4Redirect, "drive:read")
				q.Set(httpapi.ParamDriveProtocolRevision, "4")
				q.Set(httpapi.ParamMobileProtocolRevision, "2")
				return q
			}(),
		},
	} {
		r, b := oauthRawRequest(t, ti, http.MethodGet, auth.OAuthAuthorizePath+"?"+conflictCase.query.Encode(), nil, []*http.Cookie{session}, conflictCase.headers)
		assertOAuthJSONError(t, conflictCase.name, r, b, http.StatusBadRequest, "invalid_request", "", 0)
		if !strings.Contains(string(b), "conflicting protocol headers:") {
			t.Fatalf("%s: expected conflicting protocol headers: prefix, got %s", conflictCase.name, b)
		}
	}
}

func TestClientProtocolOAuthTokenPreLookupRateLimitOrdering(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(
		t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32,::1/128",
		}),
		testutil.WithMobileProtocolPolicy(func() version.ClientProtocolPolicy {
			return version.ClientProtocolPolicy{Current: 3, Min: 2, Warn: 3}
		}),
	)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")

	// Prepare a valid desktop authorization code before the stale-mobile burst.
	validDesktopForm := oauthCode(t, ti, session, "workspace:read offline_access")

	const callerIP = "198.51.100.42"
	// Send >30 stale-mobile token requests carrying an Authorization header or
	// unknown client_id from the same IP. Every single one must return 426
	// app_too_old without recording an MCP auth failure.
	for i := range 35 {
		form := url.Values{
			"grant_type": {"authorization_code"},
			"client_id":  {"unknown-client-id"},
		}
		headers := map[string]string{
			"X-Forwarded-For": callerIP,
		}
		if i%2 == 0 {
			form.Set("client_id", "outpost-desktop")
			headers["Authorization"] = "Basic dGVzdDp0ZXN0"
			headers[httpapi.HeaderMobileProtocolRevision] = "1"
		} else {
			form.Set(httpapi.ParamMobileProtocolRevision, "1")
		}
		r, b := oauthRawRequest(t, ti, http.MethodPost, auth.OAuthTokenPath, form, nil, headers)
		assertOAuthJSONError(t, "stale-mobile pre-lookup attempt", r, b, http.StatusUpgradeRequired, httpapi.CodeAppTooOld, "min_mobile_protocol_revision", 2)
	}

	// A valid token request from that exact same IP must still succeed (200 OK, not 429).
	r, b := oauthRawRequest(t, ti, http.MethodPost, auth.OAuthTokenPath, validDesktopForm, nil, map[string]string{
		"X-Forwarded-For": callerIP,
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("valid token exchange from same IP after 35 stale-mobile 426s = %d, want 200 (not 429); body=%s", r.StatusCode, b)
	}
	var tok auth.OAuthTokens
	if err := json.Unmarshal(b, &tok); err != nil || tok.AccessToken == "" || tok.RefreshToken == "" {
		t.Fatalf("valid token exchange body = %s (err=%v)", b, err)
	}
}
