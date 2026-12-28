package updates

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultMaxRuntimesPerPlatform is the maximum number of active native
	// runtimes retained per platform (ios, android).
	DefaultMaxRuntimesPerPlatform = 3
	// DefaultMaxUpdatesPerRuntime is the maximum number of OTA updates retained
	// per active native runtime.
	DefaultMaxUpdatesPerRuntime = 5
	// DefaultAssetGracePeriod is the minimum duration an unreferenced asset blob
	// is preserved after retirement before garbage collection deletes it.
	DefaultAssetGracePeriod = 30 * 24 * time.Hour

	stateFileName      = "state.json"
	assetsDirName      = "assets"
	manifestsDirName   = "manifests"
	stagingDirName     = "staging"
	stateFormatVersion = 1
	maxIdempEntries    = 512
)

// FileStoreConfig configures the durable filesystem-backed Store.
type FileStoreConfig struct {
	DataDir                string
	Now                    func() time.Time
	MaxRuntimesPerPlatform int
	MaxUpdatesPerRuntime   int
	AssetGracePeriod       time.Duration
	Logger                 *slog.Logger
}

// GCResult reports how many expired assets and orphaned files were removed
// during a garbage-collection sweep.
type GCResult struct {
	DeletedAssets    int
	DeletedManifests int
	PinnedAssets     int
}

type persistedState struct {
	Version     int                         `json:"version"`
	Platforms   map[Platform]*platformState `json:"platforms"`
	Assets      map[string]*persistedAsset  `json:"assets"`
	Idempotency map[string]*persistedIdemp  `json:"idempotency"`
}

type platformState struct {
	MaxSequence   int64                        `json:"maxSequence"`
	Fingerprint   *FingerprintRecord           `json:"fingerprint,omitempty"`
	DeliveryState *DeliveryState               `json:"deliveryState,omitempty"`
	Runtimes      map[string]*persistedRuntime `json:"runtimes"`
}

type persistedRuntime struct {
	RuntimeVersion string                  `json:"runtimeVersion"`
	LastSequence   int64                   `json:"lastSequence"`
	LastActivityAt time.Time               `json:"lastActivityAt"`
	Updates        []persistedUpdateRecord `json:"updates"`
}

type persistedUpdateRecord struct {
	Platform        Platform  `json:"platform"`
	RuntimeVersion  string    `json:"runtimeVersion"`
	UpdateID        string    `json:"updateId"`
	GitSHA          string    `json:"gitSha"`
	PublishSequence int64     `json:"publishSequence"`
	Signature       string    `json:"signature"`
	ManifestFile    string    `json:"manifestFile"`
	AssetSHAs       []string  `json:"assetShas"`
	PublishedAt     time.Time `json:"publishedAt"`
}

type persistedAsset struct {
	SHA256      string     `json:"sha256"`
	ContentType string     `json:"contentType"`
	Size        int64      `json:"size"`
	CreatedAt   time.Time  `json:"createdAt"`
	RetiredAt   *time.Time `json:"retiredAt,omitempty"`
}

type persistedIdemp struct {
	Kind               string                 `json:"kind"`
	RequestFingerprint string                 `json:"requestFingerprint"`
	CreatedAt          time.Time              `json:"createdAt"`
	PublishUpdate      *persistedUpdateRecord `json:"publishUpdate,omitempty"`
	Fingerprint        *FingerprintRecord     `json:"fingerprint,omitempty"`
	DeliveryState      *DeliveryState         `json:"deliveryState,omitempty"`
}

// FileStore is a crash-safe, filesystem-backed implementation of Store using
// single-file atomic state commits, fsynced content-addressed asset storage,
// monotonic per-platform sequences, idempotency persistence, and bounded
// 5x3 + 30-day garbage collection.
type FileStore struct {
	dataDir                string
	assetsDir              string
	manifestsDir           string
	stagingDir             string
	statePath              string
	now                    func() time.Time
	maxRuntimesPerPlatform int
	maxUpdatesPerRuntime   int
	assetGracePeriod       time.Duration
	logger                 *slog.Logger

	// mu serializes state mutations and protects in-memory state reads/writes.
	mu    sync.RWMutex
	state *persistedState

	// pinMu protects inFlightAssets so concurrent GC can never unlink blobs
	// currently being staged by an in-progress publish.
	pinMu          sync.Mutex
	inFlightAssets map[string]int

	// beforeCommitHook is a package-internal test seam (nil in production)
	// invoked after staging assets and pinning, right before acquiring mu.Lock.
	beforeCommitHook func()
}

// OpenFileStore opens or initializes a durable FileStore at cfg.DataDir and
// cleans up any incomplete temp files or orphaned blobs left by a prior crash.
func OpenFileStore(cfg FileStoreConfig) (*FileStore, error) {
	dataDir := strings.TrimSpace(cfg.DataDir)
	if dataDir == "" {
		return nil, fmt.Errorf("updates: DataDir is required")
	}
	absDataDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, fmt.Errorf("updates: resolve DataDir: %w", err)
	}

	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	maxRuntimes := cfg.MaxRuntimesPerPlatform
	if maxRuntimes <= 0 {
		maxRuntimes = DefaultMaxRuntimesPerPlatform
	}
	maxUpdates := cfg.MaxUpdatesPerRuntime
	if maxUpdates <= 0 {
		maxUpdates = DefaultMaxUpdatesPerRuntime
	}
	grace := cfg.AssetGracePeriod
	if grace <= 0 {
		grace = DefaultAssetGracePeriod
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	assetsDir := filepath.Join(absDataDir, assetsDirName)
	manifestsDir := filepath.Join(absDataDir, manifestsDirName)
	stagingDir := filepath.Join(absDataDir, stagingDirName)
	for _, dir := range []string{absDataDir, assetsDir, manifestsDir, stagingDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("updates: create directory %s: %w", dir, err)
		}
	}

	fs := &FileStore{
		dataDir:                absDataDir,
		assetsDir:              assetsDir,
		manifestsDir:           manifestsDir,
		stagingDir:             stagingDir,
		statePath:              filepath.Join(absDataDir, stateFileName),
		now:                    nowFn,
		maxRuntimesPerPlatform: maxRuntimes,
		maxUpdatesPerRuntime:   maxUpdates,
		assetGracePeriod:       grace,
		logger:                 logger,
		inFlightAssets:         make(map[string]int),
	}

	state, err := fs.loadState()
	if err != nil {
		return nil, err
	}
	fs.state = state

	if err := fs.cleanupStartupOrphans(); err != nil {
		return nil, err
	}
	return fs, nil
}

