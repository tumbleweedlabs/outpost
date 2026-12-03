package drive

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const backendProbeTimeout = 5 * time.Second

// StorageBackendProbe describes the live reachability of one configured Storage Backend.
type StorageBackendProbe struct {
	ID        string
	Name      string
	Kind      string
	Scope     string
	Target    string
	Reachable bool
	Writable  bool
	LatencyMs int64
	Detail    string
}

type backendProbeJob struct {
	index      int
	id         string
	name       string
	kind       string
	scope      string
	target     string
	localDir   *localDirectory
	localPath  string
	s3Cfg      *config.S3Settings
	s3Prefix   string
	s3Writable bool
	s3Err      string
}

// CheckStorageBackends probes the Instance default Storage Backend and every
// configured per-Workspace Storage Backend override for live reachability.
// Returned details never contain credentials, signed URLs, or Workspace file names.
func (s *Service) CheckStorageBackends(ctx context.Context, cfg *config.Config) ([]StorageBackendProbe, error) {
	if s == nil {
		return []StorageBackendProbe{}, nil
	}

	var jobs []backendProbeJob

	// 1. Instance default Storage Backend.
	if s.defaultBackend == StorageBackendS3 {
		s3Copy := s.defaultS3
		jobs = append(jobs, backendProbeJob{
			id:         "default",
			name:       "S3 default",
			kind:       StorageBackendS3,
			scope:      "default",
			target:     formatS3BackendTarget(s3Copy.Endpoint, s3Copy.Bucket, s3Copy.Prefix),
			s3Cfg:      &s3Copy,
			s3Prefix:   config.S3UsersPrefix(s3Copy.Prefix) + "/",
			s3Writable: true,
		})
	} else {
		localPath := ""
		if cfg != nil {
			localPath = cfg.LocalStorageRoot()
		} else if s.storageUsers.path != "" {
			localPath = filepath.Dir(s.storageUsers.path)
		}
		usersDir := s.storageUsers
		jobs = append(jobs, backendProbeJob{
			id:        "default",
			name:      "Local default",
			kind:      StorageBackendLocal,
			scope:     "default",
			target:    localPath,
			localDir:  &usersDir,
			localPath: localPath,
		})
	}

	// 2. Managed per-Workspace local overrides (env/toml).
	for _, slug := range slices.Sorted(maps.Keys(s.managedStorage)) {
		rule := s.managedStorage[slug]
		if rule.Path == "" {
			// Empty path locks the Workspace to the Instance default, already covered above.
			continue
		}
		dir := s.managedRoots[slug]
		jobs = append(jobs, backendProbeJob{
			id:        "local:" + slug,
			name:      "Local (" + slug + ")",
			kind:      StorageBackendLocal,
			scope:     "workspace",
			target:    rule.Path,
			localDir:  &dir,
			localPath: rule.Path,
		})
	}

	// 3. Managed per-Workspace S3 overrides (env/toml).
	for _, slug := range slices.Sorted(maps.Keys(s.managedS3)) {
		override := s.managedS3[slug]
		s3Copy := override.S3Settings
		listPrefix := ""
		if s3Copy.Prefix != "" {
			listPrefix = s3Copy.Prefix + "/"
		}
		jobs = append(jobs, backendProbeJob{
			id:         "s3:" + slug,
			name:       "S3 (" + slug + ")",
			kind:       StorageBackendS3,
			scope:      "workspace",
			target:     formatS3BackendTarget(s3Copy.Endpoint, s3Copy.Bucket, s3Copy.Prefix),
			s3Cfg:      &s3Copy,
			s3Prefix:   listPrefix,
			s3Writable: true,
		})
	}

	// 4. DB-backed per-Workspace local overrides (not shadowed by config).
	// If SQLite is unavailable, keep probing the in-memory default and
	// config-managed backends so the overview can report status=unhealthy
	// instead of failing with HTTP 500.
	if s.store != nil {
		if localRows, err := s.store.Queries().ListWorkspaceStorageOverrides(ctx); err == nil {
			for _, row := range localRows {
				if row.LocalRootOverride == "" {
					continue
				}
				if _, managed := s.managedStorage[row.StorageSlug]; managed {
					continue
				}
				if _, managed := s.managedS3[row.StorageSlug]; managed {
					continue
				}
				var dir localDirectory
				if val, ok := s.workspaceRoots.Load(row.WorkspaceID); ok {
					dir = val.(localDirectory)
				} else {
					dir, _ = inspectDirectory(row.LocalRootOverride)
				}
				jobs = append(jobs, backendProbeJob{
					id:        "local:" + row.StorageSlug,
					name:      "Local (" + row.StorageSlug + ")",
					kind:      StorageBackendLocal,
					scope:     "workspace",
					target:    row.LocalRootOverride,
					localDir:  &dir,
					localPath: row.LocalRootOverride,
				})
			}
		}

		// 5. DB-backed per-Workspace S3 overrides (not shadowed by config).
		if s3Rows, err := s.store.Queries().ListWorkspaceS3Overrides(ctx); err == nil {
			for _, row := range s3Rows {
				if _, managed := s.managedStorage[row.StorageSlug]; managed {
					continue
				}
				if _, managed := s.managedS3[row.StorageSlug]; managed {
					continue
				}
				targetStr := formatS3BackendTarget(row.Endpoint, row.Bucket, row.Prefix)
				val, ok := s.workspaceS3.Load(row.WorkspaceID)
				if !ok {
					jobs = append(jobs, backendProbeJob{
						id:     "s3:" + row.StorageSlug,
						name:   "S3 (" + row.StorageSlug + ")",
						kind:   StorageBackendS3,
						scope:  "workspace",
						target: targetStr,
						s3Err:  "S3 credentials unavailable",
					})
					continue
				}
				t := val.(s3WorkspaceTarget)
				s3Copy := t.cfg
				jobs = append(jobs, backendProbeJob{
					id:         "s3:" + row.StorageSlug,
					name:       "S3 (" + row.StorageSlug + ")",
					kind:       StorageBackendS3,
					scope:      "workspace",
					target:     targetStr,
					s3Cfg:      &s3Copy,
					s3Prefix:   t.listPrefix(),
					s3Writable: t.permissions != s3Read,
				})
			}
		}
	}

	return runBackendProbeJobs(ctx, jobs, s.newS3Client), nil
}

