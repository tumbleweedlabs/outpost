package provideroauth_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
)

const (
	testPublicURL = "https://outpost.example.test"
	testTokenHost = "oauth.example.test"
	testTokenIP   = "93.184.216.35"
)

var (
	errTestStepUpRequired = errors.New("step_up_required")
	errTestAdminRequired  = errors.New("admin_required")
)

// fakeOAuthServer simulates an external OAuth 2.0 token endpoint supporting
// AuthStyleInParams, PKCE S256 verification, form-encoded responses, refresh
// token rotation, and configurable failure modes.
type fakeOAuthServer struct {
	mu               sync.Mutex
	expectedClientID string
	expectedSecret   string
	expectedCode     string
	challenge        string
	formEncoded      bool
	rotateRefresh    bool
	omitRefresh      bool
	omitScope        bool
	responseScope    string
	expiresIn        int64
	emptyAccess      bool
	refreshStatus    int
	refreshErrCode   string
	currentRefresh   string
	exchanges        int
	refreshes        int
	requireBasic     bool
	requireParams    bool
	sawBasicAuth     bool
	onRefresh        func()
}

func (f *fakeOAuthServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	basicID, basicSecret, hasBasic := r.BasicAuth()
	if hasBasic {
		f.sawBasicAuth = true
	}
	if err := r.ParseForm(); err != nil || r.Method != http.MethodPost {
		f.mu.Unlock()
		writeOAuthErr(w, http.StatusBadRequest, "invalid_request")
		return
	}
	paramID, paramSecret := r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
	var clientID, clientSecret string
	switch {
	case f.requireBasic:
		if hasBasic {
			clientID, clientSecret = basicID, basicSecret
		}
	case f.requireParams:
		if !hasBasic {
			clientID, clientSecret = paramID, paramSecret
		}
	default:
		if hasBasic {
			clientID, clientSecret = basicID, basicSecret
		} else {
			clientID, clientSecret = paramID, paramSecret
		}
	}
	if clientID != f.expectedClientID || clientSecret != f.expectedSecret {
		f.mu.Unlock()
		writeOAuthErr(w, http.StatusUnauthorized, "invalid_client")
		return
	}
	switch r.PostForm.Get("grant_type") {
	case "authorization_code":
		code := r.PostForm.Get("code")
		verifier := r.PostForm.Get("code_verifier")
		sum := sha256.Sum256([]byte(verifier))
		gotChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
		if code != f.expectedCode || gotChallenge != f.challenge || !strings.HasSuffix(r.PostForm.Get("redirect_uri"), provideroauth.CallbackPath) {
			f.mu.Unlock()
			writeOAuthErr(w, http.StatusBadRequest, "invalid_grant")
			return
		}
		f.exchanges++
		access := fmt.Sprintf("access-ex-%d", f.exchanges)
		refresh := fmt.Sprintf("refresh-%d", f.exchanges)
		f.currentRefresh = refresh
		f.writeTokenLocked(w, access, refresh, true)
		f.mu.Unlock()
	case "refresh_token":
		hook := f.onRefresh
		f.mu.Unlock()
		if hook != nil {
			hook()
		}
		f.mu.Lock()
		if f.refreshStatus != 0 {
			status, code := f.refreshStatus, f.refreshErrCode
			f.mu.Unlock()
			writeOAuthErr(w, status, code)
			return
		}
		if f.currentRefresh == "" || r.PostForm.Get("refresh_token") != f.currentRefresh {
			f.mu.Unlock()
			writeOAuthErr(w, http.StatusBadRequest, "invalid_grant")
			return
		}
		f.refreshes++
		access := fmt.Sprintf("access-ref-%d", f.refreshes)
		refresh := ""
		if f.rotateRefresh {
			refresh = fmt.Sprintf("refresh-rot-%d", f.refreshes)
			f.currentRefresh = refresh
		} else if !f.omitRefresh {
			refresh = f.currentRefresh
		}
		f.writeTokenLocked(w, access, refresh, false)
		f.mu.Unlock()
	default:
		f.mu.Unlock()
		writeOAuthErr(w, http.StatusBadRequest, "unsupported_grant_type")
	}
}

