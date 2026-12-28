package updates_test

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/updates"
)

type tempAssetMeta struct {
	contentType string
	size        int64
	path        string
}

type runtimeKey struct {
	platform       updates.Platform
	runtimeVersion string
}

type idempEntry struct {
	fingerprint string
	update      updates.StoredUpdate
}

// tempStore is a test-only, directory-backed Store implementation exercising
// the persistence seam (including atomic rename from PublishAsset.StagedPath).
type tempStore struct {
	dir string
	now func() time.Time

	mu             sync.RWMutex
	active         map[runtimeKey]updates.StoredUpdate
	maxPublishSeq  map[updates.Platform]int64
	maxNativeSeq   map[updates.Platform]int64
	maxDeliverySeq map[updates.Platform]int64
	assets         map[string]tempAssetMeta
	idemp          map[string]idempEntry
	fingerprints   map[updates.Platform]updates.FingerprintRecord
	delivery       map[updates.Platform]updates.DeliveryState
}

func newTempStore(dir string) (*tempStore, error) {
	if dir == "" {
		return nil, fmt.Errorf("temp store directory is required")
	}
	assetsDir := filepath.Join(dir, "assets")
	if err := os.MkdirAll(assetsDir, 0o700); err != nil {
		return nil, fmt.Errorf("create temp store dir: %w", err)
	}
	return &tempStore{
		dir:            dir,
		now:            func() time.Time { return time.Now().UTC() },
		active:         make(map[runtimeKey]updates.StoredUpdate),
		maxPublishSeq:  make(map[updates.Platform]int64),
		maxNativeSeq:   make(map[updates.Platform]int64),
		maxDeliverySeq: make(map[updates.Platform]int64),
		assets:         make(map[string]tempAssetMeta),
		idemp:          make(map[string]idempEntry),
		fingerprints:   make(map[updates.Platform]updates.FingerprintRecord),
		delivery:       make(map[updates.Platform]updates.DeliveryState),
	}, nil
}

func (s *tempStore) GetActiveUpdate(_ context.Context, platform updates.Platform, runtimeVersion string) (*updates.StoredUpdate, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	u, ok := s.active[runtimeKey{platform: platform, runtimeVersion: runtimeVersion}]
	if !ok {
		return nil, updates.ErrNotFound
	}
	cp := u
	cp.ManifestBytes = append([]byte(nil), u.ManifestBytes...)
	return &cp, nil
}

func (s *tempStore) GetAsset(_ context.Context, sha256Hex string) (*updates.StoredAsset, error) {
	s.mu.RLock()
	meta, ok := s.assets[sha256Hex]
	s.mu.RUnlock()
	if !ok {
		return nil, updates.ErrNotFound
	}
	f, err := os.Open(meta.path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, updates.ErrNotFound
		}
		return nil, fmt.Errorf("open temp asset: %w", err)
	}
	return &updates.StoredAsset{
		SHA256:      sha256Hex,
		ContentType: meta.contentType,
		Size:        meta.size,
		Body:        f,
	}, nil
}

