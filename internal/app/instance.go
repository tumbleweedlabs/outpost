package app

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

// Argon2Params configures Argon2id password hashing costs so tests can use
// fast deterministic costs while production uses strong defaults.
type Argon2Params struct {
	Memory      uint32
	Iterations  uint32
	Parallelism uint8
	SaltLength  uint32
	KeyLength   uint32
}

// DefaultArgon2Params returns production-strength Argon2id parameters.
func DefaultArgon2Params() Argon2Params {
	return Argon2Params{
		Memory:      64 * 1024,
		Iterations:  3,
		Parallelism: 2,
		SaltLength:  16,
		KeyLength:   32,
	}
}

// TestArgon2Params returns fast Argon2id parameters for automated tests.
func TestArgon2Params() Argon2Params {
	return Argon2Params{
		Memory:      8 * 1024,
		Iterations:  1,
		Parallelism: 1,
		SaltLength:  16,
		KeyLength:   32,
	}
}

// Options injects all external seams for constructing an Outpost Instance so
// tests run in parallel without mutating process globals.
type Options struct {
	Env            map[string]string
	TOMLPath       string
	TOMLBytes      []byte
	Clock          clock.Clock
	LogSink        io.Writer
	OIDCHTTPClient *http.Client
	Argon2Params   *Argon2Params
	MigrationsFS   fs.FS
	StaticFS       fs.FS
}

// Instance is a single self-hosted Outpost deployment owning its config,
// logger, SQLite store, and HTTP handler.
type Instance struct {
	opts           Options
	cfg            atomic.Pointer[config.Config]
	logger         *slog.Logger
	clock          clock.Clock
	oidcHTTPClient *http.Client
	argon2         Argon2Params
	router         *httpapi.Router

	mu    sync.Mutex
	store *db.Store
	ready atomic.Bool
}

// New constructs an Instance from explicit Options without opening the database
// yet. Call Start(ctx) to open SQLite, run migrations, load DB operational
// settings, and flip /readyz to 200 OK.
func New(opts Options) (*Instance, error) {
	initialCfg, err := config.Resolve(config.Input{
		Env:       opts.Env,
		TOMLPath:  opts.TOMLPath,
		TOMLBytes: opts.TOMLBytes,
	})
	if err != nil {
		return nil, fmt.Errorf("app: resolve initial config: %w", err)
	}

	logger, err := logging.New(logging.Options{
		Writer: opts.LogSink,
		Level:  initialCfg.LogLevel,
		Format: initialCfg.LogFormat,
	})
	if err != nil {
		return nil, fmt.Errorf("app: init logger: %w", err)
	}

	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	oidcClient := opts.OIDCHTTPClient
	if oidcClient == nil {
		oidcClient = &http.Client{Timeout: 10 * time.Second}
	}
	argon2 := DefaultArgon2Params()
	if opts.Argon2Params != nil {
		argon2 = *opts.Argon2Params
	}

	inst := &Instance{
		opts:           opts,
		logger:         logger,
		clock:          clk,
		oidcHTTPClient: oidcClient,
		argon2:         argon2,
	}
	inst.cfg.Store(initialCfg)

	if initialCfg.IsNonLoopbackHTTP() {
		logger.Warn("OUTPOST_PUBLIC_URL uses insecure http:// on a non-loopback host; session cookies will omit Secure and HSTS is disabled",
			"public_url", initialCfg.PublicURL,
			"insecure_http_warning", true,
		)
	}

	router, err := httpapi.NewRouter(httpapi.Dependencies{
		Config:        inst.Config,
		Logger:        logger,
		Clock:         clk,
		IsReady:       inst.IsReady,
		IsInitialized: inst.IsInitialized,
		StaticFS:      opts.StaticFS,
	})
	if err != nil {
		return nil, fmt.Errorf("app: init http router: %w", err)
	}
	inst.router = router

	return inst, nil
}