func (f *fakeOAuthServer) writeTokenLocked(w http.ResponseWriter, access, refresh string, isExchange bool) {
	if f.emptyAccess {
		access = ""
	}
	expires := f.expiresIn
	if expires == 0 {
		expires = 3600
	}
	scope := f.responseScope
	if f.omitScope {
		scope = ""
	}
	if f.formEncoded {
		vals := url.Values{
			"access_token": {access},
			"token_type":   {"Bearer"},
			"expires_in":   {fmt.Sprintf("%d", expires)},
		}
		if refresh != "" {
			vals.Set("refresh_token", refresh)
		}
		if scope != "" {
			vals.Set("scope", scope)
		}
		w.Header().Set("Content-Type", "application/x-www-form-urlencoded")
		_, _ = w.Write([]byte(vals.Encode()))
		return
	}
	body := map[string]any{
		"access_token": access,
		"token_type":   "Bearer",
		"expires_in":   expires,
	}
	if refresh != "" || (isExchange && !f.omitRefresh) {
		body["refresh_token"] = refresh
	}
	if scope != "" {
		body["scope"] = scope
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func writeOAuthErr(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `{"error":%q}`, code)
}

type testUser struct {
	UserID      string
	WorkspaceID string
	Principal   *authctx.Principal
}

type testEnv struct {
	t      *testing.T
	store  *db.Store
	crypto *crypto.Service
	clock  *clock.FakeClock
	svc    *provideroauth.Service
	server *httptest.Server
	fake   *fakeOAuthServer
	admin  testUser
	alice  testUser
	bob    testUser
}

type stubCompleter struct {
	svc        *provideroauth.Service
	purpose    provideroauth.Purpose
	page       string
	scopesFn   func(provideroauth.Grant, provideroauth.Application) ([]string, error)
	completeFn func(context.Context, provideroauth.CompletedCallback) string
}

func (c stubCompleter) FailureRedirect(reason string) string {
	return c.page + "?" + url.Values{"oauth_error": {reason}}.Encode()
}

func (c stubCompleter) ExchangeScopes(grant provideroauth.Grant, app provideroauth.Application) ([]string, error) {
	if c.scopesFn != nil {
		return c.scopesFn(grant, app)
	}
	return strings.Fields(app.Scopes), nil
}

func (c stubCompleter) Complete(ctx context.Context, cb provideroauth.CompletedCallback) string {
	if c.completeFn != nil {
		return c.completeFn(ctx, cb)
	}
	if err := c.svc.CompleteGrant(ctx, c.purpose, cb.Grant.WorkspaceID, cb.Principal.UserID, cb.Grant.ID, cb.Grant.StateHash, cb.Token); err != nil {
		return c.FailureRedirect("expired")
	}
	return c.page + "?" + url.Values{"oauth_grant": {cb.Grant.ID}, "provider": {cb.Application.Provider}}.Encode()
}

var migratedDBTemplate = sync.OnceValues(func() ([]byte, error) {
	dir, err := os.MkdirTemp("", "outpost-provideroauth-db-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: dir,
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		return nil, err
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		return nil, err
	}
	if _, err := store.Writer().ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
		_ = store.Close()
		return nil, err
	}
	if err := store.Close(); err != nil {
		return nil, err
	}
	return os.ReadFile(filepath.Join(dir, "outpost.db"))
})

func openMigratedStore(t *testing.T, dir string) *db.Store {
	t.Helper()
	data, err := migratedDBTemplate()
	if err != nil {
		t.Fatalf("build migrated db template: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "outpost.db"), data, 0o600); err != nil {
		t.Fatalf("seed migrated db: %v", err)
	}
	store, err := db.Open(t.Context(), db.OpenOptions{
		DataDir: dir,
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	ctx := t.Context()
	dir := t.TempDir()
	store := openMigratedStore(t, dir)
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)
	if err := crypt.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}

	fake := &fakeOAuthServer{
		expectedClientID: "outpost-client",
		expectedSecret:   "super-secret",
		expectedCode:     "auth-code-1",
		expiresIn:        3600,
	}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)

	network := outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if strings.EqualFold(strings.TrimSuffix(host, "."), testTokenHost) {
				return []netip.Addr{netip.MustParseAddr(testTokenIP)}, nil
			}
			return nil, fmt.Errorf("unexpected host lookup %q", host)
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if host, _, err := net.SplitHostPort(address); err == nil && host == testTokenIP {
				return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
			}
			return nil, fmt.Errorf("unexpected dial %q", address)
		},
	}

	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_PUBLIC_URL": testPublicURL,
		"OUTPOST_DATA_DIR":   dir,
	}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	svc, err := provideroauth.NewService(provideroauth.Options{
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Config:          func() *config.Config { return cfg },
		ProviderNetwork: network,
		AuthorizeMutation: func(_ context.Context, _ *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
			if p == nil {
				return authctx.ErrUnauthenticated
			}
			if admin && !p.IsAdmin {
				return errTestAdminRequired
			}
			if stepUp && (p.StepUpAt == nil || clk.Now().Sub(*p.StepUpAt) > 15*time.Minute) {
				return errTestStepUpRequired
			}
			return nil
		},
	})
	if err != nil {
		t.Fatalf("provideroauth.NewService: %v", err)
	}

	env := &testEnv{
		t:      t,
		store:  store,
		crypto: crypt,
		clock:  clk,
		svc:    svc,
		server: srv,
		fake:   fake,
	}
	env.admin = env.seedUser("admin", true)
	env.alice = env.seedUser("alice", false)
	env.bob = env.seedUser("bob", false)

	svc.RegisterCompleter(provideroauth.PurposeSync, stubCompleter{
		svc:     svc,
		purpose: provideroauth.PurposeSync,
		page:    "/settings/sync-dav",
	})
	svc.RegisterCompleter(provideroauth.PurposeMail, stubCompleter{
		svc:     svc,
		purpose: provideroauth.PurposeMail,
		page:    "/settings/mail",
		scopesFn: func(grant provideroauth.Grant, _ provideroauth.Application) ([]string, error) {
			if grant.MailProvider == "microsoft365" {
				return []string{"https://outlook.office.com/IMAP.AccessAsUser.All", "offline_access"}, nil
			}
			return []string{"https://mail.google.com/"}, nil
		},
	})
	return env
}

func (e *testEnv) seedUser(username string, isAdmin bool) testUser {
	e.t.Helper()
	ctx := e.t.Context()
	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(e.clock.Now())
	var isAdminFlag int64
	if isAdmin {
		isAdminFlag = 1
	}
	err := e.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: username + "@example.test", Username: username, DisplayName: username,
			StorageSlug: username, Status: "active", IsAdmin: isAdminFlag, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: workspaceID, UserID: userID, CreatedAt: now}); err != nil {
			return err
		}
		return e.crypto.EnsureUserDEKTx(ctx, q, userID)
	})
	if err != nil {
		e.t.Fatalf("seedUser %s: %v", username, err)
	}
	stepUpAt := e.clock.Now()
	return testUser{
		UserID:      userID,
		WorkspaceID: workspaceID,
		Principal: &authctx.Principal{
			UserID:      userID,
			WorkspaceID: workspaceID,
			IsAdmin:     isAdmin,
			StepUpAt:    &stepUpAt,
		},
	}
}