// StagingDir returns the per-store staging directory on the same filesystem as
// permanent asset storage, intended for ServerConfig.TempDir.
func (s *FileStore) StagingDir() string {
	return s.stagingDir
}

func newEmptyState() *persistedState {
	return &persistedState{
		Version:     stateFormatVersion,
		Platforms:   make(map[Platform]*platformState),
		Assets:      make(map[string]*persistedAsset),
		Idempotency: make(map[string]*persistedIdemp),
	}
}

func (s *FileStore) loadState() (*persistedState, error) {
	raw, err := os.ReadFile(s.statePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return newEmptyState(), nil
		}
		return nil, fmt.Errorf("updates: read state file: %w", err)
	}

	var st persistedState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, fmt.Errorf("updates: parse state file: %w", err)
	}
	if st.Version != stateFormatVersion {
		return nil, fmt.Errorf("updates: unsupported state format version %d", st.Version)
	}
	if st.Platforms == nil {
		st.Platforms = make(map[Platform]*platformState)
	}
	if st.Assets == nil {
		st.Assets = make(map[string]*persistedAsset)
	}
	if st.Idempotency == nil {
		st.Idempotency = make(map[string]*persistedIdemp)
	}
	for plat, ps := range st.Platforms {
		if !plat.Valid() {
			return nil, fmt.Errorf("updates: invalid platform %q in state file", plat)
		}
		if ps == nil {
			st.Platforms[plat] = &platformState{Runtimes: make(map[string]*persistedRuntime)}
			continue
		}
		if ps.Runtimes == nil {
			ps.Runtimes = make(map[string]*persistedRuntime)
		}
		for _, rt := range ps.Runtimes {
			for _, u := range rt.Updates {
				if !validManifestFileName(u.ManifestFile) {
					return nil, fmt.Errorf("updates: invalid manifest file %q in state file", u.ManifestFile)
				}
				if _, err := os.Stat(filepath.Join(s.manifestsDir, u.ManifestFile)); err != nil {
					return nil, fmt.Errorf("updates: missing manifest file %q referenced by state: %w", u.ManifestFile, err)
				}
			}
		}
	}
	for sha := range st.Assets {
		if !ValidSHA256Hex(sha) {
			return nil, fmt.Errorf("updates: invalid asset sha256 %q in state file", sha)
		}
	}
	return &st, nil
}

func (s *FileStore) cleanupStartupOrphans() error {
	// Clean any temp files in dataDir root.
	if err := removeTempEntries(s.dataDir, ".tmp-"); err != nil {
		return err
	}
	// Clean any crashed per-request publish staging directories.
	entries, err := os.ReadDir(s.stagingDir)
	if err != nil {
		return fmt.Errorf("updates: read staging dir: %w", err)
	}
	for _, e := range entries {
		if err := os.RemoveAll(filepath.Join(s.stagingDir, e.Name())); err != nil {
			return fmt.Errorf("updates: clean staging entry %s: %w", e.Name(), err)
		}
	}

	// Remove any asset files not tracked in committed state.json.
	assetEntries, err := os.ReadDir(s.assetsDir)
	if err != nil {
		return fmt.Errorf("updates: read assets dir: %w", err)
	}
	for _, e := range assetEntries {
		name := e.Name()
		if _, tracked := s.state.Assets[name]; !tracked {
			if err := os.RemoveAll(filepath.Join(s.assetsDir, name)); err != nil {
				return fmt.Errorf("updates: remove orphan asset %s: %w", name, err)
			}
		}
	}

	// Remove any manifest files not referenced by any retained update.
	liveManifests := collectReferencedManifests(s.state)
	manifestEntries, err := os.ReadDir(s.manifestsDir)
	if err != nil {
		return fmt.Errorf("updates: read manifests dir: %w", err)
	}
	for _, e := range manifestEntries {
		name := e.Name()
		if _, live := liveManifests[name]; !live {
			if err := os.RemoveAll(filepath.Join(s.manifestsDir, name)); err != nil {
				return fmt.Errorf("updates: remove orphan manifest %s: %w", name, err)
			}
		}
	}
	return nil
}

func removeTempEntries(dir, prefix string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return fmt.Errorf("updates: read dir %s: %w", dir, err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), prefix) {
			if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
				return fmt.Errorf("updates: remove temp entry %s: %w", e.Name(), err)
			}
		}
	}
	return nil
}