// Start opens outpost.db, runs pending goose migrations (taking a pre-migration
// backup first), merges SQLite operational settings under env > toml > db
// precedence, and marks the Instance ready.
func (i *Instance) Start(ctx context.Context) error {
	cfg := i.Config()
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir:      cfg.DataDir,
		MigrationsFS: i.opts.MigrationsFS,
		Logger:       i.logger,
		Clock:        i.clock,
	})
	if err != nil {
		return fmt.Errorf("app: open database: %w", err)
	}

	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		return fmt.Errorf("app: migrate database: %w", err)
	}

	i.mu.Lock()
	i.store = store
	i.mu.Unlock()

	if err := i.ReloadConfig(ctx); err != nil {
		_ = i.Close()
		return fmt.Errorf("app: load operational settings: %w", err)
	}

	i.ready.Store(true)
	i.logger.InfoContext(ctx, "outpost instance ready",
		"listen_addr", i.Config().ListenAddr,
		"public_url", i.Config().PublicURL,
		"docs_enabled", i.Config().DocsEnabled(),
	)
	return nil
}

// ReloadConfig refreshes SQLite operational settings and recomputes the
// effective Config with strict env > outpost.toml > SQLite > default precedence.
func (i *Instance) ReloadConfig(ctx context.Context) error {
	store := i.DB()
	if store == nil {
		return errors.New("app: database is not open")
	}
	dbSettings, err := store.LoadOperationalSettings(ctx)
	if err != nil {
		return err
	}
	resolved, err := config.Resolve(config.Input{
		Env:        i.opts.Env,
		TOMLPath:   i.opts.TOMLPath,
		TOMLBytes:  i.opts.TOMLBytes,
		DBSettings: dbSettings,
	})
	if err != nil {
		return err
	}
	i.cfg.Store(resolved)
	return nil
}

// IsReady reports whether the Instance database is open, migrated, and reachable.
func (i *Instance) IsReady(ctx context.Context) bool {
	if !i.ready.Load() {
		return false
	}
	store := i.DB()
	if store == nil {
		return false
	}
	return store.Ping(ctx) == nil
}

// IsInitialized reports whether the Instance has completed initial Admin setup.
// Phase 0.2 will wire this to the users table.
func (i *Instance) IsInitialized(_ context.Context) bool {
	return false
}

// Config returns the current resolved configuration snapshot.
func (i *Instance) Config() *config.Config {
	return i.cfg.Load()
}

// DB returns the active SQLite Store (nil before Start).
func (i *Instance) DB() *db.Store {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.store
}

// Logger returns the Instance structured logger.
func (i *Instance) Logger() *slog.Logger { return i.logger }

// Clock returns the Instance Clock.
func (i *Instance) Clock() clock.Clock { return i.clock }

// OIDCHTTPClient returns the configured outbound HTTP client for OIDC.
func (i *Instance) OIDCHTTPClient() *http.Client { return i.oidcHTTPClient }

// Argon2Params returns the configured Argon2id password hashing parameters.
func (i *Instance) Argon2Params() Argon2Params { return i.argon2 }

// Handler returns the root HTTP handler for the Instance.
func (i *Instance) Handler() http.Handler { return i.router.Handler }

// Serve runs the HTTP(S) server until ctx is canceled, performing a bounded
// graceful shutdown of in-flight connections.
func (i *Instance) Serve(ctx context.Context) error {
	cfg := i.Config()
	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           i.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("app: listen on %s: %w", cfg.ListenAddr, err)
	}

	errCh := make(chan error, 1)
	go func() {
		if cfg.TLSCertFile != "" && cfg.TLSKeyFile != "" {
			srv.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12}
			i.logger.Info("listening with TLS", "addr", ln.Addr().String())
			errCh <- srv.ServeTLS(ln, cfg.TLSCertFile, cfg.TLSKeyFile)
			return
		}
		i.logger.Info("listening", "addr", ln.Addr().String())
		errCh <- srv.Serve(ln)
	}()

	select {
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		i.ready.Store(false)
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		i.logger.Info("shutting down outpost http server")
		if err := srv.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("app: graceful shutdown: %w", err)
		}
		err := <-errCh
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

// Close marks the Instance not ready and closes the SQLite Store.
func (i *Instance) Close() error {
	i.ready.Store(false)
	i.mu.Lock()
	store := i.store
	i.store = nil
	i.mu.Unlock()
	if store != nil {
		return store.Close()
	}
	return nil
}