func (e *testEnv) tokenURL() string {
	_, port, _ := net.SplitHostPort(e.server.Listener.Addr().String())
	return "http://" + testTokenHost + ":" + port + "/token"
}

func (e *testEnv) createApp(provider, name, scopes, serverURL string) provideroauth.Application {
	e.t.Helper()
	secret := "super-secret"
	app, err := e.svc.CreateApplication(e.t.Context(), e.admin.Principal, provideroauth.ApplicationInput{
		Provider:         provider,
		Name:             name,
		AuthorizationURL: "https://login.example.test/authorize",
		TokenURL:         e.tokenURL(),
		ClientID:         "outpost-client",
		ClientSecret:     &secret,
		Scopes:           scopes,
		ServerURL:        serverURL,
	})
	if err != nil {
		e.t.Fatalf("CreateApplication(%s): %v", provider, err)
	}
	return app
}

func TestApplicationCRUDValidationAndAEADPurpose(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)
	ctx := t.Context()

	// Non-admin and expired step-up principals are rejected.
	secret := "super-secret"
	baseIn := provideroauth.ApplicationInput{
		Provider:         provideroauth.ProviderGoogle,
		Name:             "Google",
		AuthorizationURL: "https://login.example.test/authorize",
		TokenURL:         env.tokenURL(),
		ClientID:         "outpost-client",
		ClientSecret:     &secret,
		Scopes:           "  https://www.googleapis.com/auth/calendar   openid  ",
	}
	if _, err := env.svc.CreateApplication(ctx, env.alice.Principal, baseIn); !errors.Is(err, errTestAdminRequired) {
		t.Fatalf("non-admin CreateApplication err = %v, want errTestAdminRequired", err)
	}
	expiredAdmin := *env.admin.Principal
	expiredStepUp := env.clock.Now().Add(-time.Hour)
	expiredAdmin.StepUpAt = &expiredStepUp
	if _, err := env.svc.CreateApplication(ctx, &expiredAdmin, baseIn); !errors.Is(err, errTestStepUpRequired) {
		t.Fatalf("expired step-up CreateApplication err = %v, want errTestStepUpRequired", err)
	}

	// Validation rejects bad provider and non-HTTPS auth URL.
	badProvider := baseIn
	badProvider.Provider = "unknown"
	var prob *httpx.Problem
	if _, err := env.svc.CreateApplication(ctx, env.admin.Principal, badProvider); !errors.As(err, &prob) || prob.Code != "invalid_provider" {
		t.Fatalf("bad provider err = %v, want invalid_provider", err)
	}
	badAuth := baseIn
	badAuth.AuthorizationURL = "http://login.example.test/authorize"
	if _, err := env.svc.CreateApplication(ctx, env.admin.Principal, badAuth); !errors.As(err, &prob) || prob.Code != "invalid_oauth_application" {
		t.Fatalf("non-https auth URL err = %v, want invalid_oauth_application", err)
	}

	// Create succeeds, normalizes scopes, sets RedirectURI and ETag, and seals client secret under sync_oauth_client_secret.
	created, err := env.svc.CreateApplication(ctx, env.admin.Principal, baseIn)
	if err != nil {
		t.Fatalf("CreateApplication: %v", err)
	}
	if created.Scopes != "https://www.googleapis.com/auth/calendar openid" || !created.ClientSecretSet {
		t.Fatalf("unexpected created app: %+v", created)
	}
	if created.RedirectURI != testPublicURL+provideroauth.CallbackPath {
		t.Fatalf("RedirectURI = %q, want %q", created.RedirectURI, testPublicURL+provideroauth.CallbackPath)
	}
	var cipher string
	if err := env.store.Reader().QueryRowContext(ctx, `SELECT client_secret_cipher FROM sync_oauth_applications WHERE id = ?`, created.ID).Scan(&cipher); err != nil {
		t.Fatalf("query client_secret_cipher: %v", err)
	}
	plain, err := env.crypto.DecryptForInstance(ctx, created.ID, "sync_oauth_client_secret", cipher)
	if err != nil || string(plain) != "super-secret" {
		t.Fatalf("DecryptForInstance(sync_oauth_client_secret) = %q, %v; want super-secret", string(plain), err)
	}

	// Update enforces If-Match (428 missing, 412 wrong) and immutable provider.
	updateIn := baseIn
	updateIn.Name = "Google Updated"
	updateIn.ClientSecret = nil // preserve existing secret
	if _, err := env.svc.UpdateApplication(ctx, env.admin.Principal, created.ID, "", updateIn); !errors.As(err, &prob) || prob.Status != http.StatusPreconditionRequired {
		t.Fatalf("missing If-Match err = %v, want 428", err)
	}
	if _, err := env.svc.UpdateApplication(ctx, env.admin.Principal, created.ID, `"wrong"`, updateIn); !errors.As(err, &prob) || prob.Status != http.StatusPreconditionFailed {
		t.Fatalf("mismatched If-Match err = %v, want 412", err)
	}
	changeProvider := updateIn
	changeProvider.Provider = provideroauth.ProviderFastmail
	if _, err := env.svc.UpdateApplication(ctx, env.admin.Principal, created.ID, created.ETag, changeProvider); !errors.As(err, &prob) || prob.Code != "invalid_provider" {
		t.Fatalf("provider change err = %v, want invalid_provider", err)
	}

	updated, err := env.svc.UpdateApplication(ctx, env.admin.Principal, created.ID, created.ETag, updateIn)
	if err != nil {
		t.Fatalf("UpdateApplication: %v", err)
	}
	if updated.Name != "Google Updated" || !updated.ClientSecretSet || updated.ETag == created.ETag {
		t.Fatalf("unexpected updated app: %+v", updated)
	}

	// Empty string clears stored secret.
	empty := ""
	updateIn.ClientSecret = &empty
	cleared, err := env.svc.UpdateApplication(ctx, env.admin.Principal, created.ID, updated.ETag, updateIn)
	if err != nil || cleared.ClientSecretSet {
		t.Fatalf("clearing secret failed: app=%+v err=%v", cleared, err)
	}

	// Delete removes the application and subsequent Get/Delete report ErrApplicationNotFound.
	if err := env.svc.DeleteApplication(ctx, env.admin.Principal, created.ID); err != nil {
		t.Fatalf("DeleteApplication: %v", err)
	}
	if _, err := env.svc.GetApplication(ctx, created.ID); !errors.Is(err, provideroauth.ErrApplicationNotFound) {
		t.Fatalf("GetApplication after delete = %v, want ErrApplicationNotFound", err)
	}
	if err := env.svc.DeleteApplication(ctx, env.admin.Principal, created.ID); !errors.Is(err, provideroauth.ErrApplicationNotFound) {
		t.Fatalf("second DeleteApplication = %v, want ErrApplicationNotFound", err)
	}
}