// ProbeStorageBackendsOptions configures standalone Storage Backend probing
// without starting a full Drive service or mutating local directories.
type ProbeStorageBackendsOptions struct {
	Config       *config.Config
	DB           *sql.DB
	KeyRing      *crypto.KeyRing
	S3HTTPClient *http.Client
	Clock        clock.Clock
}

// ProbeStorageBackends probes the Instance default Storage Backend and every
// configured per-Workspace Storage Backend override (both config-managed and
// SQLite-backed when DB is non-nil) without creating directories or starting
// background workers.
func ProbeStorageBackends(ctx context.Context, opts ProbeStorageBackendsOptions) ([]StorageBackendProbe, error) {
	if opts.Config == nil {
		return nil, errors.New("drive: config is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	cfg := opts.Config

	httpClient := opts.S3HTTPClient
	if httpClient == nil {
		httpClient = defaultS3HTTPClient()
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}

	var jobs []backendProbeJob

	// 1. Instance default Storage Backend.
	defaultBackend := cfg.StorageBackend
	if defaultBackend == "" {
		defaultBackend = StorageBackendLocal
	}
	if defaultBackend == StorageBackendS3 {
		s3Cfg, err := resolveInstanceS3CredentialsReadOnly(ctx, cfg, opts.DB, opts.KeyRing)
		if err == nil {
			s3Cfg, err = config.ValidateS3Settings(s3Cfg, true)
		}
		target := formatS3BackendTarget(cfg.StorageS3.Endpoint, cfg.StorageS3.Bucket, cfg.StorageS3.Prefix)
		if err != nil {
			jobs = append(jobs, backendProbeJob{
				id:     "default",
				name:   "S3 default",
				kind:   StorageBackendS3,
				scope:  "default",
				target: target,
				s3Err:  "S3 configuration or credentials unavailable",
			})
		} else {
			s3Copy := s3Cfg
			jobs = append(jobs, backendProbeJob{
				id:         "default",
				name:       "S3 default",
				kind:       StorageBackendS3,
				scope:      "default",
				target:     formatS3BackendTarget(s3Copy.Endpoint, s3Copy.Bucket, s3Copy.Prefix),
				s3Cfg:      &s3Copy,
				s3Prefix:   config.S3UsersPrefix(s3Copy.Prefix) + "/",
				s3Writable: true,
			})
		}
	} else {
		localPath := cfg.LocalStorageRoot()
		jobs = append(jobs, backendProbeJob{
			id:        "default",
			name:      "Local default",
			kind:      StorageBackendLocal,
			scope:     "default",
			target:    localPath,
			localPath: localPath,
		})
	}

	managedStorage := cfg.WorkspaceLocalRoots()
	managedS3 := cfg.WorkspaceS3Overrides()

	// 2. Managed per-Workspace local overrides (env/toml).
	for _, slug := range slices.Sorted(maps.Keys(managedStorage)) {
		rule := managedStorage[slug]
		if rule.Path == "" {
			continue
		}
		jobs = append(jobs, backendProbeJob{
			id:        "local:" + slug,
			name:      "Local (" + slug + ")",
			kind:      StorageBackendLocal,
			scope:     "workspace",
			target:    rule.Path,
			localPath: rule.Path,
		})
	}

	// 3. Managed per-Workspace S3 overrides (env/toml).
	for _, slug := range slices.Sorted(maps.Keys(managedS3)) {
		override := managedS3[slug]
		s3Copy := override.S3Settings
		listPrefix := ""
		if s3Copy.Prefix != "" {
			listPrefix = s3Copy.Prefix + "/"
		}
		jobs = append(jobs, backendProbeJob{
			id:         "s3:" + slug,
			name:       "S3 (" + slug + ")",
			kind:       StorageBackendS3,
			scope:      "workspace",
			target:     formatS3BackendTarget(s3Copy.Endpoint, s3Copy.Bucket, s3Copy.Prefix),
			s3Cfg:      &s3Copy,
			s3Prefix:   listPrefix,
			s3Writable: true,
		})
	}

	// 4 & 5. SQLite-backed per-Workspace overrides when a readable DB is available.
	if opts.DB != nil {
		q := sqlcgen.New(opts.DB)
		if localRows, err := q.ListWorkspaceStorageOverrides(ctx); err == nil {
			for _, row := range localRows {
				if row.LocalRootOverride == "" {
					continue
				}
				if _, managed := managedStorage[row.StorageSlug]; managed {
					continue
				}
				if _, managed := managedS3[row.StorageSlug]; managed {
					continue
				}
				jobs = append(jobs, backendProbeJob{
					id:        "local:" + row.StorageSlug,
					name:      "Local (" + row.StorageSlug + ")",
					kind:      StorageBackendLocal,
					scope:     "workspace",
					target:    row.LocalRootOverride,
					localPath: row.LocalRootOverride,
				})
			}
		}

		if s3Rows, err := q.ListWorkspaceS3Overrides(ctx); err == nil {
			for _, row := range s3Rows {
				if _, managed := managedStorage[row.StorageSlug]; managed {
					continue
				}
				if _, managed := managedS3[row.StorageSlug]; managed {
					continue
				}
				targetStr := formatS3BackendTarget(row.Endpoint, row.Bucket, row.Prefix)
				s3Cfg, err := decryptWorkspaceS3RowReadOnly(ctx, opts.DB, opts.KeyRing, row)
				if err != nil {
					jobs = append(jobs, backendProbeJob{
						id:     "s3:" + row.StorageSlug,
						name:   "S3 (" + row.StorageSlug + ")",
						kind:   StorageBackendS3,
						scope:  "workspace",
						target: targetStr,
						s3Err:  "S3 credentials unavailable",
					})
					continue
				}
				s3Copy := s3Cfg
				listPrefix := ""
				if s3Copy.Prefix != "" {
					listPrefix = s3Copy.Prefix + "/"
				}
				jobs = append(jobs, backendProbeJob{
					id:         "s3:" + row.StorageSlug,
					name:       "S3 (" + row.StorageSlug + ")",
					kind:       StorageBackendS3,
					scope:      "workspace",
					target:     targetStr,
					s3Cfg:      &s3Copy,
					s3Prefix:   listPrefix,
					s3Writable: row.Permissions != s3Read,
				})
			}
		}
	}

	return runBackendProbeJobs(ctx, jobs, func(c config.S3Settings) *s3Client {
		return newS3Client(c, httpClient, clk)
	}), nil
}

func resolveInstanceS3CredentialsReadOnly(ctx context.Context, cfg *config.Config, conn *sql.DB, ring *crypto.KeyRing) (config.S3Settings, error) {
	s3cfg := cfg.StorageS3
	if akSetting, ok := cfg.Setting(s3AccessKeySetting); ok && akSetting.Source == config.SourceDB && s3cfg.AccessKeyID != "" {
		plain, err := crypto.DecryptEnvelopeFromDB(ctx, conn, ring, crypto.InstanceOwnerID, s3InstanceRecordID, s3AccessKeySetting, s3cfg.AccessKeyID)
		if err != nil {
			return config.S3Settings{}, err
		}
		s3cfg.AccessKeyID = string(plain)
		clear(plain)
	}
	if skSetting, ok := cfg.Setting(s3SecretKeySetting); ok && skSetting.Source == config.SourceDB && s3cfg.SecretAccessKey != "" {
		plain, err := crypto.DecryptEnvelopeFromDB(ctx, conn, ring, crypto.InstanceOwnerID, s3InstanceRecordID, s3SecretKeySetting, s3cfg.SecretAccessKey)
		if err != nil {
			return config.S3Settings{}, err
		}
		s3cfg.SecretAccessKey = string(plain)
		clear(plain)
	}
	return s3cfg, nil
}

func decryptWorkspaceS3RowReadOnly(ctx context.Context, conn *sql.DB, ring *crypto.KeyRing, row sqlcgen.ListWorkspaceS3OverridesRow) (config.S3Settings, error) {
	ak, err := crypto.DecryptEnvelopeFromDB(ctx, conn, ring, row.UserID, row.WorkspaceID, s3WorkspaceAKPurpose, row.AccessKeyIDEnc)
	if err != nil {
		return config.S3Settings{}, err
	}
	defer clear(ak)
	sk, err := crypto.DecryptEnvelopeFromDB(ctx, conn, ring, row.UserID, row.WorkspaceID, s3WorkspaceSKPurpose, row.SecretAccessKeyEnc)
	if err != nil {
		return config.S3Settings{}, err
	}
	defer clear(sk)
	return config.S3Settings{
		Endpoint:        row.Endpoint,
		Region:          row.Region,
		Bucket:          row.Bucket,
		Prefix:          row.Prefix,
		PathStyle:       row.PathStyle != 0,
		AccessKeyID:     string(ak),
		SecretAccessKey: string(sk),
	}, nil
}

func runBackendProbeJobs(ctx context.Context, jobs []backendProbeJob, newClient func(config.S3Settings) *s3Client) []StorageBackendProbe {
	// Keep deterministic order: default first, then workspace overrides sorted by ID.
	if len(jobs) > 1 {
		slices.SortFunc(jobs[1:], func(a, b backendProbeJob) int {
			return cmp.Compare(a.id, b.id)
		})
	}
	for i := range jobs {
		jobs[i].index = i
	}

	results := make([]StorageBackendProbe, len(jobs))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)

	for _, job := range jobs {
		if job.kind == StorageBackendLocal {
			results[job.index] = probeLocalBackend(job)
			continue
		}
		wg.Add(1)
		go func(j backendProbeJob) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[j.index] = probeS3BackendWithClient(ctx, j, newClient)
		}(job)
	}
	wg.Wait()
	return results
}

