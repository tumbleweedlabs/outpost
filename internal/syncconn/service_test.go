package syncconn_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

const (
	testPublicURL  = "https://outpost.example.test"
	testProviderIP = "93.184.216.34"
	testDAVHost    = "dav.example.test"
	testFeedHost   = "feed.example.test"
	testOAuthHost  = "oauth.example.test"
)

// outboxHolder breaks the construction cycle between Calendar/Contacts and
// syncconn.Service in tests, mirroring internal/app/syncconn_adapters.go.
type outboxHolder struct {
	svc *syncconn.Service
}

func (h *outboxHolder) OnEventUpsertTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	return h.svc.OnEventUpsertTx(ctx, q, event)
}
func (h *outboxHolder) OnEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	return h.svc.OnEventDeleteTx(ctx, q, event)
}
func (h *outboxHolder) EventSyncStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, eventID string) (string, string, error) {
	return h.svc.EventSyncStateTx(ctx, q, workspaceID, eventID)
}
func (h *outboxHolder) HasPendingEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, eventID string) (bool, error) {
	return h.svc.HasPendingEventDeleteTx(ctx, q, workspaceID, calendarID, eventID)
}
func (h *outboxHolder) OnContactUpsertTx(ctx context.Context, q *sqlcgen.Queries, c sqlcgen.Contact) error {
	return h.svc.OnContactUpsertTx(ctx, q, c)
}
func (h *outboxHolder) OnContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, c sqlcgen.Contact) error {
	return h.svc.OnContactDeleteTx(ctx, q, c)
}
func (h *outboxHolder) HasPendingContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, contactID string) (bool, error) {
	return h.svc.HasPendingContactDeleteTx(ctx, q, workspaceID, bookID, contactID)
}
func (h *outboxHolder) OnGroupUpsertTx(ctx context.Context, q *sqlcgen.Queries, g sqlcgen.ContactGroup) error {
	return h.svc.OnGroupUpsertTx(ctx, q, g)
}
func (h *outboxHolder) OnGroupDeleteTx(ctx context.Context, q *sqlcgen.Queries, g sqlcgen.ContactGroup) error {
	return h.svc.OnGroupDeleteTx(ctx, q, g)
}

type noopInvitationMailer struct{}

func (noopInvitationMailer) SenderTx(context.Context, *sqlcgen.Queries, string, string, string) (calendar.InvitationSender, error) {
	return calendar.InvitationSender{}, calendar.ErrSenderNotFound
}
func (noopInvitationMailer) QueueOrganizerMessageTx(context.Context, *sqlcgen.Queries, calendar.OrganizerMessage) error {
	return nil
}
func (noopInvitationMailer) QueueInvitationReplyTx(context.Context, *sqlcgen.Queries, calendar.InvitationReplyMessage) error {
	return nil
}

type noopFeedFetcher struct{}

func (noopFeedFetcher) FetchFeed(context.Context, outbound.Policy, *url.URL, calendar.FeedValidators) (calendar.Feed, error) {
	return calendar.Feed{}, nil
}

type noopContactsJobQueue struct{}

func (noopContactsJobQueue) EnqueueImportTx(context.Context, *sqlcgen.Queries, string, string, []byte) (string, error) {
	return "", nil
}
func (noopContactsJobQueue) RegisterImportJob(string, func(context.Context, contacts.ImportJobRun) error) error {
	return nil
}

type testEnv struct {
	t           *testing.T
	ctx         context.Context
	store       *db.Store
	crypto      *crypto.Service
	jobs        *jobs.Manager
	oauth       *provideroauth.Service
	cal         *calendar.Service
	contacts    *contacts.Service
	svc         *syncconn.Service
	clk         *clock.FakeClock
	userID      string
	workspaceID string
	principal   *authctx.Principal
	admin       *authctx.Principal
	jobNotifyMu sync.Mutex
	jobNotifyCh chan struct{}
	statusMu    sync.Mutex
	statuses    []string
	activityCal int64
	activityCon int64
	activityErr int64
}

var migratedDBTemplate = sync.OnceValues(func() ([]byte, error) {
	dir, err := os.MkdirTemp("", "outpost-syncconn-db-")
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

func openMigratedStore(t *testing.T, dir string, clk clock.Clock) *db.Store {
	t.Helper()
	data, err := migratedDBTemplate()
	if err != nil {
		t.Fatalf("build migrated db template: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "outpost.db"), data, 0o600); err != nil {
		t.Fatalf("seed migrated db: %v", err)
	}
	store, err := db.Open(context.Background(), db.OpenOptions{
		DataDir: dir,
		Clock:   clk,
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func makeTestTLSServer(t *testing.T, handler http.Handler, hosts ...string) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate test key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: hosts[0]},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		DNSNames:              hosts,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("create test cert: %v", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("parse test cert: %v", err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	srv := httptest.NewUnstartedServer(handler)
	srv.TLS = &tls.Config{
		Certificates: []tls.Certificate{{
			Certificate: [][]byte{der},
			PrivateKey:  key,
		}},
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv, pool
}

func newTestEnv(t *testing.T, routes map[string]http.Handler) *testEnv {
	t.Helper()
	return newTestEnvWithPublicURL(t, testPublicURL, routes)
}

func newTestEnvWithPublicURL(t *testing.T, publicURL string, routes map[string]http.Handler) *testEnv {
	t.Helper()
	ctx := context.Background()
	clk := clock.NewFake(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
	dir := t.TempDir()
	store := openMigratedStore(t, dir, clk)

	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dir, true)
	if err != nil {
		t.Fatalf("load key ring: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("new crypto service: %v", err)
	}
	t.Cleanup(func() { cryptoSvc.Close() })
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("ensure instance DEK: %v", err)
	}

	// Provision one active User + Workspace + User DEK.
	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(clk.Now())
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			StorageSlug: "alice", Status: "active", IsAdmin: 1, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return cryptoSvc.EnsureUserDEKTx(ctx, q, userID)
	})
	if err != nil {
		t.Fatalf("seed user/workspace: %v", err)
	}

	// Route test hosts over an in-memory TLS httptest server with public-IP DNS
	// resolution so outbound SSRF checks pass without touching the network.
	var providerNet outbound.Network
	if len(routes) > 0 {
		mux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			host := r.Host
			if h, _, err := net.SplitHostPort(host); err == nil {
				host = h
			}
			if handler, ok := routes[strings.ToLower(host)]; ok {
				handler.ServeHTTP(w, r)
				return
			}
			http.NotFound(w, r)
		})
		hosts := make([]string, 0, len(routes))
		for h := range routes {
			hosts = append(hosts, h)
		}
		srv, pool := makeTestTLSServer(t, mux, hosts...)
		providerNet = outbound.Network{
			LookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr(testProviderIP)}, nil
			},
			Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
			},
			RootCAs: pool,
		}
	}

	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_PUBLIC_URL": publicURL,
		"OUTPOST_DATA_DIR":   t.TempDir(),
	}})
	if err != nil {
		t.Fatalf("resolve config: %v", err)
	}
	cfgFn := func() *config.Config { return cfg }
	allowAuth := func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil }

	oauthSvc, err := provideroauth.NewService(provideroauth.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             clk,
		Config:            cfgFn,
		ProviderNetwork:   providerNet,
		AuthorizeMutation: allowAuth,
	})
	if err != nil {
		t.Fatalf("new provideroauth: %v", err)
	}

	jobsMgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         clk,
		LeaseDuration: 30 * time.Second,
		BaseBackoff:   time.Second,
	})
	if err != nil {
		t.Fatalf("new jobs manager: %v", err)
	}
	env := &testEnv{
		t:           t,
		ctx:         t.Context(),
		store:       store,
		crypto:      cryptoSvc,
		jobs:        jobsMgr,
		oauth:       oauthSvc,
		clk:         clk,
		userID:      userID,
		workspaceID: workspaceID,
		jobNotifyCh: make(chan struct{}),
		principal:   &authctx.Principal{UserID: userID, WorkspaceID: workspaceID},
		admin:       &authctx.Principal{UserID: userID, WorkspaceID: workspaceID, IsAdmin: true},
	}
	jobsMgr.SetOnJobUpdated(func(jobs.Job) {
		env.jobNotifyMu.Lock()
		close(env.jobNotifyCh)
		env.jobNotifyCh = make(chan struct{})
		env.jobNotifyMu.Unlock()
	})

	holder := &outboxHolder{}
	calSvc, err := calendar.NewService(calendar.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		Clock:             clk,
		AuthorizeMutation: allowAuth,
		ProviderOutbox:    holder,
		InvitationMailer:  noopInvitationMailer{},
		FeedFetcher:       noopFeedFetcher{},
		ProviderNetwork:   providerNet,
		OnWorkspaceChange: func(wsync.Change) {},
		OnSyncStatus:      func(string, string, string, string) {},
		OnSyncActivity:    func(int64, int64) {},
	})
	if err != nil {
		t.Fatalf("new calendar service: %v", err)
	}
	contactsSvc, err := contacts.NewService(contacts.Options{
		Store:             store,
		Jobs:              noopContactsJobQueue{},
		Clock:             clk,
		AuthorizeMutation: allowAuth,
		ProviderOutbox:    holder,
		OnWorkspaceChange: func(wsync.Change) {},
	})
	if err != nil {
		t.Fatalf("new contacts service: %v", err)
	}
	env.cal = calSvc
	env.contacts = contactsSvc

	svc, err := syncconn.NewService(syncconn.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Jobs:              jobsMgr,
		ProviderOAuth:     oauthSvc,
		Calendar:          calSvc,
		Contacts:          contactsSvc,
		Config:            cfgFn,
		Clock:             clk,
		AuthorizeMutation: allowAuth,
		ProviderNetwork:   providerNet,
		OnSyncStatus: func(_, connID, state, _ string) {
			env.statusMu.Lock()
			env.statuses = append(env.statuses, connID+":"+state)
			env.statusMu.Unlock()
		},
		OnSyncActivity: func(calItems, conItems, errs int64) {
			env.statusMu.Lock()
			env.activityCal += calItems
			env.activityCon += conItems
			env.activityErr += errs
			env.statusMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("new syncconn service: %v", err)
	}
	holder.svc = svc
	env.svc = svc
	svc.RegisterOAuthCompleter()
	if err := svc.RegisterJobs(jobsMgr); err != nil {
		t.Fatalf("register syncconn jobs: %v", err)
	}
	if err := calSvc.RegisterJobs(jobsMgr); err != nil {
		t.Fatalf("register calendar jobs: %v", err)
	}
	if err := jobsMgr.Start(context.Background()); err != nil {
		t.Fatalf("start jobs manager: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = jobsMgr.Shutdown(shutdownCtx)
	})
	return env
}