// GetActiveUpdate returns the newest retained update for (platform, runtimeVersion).
func (s *FileStore) GetActiveUpdate(ctx context.Context, platform Platform, runtimeVersion string) (*StoredUpdate, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.RLock()
	ps := s.state.Platforms[platform]
	if ps == nil {
		s.mu.RUnlock()
		return nil, ErrNotFound
	}
	rt := ps.Runtimes[runtimeVersion]
	if rt == nil || len(rt.Updates) == 0 {
		s.mu.RUnlock()
		return nil, ErrNotFound
	}
	rec := rt.Updates[0]
	manifestPath := filepath.Join(s.manifestsDir, rec.ManifestFile)
	s.mu.RUnlock()

	manifestBytes, err := os.ReadFile(manifestPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("updates: read manifest %s: %w", rec.ManifestFile, err)
	}
	return &StoredUpdate{
		Platform:        rec.Platform,
		RuntimeVersion:  rec.RuntimeVersion,
		UpdateID:        rec.UpdateID,
		GitSHA:          rec.GitSHA,
		PublishSequence: rec.PublishSequence,
		Signature:       rec.Signature,
		ManifestBytes:   manifestBytes,
		PublishedAt:     rec.PublishedAt,
	}, nil
}

// GetAsset opens an immutable content-addressed asset stream by 64-char hex SHA-256.
func (s *FileStore) GetAsset(ctx context.Context, sha256Hex string) (*StoredAsset, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !ValidSHA256Hex(sha256Hex) {
		return nil, ErrNotFound
	}
	s.mu.RLock()
	meta, ok := s.state.Assets[sha256Hex]
	if !ok {
		s.mu.RUnlock()
		return nil, ErrNotFound
	}
	contentType := meta.ContentType
	size := meta.Size
	s.mu.RUnlock()

	f, err := os.Open(filepath.Join(s.assetsDir, sha256Hex))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("updates: open asset %s: %w", sha256Hex, err)
	}
	return &StoredAsset{
		SHA256:      sha256Hex,
		ContentType: contentType,
		Size:        size,
		Body:        f,
	}, nil
}

