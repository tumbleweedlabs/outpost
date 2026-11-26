package app_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const oauthVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
const oauthRedirect = "http://127.0.0.1:49152/oauth/callback"

type oauthTestTokens struct {
	Access  string `json:"access_token"`
	Refresh string `json:"refresh_token"`
	Type    string `json:"token_type"`
	Expires int    `json:"expires_in"`
	Error   string `json:"error"`
}

func TestOAuthCodeRequiresS256AndExchangesOnce(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	query := oauthAuthorization("workspace:read offline_access")
	query.Set("code_challenge_method", "plain")
	resp, _ := oauthNavigate(t, ti, "/api/v1/oauth/authorize?"+query.Encode(), session)
	if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_request" {
		t.Fatalf("plain challenge status %d Location %q", resp.StatusCode, resp.Header.Get("Location"))
	}
	query.Set("code_challenge_method", "S256")
	query.Del("code_challenge")
	resp, _ = oauthNavigate(t, ti, "/api/v1/oauth/authorize?"+query.Encode(), session)
	if resp.StatusCode != http.StatusFound || redirectValues(t, resp).Get("error") != "invalid_request" {
		t.Fatalf("missing challenge status %d Location %q", resp.StatusCode, resp.Header.Get("Location"))
	}

	form := oauthCode(t, ti, session, "workspace:read offline_access")
	form.Set("code_verifier", strings.Repeat("x", 43))
	status, tokens := oauthPost(t, ti, "token", form)
	if status != http.StatusBadRequest || tokens.Error != "invalid_grant" {
		t.Fatalf("incorrect verifier status %d error %q", status, tokens.Error)
	}
	form.Set("code_verifier", oauthVerifier)
	status, tokens = oauthPost(t, ti, "token", form)
	if status != http.StatusOK || tokens.Type != "Bearer" || tokens.Expires != 900 || tokens.Access == "" || tokens.Refresh == "" {
		t.Fatalf("exchange status %d error %q, expires %d, type %q", status, tokens.Error, tokens.Expires, tokens.Type)
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	status, tokens = oauthPost(t, ti, "token", form)
	if status != http.StatusBadRequest || tokens.Error != "invalid_grant" {
		t.Fatalf("reused code status %d error %q", status, tokens.Error)
	}
}

func oauthAuthorization(scopes string) url.Values {
	digest := sha256.Sum256([]byte(oauthVerifier))
	return url.Values{
		"client_id": {"outpost-desktop"}, "response_type": {"code"}, "redirect_uri": {oauthRedirect},
		"scope": {scopes}, "state": {"client-state"}, "code_challenge_method": {"S256"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(digest[:])},
	}
}

func oauthNavigate(t *testing.T, ti *testutil.TestInstance, path string, cookies ...*http.Cookie) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, ti.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, cookie := range cookies {
		req.AddCookie(cookie)
	}
	client := *ti.Client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

func redirectValues(t *testing.T, resp *http.Response) url.Values {
	t.Helper()
	dest, err := resp.Location()
	if err != nil {
		t.Fatal(err)
	}
	return dest.Query()
}

func oauthCode(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, scopes string) url.Values {
	t.Helper()
	resp, body := oauthNavigate(t, ti, "/api/v1/oauth/authorize?"+oauthAuthorization(scopes).Encode(), session)
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("authorize status %d: %s", resp.StatusCode, body)
	}
	query := redirectValues(t, resp)
	if query.Get("state") != "client-state" || query.Get("code") == "" {
		t.Fatalf("missing authorization result, OAuth error %q", query.Get("error"))
	}
	return url.Values{
		"grant_type": {"authorization_code"}, "client_id": {"outpost-desktop"}, "redirect_uri": {oauthRedirect},
		"code": {query.Get("code")}, "code_verifier": {oauthVerifier},
	}
}

func oauthPost(t *testing.T, ti *testutil.TestInstance, endpoint string, form url.Values) (int, oauthTestTokens) {
	t.Helper()
	resp, err := ti.Client.PostForm(ti.URL+"/api/v1/oauth/"+endpoint, form)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var result oauthTestTokens
	if endpoint == "token" || resp.StatusCode != http.StatusOK {
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			t.Fatalf("OAuth response status %d: %v", resp.StatusCode, err)
		}
	}
	return resp.StatusCode, result
}

func bearer(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

func TestOAuthRefreshRetriesAndReplayRevocation(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	status, first := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	if status != http.StatusOK {
		t.Fatalf("code exchange status %d", status)
	}
	form := refreshForm(first.Refresh)
	var results [2]oauthTestTokens
	var group sync.WaitGroup
	for i := range results {
		group.Go(func() {
			status, result := oauthPost(t, ti, "token", form)
			if status != http.StatusOK {
				t.Errorf("concurrent refresh status %d error %q", status, result.Error)
			}
			results[i] = result
		})
	}
	group.Wait()
	if results[0].Access == "" || results[0].Refresh == first.Refresh || results[0] != results[1] {
		t.Fatal("concurrent retry did not return the same rotated pair")
	}
	ti.Clock.Advance(20 * time.Second)
	status, rejected := oauthPost(t, ti, "token", form)
	if status != http.StatusBadRequest || rejected.Error != "invalid_grant" {
		t.Fatalf("expired retry status %d error %q", status, rejected.Error)
	}
	for _, token := range []string{first.Access, results[0].Access} {
		resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(token))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	}
	status, rejected = oauthPost(t, ti, "token", refreshForm(results[0].Refresh))
	if status != http.StatusBadRequest || rejected.Error != "invalid_grant" {
		t.Fatalf("revoked refresh status %d error %q", status, rejected.Error)
	}
}