func probeLocalBackend(job backendProbeJob) StorageBackendProbe {
	start := time.Now()
	out := StorageBackendProbe{
		ID:     job.id,
		Name:   job.name,
		Kind:   job.kind,
		Scope:  job.scope,
		Target: job.target,
	}
	defer func() {
		out.LatencyMs = max(int64(0), time.Since(start).Milliseconds())
	}()

	checkPath := job.localPath
	if job.localDir != nil && job.localDir.path != "" {
		checkPath = job.localDir.path
	}
	if checkPath == "" {
		out.Detail = "Storage directory not configured"
		return out
	}

	info, err := os.Stat(checkPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			out.Detail = "Directory does not exist"
		} else if errors.Is(err, os.ErrPermission) {
			out.Detail = "Permission denied"
		} else {
			out.Detail = "Directory is not accessible"
		}
		return out
	}
	if !info.IsDir() {
		out.Detail = "Configured path is not a directory"
		return out
	}

	if job.localDir != nil && job.localDir.info != nil {
		root, err := job.localDir.open()
		if err != nil {
			out.Detail = "Directory identity changed or unavailable"
			return out
		}
		_ = root.Close()
	} else {
		root, err := os.OpenRoot(checkPath)
		if err != nil {
			out.Detail = "Directory could not be opened"
			return out
		}
		_ = root.Close()
	}

	if err := unix.Faccessat(unix.AT_FDCWD, checkPath, unix.R_OK|unix.X_OK, unix.AT_EACCESS); err != nil {
		out.Detail = "Directory is not readable"
		return out
	}

	out.Reachable = true
	if err := unix.Faccessat(unix.AT_FDCWD, checkPath, unix.W_OK, unix.AT_EACCESS); err == nil {
		out.Writable = true
		out.Detail = "Writable"
	} else {
		out.Writable = false
		out.Detail = "Readable (read-only)"
		return out
	}

	// For standalone probes of the default local root, also check the users/
	// subdirectory when it already exists so a read-only users directory is caught.
	if job.id == "default" && job.localDir == nil {
		usersPath := filepath.Join(checkPath, "users")
		if uinfo, uerr := os.Stat(usersPath); uerr == nil && uinfo.IsDir() {
			if err := unix.Faccessat(unix.AT_FDCWD, usersPath, unix.R_OK|unix.X_OK, unix.AT_EACCESS); err != nil {
				out.Reachable = false
				out.Writable = false
				out.Detail = "users directory is not readable"
				return out
			}
			if err := unix.Faccessat(unix.AT_FDCWD, usersPath, unix.W_OK, unix.AT_EACCESS); err != nil {
				out.Writable = false
				out.Detail = "users directory is readable (read-only)"
				return out
			}
		}
	}
	return out
}