func (s *tempStore) PublishUpdate(_ context.Context, req updates.PublishRequest) (*updates.PublishResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	reqFingerprint := fmt.Sprintf("%s|%s|%s|%s|%d|%s",
		req.Platform, req.RuntimeVersion, req.UpdateID, req.GitSHA, req.PublishSequence, req.Signature)

	if req.IdempotencyKey != "" {
		if existing, ok := s.idemp[req.IdempotencyKey]; ok {
			if existing.fingerprint != reqFingerprint {
				return nil, updates.ErrIdempotencyConflict
			}
			cp := existing.update
			cp.ManifestBytes = append([]byte(nil), existing.update.ManifestBytes...)
			return &updates.PublishResult{Update: cp, Deduplicated: true}, nil
		}
	}

	if req.PublishSequence <= s.maxPublishSeq[req.Platform] {
		return nil, fmt.Errorf("%w: got %d, current %d", updates.ErrStaleSequence, req.PublishSequence, s.maxPublishSeq[req.Platform])
	}

	staged := make(map[string]tempAssetMeta, len(req.Assets))
	for _, a := range req.Assets {
		if _, exists := s.assets[a.SHA256]; exists {
			// Preserve existing immutable content-addressed asset and metadata.
			continue
		}
		dstPath := filepath.Join(s.dir, "assets", a.SHA256)
		if err := moveOrCopyAsset(dstPath, a); err != nil {
			return nil, err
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

	stored := updates.StoredUpdate{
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
	s.maxPublishSeq[req.Platform] = req.PublishSequence
	if req.IdempotencyKey != "" {
		s.idemp[req.IdempotencyKey] = idempEntry{
			fingerprint: reqFingerprint,
			update:      stored,
		}
	}

	cp := stored
	cp.ManifestBytes = append([]byte(nil), stored.ManifestBytes...)
	return &updates.PublishResult{Update: cp}, nil
}

func (s *tempStore) GetFingerprints(_ context.Context) (map[updates.Platform]updates.FingerprintRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[updates.Platform]updates.FingerprintRecord, len(s.fingerprints))
	for k, v := range s.fingerprints {
		out[k] = v
	}
	return out, nil
}

func (s *tempStore) GetFingerprint(_ context.Context, platform updates.Platform) (*updates.FingerprintRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rec, ok := s.fingerprints[platform]
	if !ok {
		return nil, updates.ErrNotFound
	}
	return &rec, nil
}

func (s *tempStore) PutFingerprint(_ context.Context, req updates.PutFingerprintRequest) (*updates.PutFingerprintResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if req.NativeSequence <= s.maxNativeSeq[req.Platform] {
		return nil, updates.ErrStaleSequence
	}
	if prev, ok := s.fingerprints[req.Platform]; ok && req.BuildNumber < prev.BuildNumber {
		return nil, updates.ErrRegressingBuildNumber
	}
	now := s.now()
	uploadedAt := now
	if req.UploadedAt != nil {
		uploadedAt = req.UploadedAt.UTC()
	}
	nextDelSeq := max(s.maxDeliverySeq[req.Platform]+1, req.NativeSequence)
	fp := updates.FingerprintRecord{
		Platform:       req.Platform,
		Fingerprint:    req.Fingerprint,
		BuildNumber:    req.BuildNumber,
		NativeGitSHA:   req.NativeGitSHA,
		UploadedAt:     uploadedAt,
		NativeSequence: req.NativeSequence,
	}
	ds := updates.DeliveryState{
		Platform:            req.Platform,
		LastDeliveredGitSHA: req.NativeGitSHA,
		LastDeliveredKind:   updates.DeliveryKindNative,
		DeliverySequence:    nextDelSeq,
		RuntimeVersion:      req.Fingerprint,
		BuildNumber:         req.BuildNumber,
		UpdatedAt:           now,
	}
	s.fingerprints[req.Platform] = fp
	s.delivery[req.Platform] = ds
	s.maxNativeSeq[req.Platform] = req.NativeSequence
	s.maxDeliverySeq[req.Platform] = nextDelSeq
	return &updates.PutFingerprintResult{Fingerprint: fp, DeliveryState: ds}, nil
}

func (s *tempStore) GetDeliveryStates(_ context.Context) (map[updates.Platform]updates.DeliveryState, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[updates.Platform]updates.DeliveryState, len(s.delivery))
	for k, v := range s.delivery {
		out[k] = v
	}
	return out, nil
}

func (s *tempStore) GetDeliveryState(_ context.Context, platform updates.Platform) (*updates.DeliveryState, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rec, ok := s.delivery[platform]
	if !ok {
		return nil, updates.ErrNotFound
	}
	return &rec, nil
}

func (s *tempStore) PutDeliveryState(_ context.Context, req updates.PutDeliveryStateRequest) (*updates.PutDeliveryStateResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if req.DeliverySequence <= s.maxDeliverySeq[req.Platform] {
		return nil, updates.ErrStaleSequence
	}
	now := s.now()
	updatedAt := now
	if req.UpdatedAt != nil {
		updatedAt = req.UpdatedAt.UTC()
	}
	ds := updates.DeliveryState{
		Platform:            req.Platform,
		LastDeliveredGitSHA: req.LastDeliveredGitSHA,
		LastDeliveredKind:   req.LastDeliveredKind,
		DeliverySequence:    req.DeliverySequence,
		RuntimeVersion:      req.RuntimeVersion,
		UpdateID:            req.UpdateID,
		BuildNumber:         req.BuildNumber,
		UpdatedAt:           updatedAt,
	}
	s.delivery[req.Platform] = ds
	s.maxDeliverySeq[req.Platform] = req.DeliverySequence
	return &updates.PutDeliveryStateResult{DeliveryState: ds}, nil
}

func moveOrCopyAsset(dstPath string, a updates.PublishAsset) error {
	if a.StagedPath != "" {
		if err := os.Rename(a.StagedPath, dstPath); err == nil {
			return nil
		}
	}
	rc, err := a.Open()
	if err != nil {
		return fmt.Errorf("open publish asset: %w", err)
	}
	defer rc.Close()

	tmpPath := dstPath + ".tmp"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("create temp asset file: %w", err)
	}
	if _, err := io.Copy(f, rc); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("copy temp asset: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temp asset: %w", err)
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("rename temp asset: %w", err)
	}
	return nil
}
