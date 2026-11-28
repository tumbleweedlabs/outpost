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
	writable atomic.Bool
}

// Verify the endpoint honors conditions before enabling user writes. Some
// compatible endpoints support PUT and DELETE but silently ignore conditions.
func (s *Service) s3Writable(ctx context.Context, target s3WorkspaceTarget) bool {
	value, _ := s.s3WriteChecks.LoadOrStore(target, &s3WriteCheck{})
	check := value.(*s3WriteCheck)
	check.mu.Lock()
	defer check.mu.Unlock()
	now := s.clock.Now()
	if now.Before(check.expires) {
		return check.writable.Load()
	}
	probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	writable := verifyS3ConditionalWrites(probeCtx, s.newS3Client(target.cfg), target.objectKey(".outpost/conditional-"+uuid.NewString()))
	if ctx.Err() != nil {
		return false
	}
	check.writable.Store(writable)
	check.expires = now.Add(time.Hour)
	if !writable {
		check.expires = now.Add(5 * time.Minute)
	}
	return writable
}

func (s *Service) cachedS3Writable(target s3WorkspaceTarget) bool {
	value, ok := s.s3WriteChecks.Load(target)
	return ok && value.(*s3WriteCheck).writable.Load()
}

func (s *Service) signalS3Capabilities(ctx context.Context, workspaceID string) {
	change, err := s.appendStorageChange(ctx, s.store.WriteQueries(), workspaceID)
	if err == nil {
		s.sync.NotifyChange(change)
	}
}

func verifyS3ConditionalWrites(ctx context.Context, client *s3Client, key string) bool {
	token := uuid.NewString()
	if err := client.putObject(ctx, key, nil, 0, "", token, ""); err != nil {
		return false
	}
	meta, err := client.HeadObject(ctx, key)
	if err != nil || meta.ETag == "" || meta.Mutation != token {
		return false
	}
	cleanupETag := meta.ETag
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		_ = client.deleteObject(cleanup, key, cleanupETag)
	}()
	wrong := "outpost-condition-probe-nonexistent"
	if err := client.putObject(ctx, key, nil, 0, "", "", ""); !errors.Is(err, errS3Condition) {
		return false
	}
	if err := client.putObject(ctx, key, nil, 0, wrong, "", ""); !errors.Is(err, errS3Condition) {
		return false
	}
	if err := client.deleteObject(ctx, key, wrong); !errors.Is(err, errS3Condition) {
		return false
	}
	if err := client.putObject(ctx, key, strings.NewReader("outpost"), 7, meta.ETag, "", ""); err != nil {
		return false
	}
	fresh, err := client.HeadObject(ctx, key)
	if err != nil || fresh.ETag == "" || fresh.ETag == meta.ETag {
		return false
	}
	cleanupETag = fresh.ETag
	return client.deleteObject(ctx, key, fresh.ETag) == nil
}