// waitForJob waits on observable jobs.Manager update broadcasts until jobID
// reaches a terminal status. Never uses time.Sleep or fixed wall-clock deadlines.
func (e *testEnv) waitForJob(jobID string) jobs.Job {
	e.t.Helper()
	isTerminal := func(s jobs.Status) bool {
		return s == jobs.StatusSucceeded || s == jobs.StatusFailed || s == jobs.StatusCancelled
	}
	for {
		e.jobNotifyMu.Lock()
		ch := e.jobNotifyCh
		e.jobNotifyMu.Unlock()
		if j, err := e.jobs.GetJobForWorkspace(e.ctx, jobID, e.workspaceID); err == nil && isTerminal(j.Status) {
			return j
		}
		select {
		case <-ch:
		case <-e.ctx.Done():
			j, _ := e.jobs.GetJobForWorkspace(context.Background(), jobID, e.workspaceID)
			e.t.Fatalf("context canceled waiting for job %s (last status=%s, last_error=%v)", jobID, j.Status, j.LastError)
		}
	}
}

func (e *testEnv) pushCount(collectionID string) int {
	e.t.Helper()
	pushes, err := e.store.Queries().ListCollectionPushes(e.ctx, collectionID)
	if err != nil {
		e.t.Fatalf("list pushes: %v", err)
	}
	return len(pushes)
}

func TestNewServiceValidation(t *testing.T) {
	t.Parallel()
	if _, err := syncconn.NewService(syncconn.Options{}); err == nil {
		t.Fatal("expected error for empty Options")
	}
}

func TestCredentialSealingPreservesPurpose(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t, nil)

	want := syncconn.Credential{
		Username:     "alice@example.test",
		Password:     "app-secret-pw",
		AccessToken:  "tok-1",
		RefreshToken: "ref-1",
		TokenType:    "Bearer",
		Scope:        "calendar contacts",
	}
	recordID := id.MustNew(id.PrefixSyncConnection)
	cipher, err := env.svc.SealCredential(env.ctx, env.userID, recordID, syncconn.CredentialPurpose, want)
	if err != nil {
		t.Fatalf("seal credential: %v", err)
	}
	if syncconn.CredentialPurpose != "dav_connection_credentials" {
		t.Fatalf("persisted AEAD purpose changed: got %q", syncconn.CredentialPurpose)
	}
	// Verify raw decryption directly with the persisted purpose string.
	raw, err := env.crypto.DecryptForUser(env.ctx, env.userID, recordID, "dav_connection_credentials", cipher)
	if err != nil {
		t.Fatalf("direct decrypt with persisted purpose failed: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal raw credential JSON: %v", err)
	}
	if decoded["username"] != want.Username || decoded["password"] != want.Password {
		t.Fatalf("unexpected JSON keys/values: %#v", decoded)
	}
	got, err := env.svc.OpenCredential(env.ctx, env.userID, recordID, syncconn.CredentialPurpose, cipher)
	if err != nil {
		t.Fatalf("open credential: %v", err)
	}
	if got != want {
		t.Fatalf("round-trip mismatch: got %+v, want %+v", got, want)
	}
}

