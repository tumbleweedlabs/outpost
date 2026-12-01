package mail

import (
	"context"
	"errors"
	"sync"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// defaultMailCacheLimitBytes is the per-Workspace limit used when no
// configuration is loaded (unit tests). The Instance default comes from
// mail.cache_limit_bytes.
const defaultMailCacheLimitBytes = 1 << 30

// evictionPageSize is how many least recently used blobs one eviction pass
// looks at before it counts the cache again.
const evictionPageSize = 64

// blobCache coordinates the files of the mail blob store with their
// mail_blobs rows. A blob is "held" while a writer is between writing its
// file and committing its row, or while a reader streams it. Eviction never
// removes a held blob, and a writer that wants a blob waits until an eviction
// that already started on it has removed both row and file, so a row never
// points at a file eviction removed underneath it.
type blobCache struct {
	mu    sync.Mutex
	holds map[blobKey]int
	// bodyLocks serialise on-demand downloads of one message's body.
	bodyLocks sync.Map
	// slots bounds how many message parts are extracted at once.
	slotsOnce sync.Once
	slots     chan struct{}
}

type blobKey struct {
	workspaceID string
	sha256      string
}

// holdBlob keeps eviction away from one blob until the returned release runs.
// Call it before writing or reading the blob's file and release it after the
// row that registers the blob has committed, or after the read finishes.
// Never call it inside a database transaction: eviction holds the lock
// while it writes.
func (s *Service) holdBlob(workspaceID, sha string) (release func()) {
	k := blobKey{workspaceID, sha}
	c := &s.cache
	c.mu.Lock()
	if c.holds == nil {
		c.holds = make(map[blobKey]int)
	}
	c.holds[k]++
	c.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			if c.holds[k] <= 1 {
				delete(c.holds, k)
			} else {
				c.holds[k]--
			}
			c.mu.Unlock()
		})
	}
}

// putHeldBlob writes raw to the blob store and holds it, so eviction cannot
// remove it before the caller registers it.
func (s *Service) putHeldBlob(bs *BlobStore, workspaceID string, raw []byte) (BlobMeta, func(), error) {
	sha := blobDigest(raw)
	release := s.holdBlob(workspaceID, sha)
	meta, err := bs.Put(workspaceID, raw)
	if err != nil {
		release()
		return BlobMeta{}, nil, err
	}
	return meta, release, nil
}

// mailCacheLimit is the per-Workspace limit on unpinned blob bytes.
func (s *Service) mailCacheLimit() int64 {
	if cfg := s.Config(); cfg != nil && cfg.MailCacheLimitBytes > 0 {
		return cfg.MailCacheLimitBytes
	}
	return defaultMailCacheLimitBytes
}

// mailCacheFull reports whether the Workspace's unpinned blobs already fill
// its cache limit, so prefetching more would only evict what it just stored.
func (s *Service) mailCacheFull(ctx context.Context, workspaceID string) (bool, error) {
	used, err := s.store.Queries().SumUnpinnedMailBlobBytes(ctx, workspaceID)
	if err != nil {
		return false, err
	}
	return used >= s.mailCacheLimit(), nil
}

// enforceCacheLimit removes the least recently used unpinned blobs of a
// Workspace until its unpinned bytes fit the cache limit. Pinned blobs (POP3
// mail, which has no server copy to fetch again) are never removed. Messages
// keep their metadata, text and blob digest, so an evicted body downloads
// again when it is next opened.
func (s *Service) enforceCacheLimit(ctx context.Context, workspaceID string) error {
	bs, err := s.BlobStore()
	if err != nil {
		return err
	}
	limit := s.mailCacheLimit()
	for {
		used, err := s.store.Queries().SumUnpinnedMailBlobBytes(ctx, workspaceID)
		if err != nil {
			return err
		}
		if used <= limit {
			return nil
		}
		candidates, err := s.store.Queries().ListEvictableMailBlobs(ctx, sqlcgen.ListEvictableMailBlobsParams{
			WorkspaceID: workspaceID,
			PageSize:    evictionPageSize,
		})
		if err != nil {
			return err
		}
		removed := false
		for _, c := range candidates {
			if used <= limit {
				return nil
			}
			ok, err := s.evictBlob(ctx, bs, workspaceID, c.Sha256)
			if err != nil {
				return err
			}
			if ok {
				used -= c.CompressedBytes
				removed = true
			}
		}
		if !removed {
			// Everything left is held by a writer or reader; the next
			// pass after they finish trims it.
			return nil
		}
	}
}

// evictBlob removes one unpinned blob's row and file unless the blob is held.
func (s *Service) evictBlob(ctx context.Context, bs *BlobStore, workspaceID, sha string) (bool, error) {
	c := &s.cache
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.holds[blobKey{workspaceID, sha}] > 0 {
		return false, nil
	}
	var deleted int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.DeleteUnpinnedMailBlob(ctx, sqlcgen.DeleteUnpinnedMailBlobParams{
			WorkspaceID: workspaceID,
			Sha256:      sha,
		})
		deleted = n
		return err
	})
	if err != nil || deleted == 0 {
		// Pinned since it was listed, or already gone.
		return false, err
	}
	if err := bs.Delete(workspaceID, sha); err != nil {
		return true, err
	}
	return true, nil
}

// enforceCacheLimitLogged trims the cache and logs, rather than returns, a
// failure: the body that triggered it is already stored.
func (s *Service) enforceCacheLimitLogged(ctx context.Context, workspaceID string) {
	if err := s.enforceCacheLimit(context.WithoutCancel(ctx), workspaceID); err != nil {
		s.logger.Warn("mail cache limit not enforced", "workspace_id", workspaceID, "error", err)
	}
}

// ErrBlobNotRegistered is returned by PinBlob for a digest the Workspace
// has no blob row for.
var ErrBlobNotRegistered = errors.New("mail blob not registered")

// PinBlob marks a stored blob as pinned (never evicted) or releases the pin.
// POP3 mail pins its blobs, because the server may have deleted its copy.
func (s *Service) PinBlob(ctx context.Context, workspaceID, sha string, pinned bool) error {
	var v int64
	if pinned {
		v = 1
	}
	var n int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		n, err = q.SetMailBlobPinned(ctx, sqlcgen.SetMailBlobPinnedParams{
			Pinned:      v,
			WorkspaceID: workspaceID,
			Sha256:      sha,
		})
		return err
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrBlobNotRegistered
	}
	if !pinned {
		s.enforceCacheLimitLogged(ctx, workspaceID)
	}
	return nil
}

// partSlots bounds concurrent part extractions across the Instance.
func (s *Service) partSlots() chan struct{} {
	s.cache.slotsOnce.Do(func() { s.cache.slots = make(chan struct{}, maxConcurrentPartReads) })
	return s.cache.slots
}

// lockMessageBody serialises on-demand body downloads of one message.
func (s *Service) lockMessageBody(messageID string) func() {
	val, _ := s.cache.bodyLocks.LoadOrStore(messageID, &sync.Mutex{})
	mu := val.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}
