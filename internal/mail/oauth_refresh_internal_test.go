package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
)

// rotatingTokenEndpoint is a fake Microsoft token endpoint: every refresh
// issues a new access token and a new refresh token, and refuses the
// refresh token it retired with invalid_grant.
type rotatingTokenEndpoint struct {
	mu        sync.Mutex
	box       *fakemail.Account
	refresh   string
	refreshes int
}

func (e *rotatingTokenEndpoint) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	e.mu.Lock()
	defer e.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if req.ParseForm() != nil || req.PostForm.Get("grant_type") != "refresh_token" || req.PostForm.Get("refresh_token") != e.refresh {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprint(w, `{"error":"invalid_grant"}`)
		return
	}
	e.refreshes++
	access := fmt.Sprintf("access-%d", e.refreshes+1)
	e.refresh = fmt.Sprintf("refresh-%d", e.refreshes+1)
	e.box.SetAccessToken(access)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"access_token": access, "refresh_token": e.refresh, "token_type": "Bearer", "expires_in": 3600,
	})
}

// TestOAuthConcurrentSignInsRefreshOnce shows that connections which all hold
// the expired token sign in with one refresh between them. Microsoft retires
// a refresh token once it is used, so a second refresh would be refused and
// pause the account. The refresh is not taken for a Reconnect: a sync that
// started before it reports its own result, and IDLE keeps its connection.
func TestOAuthConcurrentSignInsRefreshOnce(t *testing.T) {
	t.Parallel()
	const connections = 4
	ctx := t.Context()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:       []string{"imap.example.test"},
		OAuthMechanisms: []string{fakemail.MechXOAuth2},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "never-sent-password")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	box.SetAccessToken("access-1")
	endpoint := &rotatingTokenEndpoint{box: box, refresh: "refresh-1"}
	tokenServer := httptest.NewServer(endpoint)
	t.Cleanup(tokenServer.Close)

	// The token host resolves to a public address the test dials locally;
	// nothing reaches Microsoft.
	const tokenIP = "93.184.216.35"
	mailNet := fake.ProviderNetwork(true, "imap.example.test")
	network := outbound.Network{
		RootCAs: mailNet.RootCAs,
		LookupIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			if strings.EqualFold(strings.TrimSuffix(host, "."), "oauth.example.test") {
				return []netip.Addr{netip.MustParseAddr(tokenIP)}, nil
			}
			return mailNet.LookupIP(ctx, network, host)
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if host, _, err := net.SplitHostPort(address); err == nil && host == tokenIP {
				return (&net.Dialer{}).DialContext(ctx, network, tokenServer.Listener.Addr().String())
			}
			return mailNet.Dial(ctx, network, address)
		},
	}

	dir := t.TempDir()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}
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
	svc, err := NewService(Options{Store: store, Crypto: crypt, Clock: clk, ProviderNetwork: network})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	accountID := id.MustNew(id.PrefixMailAccount)
	appID := id.MustNew(id.PrefixOAuthApp)
	now := db.FormatTime(clk.Now())
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: workspaceID, UserID: userID, CreatedAt: now}); err != nil {
			return err
		}
		if err := crypt.EnsureUserDEKTx(ctx, q, userID); err != nil {
			return err
		}
		_, err := q.CreateSyncOAuthApplication(ctx, sqlcgen.CreateSyncOAuthApplicationParams{
			ID: appID, Provider: OAuthProviderMicrosoft365, Name: "Microsoft 365",
			AuthorizationUrl: "http://oauth.example.test/authorize", TokenUrl: "http://oauth.example.test/token",
			ClientID: "outpost-client", Scopes: strings.Join(oauthMailScopes["microsoft365"], " "),
		})
		return err
	})
	if err != nil {
		t.Fatalf("seed user and OAuth application: %v", err)
	}
	cipher, err := svc.SealAccountCredentials(ctx, userID, accountID, AccountCredentials{OAuth: &OAuthToken{
		AccessToken: "access-1", RefreshToken: "refresh-1", TokenType: "Bearer", Expiry: clk.Now().Add(time.Hour),
	}})
	if err != nil {
		t.Fatalf("SealAccountCredentials: %v", err)
	}
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: accountID, WorkspaceID: workspaceID, Name: "Work", Email: "alice@example.test", Color: "blue",
			Provider: "microsoft365", Protocol: "imap", AuthKind: authKindOAuth,
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: SecurityTLS, ImapUsername: "alice@example.test",
			SmtpHost: "imap.example.test", SmtpPort: 465, SmtpSecurity: SecurityTLS, SmtpUsername: "alice@example.test",
			CredentialCipher: cipher, State: "ready", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		return q.SetMailAccountOAuthApplication(ctx, sqlcgen.SetMailAccountOAuthApplicationParams{
			OauthApplicationID: sql.NullString{String: appID, Valid: true}, WorkspaceID: workspaceID, ID: accountID,
		})
	})
	if err != nil {
		t.Fatalf("seed OAuth Mail Account: %v", err)
	}

	// Every connection loads the credentials and opens its connection while
	// the token is still good, then the token expires before any signs in.
	type conn struct {
		creds AccountCredentials
		close func()
		login func(*AccountCredentials) error
	}
	conns := make([]conn, connections)
	for i := range conns {
		creds, err := svc.AccountCredentials(ctx, workspaceID, userID, accountID)
		if err != nil {
			t.Fatalf("AccountCredentials: %v", err)
		}
		client, netConn, _, err := svc.DialAccountIMAP(ctx, workspaceID, userID, accountID)
		if err != nil {
			t.Fatalf("DialAccountIMAP: %v", err)
		}
		conns[i] = conn{
			creds: creds,
			close: func() { _ = client.Close(); _ = netConn.Close() },
			login: func(c *AccountCredentials) error { return svc.imapLogin(ctx, client, "alice@example.test", c) },
		}
		t.Cleanup(conns[i].close)
	}
	syncBefore, err := store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: workspaceID, ID: accountID})
	if err != nil {
		t.Fatalf("GetMailAccountForSync: %v", err)
	}
	idleBefore := idleKeyFor(t, store, accountID)
	clk.Advance(time.Hour)
	seenBefore := len(box.OAuthTokensSeen())

	var wg sync.WaitGroup
	errs := make([]error, connections)
	for i := range conns {
		wg.Go(func() { errs[i] = conns[i].login(&conns[i].creds) })
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("connection %d could not sign in after the token expired: %v", i, err)
		}
	}
	endpoint.mu.Lock()
	refreshes := endpoint.refreshes
	endpoint.mu.Unlock()
	if refreshes != 1 {
		t.Fatalf("refreshes for one expiry = %d, want 1", refreshes)
	}
	seen := box.OAuthTokensSeen()[seenBefore:]
	if len(seen) != connections {
		t.Fatalf("sign-ins after the expiry presented %q, want %d", seen, connections)
	}
	for _, token := range seen {
		if token != "access-2" {
			t.Fatalf("a sign-in after the expiry presented %q, want the refreshed token", token)
		}
	}
	row, err := store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if err != nil {
		t.Fatalf("GetMailAccount: %v", err)
	}
	if row.State == accountStatePaused {
		t.Fatalf("concurrent sign-ins paused the account: %q", row.LastError)
	}
	saved, err := svc.AccountCredentials(ctx, workspaceID, userID, accountID)
	if err != nil {
		t.Fatalf("AccountCredentials after the refresh: %v", err)
	}
	if saved.OAuth.AccessToken != "access-2" || saved.OAuth.RefreshToken != "refresh-2" {
		t.Fatalf("saved token = %q / %q, want the one refresh's tokens", saved.OAuth.AccessToken, saved.OAuth.RefreshToken)
	}
	if errs := fake.SASLFramingErrors(); len(errs) > 0 {
		t.Fatalf("the mail server saw badly framed sign-ins: %q", errs)
	}
	resynced, err := svc.resyncIfReconnected(ctx, jobs.RunContext{}, syncBefore)
	if err != nil {
		t.Fatalf("resyncIfReconnected: %v", err)
	}
	if resynced {
		t.Fatal("a sync that began before the token refresh took it for a Reconnect")
	}
	if after := idleKeyFor(t, store, accountID); after != idleBefore {
		t.Fatal("the token refresh would restart the account's IDLE connection")
	}
}

