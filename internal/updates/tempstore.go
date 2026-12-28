package updates

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type tempAssetMeta struct {
	contentType string
	size        int64
	path        string
}

type runtimeKey struct {
	platform       Platform
	runtimeVersion string
}

// TempStore is a thread-safe, directory-backed temporary Store implementation
// for testing and development of the HTTP service seam.
type TempStore struct {
	dir string
	now func() time.Time

	mu     sync.RWMutex
	active map[runtimeKey]StoredUpdate
	maxSeq map[Platform]int64
	assets map[string]tempAssetMeta
	idemp  map[string]idempEntry
}

type idempEntry struct {
	fingerprint string
	update      StoredUpdate
}

// NewTempStore initializes a temporary directory-backed Store under dir.
func NewTempStore(dir string) (*TempStore, error) {
	if dir == "" {
		return nil, fmt.Errorf("updates: temp store directory is required")
	}
	assetsDir := filepath.Join(dir, "assets")
	if err := os.MkdirAll(assetsDir, 0o700); err != nil {
		return nil, fmt.Errorf("updates: create temp store dir: %w", err)
	}
	return &TempStore{
		dir:    dir,
		now:    func() time.Time { return time.Now().UTC() },
		active: make(map[runtimeKey]StoredUpdate),
		maxSeq: make(map[Platform]int64),
		assets: make(map[string]tempAssetMeta),
		idemp:  make(map[string]idempEntry),
	}, nil
}

// GetActiveUpdate returns the latest published update for (platform, runtimeVersion).
func (s *TempStore) GetActiveUpdate(_ context.Context, platform Platform, runtimeVersion string) (*StoredUpdate, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	u, ok := s.active[runtimeKey{platform: platform, runtimeVersion: runtimeVersion}]
	if !ok {
		return nil, ErrNotFound
	}
	cp := u
	cp.ManifestBytes = append([]byte(nil), u.ManifestBytes...)
	return &cp, nil
}

// GetAsset opens a previously stored asset by its 64-character lowercase hex SHA-256.
func (s *TempStore) GetAsset(_ context.Context, sha256Hex string) (*StoredAsset, error) {
	s.mu.RLock()
	meta, ok := s.assets[sha256Hex]
	s.mu.RUnlock()
	if !ok {
		return nil, ErrNotFound
	}
	f, err := os.Open(meta.path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("updates: open temp asset: %w", err)
	}
	return &StoredAsset{
		SHA256:      sha256Hex,
		ContentType: meta.contentType,
		Size:        meta.size,
		Body:        f,
	}, nil
}

// PublishUpdate writes assets into the temporary directory and updates the active manifest pointer.
func (s *TempStore) PublishUpdate(_ context.Context, req PublishRequest) (*PublishResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	reqFingerprint := fmt.Sprintf("%s|%s|%s|%s|%d|%s",
		req.Platform, req.RuntimeVersion, req.UpdateID, req.GitSHA, req.PublishSequence, req.Signature)

	if req.IdempotencyKey != "" {
		if existing, ok := s.idemp[req.IdempotencyKey]; ok {
			if existing.fingerprint != reqFingerprint {
				return nil, ErrIdempotencyConflict
			}
			cp := existing.update
			cp.ManifestBytes = append([]byte(nil), existing.update.ManifestBytes...)
			return &PublishResult{Update: cp, Deduplicated: true}, nil
		}
	}

	if req.PublishSequence <= s.maxSeq[req.Platform] {
		return nil, fmt.Errorf("%w: got %d, current %d", ErrStaleSequence, req.PublishSequence, s.maxSeq[req.Platform])
	}

	staged := make(map[string]tempAssetMeta, len(req.Assets))
	for _, a := range req.Assets {
		dstPath := filepath.Join(s.dir, "assets", a.SHA256)
		if _, exists := s.assets[a.SHA256]; !exists {
			if err := writeAssetFile(dstPath, a.Open); err != nil {
				return nil, err
			}
		}
		staged[a.SHA256] = tempAssetMeta{
			contentType: a.ContentType,
			size:        a.Size,
			path:        dstPath,
		}
	}

	for sha, meta := range staged {
		s.assets[sha] = meta
	}

	stored := StoredUpdate{
		Platform:        req.Platform,
		RuntimeVersion:  req.RuntimeVersion,
		UpdateID:        req.UpdateID,
		GitSHA:          req.GitSHA,
		PublishSequence: req.PublishSequence,
		Signature:       req.Signature,
		ManifestBytes:   append([]byte(nil), req.ManifestBytes...),
		PublishedAt:     s.now(),
	}
	s.active[runtimeKey{platform: req.Platform, runtimeVersion: req.RuntimeVersion}] = stored
	s.maxSeq[req.Platform] = req.PublishSequence
	if req.IdempotencyKey != "" {
		s.idemp[req.IdempotencyKey] = idempEntry{
			fingerprint: reqFingerprint,
			update:      stored,
		}
	}

	cp := stored
	cp.ManifestBytes = append([]byte(nil), stored.ManifestBytes...)
	return &PublishResult{Update: cp}, nil
}

func writeAssetFile(dstPath string, openFn func() (io.ReadCloser, error)) error {
	rc, err := openFn()
	if err != nil {
		return fmt.Errorf("updates: open publish asset: %w", err)
	}
	defer rc.Close()

	tmpPath := dstPath + ".tmp"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("updates: create temp asset file: %w", err)
	}
	if _, err := io.Copy(f, rc); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("updates: copy temp asset: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("updates: close temp asset: %w", err)
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("updates: rename temp asset: %w", err)
	}
	return nil
}
