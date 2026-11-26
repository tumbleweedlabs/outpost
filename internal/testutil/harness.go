package testutil

import (
	"bytes"
	"context"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

// SyncBuffer is a goroutine-safe bytes.Buffer for capturing structured logs
// from a running TestInstance under go test -race.
type SyncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *SyncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *SyncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func (b *SyncBuffer) Reset() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf.Reset()
}

// TestInstance wraps an isolated, parallel-safe running Outpost Instance for
// HTTP and SQLite integration tests.
type TestInstance struct {
	Server   *httptest.Server
	URL      string
	Client   *http.Client
	Instance *app.Instance
	Clock    *clock.FakeClock
	Logs     *SyncBuffer
	DataDir  string
	DB       *db.Store
}

type configOptions struct {
	env            map[string]string
	tomlPath       string
	tomlBytes      []byte
	dataDir        string
	startTime      time.Time
	oidcClient     *http.Client
	migrationsFS   fs.FS
	staticFS       fs.FS
	deferStart     bool
}

// Option customizes a TestInstance.
type Option func(*configOptions)

// WithEnv merges additional OUTPOST_* environment entries for the TestInstance.
func WithEnv(env map[string]string) Option {
	return func(o *configOptions) {
		for k, v := range env {
			o.env[k] = v
		}
	}
}

// WithTOMLPath points the TestInstance at a specific outpost.toml file.
func WithTOMLPath(path string) Option {
	return func(o *configOptions) { o.tomlPath = path }
}

// WithTOMLBytes supplies inline outpost.toml content.
func WithTOMLBytes(b []byte) Option {
	return func(o *configOptions) { o.tomlBytes = b }
}

// WithDataDir reuses a specific data directory (useful for restart tests).
func WithDataDir(dir string) Option {
	return func(o *configOptions) { o.dataDir = dir }
}

// WithStartTime sets the initial FakeClock timestamp.
func WithStartTime(t time.Time) Option {
	return func(o *configOptions) { o.startTime = t }
}

// WithOIDCHTTPClient injects an outbound HTTP client (e.g. from httptest.NewTLSServer).
func WithOIDCHTTPClient(c *http.Client) Option {
	return func(o *configOptions) { o.oidcClient = c }
}

// WithMigrationsFS overrides the SQLite migrations filesystem (e.g. failing migration tests).
func WithMigrationsFS(fsys fs.FS) Option {
	return func(o *configOptions) { o.migrationsFS = fsys }
}

// WithStaticFS overrides the embedded SPA filesystem.
func WithStaticFS(fsys fs.FS) Option {
	return func(o *configOptions) { o.staticFS = fsys }
}

// WithDeferStart creates the Instance and httptest.Server without calling
// Start(ctx) yet, allowing tests to observe /readyz returning 503 before migrations.
func WithDeferStart() Option {
	return func(o *configOptions) { o.deferStart = true }
}

// NewTestInstance spins up a fully wired, parallel-safe Outpost Instance backed
// by a temp SQLite database, FakeClock, and captured JSON log sink.
func NewTestInstance(t testing.TB, opts ...Option) *TestInstance {
	t.Helper()

	cfg := &configOptions{
		env: map[string]string{
			"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080",
			"OUTPOST_LOG_LEVEL":  "debug",
			"OUTPOST_LOG_FORMAT": "json",
		},
		startTime: time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC),
	}
	for _, opt := range opts {
		opt(cfg)
	}

	dataDir := cfg.dataDir
	if dataDir == "" {
		dataDir = t.TempDir()
	}
	if _, ok := cfg.env["OUTPOST_DATA_DIR"]; !ok {
		cfg.env["OUTPOST_DATA_DIR"] = dataDir
	}

	fc := clock.NewFake(cfg.startTime)
	logs := &SyncBuffer{}
	argon2 := app.TestArgon2Params()

	inst, err := app.New(app.Options{
		Env:            cfg.env,
		TOMLPath:       cfg.tomlPath,
		TOMLBytes:      cfg.tomlBytes,
		Clock:          fc,
		LogSink:        logs,
		OIDCHTTPClient: cfg.oidcClient,
		Argon2Params:   &argon2,
		MigrationsFS:   cfg.migrationsFS,
		StaticFS:       cfg.staticFS,
	})
	if err != nil {
		t.Fatalf("testutil.NewTestInstance: app.New error = %v", err)
	}

	if !cfg.deferStart {
		if err := inst.Start(context.Background()); err != nil {
			_ = inst.Close()
			t.Fatalf("testutil.NewTestInstance: inst.Start error = %v", err)
		}
	}

	srv := httptest.NewServer(inst.Handler())
	t.Cleanup(func() {
		srv.Close()
		_ = inst.Close()
	})

	return &TestInstance{
		Server:   srv,
		URL:      srv.URL,
		Client:   srv.Client(),
		Instance: inst,
		Clock:    fc,
		Logs:     logs,
		DataDir:  dataDir,
		DB:       inst.DB(),
	}
}
