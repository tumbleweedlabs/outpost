package drive

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

type s3WriteCheck struct {
	mu       sync.Mutex
	expires  time.Time
	verified atomic.Uint32
}

const (
	s3VerifiedWrite uint32 = 1 << iota
	s3VerifiedDelete
)

const s3DeleteCheckFailed = S3PermissionError("Delete check failed. Grant s3:DeleteObject under the effective prefix and use a provider that honors conditional deletes.")

func (s *Service) s3Writable(ctx context.Context, target s3WorkspaceTarget) bool {
	return s.s3VerifiedPermissions(ctx, target)&s3VerifiedWrite != 0
}

// Legacy assignments keep the original combined write and delete check.
func (s *Service) s3VerifiedPermissions(ctx context.Context, target s3WorkspaceTarget) uint32 {
	if target.permissions == s3Read {
		return 0
	}
	value, _ := s.s3WriteChecks.LoadOrStore(target, &s3WriteCheck{})
	check := value.(*s3WriteCheck)
	check.mu.Lock()
	defer check.mu.Unlock()
	now := s.clock.Now()
	if now.Before(check.expires) {
		return check.verified.Load()
	}
	probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	err := s.probeS3Writes(probeCtx, target)
	if ctx.Err() != nil {
		return 0
	}
	var verified uint32
	switch {
	case err == nil:
		verified = s3VerifiedWrite
		if target.permissions != s3Write {
			verified |= s3VerifiedDelete
		}
	case target.permissions == s3Delete && errors.Is(err, s3DeleteCheckFailed):
		verified = s3VerifiedWrite
	}
	check.verified.Store(verified)
	check.expires = now.Add(time.Hour)
	if err != nil {
		check.expires = now.Add(5 * time.Minute)
	}
	return verified
}

func (s *Service) cachedS3Permissions(target s3WorkspaceTarget) uint32 {
	value, ok := s.s3WriteChecks.Load(target)
	if !ok {
		return 0
	}
	return value.(*s3WriteCheck).verified.Load()
}

func (s *Service) signalS3Capabilities(ctx context.Context, workspaceID string) {
	change, err := s.appendStorageChange(ctx, s.store.WriteQueries(), workspaceID)
	if err == nil {
		s.sync.NotifyChange(change)
	}
}

func (s *Service) s3Deletable(ctx context.Context, target s3WorkspaceTarget) bool {
	return s.s3VerifiedPermissions(ctx, target)&s3VerifiedDelete != 0
}

func (s *Service) verifyS3Assignment(ctx context.Context, target s3WorkspaceTarget) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	client := s.newS3Client(target.cfg)
	page, err := client.ListObjectsV2(ctx, target.listPrefix(), "", 1)
	if err != nil {
		return S3PermissionError("Read check failed. Grant s3:ListBucket for the effective prefix and verify the endpoint and credentials.")
	}
	key := target.objectKey(".outpost/read-" + uuid.NewString())
	empty := len(page.Objects) == 0
	if !empty {
		key = page.Objects[0].Key
	}
	// S3 authorizes HeadObject using the GetObject permission.
	_, err = client.HeadObject(ctx, key)
	if err != nil && (!empty || !errors.Is(err, ErrNotFound)) {
		return S3PermissionError("Read check failed. Grant s3:GetObject for objects under the effective prefix.")
	}
	if target.permissions == s3Read {
		return nil
	}
	value, _ := s.s3WriteChecks.LoadOrStore(target, &s3WriteCheck{})
	check := value.(*s3WriteCheck)
	check.mu.Lock()
	defer check.mu.Unlock()
	if err := s.probeS3Writes(ctx, target); err != nil {
		return err
	}
	check.expires = s.clock.Now().Add(time.Hour)
	verified := s3VerifiedWrite
	if target.permissions != s3Write {
		verified |= s3VerifiedDelete
	}
	check.verified.Store(verified)
	return nil
}

func (s *Service) probeS3Writes(ctx context.Context, target s3WorkspaceTarget) error {
	deleteEnabled := target.permissions != s3Write
	key := target.objectKey(".outpost/conditional-write")
	if deleteEnabled {
		key = target.objectKey(".outpost/conditional-" + uuid.NewString())
	}
	return verifyS3ConditionalWrites(ctx, s.newS3Client(target.cfg), key, deleteEnabled)
}

func verifyS3ConditionalWrites(ctx context.Context, client *s3Client, key string, deleteEnabled bool) error {
	writeFailed := S3PermissionError("Write check failed. Grant s3:PutObject under the effective prefix and use a provider that honors conditional writes.")
	token := uuid.NewString()
	meta, err := client.HeadObject(ctx, key)
	if errors.Is(err, ErrNotFound) {
		if err := client.putObject(ctx, key, nil, 0, "", token, ""); err != nil {
			return writeFailed
		}
		meta, err = client.HeadObject(ctx, key)
		if meta.Mutation != token {
			return writeFailed
		}
	}
	if err != nil || meta.ETag == "" || meta.Mutation == "" {
		return writeFailed
	}
	cleanupETag := meta.ETag
	if deleteEnabled {
		defer func() {
			if cleanupETag == "" {
				return
			}
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			_ = client.deleteObject(cleanup, key, cleanupETag)
		}()
	}
	wrong := "outpost-condition-probe-nonexistent"
	if err := client.putObject(ctx, key, nil, 0, "", "", ""); !errors.Is(err, errS3Condition) {
		return writeFailed
	}
	if err := client.putObject(ctx, key, nil, 0, wrong, "", ""); !errors.Is(err, errS3Condition) {
		return writeFailed
	}
	if err := client.putObject(ctx, key, strings.NewReader(token), int64(len(token)), meta.ETag, token, ""); err != nil {
		return writeFailed
	}
	fresh, err := client.HeadObject(ctx, key)
	if err != nil || fresh.ETag == "" || fresh.ETag == meta.ETag || fresh.Mutation != token {
		return writeFailed
	}
	cleanupETag = fresh.ETag
	if deleteEnabled {
		if err := client.deleteObject(ctx, key, wrong); !errors.Is(err, errS3Condition) {
			return s3DeleteCheckFailed
		}
		if err := client.deleteObject(ctx, key, fresh.ETag); err != nil {
			return s3DeleteCheckFailed
		}
		cleanupETag = ""
	}
	return nil
}