func TestPurposeEligibilityMicrosoft365MailOnly(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)
	ctx := t.Context()

	googleApp := env.createApp(provideroauth.ProviderGoogle, "Google", "cal", "")
	msApp := env.createApp(provideroauth.ProviderMicrosoft365, "Microsoft 365", "mail", "")
	fmApp := env.createApp(provideroauth.ProviderFastmail, "Fastmail", "caldav", "")

	syncApps, err := env.svc.ListApplicationsForPurpose(ctx, provideroauth.PurposeSync)
	if err != nil {
		t.Fatalf("ListApplicationsForPurpose(sync): %v", err)
	}
	if len(syncApps) != 2 {
		t.Fatalf("sync apps = %+v, want 2 (google + fastmail)", syncApps)
	}
	for _, a := range syncApps {
		if a.Provider == provideroauth.ProviderMicrosoft365 {
			t.Fatalf("Microsoft 365 leaked into sync apps: %+v", a)
		}
	}

	mailApps, err := env.svc.ListApplicationsForPurpose(ctx, provideroauth.PurposeMail)
	if err != nil {
		t.Fatalf("ListApplicationsForPurpose(mail): %v", err)
	}
	if len(mailApps) != 2 {
		t.Fatalf("mail apps = %+v, want 2 (google + microsoft365)", mailApps)
	}
	for _, a := range mailApps {
		if a.Provider == provideroauth.ProviderFastmail {
			t.Fatalf("Fastmail leaked into mail apps: %+v", a)
		}
	}

	// Microsoft 365 cannot start a Sync authorization.
	if _, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeSync,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: msApp.ID,
	}); !errors.Is(err, provideroauth.ErrProviderIneligible) {
		t.Fatalf("StartAuthorization(sync, microsoft365) = %v, want ErrProviderIneligible", err)
	}

	// Fastmail cannot start a Mail authorization.
	if _, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeMail,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: fmApp.ID,
		MailProvider:  "gmail",
	}); !errors.Is(err, provideroauth.ErrProviderIneligible) {
		t.Fatalf("StartAuthorization(mail, fastmail) = %v, want ErrProviderIneligible", err)
	}

	// Google works for Sync and Microsoft 365 works for Mail.
	if _, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeSync,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: googleApp.ID,
	}); err != nil {
		t.Fatalf("StartAuthorization(sync, google) = %v", err)
	}
	if _, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeMail,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: msApp.ID,
		MailProvider:  "microsoft365",
	}); err != nil {
		t.Fatalf("StartAuthorization(mail, microsoft365) = %v", err)
	}
}