func probeS3BackendWithClient(ctx context.Context, job backendProbeJob, newClient func(config.S3Settings) *s3Client) StorageBackendProbe {
	start := time.Now()
	out := StorageBackendProbe{
		ID:     job.id,
		Name:   job.name,
		Kind:   job.kind,
		Scope:  job.scope,
		Target: job.target,
	}
	defer func() {
		out.LatencyMs = max(int64(0), time.Since(start).Milliseconds())
	}()

	if job.s3Err != "" || job.s3Cfg == nil {
		out.Detail = job.s3Err
		if out.Detail == "" {
			out.Detail = "S3 configuration unavailable"
		}
		return out
	}

	probeCtx, cancel := context.WithTimeout(ctx, backendProbeTimeout)
	defer cancel()

	client := newClient(*job.s3Cfg)
	if err := client.probeAccessOnce(probeCtx, job.s3Prefix); err != nil {
		out.Detail = sanitizeS3ProbeError(err)
		return out
	}

	out.Reachable = true
	out.Writable = job.s3Writable
	if job.s3Writable {
		out.Detail = "Connected"
	} else {
		out.Detail = "Connected · read-only"
	}
	return out
}

// probeAccessOnce performs a single-attempt ListObjectsV2 check with max-keys=1
// so an unreachable S3 endpoint fails quickly instead of sleeping through retries.
func (c *s3Client) probeAccessOnce(ctx context.Context, prefix string) error {
	query := url.Values{}
	query.Set("encoding-type", "url")
	query.Set("list-type", "2")
	if prefix != "" {
		query.Set("prefix", prefix)
	}
	query.Set("max-keys", "1")

	resp, _, err := c.send(ctx, "probe", 1, func() (*http.Request, error) {
		return c.newSignedRequest(ctx, http.MethodGet, "", query, nil)
	})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return parseS3Error(resp)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	return nil
}

func formatS3BackendTarget(endpoint, bucket, prefix string) string {
	base := strings.TrimRight(endpoint, "/") + "/" + bucket
	if trimmed := strings.Trim(prefix, "/"); trimmed != "" {
		return base + "/" + trimmed
	}
	return base
}

func sanitizeS3ProbeError(err error) string {
	if err == nil {
		return ""
	}
	var statusErr *s3StatusError
	if errors.As(err, &statusErr) {
		switch statusErr.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return fmt.Sprintf("Access denied (HTTP %d)", statusErr.StatusCode)
		case http.StatusNotFound:
			return "Bucket not found (HTTP 404)"
		default:
			if statusErr.Code != "" {
				return fmt.Sprintf("S3 error HTTP %d (%s)", statusErr.StatusCode, statusErr.Code)
			}
			return fmt.Sprintf("S3 error HTTP %d", statusErr.StatusCode)
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "Connection timed out"
	}
	if errors.Is(err, context.Canceled) {
		return "Check cancelled"
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return "Connection refused"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return "Connection timed out"
	}
	return "Could not connect to S3 endpoint"
}