// PublishUpdate atomically commits a verified OTA manifest, its staged assets,
// and the platform's delivery state, enforcing idempotency, monotonic sequences,
// 5x3 retention, and 30-day asset GC.
func (s *FileStore) PublishUpdate(ctx context.Context, req PublishRequest) (*PublishResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !req.Platform.Valid() {
		return nil, fmt.Errorf("updates: invalid platform %q", req.Platform)
	}
	if req.PublishSequence <= 0 {
		return nil, fmt.Errorf("updates: publishSequence must be > 0")
	}

	reqFP := publishRequestFingerprint(req)
	idempKey := scopedIdempKey("publish", req.Platform, req.IdempotencyKey)

	// Fast-path check for idempotency or stale sequence before staging files on disk.
	s.mu.RLock()
	if idempKey != "" {
		if existing, ok := s.state.Idempotency[idempKey]; ok {
			s.mu.RUnlock()
			if existing.RequestFingerprint != reqFP || existing.PublishUpdate == nil {
				return nil, ErrIdempotencyConflict
			}
			return s.dedupPublishResult(existing.PublishUpdate), nil
		}
	}
	if ps := s.state.Platforms[req.Platform]; ps != nil && req.PublishSequence <= ps.MaxSequence {
		cur := ps.MaxSequence
		s.mu.RUnlock()
		return nil, fmt.Errorf("%w: got %d, current %d", ErrStaleSequence, req.PublishSequence, cur)
	}
	s.mu.RUnlock()

	// Pin all asset SHAs for this publish so concurrent GC cannot delete an
	// existing retired blob or newly placed blob while this publish is in flight.
	assetSHAs := make([]string, 0, len(req.Assets))
	for _, a := range req.Assets {
		assetSHAs = append(assetSHAs, a.SHA256)
	}
	sort.Strings(assetSHAs)
	s.pinAssets(assetSHAs)
	defer s.unpinAssets(assetSHAs)

	// Stage permanent assets and manifest file on disk (fsynced) before taking the commit lock.
	placedAssets := make([]string, 0, len(req.Assets))
	cleanupPlaced := func() {
		s.mu.Lock()
		cleanupAssetsUnderLock(s, placedAssets)
		s.mu.Unlock()
	}

	for _, a := range req.Assets {
		placed, err := s.stagePermanentAsset(a)
		if err != nil {
			cleanupPlaced()
			return nil, err
		}
		if placed {
			placedAssets = append(placedAssets, a.SHA256)
		}
	}

	tmpManifestPath, err := writeTempFile(s.manifestsDir, ".tmp-manifest-*", req.ManifestBytes, 0o600)
	if err != nil {
		cleanupPlaced()
		return nil, fmt.Errorf("updates: stage manifest: %w", err)
	}

	if hook := s.beforeCommitHook; hook != nil {
		hook()
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if idempKey != "" {
		if existing, ok := s.state.Idempotency[idempKey]; ok {
			_ = os.Remove(tmpManifestPath)
			cleanupAssetsUnderLock(s, placedAssets)
			if existing.RequestFingerprint != reqFP || existing.PublishUpdate == nil {
				return nil, ErrIdempotencyConflict
			}
			return s.dedupPublishResult(existing.PublishUpdate), nil
		}
	}

	psCur := s.state.Platforms[req.Platform]
	if psCur != nil && req.PublishSequence <= psCur.MaxSequence {
		_ = os.Remove(tmpManifestPath)
		cleanupAssetsUnderLock(s, placedAssets)
		return nil, fmt.Errorf("%w: got %d, current %d", ErrStaleSequence, req.PublishSequence, psCur.MaxSequence)
	}

	manifestFile := fmt.Sprintf("%s-%d-%s.json", req.Platform, req.PublishSequence, req.UpdateID)
	manifestPath := filepath.Join(s.manifestsDir, manifestFile)
	if err := os.Rename(tmpManifestPath, manifestPath); err != nil {
		_ = os.Remove(tmpManifestPath)
		cleanupAssetsUnderLock(s, placedAssets)
		return nil, fmt.Errorf("updates: commit manifest file: %w", err)
	}
	if err := syncDir(s.manifestsDir); err != nil {
		_ = os.Remove(manifestPath)
		cleanupAssetsUnderLock(s, placedAssets)
		return nil, fmt.Errorf("updates: fsync manifests dir: %w", err)
	}

	next := clonePersistedState(s.state)
	now := s.now().UTC()
	ps := ensurePlatformState(next, req.Platform)

	// Register/refresh asset metadata.
	for _, a := range req.Assets {
		if existing, ok := next.Assets[a.SHA256]; ok {
			existing.RetiredAt = nil
		} else {
			next.Assets[a.SHA256] = &persistedAsset{
				SHA256:      a.SHA256,
				ContentType: a.ContentType,
				Size:        a.Size,
				CreatedAt:   now,
			}
		}
	}

	rec := persistedUpdateRecord{
		Platform:        req.Platform,
		RuntimeVersion:  req.RuntimeVersion,
		UpdateID:        req.UpdateID,
		GitSHA:          req.GitSHA,
		PublishSequence: req.PublishSequence,
		Signature:       req.Signature,
		ManifestFile:    manifestFile,
		AssetSHAs:       assetSHAs,
		PublishedAt:     now,
	}

	rt := ps.Runtimes[req.RuntimeVersion]
	if rt == nil {
		rt = &persistedRuntime{RuntimeVersion: req.RuntimeVersion}
		ps.Runtimes[req.RuntimeVersion] = rt
	}
	rt.LastSequence = req.PublishSequence
	rt.LastActivityAt = now
	rt.Updates = append([]persistedUpdateRecord{rec}, rt.Updates...)
	sort.Slice(rt.Updates, func(i, j int) bool {
		return rt.Updates[i].PublishSequence > rt.Updates[j].PublishSequence
	})

	ps.MaxSequence = req.PublishSequence
	ps.DeliveryState = &DeliveryState{
		Platform:            req.Platform,
		LastDeliveredGitSHA: req.GitSHA,
		LastDeliveredKind:   DeliveryKindOTA,
		DeliverySequence:    req.PublishSequence,
		RuntimeVersion:      req.RuntimeVersion,
		UpdateID:            req.UpdateID,
		UpdatedAt:           now,
	}

	if idempKey != "" {
		recCopy := rec
		dsCopy := *ps.DeliveryState
		next.Idempotency[idempKey] = &persistedIdemp{
			Kind:               "publish",
			RequestFingerprint: reqFP,
			CreatedAt:          now,
			PublishUpdate:      &recCopy,
			DeliveryState:      &dsCopy,
		}
		pruneIdempotency(next)
	}

	deletedAssets, deletedManifests := s.applyRetentionAndGC(next, now)
	if err := s.persistStateLocked(next); err != nil {
		_ = os.Remove(manifestPath)
		cleanupAssetsUnderLock(s, placedAssets)
		return nil, err
	}
	s.state = next

	// Unlink GC'd assets and evicted manifests ONLY after state.json is durable.
	s.unlinkFiles(deletedAssets, deletedManifests)

	return &PublishResult{
		Update: StoredUpdate{
			Platform:        rec.Platform,
			RuntimeVersion:  rec.RuntimeVersion,
			UpdateID:        rec.UpdateID,
			GitSHA:          rec.GitSHA,
			PublishSequence: rec.PublishSequence,
			Signature:       rec.Signature,
			ManifestBytes:   append([]byte(nil), req.ManifestBytes...),
			PublishedAt:     rec.PublishedAt,
		},
		Deduplicated: false,
	}, nil
}

// GetFingerprints returns all persisted native fingerprint records keyed by platform.
func (s *FileStore) GetFingerprints(ctx context.Context) (map[Platform]FingerprintRecord, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[Platform]FingerprintRecord)
	for plat, ps := range s.state.Platforms {
		if ps != nil && ps.Fingerprint != nil {
			out[plat] = *ps.Fingerprint
		}
	}
	return out, nil
}

// GetFingerprint returns the persisted native fingerprint record for a platform.
func (s *FileStore) GetFingerprint(ctx context.Context, platform Platform) (*FingerprintRecord, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	ps := s.state.Platforms[platform]
	if ps == nil || ps.Fingerprint == nil {
		return nil, ErrNotFound
	}
	cp := *ps.Fingerprint
	return &cp, nil
}