func TestStartCallbackCrossWorkspaceRejectionAndGrantPurposes(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)
	ctx := t.Context()

	googleApp := env.createApp(provideroauth.ProviderGoogle, "Google", "https://www.googleapis.com/auth/calendar", "")

	for _, tc := range []struct {
		name            string
		purpose         provideroauth.Purpose
		mailProvider    string
		scopes          []string
		wantPage        string
		verifierPurpose string
		tokenPurpose    string
	}{
		{
			name:            "sync",
			purpose:         provideroauth.PurposeSync,
			wantPage:        "/settings/sync-dav",
			verifierPurpose: "sync_oauth_grant_verifier",
			tokenPurpose:    "sync_oauth_grant_token",
		},
		{
			name:            "mail",
			purpose:         provideroauth.PurposeMail,
			mailProvider:    "gmail",
			scopes:          []string{"https://mail.google.com/"},
			wantPage:        "/settings/mail",
			verifierPurpose: "mail_oauth_grant_verifier",
			tokenPurpose:    "mail_oauth_grant_token",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
				Purpose:                 tc.purpose,
				WorkspaceID:             env.alice.WorkspaceID,
				UserID:                  env.alice.UserID,
				ApplicationID:           googleApp.ID,
				Scopes:                  tc.scopes,
				MailProvider:            tc.mailProvider,
				LoginHint:               "alice@example.test",
				RequireAbsoluteRedirect: true,
			})
			if err != nil {
				t.Fatalf("StartAuthorization: %v", err)
			}
			authURL, err := url.Parse(start.AuthorizationURL)
			if err != nil {
				t.Fatalf("parse AuthorizationURL: %v", err)
			}
			q := authURL.Query()
			if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || q.Get("state") == "" ||
				q.Get("access_type") != "offline" || q.Get("prompt") != "consent" || q.Get("login_hint") != "alice@example.test" ||
				q.Get("redirect_uri") != testPublicURL+provideroauth.CallbackPath {
				t.Fatalf("unexpected authorization query: %v", q)
			}

			// Verify persisted verifier AEAD purpose string is byte-identical.
			var verifierCipher string
			if err := env.store.Reader().QueryRowContext(ctx, `SELECT verifier_cipher FROM sync_oauth_grants WHERE id = ?`, start.GrantID).Scan(&verifierCipher); err != nil {
				t.Fatalf("query verifier_cipher: %v", err)
			}
			verifierBytes, err := env.crypto.DecryptForUser(ctx, env.alice.UserID, start.GrantID, tc.verifierPurpose, verifierCipher)
			if err != nil || len(verifierBytes) == 0 {
				t.Fatalf("DecryptForUser(%s) failed: %v", tc.verifierPurpose, err)
			}

			env.fake.mu.Lock()
			env.fake.challenge = q.Get("code_challenge")
			env.fake.requireBasic = tc.purpose == provideroauth.PurposeSync
			env.fake.requireParams = tc.purpose == provideroauth.PurposeMail
			env.fake.sawBasicAuth = false
			exchangesBefore := env.fake.exchanges
			env.fake.mu.Unlock()

			// Cross-Workspace callback by Bob must be rejected without hitting the provider or deleting Alice's grant.
			bobRedirect := env.svc.CompleteCallback(ctx, env.bob.Principal, provideroauth.CallbackInput{
				State: q.Get("state"),
				Code:  "auth-code-1",
			})
			if want := tc.wantPage + "?oauth_error=expired"; bobRedirect != want {
				t.Fatalf("cross-Workspace callback redirect = %q, want %q", bobRedirect, want)
			}
			env.fake.mu.Lock()
			if env.fake.exchanges != exchangesBefore {
				env.fake.mu.Unlock()
				t.Fatal("cross-Workspace callback hit token endpoint")
			}
			env.fake.mu.Unlock()

			// Alice completes her own callback cleanly.
			aliceRedirect := env.svc.CompleteCallback(ctx, env.alice.Principal, provideroauth.CallbackInput{
				State: q.Get("state"),
				Code:  "auth-code-1",
			})
			parsed, err := url.Parse(aliceRedirect)
			if err != nil || parsed.Path != tc.wantPage || parsed.Query().Get("oauth_grant") != start.GrantID {
				t.Fatalf("Alice callback redirect = %q, want %s?oauth_grant=%s", aliceRedirect, tc.wantPage, start.GrantID)
			}

			// Verify Mail strictly used AuthStyleInParams (no HTTP Basic auth) and
			// Sync accepted Basic-only servers via AuthStyleAutoDetect.
			env.fake.mu.Lock()
			sawBasic := env.fake.sawBasicAuth
			env.fake.requireBasic = false
			env.fake.requireParams = false
			env.fake.mu.Unlock()
			if tc.purpose == provideroauth.PurposeMail && sawBasic {
				t.Fatal("Mail token exchange used Basic auth instead of AuthStyleInParams")
			}
			if tc.purpose == provideroauth.PurposeSync && !sawBasic {
				t.Fatal("Sync token exchange did not support Basic-only server via AuthStyleAutoDetect")
			}

			// Verify persisted token AEAD purpose string is byte-identical.
			var tokenCipher string
			if err := env.store.Reader().QueryRowContext(ctx, `SELECT token_cipher FROM sync_oauth_grants WHERE id = ?`, start.GrantID).Scan(&tokenCipher); err != nil {
				t.Fatalf("query token_cipher: %v", err)
			}
			if _, err := env.crypto.DecryptForUser(ctx, env.alice.UserID, start.GrantID, tc.tokenPurpose, tokenCipher); err != nil {
				t.Fatalf("DecryptForUser(%s) failed: %v", tc.tokenPurpose, err)
			}

			// Replaying the same callback state must fail.
			replayRedirect := env.svc.CompleteCallback(ctx, env.alice.Principal, provideroauth.CallbackInput{
				State: q.Get("state"),
				Code:  "auth-code-1",
			})
			if !strings.Contains(replayRedirect, "oauth_error=expired") {
				t.Fatalf("replayed callback redirect = %q, want oauth_error=expired", replayRedirect)
			}

			// Bob cannot claim Alice's completed grant.
			if _, err := env.svc.ClaimGrant(ctx, nil, provideroauth.ClaimRequest{
				Purpose:      tc.purpose,
				WorkspaceID:  env.bob.WorkspaceID,
				UserID:       env.bob.UserID,
				GrantID:      start.GrantID,
				MailProvider: tc.mailProvider,
			}); !errors.Is(err, provideroauth.ErrGrantExpired) {
				t.Fatalf("Bob ClaimGrant err = %v, want ErrGrantExpired", err)
			}

			// Alice claims and consumes her grant once; second consume fails.
			claimed, err := env.svc.ClaimGrant(ctx, nil, provideroauth.ClaimRequest{
				Purpose:      tc.purpose,
				WorkspaceID:  env.alice.WorkspaceID,
				UserID:       env.alice.UserID,
				GrantID:      start.GrantID,
				Provider:     provideroauth.ProviderGoogle,
				MailProvider: tc.mailProvider,
			})
			if err != nil {
				t.Fatalf("Alice ClaimGrant: %v", err)
			}
			if !strings.HasPrefix(claimed.Token.AccessToken, "access-ex-") || claimed.Token.RefreshToken == "" {
				t.Fatalf("unexpected claimed token: %+v", claimed.Token)
			}
			err = env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := env.svc.ConsumeGrantTx(ctx, q, tc.purpose, env.alice.WorkspaceID, start.GrantID)
				return err
			})
			if err != nil {
				t.Fatalf("ConsumeGrantTx: %v", err)
			}
			if _, err := env.svc.ClaimGrant(ctx, nil, provideroauth.ClaimRequest{
				Purpose:      tc.purpose,
				WorkspaceID:  env.alice.WorkspaceID,
				UserID:       env.alice.UserID,
				GrantID:      start.GrantID,
				MailProvider: tc.mailProvider,
			}); !errors.Is(err, provideroauth.ErrGrantExpired) {
				t.Fatalf("ClaimGrant after consume = %v, want ErrGrantExpired", err)
			}
		})
	}

	// Denied callback deletes the pending grant and redirects to the purpose's failure page.
	denied, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeMail,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: googleApp.ID,
		MailProvider:  "gmail",
	})
	if err != nil {
		t.Fatalf("StartAuthorization(denied): %v", err)
	}
	deniedURL, _ := url.Parse(denied.AuthorizationURL)
	if redir := env.svc.CompleteCallback(ctx, env.alice.Principal, provideroauth.CallbackInput{
		State: deniedURL.Query().Get("state"),
		Error: "access_denied",
	}); redir != "/settings/mail?oauth_error=denied" {
		t.Fatalf("denied callback redirect = %q, want /settings/mail?oauth_error=denied", redir)
	}
	var remaining int
	if err := env.store.Reader().QueryRowContext(ctx, `SELECT count(*) FROM sync_oauth_grants WHERE id = ?`, denied.GrantID).Scan(&remaining); err != nil {
		t.Fatalf("count denied grant: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("denied grant was not deleted: count=%d", remaining)
	}
}

