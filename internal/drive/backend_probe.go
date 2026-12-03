package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

// ProbeStorageBackends checks every configured Storage Backend from a process
// that runs no Drive service, such as `outpost doctor`. It reads the same
// settings Open reads, but binds, creates and deletes nothing, then runs the
// probe the System screen uses. Only Config, Store, Crypto, Clock, Logger and
// S3HTTPClient are used from opts.
//
// A default S3 backend whose settings or credentials cannot be resolved is
// reported as an unreachable probe rather than an error, so the caller still
// gets a line for it and for every Workspace override. So is a default local
// root that an earlier boot bound but whose identity file or users directory
// is gone, as when its volume did not mount. Errors are returned
// for what would stop Open: a missing data directory, overlapping storage
// roots, or an unreadable database.
func ProbeStorageBackends(ctx context.Context, opts Options) ([]StorageBackendProbe, error) {
	cfg := opts.Config
	if cfg == nil {
		return nil, errors.New("drive: config is required")
	}
	if opts.Store == nil {
		return nil, errors.New("drive: store is required")
	}
	backend := cfg.StorageBackend
	if backend == "" {
		backend = StorageBackendLocal
	}
	s := &Service{
		defaultBackend: backend,
		dataDir:        cfg.DataDir,
		store:          opts.Store,
		crypto:         opts.Crypto,
		s3HTTPClient:   opts.S3HTTPClient,
		clock:          opts.Clock,
		logger:         opts.Logger,
	}
	if s.s3HTTPClient == nil {
		s.s3HTTPClient = defaultS3HTTPClient()
	}
	if s.clock == nil {
		s.clock = clock.RealClock{}
	}
	if s.logger == nil {
		s.logger = slog.Default()
	}

	// unavailable names why the default backend cannot be probed. It is
	// reported as an unreachable probe instead of being probed.
	unavailable := ""
	if backend == StorageBackendS3 {
		s3cfg, err := resolveInstanceS3Credentials(ctx, cfg, opts.Crypto)
		if err == nil {
			s3cfg, err = config.ValidateS3Settings(s3cfg, true)
		}
		if err == nil {
			s.defaultS3 = s3cfg
		} else {
			unavailable = "S3 settings or credentials unavailable"
		}
	} else {
		bound, err := boundLocalRootProblem(ctx, cfg, opts.Store)
		if err != nil {
			return nil, err
		}
		unavailable = bound
		if dir, err := inspectDirectory(filepath.Join(cfg.LocalStorageRoot(), "users")); err == nil {
			// Open binds <root>/users. Before the first boot it does not
			// exist yet, and the probe falls back to the configured root.
			s.storageUsers = dir
		}
	}

	if err := s.loadWorkspaceStorage(ctx, cfg); err != nil {
		return nil, err
	}
	if unavailable != "" && backend == StorageBackendS3 {
		// Probe the Workspace overrides only, then report the default as
		// unreachable without sending a request with incomplete settings.
		s.defaultBackend = StorageBackendLocal
	}
	probes, err := s.CheckStorageBackends(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if unavailable != "" && len(probes) > 0 {
		probe := StorageBackendProbe{
			ID:     "default",
			Name:   "Local default",
			Kind:   StorageBackendLocal,
			Scope:  "default",
			Target: cfg.LocalStorageRoot(),
			Detail: unavailable,
		}
		if backend == StorageBackendS3 {
			probe.Name = "S3 default"
			probe.Kind = StorageBackendS3
			probe.Target = formatS3BackendTarget(cfg.StorageS3.Endpoint, cfg.StorageS3.Bucket, cfg.StorageS3.Prefix)
		}
		probes[0] = probe
	}
	return probes, nil
}

// boundLocalRootProblem returns why Open would refuse the default local root
// that an earlier boot already bound, or "" when it would accept it or has not
// bound it yet. A bound root keeps its identity file and users directory, so
// a volume that failed to mount shows up here even when the empty mount point
// is writable. It reads the same setting and file bindStorageRoot does and
// writes nothing.
func boundLocalRootProblem(ctx context.Context, cfg *config.Config, store *db.Store) (string, error) {
	saved, err := store.Queries().GetSetting(ctx, rootIDSetting)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	rootID, pending := strings.CutPrefix(saved.Value, pendingRoot)
	if rootID == "" || pending {
		// The first boot has not finished binding; Open completes it.
		return "", nil
	}
	base, err := os.OpenRoot(cfg.LocalStorageRoot())
	if err != nil {
		return fmt.Sprintf("storage root cannot be opened; check that the configured directory is mounted: %v", err), nil
	}
	defer base.Close()
	marker, err := readRootMarker(base)
	switch {
	case err != nil:
		return err.Error(), nil
	case marker == "":
		return "storage root identity is missing; restore the mounted directory and its .outpost-storage-id file", nil
	case marker != rootID:
		return "storage root belongs to another Instance; restore the expected mounted directory", nil
	}
	if _, err := base.Stat("users"); err != nil {
		return fmt.Sprintf("the marked storage root's users directory cannot be opened: %v", err), nil
	}
	return "", nil
}