func TestSyncConnectionCRUDAndProviderSettings(t *testing.T) {
	t.Parallel()
	const sampleICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:feed-ev-1@example.test\r\nDTSTAMP:20260601T120000Z\r\n" +
		"DTSTART:20260602T100000Z\r\nDTEND:20260602T110000Z\r\nSUMMARY:Feed Event\r\nEND:VEVENT\r\n" +
		"END:VCALENDAR\r\n"

	feedHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/calendar")
		w.Header().Set("ETag", `"feed-v1"`)
		_, _ = io.WriteString(w, sampleICS)
	})
	env := newTestEnv(t, map[string]http.Handler{testFeedHost: feedHandler})

	// Provider settings get + ETag + validation + update.
	settingsRes, err := env.svc.GetProviderSettings(env.ctx)
	if err != nil {
		t.Fatalf("get provider settings: %v", err)
	}
	badIdle, active := int64(2), int64(10)
	if _, err := env.svc.UpdateProviderSettings(env.ctx, env.admin, settingsRes.ETag, syncconn.ProviderSettingsInput{
		FeedPollMinutes: 30, ActivePollMinutes: &active, IdlePollMinutes: &badIdle, PrivateOrigins: []string{},
	}); err == nil {
		t.Fatal("expected error when idle < active")
	}
	goodIdle := int64(20)
	updatedSettings, err := env.svc.UpdateProviderSettings(env.ctx, env.admin, settingsRes.ETag, syncconn.ProviderSettingsInput{
		FeedPollMinutes: 30, ActivePollMinutes: &active, IdlePollMinutes: &goodIdle, PrivateOrigins: []string{"https://home.local"},
	})
	if err != nil {
		t.Fatalf("update provider settings: %v", err)
	}
	if updatedSettings.Settings.FeedPollMinutes != 30 || len(updatedSettings.Settings.PrivateOrigins) != 1 {
		t.Fatalf("unexpected settings: %+v", updatedSettings.Settings)
	}
	// Stale ETag must fail with 412.
	if _, err := env.svc.UpdateProviderSettings(env.ctx, env.admin, settingsRes.ETag, syncconn.ProviderSettingsInput{
		FeedPollMinutes: 15, PrivateOrigins: []string{},
	}); err == nil {
		t.Fatal("expected precondition failure on stale ETag")
	}

	// Test + create iCal subscription.
	feedURL := "https://" + testFeedHost + "/holidays.ics"
	count, err := env.svc.TestCalendarSubscription(env.ctx, env.principal, feedURL)
	if err != nil {
		t.Fatalf("test feed: %v", err)
	}
	if count != 1 {
		t.Fatalf("feed event count = %d, want 1", count)
	}

	var jobID string
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		jobID, err = env.svc.CreateCalendarSubscriptionTx(ctx, q, env.principal, feedURL, "Holidays")
		return err
	})
	if err != nil {
		t.Fatalf("create subscription: %v", err)
	}
	if j := env.waitForJob(jobID); j.Status != jobs.StatusSucceeded {
		t.Fatalf("initial feed sync status=%s err=%v", j.Status, j.LastError)
	}

	page, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 50)
	if err != nil {
		t.Fatalf("list connections: %v", err)
	}
	if len(page.Items) != 1 || page.Items[0].Name != "Holidays" {
		t.Fatalf("unexpected connections: %+v", page.Items)
	}
	connID := page.Items[0].ID

	// Refresh queues a new job.
	refreshJob, err := env.svc.RefreshConnection(env.ctx, env.principal, connID)
	if err != nil {
		t.Fatalf("refresh connection: %v", err)
	}
	if j := env.waitForJob(refreshJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("refresh job status=%s err=%v", j.Status, j.LastError)
	}

	// Disconnect preview + mismatch guard + keep_copies=false removal.
	preview, err := env.svc.PreviewDisconnect(env.ctx, env.workspaceID, connID)
	if err != nil {
		t.Fatalf("preview disconnect: %v", err)
	}
	if err := env.svc.DisconnectConnection(env.ctx, env.principal, connID, preview.Events+1, 0, false); err == nil {
		t.Fatal("expected 409 disconnect_count_changed")
	}
	if err := env.svc.DisconnectConnection(env.ctx, env.principal, connID, preview.Events, 0, false); err != nil {
		t.Fatalf("disconnect connection: %v", err)
	}
	afterPage, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 50)
	if err != nil || len(afterPage.Items) != 0 {
		t.Fatalf("expected 0 connections after disconnect, got %+v (err=%v)", afterPage.Items, err)
	}
}

// fakeDAVServer serves minimal CalDAV and CardDAV endpoints for testing
// discovery, pull, conditional PUT/DELETE push, 412 conflicts, and empty guard.
type fakeDAVServer struct {
	mu          sync.Mutex
	wantAuth    string // expected Authorization header
	calObjects  map[string]fakeDAVItem
	cardObjects map[string]fakeDAVItem
	calCTag     string
	cardCTag    string
	puts        int
	deletes     int
	nextETag    int
}

type fakeDAVItem struct {
	etag string
	data string
}

func newFakeDAVServer(wantAuth string) *fakeDAVServer {
	return &fakeDAVServer{
		wantAuth:    wantAuth,
		calObjects:  make(map[string]fakeDAVItem),
		cardObjects: make(map[string]fakeDAVItem),
		calCTag:     "cal-ctag-1",
		cardCTag:    "card-ctag-1",
	}
}

func (f *fakeDAVServer) putCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.puts
}

func (f *fakeDAVServer) calData(href string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calObjects[href].data
}

func (f *fakeDAVServer) cardData(href string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cardObjects[href].data
}