func TestOAuthBearerExpirationScopesAndLogout(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	_, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/admin/users", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	resp = openOAuthEvents(t, ti, tokens.Access)
	ti.Clock.Advance(15 * time.Minute)
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || !strings.Contains(string(body), "event: auth.expired\ndata: {\"reason\":\"token_expired\"}\n\n") {
		t.Fatalf("expired stream body %q, error %v", body, err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	_, rotated := oauthPost(t, ti, "token", refreshForm(tokens.Refresh))
	stream := openOAuthEvents(t, ti, rotated.Access)
	resp, body = doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/logout", nil, nil, bearer(rotated.Access))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	body, err = io.ReadAll(stream.Body)
	_ = stream.Body.Close()
	if err != nil || strings.Contains(string(body), "auth.expired") {
		t.Fatalf("revoked stream body %q, error %v", body, err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(rotated.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
}

func TestOAuthSuspensionRevokesTheFamily(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, admin := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/admin/users", map[string]string{
		"email": "alice@example.test", "username": "alice", "password": "another correct password",
	}, admin, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	var user struct{ ID string }
	if err := json.Unmarshal(body, &user); err != nil || user.ID == "" {
		t.Fatalf("created user response %s: %v", body, err)
	}
	session := loginAccount(t, ti, "alice", "another correct password")
	_, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	stream := openOAuthEvents(t, ti, tokens.Access)
	defer stream.Body.Close()

	for _, status := range []string{"suspended", "active"} {
		resp, body := doJSONReq(t, ti, http.MethodPatch, "/api/v1/admin/users/"+user.ID,
			map[string]string{"status": status}, admin, sameOriginHeaders(ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
	if _, err := io.ReadAll(stream.Body); err != nil {
		t.Fatalf("suspended stream: %v", err)
	}
	resp, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	status, rejected := oauthPost(t, ti, "token", refreshForm(tokens.Refresh))
	if status != http.StatusBadRequest || rejected.Error != "invalid_grant" {
		t.Fatalf("suspended refresh status %d error %q", status, rejected.Error)
	}
}

func refreshForm(token string) url.Values {
	return url.Values{"grant_type": {"refresh_token"}, "client_id": {"outpost-desktop"}, "refresh_token": {token}}
}

func openOAuthEvents(t *testing.T, ti *testutil.TestInstance, token string) *http.Response {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "text/event-stream" {
		_ = resp.Body.Close()
		t.Fatalf("events status %d, type %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	return resp
}

func TestOAuthRefreshIdleAndAbsoluteLifetimes(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	_, idle := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	_, active := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	_, online := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read"))
	if online.Access == "" || online.Refresh != "" {
		t.Fatal("refresh token issued without offline_access")
	}

	for i := range 3 {
		ti.Clock.Advance(29 * 24 * time.Hour)
		status, tokens := oauthPost(t, ti, "token", refreshForm(active.Refresh))
		if status != http.StatusOK {
			t.Fatalf("refresh before idle and absolute expiry status %d error %q", status, tokens.Error)
		}
		active = tokens
		if i == 1 {
			status, tokens := oauthPost(t, ti, "token", refreshForm(idle.Refresh))
			if status != http.StatusBadRequest || tokens.Error != "invalid_grant" {
				t.Fatalf("idle-expired refresh status %d error %q", status, tokens.Error)
			}
		}
	}
	ti.Clock.Advance(3 * 24 * time.Hour)
	status, tokens := oauthPost(t, ti, "token", refreshForm(active.Refresh))
	if status != http.StatusBadRequest || tokens.Error != "invalid_grant" {
		t.Fatalf("absolutely expired refresh status %d error %q", status, tokens.Error)
	}
}

func TestOAuthRejectsUnregisteredRedirectAndRevokesTokens(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	_, session := setupAdminHTTP(t, ti, "admin@example.test", "admin", "correct horse battery staple")
	q := oauthAuthorization("workspace:read workspace:write offline_access")
	for _, redirect := range []string{"http://localhost:49152/oauth/callback", "http://127.0.0.1:49152/other",
		"http://127.0.0.1:49152/oauth/callback?extra=true", "https://client.example.test/oauth/callback"} {
		q.Set("redirect_uri", redirect)
		resp, _ := oauthNavigate(t, ti, "/api/v1/oauth/authorize?"+q.Encode(), session)
		if resp.StatusCode != http.StatusBadRequest || resp.Header.Get("Location") != "" {
			t.Fatalf("unregistered redirect %s produced status %d", redirect, resp.StatusCode)
		}
	}
	_, tokens := oauthPost(t, ti, "token", oauthCode(t, ti, session, "workspace:read offline_access"))
	revoke := url.Values{"client_id": {"outpost-desktop"}, "token": {tokens.Refresh}}
	for range 2 {
		if status, result := oauthPost(t, ti, "revoke", revoke); status != http.StatusOK {
			t.Fatalf("revoke status %d error %q", status, result.Error)
		}
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
}
