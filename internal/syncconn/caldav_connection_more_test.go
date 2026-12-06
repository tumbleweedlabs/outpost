package syncconn_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func (f davConnectFixture) reports() int {
	n := 0
	for _, req := range f.provider.seen() {
		if req.Method == "REPORT" {
			n++
		}
	}
	return n
}

// TestCalDAVListingFallbackHTTP covers providers without RFC 6578: the
// collection tag gates a PROPFIND listing and multiget fetches what changed.
func TestCalDAVListingFallbackHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	f.provider.setNoSync()
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))
	f.provider.put("home", "dentist.ics", providerEvent("dentist@provider", "Dentist visit", "20270320"))
	awaitSyncJob(t, f.syncFixture, f.connect(t, f.account(davProviderPassword), f.discover(t, f.account(davProviderPassword))), "succeeded")
	if len(subscriptionEvents(t, f.syncFixture)) != 2 {
		t.Fatal("initial listing did not mirror the events")
	}

	reports := f.reports()
	f.syncNow(t, "succeeded")
	if f.reports() != reports {
		t.Fatal("an unchanged collection tag still fetched objects")
	}
	garden := subscriptionEvents(t, f.syncFixture)["Garden day"]
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden party", "20270314"))
	f.provider.remove("home", "dentist.ics")
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.syncFixture)
	if events["Garden party"].ID != garden.ID || len(events) != 1 || f.reports() != reports+1 {
		t.Fatalf("listing fallback did not apply exactly the changes: %+v (%d reports)", events, f.reports()-reports)
	}
	f.assertReadOnlyProvider(t)
}

func (f davConnectFixture) connectAs(t *testing.T, cookie *http.Cookie) string {
	t.Helper()
	request := f.account(davProviderPassword)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/caldav/discover", request, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 200, "")
	request["calendars"] = apiclient.Decode[struct{ Calendars []httpapi.DiscoveredCalendar }](t, body).Calendars
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/caldav", request, cookie, apiclient.SameOriginHeaders(f.TI))
	jobOf(t, resp, body)
	for _, connection := range listConnections(t, f.syncFixture, cookie) {
		if connection.Kind == "caldav" {
			return connection.ID
		}
	}
	t.Fatal("connection not listed")
	return ""
}

// connectionJob reads a connection's latest job straight from the database,
// so it works while the owner is suspended.
func (f davConnectFixture) connectionJob(t *testing.T, connectionID string) string {
	t.Helper()
	var job sql.NullString
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT job_id FROM sync_connections WHERE id = ?`, connectionID).Scan(&job); err != nil {
		t.Fatal(err)
	}
	return job.String
}

// pollAfter waits until the poller is idle, then moves the clock by at least
// d and to its next run, so exactly the intended poll observes the new time.
func (f davConnectFixture) pollAfter(t *testing.T, d time.Duration) {
	t.Helper()
	apiclient.Eventually(t, syncWaitLimit, "poller to become idle", func() bool {
		var runAt string
		err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT run_at FROM jobs WHERE kind = 'maintenance.poll_dav_connections' AND status = 'queued'`).Scan(&runAt)
		if err != nil {
			return false
		}
		next, err := time.Parse(time.RFC3339Nano, runAt)
		if err != nil {
			t.Fatal(err)
		}
		target := f.TI.Clock.Now().Add(d)
		if next.After(target) {
			target = next
		}
		f.TI.Clock.Advance(target.Sub(f.TI.Clock.Now()))
		return true
	})
}