func (f *fakeDAVServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()

	if f.wantAuth != "" && r.Header.Get("Authorization") != f.wantAuth {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	body, _ := io.ReadAll(r.Body)
	path := r.URL.Path

	switch r.Method {
	case "PROPFIND":
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.WriteHeader(http.StatusMultiStatus)
		switch path {
		case "/", "/dav/":
			_, _ = io.WriteString(w, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/</D:href><D:propstat><D:prop><D:current-user-principal><D:href>/principal/</D:href></D:current-user-principal></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`)
		case "/principal/":
			_, _ = io.WriteString(w, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CR="urn:ietf:params:xml:ns:carddav"><D:response><D:href>/principal/</D:href><D:propstat><D:prop><C:calendar-home-set><D:href>/calendars/</D:href></C:calendar-home-set><CR:addressbook-home-set><D:href>/addressbooks/</D:href></CR:addressbook-home-set></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`)
		case "/calendars/":
			_, _ = fmt.Fprintf(w, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/" xmlns:A="http://apple.com/ns/ical/">`+
				`<D:response><D:href>/calendars/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`+
				`<D:response><D:href>/calendars/work/</D:href><D:propstat><D:prop>`+
				`<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>`+
				`<D:displayname>Work</D:displayname><A:calendar-color>#3366CCFF</A:calendar-color>`+
				`<CS:getctag>%s</CS:getctag>`+
				`<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>`+
				`<D:current-user-privilege-set><D:privilege><D:read/></D:privilege><D:privilege><D:write/></D:privilege></D:current-user-privilege-set>`+
				`</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`, f.calCTag)
		case "/addressbooks/":
			_, _ = fmt.Fprintf(w, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:CR="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">`+
				`<D:response><D:href>/addressbooks/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`+
				`<D:response><D:href>/addressbooks/team/</D:href><D:propstat><D:prop>`+
				`<D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype>`+
				`<D:displayname>Team</D:displayname><CS:getctag>%s</CS:getctag>`+
				`<D:current-user-privilege-set><D:privilege><D:read/></D:privilege><D:privilege><D:write/></D:privilege></D:current-user-privilege-set>`+
				`</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`, f.cardCTag)
		case "/calendars/work/":
			var sb strings.Builder
			sb.WriteString(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">`)
			sb.WriteString(`<D:response><D:href>/calendars/work/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`)
			for href, item := range f.calObjects {
				fmt.Fprintf(&sb, `<D:response><D:href>%s</D:href><D:propstat><D:prop><D:getetag>%s</D:getetag><D:getcontenttype>text/calendar</D:getcontenttype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`, href, xmlEscape(item.etag))
			}
			sb.WriteString(`</D:multistatus>`)
			_, _ = io.WriteString(w, sb.String())
		case "/addressbooks/team/":
			var sb strings.Builder
			sb.WriteString(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">`)
			sb.WriteString(`<D:response><D:href>/addressbooks/team/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`)
			for href, item := range f.cardObjects {
				fmt.Fprintf(&sb, `<D:response><D:href>%s</D:href><D:propstat><D:prop><D:getetag>%s</D:getetag><D:getcontenttype>text/vcard</D:getcontenttype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`, href, xmlEscape(item.etag))
			}
			sb.WriteString(`</D:multistatus>`)
			_, _ = io.WriteString(w, sb.String())
		default:
			w.WriteHeader(http.StatusNotFound)
		}

	case "REPORT":
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.WriteHeader(http.StatusMultiStatus)
		reqText := string(body)
		isCard := strings.HasPrefix(path, "/addressbooks/")
		var sb strings.Builder
		if isCard {
			sb.WriteString(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:CR="urn:ietf:params:xml:ns:carddav">`)
			for href, item := range f.cardObjects {
				if strings.Contains(reqText, href) {
					fmt.Fprintf(&sb, `<D:response><D:href>%s</D:href><D:propstat><D:prop><D:getetag>%s</D:getetag><CR:address-data>%s</CR:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
						href, xmlEscape(item.etag), xmlEscape(item.data))
				}
			}
		} else {
			sb.WriteString(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">`)
			for href, item := range f.calObjects {
				if strings.Contains(reqText, href) {
					fmt.Fprintf(&sb, `<D:response><D:href>%s</D:href><D:propstat><D:prop><D:getetag>%s</D:getetag><C:calendar-data>%s</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
						href, xmlEscape(item.etag), xmlEscape(item.data))
				}
			}
		}
		sb.WriteString(`</D:multistatus>`)
		_, _ = io.WriteString(w, sb.String())

	case http.MethodPut:
		f.puts++
		store := f.calObjects
		isCard := strings.HasPrefix(path, "/addressbooks/")
		if isCard {
			store = f.cardObjects
		}
		cur, exists := store[path]
		ifMatch := r.Header.Get("If-Match")
		ifNoneMatch := r.Header.Get("If-None-Match")
		if ifNoneMatch == "*" && exists {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		if ifMatch != "" && (!exists || cur.etag != ifMatch) {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		f.nextETag++
		etag := fmt.Sprintf(`"etag-%d"`, f.nextETag)
		store[path] = fakeDAVItem{etag: etag, data: string(body)}
		if isCard {
			f.cardCTag = fmt.Sprintf("card-ctag-%d", f.nextETag)
		} else {
			f.calCTag = fmt.Sprintf("cal-ctag-%d", f.nextETag)
		}
		w.Header().Set("ETag", etag)
		if exists {
			w.WriteHeader(http.StatusNoContent)
		} else {
			w.WriteHeader(http.StatusCreated)
		}

	case http.MethodDelete:
		f.deletes++
		store := f.calObjects
		isCard := strings.HasPrefix(path, "/addressbooks/")
		if isCard {
			store = f.cardObjects
		}
		cur, exists := store[path]
		if !exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if ifMatch := r.Header.Get("If-Match"); ifMatch != "" && cur.etag != ifMatch {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		delete(store, path)
		f.nextETag++
		if isCard {
			f.cardCTag = fmt.Sprintf("card-ctag-%d", f.nextETag)
		} else {
			f.calCTag = fmt.Sprintf("cal-ctag-%d", f.nextETag)
		}
		w.WriteHeader(http.StatusNoContent)

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func xmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	return r.Replace(s)
}

func basicHeader(user, pass string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
}

func makeEventICS(uid, summary string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:" + uid + "\r\nDTSTAMP:20260601T120000Z\r\n" +
		"DTSTART:20260605T090000Z\r\nDTEND:20260605T100000Z\r\n" +
		"SUMMARY:" + summary + "\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
}

func makeContactVCF(uid, fn string) string {
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + fn + "\r\nN:" + fn + ";;;;\r\nEND:VCARD\r\n"
}

func TestCalDAVPullPushNoEchoAndConflicts(t *testing.T) {
	t.Parallel()
	davSrv := newFakeDAVServer(basicHeader("alice", "pw1"))
	davSrv.calObjects["/calendars/work/ev1.ics"] = fakeDAVItem{
		etag: `"v1"`,
		data: makeEventICS("cal-ev-1@example.test", "Remote Standup"),
	}
	env := newTestEnv(t, map[string]http.Handler{testDAVHost: davSrv})

	in := syncconn.AccountInput{
		Provider:  providersync.ProviderGeneric,
		ServerURL: "https://" + testDAVHost + "/",
		Username:  "alice",
		Password:  "pw1",
	}
	found, err := env.svc.DiscoverCalDAV(env.ctx, env.principal, in)
	if err != nil {
		t.Fatalf("discover caldav: %v", err)
	}
	if len(found.Calendars) != 1 || found.Calendars[0].Name != "Work" {
		t.Fatalf("unexpected discovered calendars: %+v", found.Calendars)
	}

	var initJob string
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		account, err := env.svc.ReadAccountTx(ctx, q, env.workspaceID, env.userID, in)
		if err != nil {
			return err
		}
		initJob, err = env.svc.ConnectAccountTx(ctx, q, env.principal, syncconn.KindDAV, account, found.Calendars, nil)
		return err
	})
	if err != nil {
		t.Fatalf("connect caldav: %v", err)
	}
	if j := env.waitForJob(initJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("initial caldav sync failed: status=%s err=%v", j.Status, j.LastError)
	}

	// Verify event pulled and ZERO pushes echoed back (OriginProviderMirror invariant).
	conns, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 50)
	if err != nil || len(conns.Items) != 1 {
		t.Fatalf("list connections: %+v err=%v", conns.Items, err)
	}
	conn := conns.Items[0]
	var workCol syncconn.CollectionResource
	for _, c := range conn.Collections {
		if c.Pillar == "calendar" && c.Followed {
			workCol = c
		}
	}
	if workCol.ID == "" || workCol.CalendarID == "" || !workCol.Writable {
		t.Fatalf("expected writable followed calendar collection, got %+v", workCol)
	}
	if pushes := env.pushCount(workCol.ID); pushes != 0 {
		t.Fatalf("provider pull echoed %d pushes back to outbox (want 0)", pushes)
	}
	if davSrv.putCount() != 0 {
		t.Fatalf("expected 0 PUTs during pull, got %d", davSrv.putCount())
	}

	eventsPage, err := env.cal.ListEvents(env.ctx, env.workspaceID, "", 50)
	if err != nil || len(eventsPage.Items) != 1 || eventsPage.Items[0].Summary != "Remote Standup" {
		t.Fatalf("unexpected pulled events: %+v err=%v", eventsPage.Items, err)
	}
	evID := eventsPage.Items[0].ID
	evETag := eventsPage.Items[0].ETag

	// Local edit via calendar.Service flows through syncconn.Service (ProviderOutbox).
	newSummary := "Local Renamed Standup"
	updated, err := env.cal.EditEvent(env.ctx, env.principal, calendar.OriginUser(env.userID, calendar.InvitationOptions{}),
		evID, evETag, calendar.EventScope{}, calendar.Fields{Summary: &newSummary}, nil)
	if err != nil {
		t.Fatalf("edit event: %v", err)
	}
	// Wait for the enqueued sync job to push the edit upstream.
	connRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job enqueued by outbox: row=%+v err=%v", connRow, err)
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("push job failed: status=%s err=%v", j.Status, j.LastError)
	}
	if davSrv.putCount() != 1 {
		t.Fatalf("expected 1 PUT on upstream, got %d", davSrv.putCount())
	}
	if !strings.Contains(davSrv.calData("/calendars/work/ev1.ics"), "Local Renamed Standup") {
		t.Fatalf("upstream did not receive local edit: %s", davSrv.calData("/calendars/work/ev1.ics"))
	}

	// Simulate remote concurrent edit, then edit locally -> 412 -> Sync Conflict.
	davSrv.mu.Lock()
	davSrv.calObjects["/calendars/work/ev1.ics"] = fakeDAVItem{
		etag: `"v-remote-conflict"`,
		data: makeEventICS("cal-ev-1@example.test", "Remote Winner"),
	}
	davSrv.calCTag = "cal-ctag-conflict"
	davSrv.mu.Unlock()

	localConflictSummary := "Local Conflict Edit"
	_, err = env.cal.EditEvent(env.ctx, env.principal, calendar.OriginUser(env.userID, calendar.InvitationOptions{}),
		updated.ID, calendar.CollectionETag(updated.ID, updated.Version), calendar.EventScope{}, calendar.Fields{Summary: &localConflictSummary}, nil)
	if err != nil {
		t.Fatalf("local conflicting edit: %v", err)
	}
	connRow, err = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job for conflicting push")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("conflict sync job failed: status=%s err=%v", j.Status, j.LastError)
	}

	// Remote copy must now be live locally, with 0 pending pushes and 1 Sync Conflict.
	if env.pushCount(workCol.ID) != 0 {
		t.Fatalf("expected 0 pushes after conflict settled")
	}
	conflictsPage, err := env.svc.ListConflicts(env.ctx, env.workspaceID, conn.ID, "", 50)
	if err != nil || len(conflictsPage.Items) != 1 {
		t.Fatalf("expected 1 sync conflict, got %+v (err=%v)", conflictsPage.Items, err)
	}
	conflictID := conflictsPage.Items[0].ID
	doc, conflictETag, err := env.svc.GetConflict(env.ctx, env.workspaceID, conflictID)
	if err != nil {
		t.Fatalf("get conflict: %v", err)
	}
	if doc.Reason != syncconn.ConflictChanged || !doc.Writable || len(doc.Changes) == 0 {
		t.Fatalf("unexpected conflict doc: %+v", doc)
	}

	// OverwriteRemoteConflict re-queues local edit and uploads it over the remote copy.
	if err := env.svc.OverwriteRemoteConflict(env.ctx, env.principal, conflictID, conflictETag); err != nil {
		t.Fatalf("overwrite remote conflict: %v", err)
	}
	connRow, err = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected push job after overwrite")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("overwrite push job failed: status=%s err=%v", j.Status, j.LastError)
	}
	if !strings.Contains(davSrv.calData("/calendars/work/ev1.ics"), "Local Conflict Edit") {
		t.Fatalf("upstream did not receive overwrite: %s", davSrv.calData("/calendars/work/ev1.ics"))
	}

	// Empty-collection guard: provider suddenly reports 0 events -> StateEmptyGuard, then AllowCollectionEmpty clears it.
	davSrv.mu.Lock()
	delete(davSrv.calObjects, "/calendars/work/ev1.ics")
	davSrv.calCTag = "cal-ctag-empty"
	davSrv.mu.Unlock()

	emptyJob, err := env.svc.RefreshConnection(env.ctx, env.principal, conn.ID)
	if err != nil {
		t.Fatalf("refresh for empty guard: %v", err)
	}
	if j := env.waitForJob(emptyJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("empty-guard sync failed: %s %v", j.Status, j.LastError)
	}
	colRow, err := env.store.Queries().GetDAVCollection(env.ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: env.workspaceID, ID: workCol.ID})
	if err != nil || colRow.State != syncconn.StateEmptyGuard {
		t.Fatalf("expected empty_guard state, got %q (err=%v)", colRow.State, err)
	}
	allowJob, err := env.svc.AllowCollectionEmpty(env.ctx, env.principal, workCol.ID)
	if err != nil {
		t.Fatalf("allow empty: %v", err)
	}
	if j := env.waitForJob(allowJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("allow-empty sync failed: %s %v", j.Status, j.LastError)
	}
	eventsAfterEmpty, err := env.cal.ListEvents(env.ctx, env.workspaceID, "", 50)
	if err != nil || len(eventsAfterEmpty.Items) != 0 {
		t.Fatalf("expected 0 events after allow-empty, got %+v (err=%v)", eventsAfterEmpty.Items, err)
	}

	// Toggle DAV exposure, read-only, conflict policy, and password reauthorization.
	if err := env.svc.SetCollectionDAVExposure(env.ctx, env.principal, workCol.ID, true); err != nil {
		t.Fatalf("set DAV exposure: %v", err)
	}
	if err := env.svc.SetConnectionReadOnly(env.ctx, env.principal, conn.ID, true); err != nil {
		t.Fatalf("set connection read-only: %v", err)
	}
	if err := env.svc.SetConflictPolicy(env.ctx, env.principal, conn.ID, syncconn.PolicyRemoteWins); err != nil {
		t.Fatalf("set conflict policy: %v", err)
	}
	davSrv.mu.Lock()
	davSrv.wantAuth = basicHeader("alice", "pw2")
	davSrv.mu.Unlock()
	reauthJob, err := env.svc.ReauthorizePassword(env.ctx, env.principal, conn.ID, "alice", "pw2")
	if err != nil {
		t.Fatalf("reauthorize password: %v", err)
	}
	if j := env.waitForJob(reauthJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("reauth sync failed: %s %v", j.Status, j.LastError)
	}
}

func TestCardDAVPullPushNoEchoAndContactConflicts(t *testing.T) {
	t.Parallel()
	davSrv := newFakeDAVServer(basicHeader("alice", "pw1"))
	davSrv.cardObjects["/addressbooks/team/bob.vcf"] = fakeDAVItem{
		etag: `"card-v1"`,
		data: makeContactVCF("urn:uuid:bob-uid-1", "Bob Remote"),
	}
	env := newTestEnv(t, map[string]http.Handler{testDAVHost: davSrv})

	in := syncconn.AccountInput{
		Provider:  providersync.ProviderGeneric,
		ServerURL: "https://" + testDAVHost + "/",
		Username:  "alice",
		Password:  "pw1",
	}
	found, err := env.svc.DiscoverCalDAV(env.ctx, env.principal, in)
	if err != nil {
		t.Fatalf("discover carddav: %v", err)
	}
	if len(found.AddressBooks) != 1 || found.AddressBooks[0].Name != "Team" {
		t.Fatalf("unexpected address books: %+v", found.AddressBooks)
	}

	var initJob string
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		account, err := env.svc.ReadAccountTx(ctx, q, env.workspaceID, env.userID, in)
		if err != nil {
			return err
		}
		initJob, err = env.svc.ConnectAccountTx(ctx, q, env.principal, syncconn.KindDAV, account, nil, found.AddressBooks)
		return err
	})
	if err != nil {
		t.Fatalf("connect carddav: %v", err)
	}
	if j := env.waitForJob(initJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("initial carddav sync failed: status=%s err=%v", j.Status, j.LastError)
	}

	conns, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 50)
	if err != nil || len(conns.Items) != 1 {
		t.Fatalf("list connections: %+v err=%v", conns.Items, err)
	}
	conn := conns.Items[0]
	var teamCol syncconn.CollectionResource
	for _, c := range conn.Collections {
		if c.Pillar == "contacts" && c.Followed {
			teamCol = c
		}
	}
	if teamCol.ID == "" || teamCol.AddressBookID == "" || !teamCol.Writable {
		t.Fatalf("expected writable followed address book collection, got %+v", teamCol)
	}
	// Pull must never echo pushes back to dav_pushes.
	if pushes := env.pushCount(teamCol.ID); pushes != 0 {
		t.Fatalf("carddav pull echoed %d pushes back to outbox (want 0)", pushes)
	}

	// Verify DAV exposure toggle on Address Book.
	bookView, err := env.svc.SetAddressBookDAVExposure(env.ctx, env.principal, teamCol.AddressBookID, true)
	if err != nil || !bookView.DAVExposed {
		t.Fatalf("set address book DAV exposure failed: view=%+v err=%v", bookView, err)
	}

	// Edit Contact via contacts.Service -> flows through syncconn.Service (contacts.ProviderOutbox).
	listPage, err := env.contacts.ListContacts(env.ctx, env.workspaceID, contacts.ListContactsParams{AddressBookID: teamCol.AddressBookID, Limit: 50})
	if err != nil || len(listPage.Items) != 1 {
		t.Fatalf("list contacts: %+v err=%v", listPage.Items, err)
	}
	person, err := env.store.Queries().GetContact(env.ctx, sqlcgen.GetContactParams{WorkspaceID: env.workspaceID, ID: listPage.Items[0].ID})
	if err != nil {
		t.Fatalf("get contact: %v", err)
	}
	localName := "Bob Local"
	edited, err := env.contacts.EditContact(env.ctx, env.principal, contacts.OriginUser(env.userID), person.ID, contacts.ContactETag(person.ID, person.Version), contacts.Edit{FirstName: &localName})
	if err != nil {
		t.Fatalf("edit contact: %v", err)
	}
	connRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected carddav push job enqueued")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("carddav push failed: %s %v", j.Status, j.LastError)
	}
	if !strings.Contains(davSrv.cardData("/addressbooks/team/bob.vcf"), "Bob Local") {
		t.Fatalf("upstream did not receive contact edit: %s", davSrv.cardData("/addressbooks/team/bob.vcf"))
	}

	// Force a 412 conflict on the Contact, then resolve via DuplicateContactConflictTx.
	davSrv.mu.Lock()
	davSrv.cardObjects["/addressbooks/team/bob.vcf"] = fakeDAVItem{
		etag: `"card-remote-conflict"`,
		data: makeContactVCF(person.Uid, "Bob Remote Conflict"),
	}
	davSrv.cardCTag = "card-ctag-conflict"
	davSrv.mu.Unlock()

	localCopyName := "Bob Local Copy"
	_, err = env.contacts.EditContact(env.ctx, env.principal, contacts.OriginUser(env.userID), edited.ID, contacts.ContactETag(edited.ID, edited.Version), contacts.Edit{FirstName: &localCopyName})
	if err != nil {
		t.Fatalf("conflicting contact edit: %v", err)
	}
	connRow, err = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job for conflicting card push")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("card conflict sync failed: %s %v", j.Status, j.LastError)
	}

	conflictsPage, err := env.svc.ListConflicts(env.ctx, env.workspaceID, conn.ID, "", 50)
	if err != nil || len(conflictsPage.Items) != 1 {
		t.Fatalf("expected 1 contact conflict, got %+v (err=%v)", conflictsPage.Items, err)
	}
	conflictID := conflictsPage.Items[0].ID

	// DuplicateContactConflictTx creates a new Contact with a fresh UID and resolves the conflict.
	var dup sqlcgen.Contact
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		dup, err = env.svc.DuplicateContactConflictTx(ctx, q, env.principal, conflictID, "")
		return err
	})
	if err != nil {
		t.Fatalf("duplicate contact conflict: %v", err)
	}
	if dup.ID == "" || dup.ID == person.ID || dup.Uid == person.Uid {
		t.Fatalf("expected new contact with distinct ID and UID, got %+v", dup)
	}
	remaining, err := env.svc.ListConflicts(env.ctx, env.workspaceID, conn.ID, "", 50)
	if err != nil || len(remaining.Items) != 0 {
		t.Fatalf("expected 0 remaining conflicts, got %+v (err=%v)", remaining.Items, err)
	}
}

func TestOAuthDAVStartCallbackRefreshAndReauthorize(t *testing.T) {
	t.Parallel()

	var (
		oauthMu       sync.Mutex
		challenge     string
		tokenSeq      int
		refreshCalls  int
		currentAccess string
	)
	davSrv := newFakeDAVServer("")
	davSrv.calObjects["/calendars/work/oauth-ev.ics"] = fakeDAVItem{
		etag: `"oauth-v1"`,
		data: makeEventICS("oauth-ev-1@example.test", "OAuth Event"),
	}

	oauthSrv := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		oauthMu.Lock()
		defer oauthMu.Unlock()
		switch r.PostForm.Get("grant_type") {
		case "authorization_code":
			sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
			if base64.RawURLEncoding.EncodeToString(sum[:]) != challenge {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			tokenSeq++
			currentAccess = fmt.Sprintf("access-%d", tokenSeq)
			davSrv.mu.Lock()
			davSrv.wantAuth = "Bearer " + currentAccess
			davSrv.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  currentAccess,
				"refresh_token": fmt.Sprintf("refresh-%d", tokenSeq),
				"token_type":    "Bearer",
				"expires_in":    120,
				"scope":         "dav",
			})
		case "refresh_token":
			refreshCalls++
			tokenSeq++
			currentAccess = fmt.Sprintf("access-%d", tokenSeq)
			davSrv.mu.Lock()
			davSrv.wantAuth = "Bearer " + currentAccess
			davSrv.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  currentAccess,
				"refresh_token": fmt.Sprintf("refresh-%d", tokenSeq),
				"token_type":    "Bearer",
				"expires_in":    3600,
				"scope":         "dav",
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	})

	env := newTestEnv(t, map[string]http.Handler{
		testDAVHost:   davSrv,
		testOAuthHost: oauthSrv,
	})

	secret := "client-secret-1"
	app, err := env.oauth.CreateApplication(env.ctx, env.admin, provideroauth.ApplicationInput{
		Provider:         provideroauth.ProviderGeneric,
		Name:             "My DAV OAuth",
		AuthorizationURL: "https://" + testOAuthHost + "/authorize",
		TokenURL:         "https://" + testOAuthHost + "/token",
		ClientID:         "cid-1",
		ClientSecret:     &secret,
		Scopes:           "dav",
		ServerURL:        "https://" + testDAVHost + "/",
	})
	if err != nil {
		t.Fatalf("create oauth app: %v", err)
	}

	// Start OAuth + complete callback via syncconn's registered completer.
	authURL, err := env.svc.StartOAuth(env.ctx, env.principal, app.ID, "")
	if err != nil {
		t.Fatalf("start oauth: %v", err)
	}
	parsed, err := url.Parse(authURL)
	if err != nil {
		t.Fatalf("parse auth url: %v", err)
	}
	oauthMu.Lock()
	challenge = parsed.Query().Get("code_challenge")
	oauthMu.Unlock()

	redirect := env.oauth.CompleteCallback(env.ctx, env.principal, provideroauth.CallbackInput{
		State: parsed.Query().Get("state"),
		Code:  "auth-code-1",
	})
	redirURL, err := url.Parse(redirect)
	if err != nil {
		t.Fatalf("parse redirect: %v", err)
	}
	grantID := redirURL.Query().Get("oauth_grant")
	if grantID == "" {
		t.Fatalf("expected oauth_grant in redirect %q", redirect)
	}

	// Connect OAuth account and run initial sync.
	in := syncconn.AccountInput{Provider: providersync.ProviderGeneric, OAuthGrantID: grantID}
	found, err := env.svc.DiscoverCalDAV(env.ctx, env.principal, in)
	if err != nil {
		t.Fatalf("discover oauth caldav: %v", err)
	}
	var initJob string
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		account, err := env.svc.ReadAccountTx(ctx, q, env.workspaceID, env.userID, in)
		if err != nil {
			return err
		}
		initJob, err = env.svc.ConnectAccountTx(ctx, q, env.principal, syncconn.KindDAV, account, found.Calendars, nil)
		return err
	})
	if err != nil {
		t.Fatalf("connect oauth caldav: %v", err)
	}
	if j := env.waitForJob(initJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("initial oauth sync failed: %s %v", j.Status, j.LastError)
	}

	conns, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 50)
	if err != nil || len(conns.Items) != 1 {
		t.Fatalf("list oauth connections: %+v err=%v", conns.Items, err)
	}
	connID := conns.Items[0].ID

	// Advance fake clock past token expiry (120s) and refresh -> triggers serialized OAuth refresh.
	env.clk.Advance(5 * time.Minute)
	refreshJob, err := env.svc.RefreshConnection(env.ctx, env.principal, connID)
	if err != nil {
		t.Fatalf("refresh after expiry: %v", err)
	}
	if j := env.waitForJob(refreshJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("post-expiry refresh failed: %s %v", j.Status, j.LastError)
	}
	oauthMu.Lock()
	gotRefreshes := refreshCalls
	oauthMu.Unlock()
	if gotRefreshes != 1 {
		t.Fatalf("expected 1 OAuth token refresh, got %d", gotRefreshes)
	}

	// Password reauthorization must reject OAuth connection with 409 reauthorize_with_oauth.
	if _, err := env.svc.ReauthorizePassword(env.ctx, env.principal, connID, "u", "p"); err == nil {
		t.Fatal("expected error reauthorizing OAuth connection with password")
	} else {
		var prob *httpx.Problem
		if !errors.As(err, &prob) || prob.Code != "reauthorize_with_oauth" {
			t.Fatalf("expected reauthorize_with_oauth problem, got %v", err)
		}
	}

	// OAuth reauthorization completes via callback and queues sync.
	reauthURL, err := env.svc.StartOAuth(env.ctx, env.principal, app.ID, connID)
	if err != nil {
		t.Fatalf("start reauth oauth: %v", err)
	}
	reauthParsed, err := url.Parse(reauthURL)
	if err != nil {
		t.Fatalf("parse reauth url: %v", err)
	}
	oauthMu.Lock()
	challenge = reauthParsed.Query().Get("code_challenge")
	oauthMu.Unlock()

	reauthRedir := env.oauth.CompleteCallback(env.ctx, env.principal, provideroauth.CallbackInput{
		State: reauthParsed.Query().Get("state"),
		Code:  "auth-code-2",
	})
	if !strings.Contains(reauthRedir, "reauthorized="+connID) {
		t.Fatalf("expected reauthorized redirect for %s, got %q", connID, reauthRedir)
	}
	connRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: connID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job after OAuth reauthorization")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("post-reauth sync failed: %s %v", j.Status, j.LastError)
	}
}

func TestOverwriteRemoteConflictAtomicity(t *testing.T) {
	t.Parallel()

	davSrv := newFakeDAVServer(basicHeader("alice", "pw1"))
	davSrv.calObjects["/calendars/work/ev-atomic.ics"] = fakeDAVItem{
		etag: `"ev-v1"`,
		data: makeEventICS("atomic-ev-1@example.test", "Initial Remote Event"),
	}
	davSrv.cardObjects["/addressbooks/team/card-atomic.vcf"] = fakeDAVItem{
		etag: `"card-v1"`,
		data: makeContactVCF("urn:uuid:atomic-card-1", "Initial Remote Contact"),
	}

	var (
		gateMu  sync.Mutex
		putGate chan struct{}
	)
	blockPuts := func() {
		gateMu.Lock()
		putGate = make(chan struct{})
		gateMu.Unlock()
	}
	releasePuts := func() {
		gateMu.Lock()
		if putGate != nil {
			close(putGate)
			putGate = nil
		}
		gateMu.Unlock()
	}

	gatedDAV := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			gateMu.Lock()
			ch := putGate
			gateMu.Unlock()
			if ch != nil {
				select {
				case <-ch:
				case <-r.Context().Done():
					return
				}
			}
		}
		davSrv.ServeHTTP(w, r)
	})

	env := newTestEnv(t, map[string]http.Handler{testDAVHost: gatedDAV})
	t.Cleanup(releasePuts)

	in := syncconn.AccountInput{
		Provider:  providersync.ProviderGeneric,
		ServerURL: "https://" + testDAVHost + "/",
		Username:  "alice",
		Password:  "pw1",
	}
	found, err := env.svc.DiscoverCalDAV(env.ctx, env.principal, in)
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	var initJob string
	err = env.store.WriteTx(env.ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		account, err := env.svc.ReadAccountTx(ctx, q, env.workspaceID, env.userID, in)
		if err != nil {
			return err
		}
		initJob, err = env.svc.ConnectAccountTx(ctx, q, env.principal, syncconn.KindDAV, account, found.Calendars, found.AddressBooks)
		return err
	})
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	if j := env.waitForJob(initJob); j.Status != jobs.StatusSucceeded {
		t.Fatalf("initial sync failed: %s %v", j.Status, j.LastError)
	}

	conns, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 50)
	if err != nil || len(conns.Items) != 1 {
		t.Fatalf("list connections: %+v err=%v", conns.Items, err)
	}
	conn := conns.Items[0]
	var calCol, cardCol syncconn.CollectionResource
	for _, c := range conn.Collections {
		if c.Pillar == "calendar" && c.Followed {
			calCol = c
		}
		if c.Pillar == "contacts" && c.Followed {
			cardCol = c
		}
	}

	// Trigger concurrent remote + local edits for both the event and Contact so
	// both produce Sync Conflicts.
	eventsPage, err := env.cal.ListEvents(env.ctx, env.workspaceID, "", 50)
	if err != nil || len(eventsPage.Items) != 1 {
		t.Fatalf("list events: %+v err=%v", eventsPage.Items, err)
	}
	ev := eventsPage.Items[0]

	contactsPage, err := env.contacts.ListContacts(env.ctx, env.workspaceID, contacts.ListContactsParams{AddressBookID: cardCol.AddressBookID, Limit: 50})
	if err != nil || len(contactsPage.Items) != 1 {
		t.Fatalf("list contacts: %+v err=%v", contactsPage.Items, err)
	}
	person, err := env.store.Queries().GetContact(env.ctx, sqlcgen.GetContactParams{WorkspaceID: env.workspaceID, ID: contactsPage.Items[0].ID})
	if err != nil {
		t.Fatalf("get contact: %v", err)
	}

	// 1. Trigger a Calendar event Sync Conflict.
	davSrv.mu.Lock()
	davSrv.calObjects["/calendars/work/ev-atomic.ics"] = fakeDAVItem{
		etag: `"ev-remote-winner"`,
		data: makeEventICS("atomic-ev-1@example.test", "Remote Event Winner"),
	}
	davSrv.calCTag = "cal-ctag-atomic-conflict"
	davSrv.mu.Unlock()

	localEvSummary := "Local Event Keep"
	if _, err := env.cal.EditEvent(env.ctx, env.principal, calendar.OriginUser(env.userID, calendar.InvitationOptions{}),
		ev.ID, ev.ETag, calendar.EventScope{}, calendar.Fields{Summary: &localEvSummary}, nil); err != nil {
		t.Fatalf("conflicting event edit: %v", err)
	}
	connRow, err := env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job after conflicting event edit")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("event conflict sync failed: %s %v", j.Status, j.LastError)
	}

	// 2. Trigger a Contact Sync Conflict.
	davSrv.mu.Lock()
	davSrv.cardObjects["/addressbooks/team/card-atomic.vcf"] = fakeDAVItem{
		etag: `"card-remote-winner"`,
		data: makeContactVCF(person.Uid, "Remote Contact Winner"),
	}
	davSrv.cardCTag = "card-ctag-atomic-conflict"
	davSrv.mu.Unlock()

	localContactFirst := "LocalContactKeep"
	if _, err := env.contacts.EditContact(env.ctx, env.principal, contacts.OriginUser(env.userID),
		person.ID, contacts.ContactETag(person.ID, person.Version), contacts.Edit{FirstName: &localContactFirst}); err != nil {
		t.Fatalf("conflicting contact edit: %v", err)
	}
	connRow, err = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job after conflicting contact edit")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("contact conflict sync failed: %s %v", j.Status, j.LastError)
	}

	conflictsPage, err := env.svc.ListConflicts(env.ctx, env.workspaceID, conn.ID, "", 50)
	if err != nil || len(conflictsPage.Items) != 2 {
		t.Fatalf("expected 2 conflicts (event + contact), got %+v (err=%v)", conflictsPage.Items, err)
	}
	var eventConflict, cardConflict syncconn.ConflictResource
	for _, c := range conflictsPage.Items {
		if c.Kind == syncconn.ItemEvent {
			eventConflict = c
		} else if c.Kind == syncconn.ItemContact {
			cardConflict = c
		}
	}
	if eventConflict.ID == "" || cardConflict.ID == "" {
		t.Fatalf("missing expected conflict kinds: %+v", conflictsPage.Items)
	}

	// 1. Rollback atomicity: inject a failure on dav_pushes insert and prove
	// that both the local entity write (OriginProviderMirror) and the conflict
	// deletion roll back together for both events and Contacts.
	if _, err := env.store.Writer().ExecContext(env.ctx, `
		CREATE TRIGGER test_abort_dav_push BEFORE INSERT ON dav_pushes
		BEGIN
			SELECT RAISE(ABORT, 'injected dav_pushes failure');
		END;
	`); err != nil {
		t.Fatalf("create abort trigger: %v", err)
	}

	if err := env.svc.OverwriteRemoteConflict(env.ctx, env.principal, eventConflict.ID, eventConflict.ETag); err == nil || !strings.Contains(err.Error(), "injected dav_pushes failure") {
		t.Fatalf("expected injected trigger failure on event overwrite, got %v", err)
	}
	gotEv, err := env.cal.GetEvent(env.ctx, env.workspaceID, ev.ID, "")
	if err != nil {
		t.Fatalf("get event after rollback: %v", err)
	}
	if gotEv.Row.Summary != "Remote Event Winner" {
		t.Fatalf("event write was not rolled back with push failure: summary=%q", gotEv.Row.Summary)
	}
	if pushes := env.pushCount(calCol.ID); pushes != 0 {
		t.Fatalf("expected 0 event pushes after rollback, got %d", pushes)
	}
	if _, _, err := env.svc.GetConflict(env.ctx, env.workspaceID, eventConflict.ID); err != nil {
		t.Fatalf("event conflict row was not rolled back: %v", err)
	}

	if err := env.svc.OverwriteRemoteConflict(env.ctx, env.principal, cardConflict.ID, cardConflict.ETag); err == nil || !strings.Contains(err.Error(), "injected dav_pushes failure") {
		t.Fatalf("expected injected trigger failure on contact overwrite, got %v", err)
	}
	gotCard, err := env.store.Queries().GetContact(env.ctx, sqlcgen.GetContactParams{WorkspaceID: env.workspaceID, ID: person.ID})
	if err != nil {
		t.Fatalf("get contact after rollback: %v", err)
	}
	if !strings.Contains(gotCard.Card, "Remote Contact Winner") {
		t.Fatalf("contact write was not rolled back with push failure: card=%s", gotCard.Card)
	}
	if pushes := env.pushCount(cardCol.ID); pushes != 0 {
		t.Fatalf("expected 0 contact pushes after rollback, got %d", pushes)
	}
	if _, _, err := env.svc.GetConflict(env.ctx, env.workspaceID, cardConflict.ID); err != nil {
		t.Fatalf("contact conflict row was not rolled back: %v", err)
	}

	if _, err := env.store.Writer().ExecContext(env.ctx, `DROP TRIGGER test_abort_dav_push`); err != nil {
		t.Fatalf("drop abort trigger: %v", err)
	}

	// 2. Commit atomicity: hold upstream PUTs so we can observe the committed
	// local entity and the single queued outbox row before the sync worker drains it.
	blockPuts()
	if err := env.svc.OverwriteRemoteConflict(env.ctx, env.principal, eventConflict.ID, eventConflict.ETag); err != nil {
		t.Fatalf("overwrite event conflict: %v", err)
	}
	gotEv, err = env.cal.GetEvent(env.ctx, env.workspaceID, ev.ID, "")
	if err != nil {
		t.Fatalf("get event after overwrite: %v", err)
	}
	if gotEv.Row.Summary != localEvSummary {
		t.Fatalf("local event summary = %q, want %q", gotEv.Row.Summary, localEvSummary)
	}
	evPushes, err := env.store.Queries().ListCollectionPushes(env.ctx, calCol.ID)
	if err != nil || len(evPushes) != 1 {
		t.Fatalf("expected exactly 1 event push queued atomically, got %+v (err=%v)", evPushes, err)
	}
	if evPushes[0].Op != syncconn.PushPut || evPushes[0].BaseEtag != `"ev-remote-winner"` || evPushes[0].EventID != ev.ID {
		t.Fatalf("unexpected event push row: %+v", evPushes[0])
	}
	releasePuts()
	connRow, err = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job after event overwrite")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("event overwrite sync job failed: %s %v", j.Status, j.LastError)
	}
	if !strings.Contains(davSrv.calData("/calendars/work/ev-atomic.ics"), localEvSummary) {
		t.Fatalf("upstream event did not receive overwrite: %s", davSrv.calData("/calendars/work/ev-atomic.ics"))
	}

	blockPuts()
	if err := env.svc.OverwriteRemoteConflict(env.ctx, env.principal, cardConflict.ID, cardConflict.ETag); err != nil {
		t.Fatalf("overwrite contact conflict: %v", err)
	}
	gotCard, err = env.store.Queries().GetContact(env.ctx, sqlcgen.GetContactParams{WorkspaceID: env.workspaceID, ID: person.ID})
	if err != nil {
		t.Fatalf("get contact after overwrite: %v", err)
	}
	if !strings.Contains(gotCard.Card, localContactFirst) {
		t.Fatalf("local contact card did not restore local edit: %s", gotCard.Card)
	}
	cardPushes, err := env.store.Queries().ListCollectionPushes(env.ctx, cardCol.ID)
	if err != nil || len(cardPushes) != 1 {
		t.Fatalf("expected exactly 1 contact push queued atomically, got %+v (err=%v)", cardPushes, err)
	}
	if cardPushes[0].Op != syncconn.PushPut || cardPushes[0].BaseEtag != `"card-remote-winner"` || cardPushes[0].ItemKind != syncconn.ItemContact {
		t.Fatalf("unexpected contact push row: %+v", cardPushes[0])
	}
	remaining, err := env.svc.ListConflicts(env.ctx, env.workspaceID, conn.ID, "", 50)
	if err != nil || len(remaining.Items) != 0 {
		t.Fatalf("expected 0 remaining conflicts after both overwrites, got %+v (err=%v)", remaining.Items, err)
	}
	releasePuts()
	connRow, err = env.store.Queries().GetDAVConnection(env.ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: env.workspaceID, ID: conn.ID})
	if err != nil || !connRow.JobID.Valid {
		t.Fatalf("expected sync job after contact overwrite")
	}
	if j := env.waitForJob(connRow.JobID.String); j.Status != jobs.StatusSucceeded {
		t.Fatalf("contact overwrite sync job failed: %s %v", j.Status, j.LastError)
	}
	if !strings.Contains(davSrv.cardData("/addressbooks/team/card-atomic.vcf"), localContactFirst) {
		t.Fatalf("upstream contact did not receive overwrite: %s", davSrv.cardData("/addressbooks/team/card-atomic.vcf"))
	}
}