func TestGrantExpiryAndPruningOnFakeClock(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)
	ctx := t.Context()

	googleApp := env.createApp(provideroauth.ProviderGoogle, "Google", "cal", "")

	// Pending grant expires after GrantTTL.
	pending, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeSync,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: googleApp.ID,
	})
	if err != nil {
		t.Fatalf("StartAuthorization(pending): %v", err)
	}
	pendingURL, _ := url.Parse(pending.AuthorizationURL)

	// Second grant completes before expiry, then expires before claim.
	completed, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeMail,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: googleApp.ID,
		MailProvider:  "gmail",
	})
	if err != nil {
		t.Fatalf("StartAuthorization(completed): %v", err)
	}
	completedURL, _ := url.Parse(completed.AuthorizationURL)
	env.fake.mu.Lock()
	env.fake.challenge = completedURL.Query().Get("code_challenge")
	env.fake.mu.Unlock()
	if redir := env.svc.CompleteCallback(ctx, env.alice.Principal, provideroauth.CallbackInput{
		State: completedURL.Query().Get("state"),
		Code:  "auth-code-1",
	}); !strings.Contains(redir, "oauth_grant="+completed.GrantID) {
		t.Fatalf("CompleteCallback before expiry = %q", redir)
	}

	// Advance fake clock past GrantTTL.
	env.clock.Advance(provideroauth.GrantTTL)

	// Third grant started now remains valid.
	fresh, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeSync,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: googleApp.ID,
	})
	if err != nil {
		t.Fatalf("StartAuthorization(fresh): %v", err)
	}

	if redir := env.svc.CompleteCallback(ctx, env.alice.Principal, provideroauth.CallbackInput{
		State: pendingURL.Query().Get("state"),
		Code:  "auth-code-1",
	}); !strings.Contains(redir, "oauth_error=expired") {
		t.Fatalf("expired pending callback = %q, want oauth_error=expired", redir)
	}
	if _, err := env.svc.ClaimGrant(ctx, nil, provideroauth.ClaimRequest{
		Purpose:      provideroauth.PurposeMail,
		WorkspaceID:  env.alice.WorkspaceID,
		UserID:       env.alice.UserID,
		GrantID:      completed.GrantID,
		MailProvider: "gmail",
	}); !errors.Is(err, provideroauth.ErrGrantExpired) {
		t.Fatalf("expired completed ClaimGrant = %v, want ErrGrantExpired", err)
	}

	// PruneExpiredGrants deletes the two expired rows while preserving fresh.
	if err := env.svc.PruneExpiredGrants(ctx); err != nil {
		t.Fatalf("PruneExpiredGrants: %v", err)
	}
	var count int
	if err := env.store.Reader().QueryRowContext(ctx, `SELECT count(*) FROM sync_oauth_grants`).Scan(&count); err != nil {
		t.Fatalf("count grants: %v", err)
	}
	if count != 1 {
		t.Fatalf("grants remaining after prune = %d, want 1 (%s)", count, fresh.GrantID)
	}
}