func (f davConnectFixture) waitJobChange(t *testing.T, connectionID, previous string) string {
	t.Helper()
	var finished string
	apiclient.Eventually(t, syncWaitLimit, "connection "+connectionID+" to be polled", func() bool {
		// Return once the new sync finished, so the next poll may pick it up.
		if job := f.connectionJob(t, connectionID); job != previous {
			var status string
			if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT status FROM jobs WHERE id = ?`, job).Scan(&status); err != nil {
				t.Fatal(err)
			}
			if status == "succeeded" || status == "failed" {
				finished = job
				return true
			}
		}
		return false
	})
	return finished
}

// TestCalDAVAdaptivePollingHTTP checks the active and idle intervals and
// that suspension and deletion stop a User's background sync.
func TestCalDAVAdaptivePollingHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))

	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/admin/settings/sync", nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	settings := apiclient.Decode[struct {
		httpapi.SyncProviderSettings
		ETag string
	}](t, body)
	if settings.ActivePollMinutes != 3 || settings.IdlePollMinutes != 20 {
		t.Fatalf("unexpected default polling: %+v", settings)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = settings.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, "/api/v1/admin/settings/sync", map[string]any{
		"feed_poll_minutes": 60, "private_origins": []string{}, "active_poll_minutes": 30, "idle_poll_minutes": 10,
	}, f.AdminCookie, headers)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_poll_interval")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, "/api/v1/admin/settings/sync", map[string]any{
		"feed_poll_minutes": 60, "private_origins": []string{}, "active_poll_minutes": 2, "idle_poll_minutes": 30,
	}, f.AdminCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")

	alice := f.connectAs(t, f.AliceCookie)
	bob := f.connectAs(t, f.BobCookie)
	awaitSyncJob(t, f.syncFixture, f.connectionJob(t, alice), "succeeded")
	awaitSyncJobAs(t, f.syncFixture, f.BobCookie, f.connectionJob(t, bob), "succeeded")

	// Bob has Outpost open, so his connection polls at the active interval
	// while Alice's waits for the idle one.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	apiclient.OpenWorkspaceStream(t, ctx, f.TI, f.BobCookie, nil, 0)
	aliceJob, bobJob := f.connectionJob(t, alice), f.connectionJob(t, bob)
	f.pollAfter(t, 3*time.Minute)
	bobJob = f.waitJobChange(t, bob, bobJob)
	if f.connectionJob(t, alice) != aliceJob {
		t.Fatal("an idle User's connection polled at the active interval")
	}
	f.pollAfter(t, 30*time.Minute)
	aliceJob = f.waitJobChange(t, alice, aliceJob)
	bobJob = f.waitJobChange(t, bob, bobJob)

	// A suspended User's connection stops polling while other Users continue.
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, adminUserPath+"/"+f.Alice.ID, map[string]string{"status": "suspended"}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 200, "")
	f.pollAfter(t, 31*time.Minute)
	bobJob = f.waitJobChange(t, bob, bobJob)
	f.pollAfter(t, 31*time.Minute)
	f.waitJobChange(t, bob, bobJob)
	if f.connectionJob(t, alice) != aliceJob {
		t.Fatal("a suspended User's connection kept polling")
	}

	// Deleting the User purges the connection and its credentials.
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, adminUserPath+"/"+f.Alice.ID, nil, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 204, "")
	var remaining int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM dav_connections WHERE connection_id = ?`, alice).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 || f.connectionJob(t, bob) == "" {
		t.Fatal("deleting a User kept their connection or removed another User's")
	}
}

type oauthFixture struct {
	mu        sync.Mutex
	challenge string
	codes     int
	refreshes int
	access    string
	refuse    bool
	// scope, when set, is the granted scope the token endpoint reports, as
	// Google does when the User grants less than was asked.
	scope string
}

func (o *oauthFixture) handler(provider *davProvider) http.HandlerFunc {
	return o.tokenHandler("/oauth/token", provider.setBearer)
}

// tokenHandler serves a token endpoint at path and hands each issued access
// token to the provider that accepts it.
func (o *oauthFixture) tokenHandler(path string, setBearer func(string)) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		o.mu.Lock()
		defer o.mu.Unlock()
		if err := req.ParseForm(); err != nil || req.URL.Path != path {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		user, secret, ok := req.BasicAuth()
		if !ok {
			user, secret = req.PostForm.Get("client_id"), req.PostForm.Get("client_secret")
		}
		invalid := func() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprint(w, `{"error":"invalid_grant"}`)
		}
		if user != "outpost-client" || secret != "client secret" {
			invalid()
			return
		}
		switch req.PostForm.Get("grant_type") {
		case "authorization_code":
			sum := sha256.Sum256([]byte(req.PostForm.Get("code_verifier")))
			if req.PostForm.Get("code") != "fixture-code" || base64.RawURLEncoding.EncodeToString(sum[:]) != o.challenge {
				invalid()
				return
			}
			o.codes++
		case "refresh_token":
			if o.refuse || req.PostForm.Get("refresh_token") != "refresh-token" {
				invalid()
				return
			}
			o.refreshes++
		default:
			invalid()
			return
		}
		o.access = fmt.Sprintf("access-%d-%d", o.codes, o.refreshes)
		setBearer(o.access)
		w.Header().Set("Content-Type", "application/json")
		token := map[string]any{"access_token": o.access, "token_type": "Bearer", "refresh_token": "refresh-token", "expires_in": 3600}
		if o.scope != "" {
			token["scope"] = o.scope
		}
		_ = json.NewEncoder(w).Encode(token)
	}
}