// PutFingerprint atomically commits a native fingerprint record and updates
// delivery-state/{platform} with lastDeliveredKind="native".
func (s *FileStore) PutFingerprint(ctx context.Context, req PutFingerprintRequest) (*PutFingerprintResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !req.Platform.Valid() {
		return nil, fmt.Errorf("updates: invalid platform %q", req.Platform)
	}
	if req.NativeSequence <= 0 {
		return nil, fmt.Errorf("updates: nativeSequence must be > 0")
	}
	if req.BuildNumber <= 0 {
		return nil, fmt.Errorf("updates: buildNumber must be > 0")
	}

	reqFP := fingerprintRequestFingerprint(req)
	idempKey := scopedIdempKey("fingerprint", req.Platform, req.IdempotencyKey)

	s.mu.Lock()
	defer s.mu.Unlock()

	if idempKey != "" {
		if existing, ok := s.state.Idempotency[idempKey]; ok {
			if existing.RequestFingerprint != reqFP || existing.Fingerprint == nil || existing.DeliveryState == nil {
				return nil, ErrIdempotencyConflict
			}
			return &PutFingerprintResult{
				Fingerprint:   *existing.Fingerprint,
				DeliveryState: *existing.DeliveryState,
				Deduplicated:  true,
			}, nil
		}
	}

	if psCur := s.state.Platforms[req.Platform]; psCur != nil {
		if req.NativeSequence <= psCur.MaxSequence {
			return nil, fmt.Errorf("%w: got %d, current %d", ErrStaleSequence, req.NativeSequence, psCur.MaxSequence)
		}
		if psCur.Fingerprint != nil && req.BuildNumber < psCur.Fingerprint.BuildNumber {
			return nil, fmt.Errorf("%w: got %d, current %d", ErrRegressingBuildNumber, req.BuildNumber, psCur.Fingerprint.BuildNumber)
		}
	}

	next := clonePersistedState(s.state)
	now := s.now().UTC()
	uploadedAt := now
	if req.UploadedAt != nil {
		uploadedAt = req.UploadedAt.UTC()
	}

	ps := ensurePlatformState(next, req.Platform)
	fp := FingerprintRecord{
		Platform:       req.Platform,
		Fingerprint:    req.Fingerprint,
		BuildNumber:    req.BuildNumber,
		NativeGitSHA:   req.NativeGitSHA,
		UploadedAt:     uploadedAt,
		NativeSequence: req.NativeSequence,
	}
	ds := DeliveryState{
		Platform:            req.Platform,
		LastDeliveredGitSHA: req.NativeGitSHA,
		LastDeliveredKind:   DeliveryKindNative,
		DeliverySequence:    req.NativeSequence,
		RuntimeVersion:      req.Fingerprint,
		BuildNumber:         req.BuildNumber,
		UpdatedAt:           now,
	}

	ps.MaxSequence = req.NativeSequence
	ps.Fingerprint = &fp
	ps.DeliveryState = &ds

	// Record/refresh this native runtime in the platform's active runtime window.
	rt := ps.Runtimes[req.Fingerprint]
	if rt == nil {
		rt = &persistedRuntime{RuntimeVersion: req.Fingerprint}
		ps.Runtimes[req.Fingerprint] = rt
	}
	rt.LastSequence = req.NativeSequence
	rt.LastActivityAt = now

	if idempKey != "" {
		fpCopy := fp
		dsCopy := ds
		next.Idempotency[idempKey] = &persistedIdemp{
			Kind:               "fingerprint",
			RequestFingerprint: reqFP,
			CreatedAt:          now,
			Fingerprint:        &fpCopy,
			DeliveryState:      &dsCopy,
		}
		pruneIdempotency(next)
	}

	deletedAssets, deletedManifests := s.applyRetentionAndGC(next, now)
	if err := s.persistStateLocked(next); err != nil {
		return nil, err
	}
	s.state = next

	s.unlinkFiles(deletedAssets, deletedManifests)

	return &PutFingerprintResult{
		Fingerprint:   fp,
		DeliveryState: ds,
		Deduplicated:  false,
	}, nil
}

// GetDeliveryStates returns all persisted delivery-state records keyed by platform.
func (s *FileStore) GetDeliveryStates(ctx context.Context) (map[Platform]DeliveryState, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[Platform]DeliveryState)
	for plat, ps := range s.state.Platforms {
		if ps != nil && ps.DeliveryState != nil {
			out[plat] = *ps.DeliveryState
		}
	}
	return out, nil
}

// GetDeliveryState returns the persisted delivery-state record for a platform.
func (s *FileStore) GetDeliveryState(ctx context.Context, platform Platform) (*DeliveryState, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	ps := s.state.Platforms[platform]
	if ps == nil || ps.DeliveryState == nil {
		return nil, ErrNotFound
	}
	cp := *ps.DeliveryState
	return &cp, nil
}

// PutDeliveryState atomically updates a platform's delivery state with
// monotonic sequence enforcement and Idempotency-Key deduplication.
func (s *FileStore) PutDeliveryState(ctx context.Context, req PutDeliveryStateRequest) (*PutDeliveryStateResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !req.Platform.Valid() {
		return nil, fmt.Errorf("updates: invalid platform %q", req.Platform)
	}
	if !req.LastDeliveredKind.Valid() {
		return nil, fmt.Errorf("updates: invalid lastDeliveredKind %q", req.LastDeliveredKind)
	}
	if req.DeliverySequence <= 0 {
		return nil, fmt.Errorf("updates: deliverySequence must be > 0")
	}

	reqFP := deliveryStateRequestFingerprint(req)
	idempKey := scopedIdempKey("delivery-state", req.Platform, req.IdempotencyKey)

	s.mu.Lock()
	defer s.mu.Unlock()

	if idempKey != "" {
		if existing, ok := s.state.Idempotency[idempKey]; ok {
			if existing.RequestFingerprint != reqFP || existing.DeliveryState == nil {
				return nil, ErrIdempotencyConflict
			}
			return &PutDeliveryStateResult{
				DeliveryState: *existing.DeliveryState,
				Deduplicated:  true,
			}, nil
		}
	}

	if psCur := s.state.Platforms[req.Platform]; psCur != nil && req.DeliverySequence <= psCur.MaxSequence {
		return nil, fmt.Errorf("%w: got %d, current %d", ErrStaleSequence, req.DeliverySequence, psCur.MaxSequence)
	}

	next := clonePersistedState(s.state)
	now := s.now().UTC()
	updatedAt := now
	if req.UpdatedAt != nil {
		updatedAt = req.UpdatedAt.UTC()
	}

	ps := ensurePlatformState(next, req.Platform)
	ds := DeliveryState{
		Platform:            req.Platform,
		LastDeliveredGitSHA: req.LastDeliveredGitSHA,
		LastDeliveredKind:   req.LastDeliveredKind,
		DeliverySequence:    req.DeliverySequence,
		RuntimeVersion:      req.RuntimeVersion,
		UpdateID:            req.UpdateID,
		BuildNumber:         req.BuildNumber,
		UpdatedAt:           updatedAt,
	}
	ps.MaxSequence = req.DeliverySequence
	ps.DeliveryState = &ds

	if idempKey != "" {
		dsCopy := ds
		next.Idempotency[idempKey] = &persistedIdemp{
			Kind:               "delivery-state",
			RequestFingerprint: reqFP,
			CreatedAt:          now,
			DeliveryState:      &dsCopy,
		}
		pruneIdempotency(next)
	}

	if err := s.persistStateLocked(next); err != nil {
		return nil, err
	}
	s.state = next

	return &PutDeliveryStateResult{
		DeliveryState: ds,
		Deduplicated:  false,
	}, nil
}