func TestFormEncodedExpiresInAndTokenTimingOnFakeClock(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)
	ctx := t.Context()

	// Unit cases for TokenFromOAuth2 across encodings.
	now := env.clock.Now()
	wall := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	for name, tc := range map[string]struct {
		token *oauth2.Token
		want  time.Time
	}{
		"json":           {&oauth2.Token{AccessToken: "a", Expiry: wall, ExpiresIn: 3600}, now.Add(time.Hour)},
		"form":           {(&oauth2.Token{AccessToken: "a", Expiry: wall}).WithExtra(url.Values{"expires_in": {"600"}}), now.Add(10 * time.Minute)},
		"no lifetime":    {&oauth2.Token{AccessToken: "a"}, time.Time{}},
		"negative":       {&oauth2.Token{AccessToken: "a", Expiry: wall, ExpiresIn: -5}, wall},
		"unparsed extra": {(&oauth2.Token{AccessToken: "a", Expiry: wall}).WithExtra(url.Values{"expires_in": {"soon"}}), wall},
	} {
		if got := provideroauth.TokenFromOAuth2(tc.token, nil, now).Expiry; !got.Equal(tc.want) {
			t.Errorf("TokenFromOAuth2(%s): expiry %v, want %v", name, got, tc.want)
		}
	}

	// End-to-end form-encoded response through fake OAuth server.
	env.fake.mu.Lock()
	env.fake.formEncoded = true
	env.fake.expiresIn = 600
	env.fake.mu.Unlock()

	app := env.createApp(provideroauth.ProviderFastmail, "Fastmail", "caldav", "")
	start, err := env.svc.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:       provideroauth.PurposeSync,
		WorkspaceID:   env.alice.WorkspaceID,
		UserID:        env.alice.UserID,
		ApplicationID: app.ID,
	})
	if err != nil {
		t.Fatalf("StartAuthorization: %v", err)
	}
	u, _ := url.Parse(start.AuthorizationURL)
	env.fake.mu.Lock()
	env.fake.challenge = u.Query().Get("code_challenge")
	env.fake.mu.Unlock()
	if redir := env.svc.CompleteCallback(ctx, env.alice.Principal, provideroauth.CallbackInput{
		State: u.Query().Get("state"),
		Code:  "auth-code-1",
	}); !strings.Contains(redir, "oauth_grant="+start.GrantID) {
		t.Fatalf("CompleteCallback = %q", redir)
	}
	claimed, err := env.svc.ClaimGrant(ctx, nil, provideroauth.ClaimRequest{
		Purpose:     provideroauth.PurposeSync,
		WorkspaceID: env.alice.WorkspaceID,
		UserID:      env.alice.UserID,
		GrantID:     start.GrantID,
		Provider:    provideroauth.ProviderFastmail,
	})
	if err != nil {
		t.Fatalf("ClaimGrant: %v", err)
	}
	wantExpiry := env.clock.Now().Add(600 * time.Second)
	if !claimed.Token.Expiry.Equal(wantExpiry) {
		t.Fatalf("form-encoded exchange expiry = %v, want %v (fake clock + 600s)", claimed.Token.Expiry, wantExpiry)
	}
}

func TestRefreshRotationAndRevocationClassification(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)
	ctx := t.Context()

	app := env.createApp(provideroauth.ProviderMicrosoft365, "Microsoft 365", "mail", "")
	env.fake.mu.Lock()
	env.fake.currentRefresh = "refresh-1"
	env.fake.rotateRefresh = true
	env.fake.omitScope = true
	env.fake.expiresIn = 1800
	env.fake.mu.Unlock()

	initial := provideroauth.Token{
		AccessToken:  "access-1",
		RefreshToken: "refresh-1",
		TokenType:    "Bearer",
		Expiry:       env.clock.Now().Add(-time.Minute),
		Scope:        "IMAP.AccessAsUser.All SMTP.Send",
	}

	// Rotating refresh replaces both tokens, times expiry on fake clock, and keeps scope when omitted.
	renewed, err := env.svc.RefreshToken(ctx, provideroauth.RefreshRequest{
		ApplicationID: app.ID,
		Token:         initial,
	})
	if err != nil {
		t.Fatalf("RefreshToken(rotating): %v", err)
	}
	if renewed.AccessToken != "access-ref-1" || renewed.RefreshToken != "refresh-rot-1" || renewed.Scope != initial.Scope {
		t.Fatalf("unexpected rotated token: %+v", renewed)
	}
	if !renewed.Expiry.Equal(env.clock.Now().Add(1800 * time.Second)) {
		t.Fatalf("rotated expiry = %v, want %v", renewed.Expiry, env.clock.Now().Add(1800*time.Second))
	}

	// Non-rotating provider that omits refresh_token keeps the existing refresh token.
	env.fake.mu.Lock()
	env.fake.rotateRefresh = false
	env.fake.omitRefresh = true
	env.fake.mu.Unlock()
	kept, err := env.svc.RefreshToken(ctx, provideroauth.RefreshRequest{
		ApplicationID: app.ID,
		Token:         renewed,
	})
	if err != nil {
		t.Fatalf("RefreshToken(non-rotating): %v", err)
	}
	if kept.RefreshToken != renewed.RefreshToken {
		t.Fatalf("refresh token not preserved: got %q, want %q", kept.RefreshToken, renewed.RefreshToken)
	}

	// Revocation classification: 429 invalid_grant and 503 are transient, NOT ErrGrantRevoked.
	for _, tc := range []struct {
		name      string
		status    int
		errCode   string
		emptyTok  bool
		wantErr   error
		notRevoke bool
	}{
		{"400 invalid_grant is revoked", http.StatusBadRequest, "invalid_grant", false, provideroauth.ErrGrantRevoked, false},
		{"429 invalid_grant is transient", http.StatusTooManyRequests, "invalid_grant", false, provideroauth.ErrTokenRefreshFailed, true},
		{"503 unavailable is transient", http.StatusServiceUnavailable, "temporarily_unavailable", false, provideroauth.ErrTokenRefreshFailed, true},
		{"401 invalid_client is transient", http.StatusUnauthorized, "invalid_client", false, provideroauth.ErrTokenRefreshFailed, true},
		{"empty access token is transient", 0, "", true, provideroauth.ErrTokenRefreshFailed, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env.fake.mu.Lock()
			env.fake.refreshStatus = tc.status
			env.fake.refreshErrCode = tc.errCode
			env.fake.emptyAccess = tc.emptyTok
			env.fake.mu.Unlock()
			_, err := env.svc.RefreshToken(ctx, provideroauth.RefreshRequest{
				ApplicationID: app.ID,
				Token:         kept,
			})
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("err = %v, want %v", err, tc.wantErr)
			}
			if tc.notRevoke && errors.Is(err, provideroauth.ErrGrantRevoked) {
				t.Fatalf("transient failure wrongly classified as ErrGrantRevoked: %v", err)
			}
		})
	}

	// Missing refresh token and deleted application both classify as ErrGrantRevoked.
	if _, err := env.svc.RefreshToken(ctx, provideroauth.RefreshRequest{
		ApplicationID: app.ID,
		Token:         provideroauth.Token{AccessToken: "a"},
	}); !errors.Is(err, provideroauth.ErrGrantRevoked) {
		t.Fatalf("empty refresh token err = %v, want ErrGrantRevoked", err)
	}
	if _, err := env.svc.RefreshToken(ctx, provideroauth.RefreshRequest{
		ApplicationID: id.MustNew(id.PrefixOAuthApp),
		Token:         kept,
	}); !errors.Is(err, provideroauth.ErrGrantRevoked) || !errors.Is(err, provideroauth.ErrApplicationNotFound) {
		t.Fatalf("missing application err = %v, want ErrGrantRevoked + ErrApplicationNotFound", err)
	}
}