func (o *oauthFixture) set(fn func(*oauthFixture)) {
	o.mu.Lock()
	defer o.mu.Unlock()
	fn(o)
}

func noRedirect(t *testing.T, f davConnectFixture, path string, cookie *http.Cookie) *url.URL {
	t.Helper()
	client := *f.TI.Client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, err := http.NewRequest(http.MethodGet, f.TI.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(cookie)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	location, err := resp.Location()
	if resp.StatusCode != http.StatusFound || err != nil {
		t.Fatalf("callback returned %d %v", resp.StatusCode, err)
	}
	return location
}

func (f davConnectFixture) authorize(t *testing.T, o *oauthFixture, appID, connectionID string) url.Values {
	t.Helper()
	request := map[string]string{"application_id": appID}
	if connectionID != "" {
		request["connection_id"] = connectionID
	}
	resp, body := f.post(t, "/api/v1/sync/oauth/authorizations", request)
	apiclient.AssertStatus(t, resp, body, 201, "")
	authorization, err := url.Parse(apiclient.Decode[struct {
		AuthorizationURL string `json:"authorization_url"`
	}](t, body).AuthorizationURL)
	if err != nil {
		t.Fatal(err)
	}
	query := authorization.Query()
	if authorization.Host != "login.example.test" || query.Get("client_id") != "outpost-client" || query.Get("code_challenge_method") != "S256" ||
		query.Get("state") == "" || !strings.HasSuffix(query.Get("redirect_uri"), "/api/v1/sync/oauth/callback") {
		t.Fatalf("unexpected authorization URL: %s", authorization)
	}
	o.set(func(o *oauthFixture) { o.challenge = query.Get("code_challenge") })
	callback := "/api/v1/sync/oauth/callback?" + url.Values{"state": {query.Get("state")}, "code": {"fixture-code"}}.Encode()
	if got := noRedirect(t, f, callback, f.BobCookie).Query(); got.Get("oauth_error") == "" {
		t.Fatalf("another User completed the sign-in: %v", got)
	}
	location := noRedirect(t, f, callback, f.AliceCookie)
	if location.Path != "/settings/sync-dav" {
		t.Fatalf("callback redirected to %s", location)
	}
	if again := noRedirect(t, f, callback, f.AliceCookie).Query(); again.Get("oauth_error") == "" {
		t.Fatalf("a used state was accepted again: %v", again)
	}
	return location.Query()
}

func TestCalDAVOAuthConnectionHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	o := &oauthFixture{}
	f.provider.setOAuth(o.handler(f.provider))
	f.provider.setPassword("")
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))

	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	app := map[string]any{
		"provider": "generic", "name": "Fixture sign-in", "authorization_url": "https://login.example.test/authorize",
		"token_url": feedAddress(f.server, davProviderHost) + "/oauth/token", "client_id": "outpost-client",
		"client_secret": "client secret", "scopes": "caldav  offline", "server_url": f.serverURL(),
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/admin/sync/oauth-applications", app, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	created := apiclient.Decode[httpapi.SyncOAuthApplication](t, body)
	if !created.ClientSecretSet || created.Scopes != "caldav offline" || strings.Contains(string(body), "client secret") {
		t.Fatalf("unexpected OAuth application: %s", body)
	}
	var stored string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT client_secret_cipher FROM sync_oauth_applications`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored == "" || strings.Contains(stored, "client secret") {
		t.Fatal("the client secret is not sealed")
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/oauth-applications", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if choices := apiclient.Decode[struct{ Items []httpapi.SyncOAuthChoice }](t, body).Items; len(choices) != 1 || choices[0].ID != created.ID ||
		strings.Contains(string(body), "outpost-client") {
		t.Fatalf("Users should only see the sign-in name: %s", body)
	}

	grant := f.authorize(t, o, created.ID, "").Get("oauth_grant")
	account := map[string]any{"provider": "generic", "oauth_grant_id": grant}
	// The grant belongs to Alice's Workspace; Bob cannot use it. (The shared
	// isolation suite cannot finish an OAuth sign-in, so this case lives here.)
	for path, request := range map[string]map[string]any{
		"/caldav/discover": {"provider": "generic", "oauth_grant_id": grant},
		"/caldav":          {"provider": "generic", "oauth_grant_id": grant, "calendars": []map[string]string{}},
	} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+path, request, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, 422, "invalid_oauth_grant")
	}
	awaitSyncJob(t, f.syncFixture, f.connect(t, account, f.discover(t, account)), "succeeded")
	connection := f.connection(t)
	if connection.AuthKind != "oauth" || connection.AccountLabel != "Fixture sign-in" || len(subscriptionEvents(t, f.syncFixture)) != 1 {
		t.Fatalf("OAuth connection did not sync: %+v", connection)
	}
	resp, body = f.post(t, connectionsPath+"/caldav/discover", account)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_oauth_grant")

	// The provider revokes the access token: Outpost renews it once.
	f.provider.setBearer("rotated elsewhere")
	f.syncNow(t, "succeeded")
	o.set(func(o *oauthFixture) {
		if o.refreshes != 1 {
			t.Errorf("expected one refresh, got %d", o.refreshes)
		}
	})

	// The refresh token is revoked too: the User must sign in again.
	f.provider.setBearer("revoked")
	o.set(func(o *oauthFixture) { o.refuse = true })
	f.syncNow(t, "failed")
	if connection = f.connection(t); connection.State != "reauthorization_required" {
		t.Fatalf("revoked OAuth access not surfaced: %+v", connection)
	}
	o.set(func(o *oauthFixture) { o.refuse = false })
	// A password cannot replace provider sign-in, and a sign-in option for
	// another server cannot reauthorize this connection.
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/reauthorize", map[string]string{"username": "alice", "password": "guess"})
	apiclient.AssertStatus(t, resp, body, 409, "reauthorize_with_oauth")
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	other := maps.Clone(app)
	other["name"], other["server_url"] = "Other server", feedAddress(f.server, "alternate.example.test")+"/"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/admin/sync/oauth-applications", other, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	resp, body = f.post(t, "/api/v1/sync/oauth/authorizations", map[string]string{
		"application_id": apiclient.Decode[httpapi.SyncOAuthApplication](t, body).ID, "connection_id": connection.ID,
	})
	apiclient.AssertStatus(t, resp, body, 409, "oauth_application_mismatch")
	if got := f.authorize(t, o, created.ID, connection.ID).Get("reauthorized"); got != connection.ID {
		t.Fatalf("reauthorization redirect named %q", got)
	}
	awaitSyncJob(t, f.syncFixture, f.connectionJob(t, connection.ID), "succeeded")
	if connection = f.connection(t); connection.State != "ready" || len(subscriptionEvents(t, f.syncFixture)) != 1 {
		t.Fatalf("OAuth reauthorization did not resume sync: %+v", connection)
	}
	for _, req := range f.provider.seen() {
		if strings.HasPrefix(req.Authorization, "Basic ") {
			t.Fatal("an OAuth connection sent Basic credentials")
		}
	}
}

// TestCalDAVMasterKeyRecoveryHTTP checks that losing the Master Key keeps the
// mirrored Calendars, clears the unreadable credentials and OAuth client
// secrets, and lets the User reauthorize under the new key.
func TestCalDAVMasterKeyRecoveryHTTP(t *testing.T) {
	t.Parallel()
	keys := make([]string, 2)
	for i := range keys {
		raw := make([]byte, 32)
		_, _ = rand.Read(raw)
		keys[i] = fmt.Sprintf("k%d:%s", i+1, base64.StdEncoding.EncodeToString(raw))
	}
	provider := newDAVProvider("alice@provider.test", davProviderPassword)
	server, _, network := testFeed(t, provider.ServeHTTP)
	f := davConnectFixture{syncFixture: newSyncFixture(t, network, testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": keys[0]})),
		provider: provider, server: server}
	provider.addCollection("home", "Home", "#AA3300")
	provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))
	awaitSyncJob(t, f.syncFixture, f.connect(t, f.account(davProviderPassword), f.discover(t, f.account(davProviderPassword))), "succeeded")
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/admin/sync/oauth-applications", map[string]any{
		"provider": "fastmail", "name": "Fastmail", "authorization_url": "https://login.example.test/authorize",
		"token_url": "https://login.example.test/token", "client_id": "outpost", "client_secret": "secret", "scopes": "caldav",
	}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")

	dataDir := f.TI.DataDir
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	ring, err := crypto.ParseKeyRing(keys[1])
	if err != nil {
		t.Fatal(err)
	}
	result, err := crypto.ResetUnreadableOffline(t.Context(), store, ring)
	ring.Zeroize()
	_ = store.Close()
	if err != nil || result.SyncOAuthClientSecrets != 1 {
		t.Fatalf("ResetUnreadableOffline: %+v %v", result, err)
	}

	f.TI = testutil.NewTestInstance(t, network, testutil.WithDataDir(dataDir), testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": keys[1]}))
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", isolationPassword)
	f.AdminCookie = apiclient.Login(t, f.TI, "admin", isolationPassword)
	connection := f.connection(t)
	if connection.State != "reauthorization_required" || connection.Refreshable {
		t.Fatalf("recovery did not ask for reauthorization: %+v", connection)
	}
	garden := subscriptionEvents(t, f.syncFixture)["Garden day"]
	if garden.ID == "" {
		t.Fatal("recovery removed mirrored events")
	}
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/refresh", nil)
	apiclient.AssertStatus(t, resp, body, 409, "reauthorization_required")
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/reauthorize", map[string]string{"username": "alice@provider.test", "password": davProviderPassword})
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	if connection = f.connection(t); connection.State != "ready" || subscriptionEvents(t, f.syncFixture)["Garden day"].ID != garden.ID {
		t.Fatalf("reauthorization after recovery did not resume: %+v", connection)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/admin/sync/oauth-applications", nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if apps := apiclient.Decode[struct {
		Items []httpapi.SyncOAuthApplication
	}](t, body).Items; len(apps) != 1 || apps[0].ClientSecretSet {
		t.Fatalf("recovery kept an unreadable client secret: %+v", apps)
	}
}