// TestOAuthTwoSimultaneousRefreshesSingleUpstreamRequest pins Mail's keyed
// per-account refresh lock in provideroauth: two goroutines simultaneously
// requesting an access token for the same expired Mail Account trigger exactly
// one upstream refresh request against a rotating token endpoint.
func TestOAuthTwoSimultaneousRefreshesSingleUpstreamRequest(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:       []string{"imap.example.test"},
		OAuthMechanisms: []string{fakemail.MechXOAuth2},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "never-sent-password")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	box.SetAccessToken("access-1")
	endpoint := &rotatingTokenEndpoint{box: box, refresh: "refresh-1"}
	tokenServer := httptest.NewServer(endpoint)
	t.Cleanup(tokenServer.Close)

	const tokenIP = "93.184.216.35"
	network := outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if strings.EqualFold(strings.TrimSuffix(host, "."), "oauth.example.test") {
				return []netip.Addr{netip.MustParseAddr(tokenIP)}, nil
			}
			return nil, fmt.Errorf("unexpected lookup %q", host)
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if host, _, err := net.SplitHostPort(address); err == nil && host == tokenIP {
				return (&net.Dialer{}).DialContext(ctx, network, tokenServer.Listener.Addr().String())
			}
			return nil, fmt.Errorf("unexpected dial %q", address)
		},
	}

	dir := t.TempDir()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}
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

	oauthSvc, err := provideroauth.NewService(provideroauth.Options{
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		ProviderNetwork: network,
	})
	if err != nil {
		t.Fatalf("provideroauth.NewService: %v", err)
	}
	svc, err := NewService(Options{
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		ProviderOAuth:   oauthSvc,
		ProviderNetwork: network,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	accountID := id.MustNew(id.PrefixMailAccount)
	appID := id.MustNew(id.PrefixOAuthApp)
	now := db.FormatTime(clk.Now())
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			StorageSlug: "alice", Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: workspaceID, UserID: userID, CreatedAt: now}); err != nil {
			return err
		}
		if err := crypt.EnsureUserDEKTx(ctx, q, userID); err != nil {
			return err
		}
		_, err := q.CreateSyncOAuthApplication(ctx, sqlcgen.CreateSyncOAuthApplicationParams{
			ID: appID, Provider: OAuthProviderMicrosoft365, Name: "Microsoft 365",
			AuthorizationUrl: "https://oauth.example.test/authorize", TokenUrl: "http://oauth.example.test/token",
			ClientID: "outpost-client", Scopes: strings.Join(oauthMailScopes["microsoft365"], " "),
		})
		return err
	})
	if err != nil {
		t.Fatalf("seed user and OAuth application: %v", err)
	}
	cipher, err := svc.SealAccountCredentials(ctx, userID, accountID, AccountCredentials{OAuth: &OAuthToken{
		AccessToken: "access-1", RefreshToken: "refresh-1", TokenType: "Bearer", Expiry: clk.Now().Add(time.Hour),
	}})
	if err != nil {
		t.Fatalf("SealAccountCredentials: %v", err)
	}
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: accountID, WorkspaceID: workspaceID, Name: "Work", Email: "alice@example.test", Color: "blue",
			Provider: "microsoft365", Protocol: "imap", AuthKind: authKindOAuth,
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: SecurityTLS, ImapUsername: "alice@example.test",
			SmtpHost: "imap.example.test", SmtpPort: 465, SmtpSecurity: SecurityTLS, SmtpUsername: "alice@example.test",
			CredentialCipher: cipher, State: "ready", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		return q.SetMailAccountOAuthApplication(ctx, sqlcgen.SetMailAccountOAuthApplicationParams{
			OauthApplicationID: sql.NullString{String: appID, Valid: true}, WorkspaceID: workspaceID, ID: accountID,
		})
	})
	if err != nil {
		t.Fatalf("seed OAuth Mail Account: %v", err)
	}

	credsA, err := svc.AccountCredentials(ctx, workspaceID, userID, accountID)
	if err != nil {
		t.Fatalf("AccountCredentials A: %v", err)
	}
	credsB, err := svc.AccountCredentials(ctx, workspaceID, userID, accountID)
	if err != nil {
		t.Fatalf("AccountCredentials B: %v", err)
	}
	clk.Advance(time.Hour)

	var ready sync.WaitGroup
	ready.Add(2)
	start := make(chan struct{})
	tokens := make([]string, 2)
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i, c := range []*AccountCredentials{&credsA, &credsB} {
		wg.Go(func() {
			ready.Done()
			<-start
			tokens[i], errs[i] = svc.oauthAccessToken(ctx, c, "")
		})
	}
	ready.Wait()
	close(start)
	wg.Wait()

	for i := range 2 {
		if errs[i] != nil {
			t.Fatalf("goroutine %d oauthAccessToken failed: %v", i, errs[i])
		}
		if tokens[i] != "access-2" {
			t.Fatalf("goroutine %d token = %q, want access-2", i, tokens[i])
		}
	}
	endpoint.mu.Lock()
	refreshes := endpoint.refreshes
	endpoint.mu.Unlock()
	if refreshes != 1 {
		t.Fatalf("upstream token refresh requests = %d, want 1", refreshes)
	}
	saved, err := svc.AccountCredentials(ctx, workspaceID, userID, accountID)
	if err != nil {
		t.Fatalf("AccountCredentials after refresh: %v", err)
	}
	if saved.OAuth.AccessToken != "access-2" || saved.OAuth.RefreshToken != "refresh-2" {
		t.Fatalf("saved credentials = %+v, want access-2 / refresh-2", saved.OAuth)
	}
}

func idleKeyFor(t *testing.T, store *db.Store, accountID string) string {
	t.Helper()
	rows, err := store.Queries().ListIdleMailAccounts(t.Context())
	if err != nil {
		t.Fatalf("ListIdleMailAccounts: %v", err)
	}
	for _, row := range rows {
		if row.ID == accountID {
			return idleKey(row)
		}
	}
	t.Fatalf("account %s is not listed for IDLE", accountID)
	return ""
}