func TestKeyedRefreshLockSerializesSameKeyAndAllowsDistinctKeys(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t)
	ctx := t.Context()

	unlockA1, err := env.svc.LockRefresh(ctx, "acct-A")
	if err != nil {
		t.Fatalf("LockRefresh(acct-A #1): %v", err)
	}

	// A distinct key acquires immediately without blocking on acct-A.
	unlockB, err := env.svc.LockRefresh(ctx, "acct-B")
	if err != nil {
		t.Fatalf("LockRefresh(acct-B): %v", err)
	}
	unlockB()

	// A canceled waiter on acct-A returns context.Canceled immediately.
	cancelCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := env.svc.LockRefresh(cancelCtx, "acct-A"); !errors.Is(err, context.Canceled) {
		t.Fatalf("LockRefresh(canceled) = %v, want context.Canceled", err)
	}

	// A second goroutine on acct-A waits until unlockA1 releases, never overlapping.
	var inFlight atomic.Int32
	inFlight.Store(1)
	var overlap atomic.Bool
	done := make(chan error, 1)
	go func() {
		unlockA2, err := env.svc.LockRefresh(ctx, "acct-A")
		if err != nil {
			done <- err
			return
		}
		if inFlight.Add(1) != 1 {
			overlap.Store(true)
		}
		inFlight.Add(-1)
		unlockA2()
		done <- nil
	}()
	inFlight.Add(-1)
	unlockA1()
	if err := <-done; err != nil {
		t.Fatalf("second waiter err = %v", err)
	}
	if overlap.Load() {
		t.Fatal("two callers held acct-A refresh lock at the same time")
	}
}

func TestSSRFBlocksPrivateTokenEndpointWithoutApprovedOrigin(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dir := t.TempDir()
	store := openMigratedStore(t, dir)
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)
	if err := crypt.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}

	// Token server resolves to RFC 1918 private IP; outbound policy must block it.
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	network := outbound.Network{
		LookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("10.0.0.5")}, nil
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}

	svc, err := provideroauth.NewService(provideroauth.Options{
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		ProviderNetwork: network,
		AuthorizeMutation: func(_ context.Context, _ *sqlcgen.Queries, _ *authctx.Principal, _, _ bool) error {
			return nil
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	app, err := svc.CreateApplication(ctx, &authctx.Principal{IsAdmin: true}, provideroauth.ApplicationInput{
		Provider:         provideroauth.ProviderGoogle,
		Name:             "Private Token Host",
		AuthorizationURL: "https://login.example.test/authorize",
		TokenURL:         "http://internal.example.test:" + port + "/token",
		ClientID:         "outpost-client",
		Scopes:           "cal",
	})
	if err != nil {
		t.Fatalf("CreateApplication: %v", err)
	}

	_, err = svc.RefreshToken(ctx, provideroauth.RefreshRequest{
		ApplicationID: app.ID,
		Token:         provideroauth.Token{AccessToken: "old", RefreshToken: "ref"},
	})
	if !errors.Is(err, provideroauth.ErrTokenRefreshFailed) {
		t.Fatalf("SSRF blocked refresh err = %v, want ErrTokenRefreshFailed", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("private token endpoint received %d requests, want 0", hits.Load())
	}
}