// RunGC sweeps unreferenced assets whose 30-day minimum grace window has
// elapsed, skipping any blobs currently pinned by concurrent in-progress
// publishes.
func (s *FileStore) RunGC(ctx context.Context) (GCResult, error) {
	if err := ctx.Err(); err != nil {
		return GCResult{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now().UTC()
	next := clonePersistedState(s.state)
	deletedAssets, deletedManifests, pinnedSkipped, stateChanged := s.applyRetentionAndGCWithStats(next, now)
	if !stateChanged {
		return GCResult{PinnedAssets: pinnedSkipped}, nil
	}

	if err := s.persistStateLocked(next); err != nil {
		return GCResult{}, err
	}
	s.state = next

	s.unlinkFiles(deletedAssets, deletedManifests)

	return GCResult{
		DeletedAssets:    len(deletedAssets),
		DeletedManifests: len(deletedManifests),
		PinnedAssets:     pinnedSkipped,
	}, nil
}

func (s *FileStore) applyRetentionAndGC(st *persistedState, now time.Time) ([]string, []string) {
	deletedAssets, deletedManifests, _, _ := s.applyRetentionAndGCWithStats(st, now)
	return deletedAssets, deletedManifests
}

func (s *FileStore) applyRetentionAndGCWithStats(st *persistedState, now time.Time) (deletedAssets []string, deletedManifests []string, pinnedSkipped int, stateChanged bool) {
	beforeManifests := collectReferencedManifests(s.state)

	// Enforce 5 updates per runtime across the last 3 runtimes per platform.
	for _, ps := range st.Platforms {
		if ps == nil {
			continue
		}
		if len(ps.Runtimes) > s.maxRuntimesPerPlatform {
			runtimes := make([]*persistedRuntime, 0, len(ps.Runtimes))
			for _, rt := range ps.Runtimes {
				runtimes = append(runtimes, rt)
			}
			sort.Slice(runtimes, func(i, j int) bool {
				if runtimes[i].LastSequence != runtimes[j].LastSequence {
					return runtimes[i].LastSequence > runtimes[j].LastSequence
				}
				return runtimes[i].RuntimeVersion < runtimes[j].RuntimeVersion
			})
			for _, evict := range runtimes[s.maxRuntimesPerPlatform:] {
				delete(ps.Runtimes, evict.RuntimeVersion)
			}
		}
		for _, rt := range ps.Runtimes {
			if len(rt.Updates) > s.maxUpdatesPerRuntime {
				rt.Updates = rt.Updates[:s.maxUpdatesPerRuntime]
			}
		}
	}

	afterManifests := collectReferencedManifests(st)
	for mf := range beforeManifests {
		if !afterManifests[mf] {
			deletedManifests = append(deletedManifests, mf)
		}
	}
	sort.Strings(deletedManifests)

	// Recompute referenced assets across all platforms, retained runtimes, and retained updates.
	referenced := make(map[string]bool)
	for _, ps := range st.Platforms {
		if ps == nil {
			continue
		}
		for _, rt := range ps.Runtimes {
			for _, u := range rt.Updates {
				for _, sha := range u.AssetSHAs {
					referenced[sha] = true
				}
			}
		}
	}

	for sha, asset := range st.Assets {
		if referenced[sha] {
			if asset.RetiredAt != nil {
				asset.RetiredAt = nil
				stateChanged = true
			}
			continue
		}
		if asset.RetiredAt == nil {
			t := now
			asset.RetiredAt = &t
			stateChanged = true
			continue
		}
		if now.Sub(*asset.RetiredAt) >= s.assetGracePeriod {
			if s.isAssetPinned(sha) {
				pinnedSkipped++
				continue
			}
			delete(st.Assets, sha)
			deletedAssets = append(deletedAssets, sha)
			stateChanged = true
		}
	}
	if len(deletedManifests) > 0 {
		stateChanged = true
	}
	sort.Strings(deletedAssets)
	return deletedAssets, deletedManifests, pinnedSkipped, stateChanged
}

func (s *FileStore) unlinkFiles(deletedAssets, deletedManifests []string) {
	for _, sha := range deletedAssets {
		if err := os.Remove(filepath.Join(s.assetsDir, sha)); err != nil && !errors.Is(err, os.ErrNotExist) {
			s.logger.Warn("failed to unlink retired asset", "sha256", sha, "err", err)
		}
	}
	for _, mf := range deletedManifests {
		if err := os.Remove(filepath.Join(s.manifestsDir, mf)); err != nil && !errors.Is(err, os.ErrNotExist) {
			s.logger.Warn("failed to unlink evicted manifest", "manifest", mf, "err", err)
		}
	}
}

func (s *FileStore) stagePermanentAsset(a PublishAsset) (bool, error) {
	dstPath := filepath.Join(s.assetsDir, a.SHA256)
	if info, err := os.Stat(dstPath); err == nil && info.Mode().IsRegular() && info.Size() == a.Size {
		return false, nil
	}

	// Fast path: fsync staged file and atomically rename into assetsDir when on same filesystem.
	if a.StagedPath != "" {
		if err := syncRegularFile(a.StagedPath); err == nil {
			if err := os.Rename(a.StagedPath, dstPath); err == nil {
				if err := syncDir(s.assetsDir); err != nil {
					return true, fmt.Errorf("updates: fsync assets dir: %w", err)
				}
				return true, nil
			}
		}
	}

	// Fallback path (e.g. cross-device TempDir or Open-only PublishAsset):
	// stream into temp file in assetsDir, fsync, atomic rename, fsync dir.
	rc, err := a.Open()
	if err != nil {
		return false, fmt.Errorf("updates: open publish asset %s: %w", a.SHA256, err)
	}
	defer rc.Close()

	tmpFile, err := os.CreateTemp(s.assetsDir, ".tmp-asset-*")
	if err != nil {
		return false, fmt.Errorf("updates: create temp asset file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := func() { _ = os.Remove(tmpPath) }

	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		cleanupTmp()
		return false, fmt.Errorf("updates: chmod temp asset file: %w", err)
	}
	if _, err := io.Copy(tmpFile, rc); err != nil {
		_ = tmpFile.Close()
		cleanupTmp()
		return false, fmt.Errorf("updates: write temp asset %s: %w", a.SHA256, err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		cleanupTmp()
		return false, fmt.Errorf("updates: fsync temp asset %s: %w", a.SHA256, err)
	}
	if err := tmpFile.Close(); err != nil {
		cleanupTmp()
		return false, fmt.Errorf("updates: close temp asset %s: %w", a.SHA256, err)
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		cleanupTmp()
		return false, fmt.Errorf("updates: rename asset %s: %w", a.SHA256, err)
	}
	if err := syncDir(s.assetsDir); err != nil {
		return true, fmt.Errorf("updates: fsync assets dir: %w", err)
	}
	return true, nil
}

func (s *FileStore) persistStateLocked(next *persistedState) error {
	data, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return fmt.Errorf("updates: marshal state: %w", err)
	}
	data = append(data, '\n')
	if err := writeFileAtomic(s.statePath, data, 0o600); err != nil {
		return fmt.Errorf("updates: persist state: %w", err)
	}
	return nil
}

func (s *FileStore) dedupPublishResult(rec *persistedUpdateRecord) *PublishResult {
	var manifestBytes []byte
	if rec.ManifestFile != "" {
		if b, err := os.ReadFile(filepath.Join(s.manifestsDir, rec.ManifestFile)); err == nil {
			manifestBytes = b
		}
	}
	return &PublishResult{
		Update: StoredUpdate{
			Platform:        rec.Platform,
			RuntimeVersion:  rec.RuntimeVersion,
			UpdateID:        rec.UpdateID,
			GitSHA:          rec.GitSHA,
			PublishSequence: rec.PublishSequence,
			Signature:       rec.Signature,
			ManifestBytes:   manifestBytes,
			PublishedAt:     rec.PublishedAt,
		},
		Deduplicated: true,
	}
}

func (s *FileStore) pinAssets(shas []string) {
	s.pinMu.Lock()
	defer s.pinMu.Unlock()
	for _, sha := range shas {
		s.inFlightAssets[sha]++
	}
}

func (s *FileStore) unpinAssets(shas []string) {
	s.pinMu.Lock()
	defer s.pinMu.Unlock()
	for _, sha := range shas {
		if s.inFlightAssets[sha] <= 1 {
			delete(s.inFlightAssets, sha)
		} else {
			s.inFlightAssets[sha]--
		}
	}
}

func (s *FileStore) isAssetPinned(sha string) bool {
	s.pinMu.Lock()
	defer s.pinMu.Unlock()
	return s.inFlightAssets[sha] > 0
}

func (s *FileStore) assetPinCount(sha string) int {
	s.pinMu.Lock()
	defer s.pinMu.Unlock()
	return s.inFlightAssets[sha]
}

func cleanupAssetsUnderLock(s *FileStore, placedAssets []string) {
	for _, sha := range placedAssets {
		if _, tracked := s.state.Assets[sha]; tracked {
			continue
		}
		if s.assetPinCount(sha) > 1 {
			continue
		}
		_ = os.Remove(filepath.Join(s.assetsDir, sha))
	}
}

func ensurePlatformState(st *persistedState, platform Platform) *platformState {
	ps := st.Platforms[platform]
	if ps == nil {
		ps = &platformState{
			Runtimes: make(map[string]*persistedRuntime),
		}
		st.Platforms[platform] = ps
	}
	if ps.Runtimes == nil {
		ps.Runtimes = make(map[string]*persistedRuntime)
	}
	return ps
}

func collectReferencedManifests(st *persistedState) map[string]bool {
	out := make(map[string]bool)
	if st == nil {
		return out
	}
	for _, ps := range st.Platforms {
		if ps == nil {
			continue
		}
		for _, rt := range ps.Runtimes {
			for _, u := range rt.Updates {
				if u.ManifestFile != "" {
					out[u.ManifestFile] = true
				}
			}
		}
	}
	return out
}

func clonePersistedState(src *persistedState) *persistedState {
	dst := newEmptyState()
	dst.Version = src.Version
	for plat, ps := range src.Platforms {
		if ps == nil {
			continue
		}
		psCopy := &platformState{
			MaxSequence: ps.MaxSequence,
			Runtimes:    make(map[string]*persistedRuntime, len(ps.Runtimes)),
		}
		if ps.Fingerprint != nil {
			fp := *ps.Fingerprint
			psCopy.Fingerprint = &fp
		}
		if ps.DeliveryState != nil {
			ds := *ps.DeliveryState
			psCopy.DeliveryState = &ds
		}
		for rv, rt := range ps.Runtimes {
			if rt == nil {
				continue
			}
			rtCopy := &persistedRuntime{
				RuntimeVersion: rt.RuntimeVersion,
				LastSequence:   rt.LastSequence,
				LastActivityAt: rt.LastActivityAt,
				Updates:        make([]persistedUpdateRecord, len(rt.Updates)),
			}
			for i, u := range rt.Updates {
				uCopy := u
				uCopy.AssetSHAs = append([]string(nil), u.AssetSHAs...)
				rtCopy.Updates[i] = uCopy
			}
			psCopy.Runtimes[rv] = rtCopy
		}
		dst.Platforms[plat] = psCopy
	}
	for sha, a := range src.Assets {
		if a == nil {
			continue
		}
		aCopy := *a
		if a.RetiredAt != nil {
			t := *a.RetiredAt
			aCopy.RetiredAt = &t
		}
		dst.Assets[sha] = &aCopy
	}
	for k, e := range src.Idempotency {
		if e == nil {
			continue
		}
		eCopy := *e
		if e.PublishUpdate != nil {
			pu := *e.PublishUpdate
			pu.AssetSHAs = append([]string(nil), e.PublishUpdate.AssetSHAs...)
			eCopy.PublishUpdate = &pu
		}
		if e.Fingerprint != nil {
			fp := *e.Fingerprint
			eCopy.Fingerprint = &fp
		}
		if e.DeliveryState != nil {
			ds := *e.DeliveryState
			eCopy.DeliveryState = &ds
		}
		dst.Idempotency[k] = &eCopy
	}
	return dst
}

func pruneIdempotency(st *persistedState) {
	if len(st.Idempotency) <= maxIdempEntries {
		return
	}
	type kv struct {
		key string
		ts  time.Time
	}
	items := make([]kv, 0, len(st.Idempotency))
	for k, v := range st.Idempotency {
		items = append(items, kv{key: k, ts: v.CreatedAt})
	}
	sort.Slice(items, func(i, j int) bool {
		if !items[i].ts.Equal(items[j].ts) {
			return items[i].ts.After(items[j].ts)
		}
		return items[i].key < items[j].key
	})
	for _, old := range items[maxIdempEntries:] {
		delete(st.Idempotency, old.key)
	}
}

func scopedIdempKey(kind string, platform Platform, raw string) string {
	if raw == "" {
		return ""
	}
	return fmt.Sprintf("%s:%s:%s", kind, platform, raw)
}

func publishRequestFingerprint(req PublishRequest) string {
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "publish|%s|%s|%s|%s|%d|%s|",
		req.Platform, req.RuntimeVersion, req.UpdateID, req.GitSHA, req.PublishSequence, req.Signature)
	h.Write(req.ManifestBytes)
	return hex.EncodeToString(h.Sum(nil))
}

func fingerprintRequestFingerprint(req PutFingerprintRequest) string {
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "fingerprint|%s|%s|%d|%s|%s|%d",
		req.Platform, req.Fingerprint, req.BuildNumber, req.NativeGitSHA, req.RawUploadedAt, req.NativeSequence)
	return hex.EncodeToString(h.Sum(nil))
}

func deliveryStateRequestFingerprint(req PutDeliveryStateRequest) string {
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "delivery-state|%s|%s|%s|%d|%s|%s|%d|%s",
		req.Platform, req.LastDeliveredGitSHA, req.LastDeliveredKind, req.DeliverySequence,
		req.RuntimeVersion, req.UpdateID, req.BuildNumber, req.RawUpdatedAt)
	return hex.EncodeToString(h.Sum(nil))
}

func validManifestFileName(name string) bool {
	if name == "" || filepath.Base(name) != name {
		return false
	}
	if strings.Contains(name, "..") || strings.ContainsAny(name, `/\`) {
		return false
	}
	return strings.HasSuffix(name, ".json")
}

func writeTempFile(dir, pattern string, data []byte, perm os.FileMode) (string, error) {
	tmp, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", fmt.Errorf("create temp file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }

	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		cleanup()
		return "", fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return "", fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanup()
		return "", fmt.Errorf("fsync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return "", fmt.Errorf("close temp file: %w", err)
	}
	return tmpPath, nil
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	tmpPath, err := writeTempFile(dir, ".tmp-*", data, perm)
	if err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("rename temp file: %w", err)
	}
	if err := syncDir(dir); err != nil {
		return fmt.Errorf("fsync parent dir: %w", err)
	}
	return nil
}

func syncRegularFile(path string) error {
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	syncErr := f.Sync()
	closeErr := f.Close()
	if syncErr != nil {
		return syncErr
	}
	return closeErr
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	syncErr := d.Sync()
	closeErr := d.Close()
	if syncErr != nil {
		return syncErr
	}
	return closeErr
}
