package mail

import (
	"context"
	"database/sql"
	"errors"
	"sync"
	"time"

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
	// reapOnRelease marks held blobs that removeStrayBlob skipped. Releasing
	// the last hold deletes the file unless its row exists by then.
	reapOnRelease map[blobKey]bool
	// pending marks Workspaces whose last trim skipped a held blob. The trim
	// runs again when a hold on one of their blobs is released.
	pending map[string]bool
	// swept marks Workspaces whose stray blob files were removed since the
	// process started.
	swept map[string]bool
	// bodyLocks serialise on-demand downloads of one message's body.
	bodyLocks sync.Map
	// slots bounds how many message parts are extracted at once.
	slotsOnce sync.Once
	slots     chan struct{}
	// archiveSlots bounds how many attachment .zip files are staged on
	// disk at once, for as long as each is being sent.
	archiveSlotsOnce sync.Once
	archiveSlots     chan struct{}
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
			retrim := false
			reap := false
			if c.holds[k] <= 1 {
				delete(c.holds, k)
				retrim = c.pending[workspaceID]
				delete(c.pending, workspaceID)
				if c.reapOnRelease[k] {
					delete(c.reapOnRelease, k)
					reap = true
				}
			} else {
				c.holds[k]--
			}
			c.mu.Unlock()
			if reap {
				if bs, err := s.BlobStore(); err == nil {
					_ = s.removeStrayBlob(context.Background(), bs, workspaceID, sha)
				}
			}
			if retrim {
				// A trim skipped a held blob; now one is free, trim again.
				s.enforceCacheLimitLogged(context.Background(), workspaceID)
			}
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
	if err := s.sweepStrayBlobsOnce(ctx, bs, workspaceID); err != nil {
		s.logger.Warn("mail blob files not swept", "workspace_id", workspaceID, "error", err)
	}
	limit := s.mailCacheLimit()
	// skipped counts blobs this pass left in place (held, or read since
	// they were listed); the next page starts after them.
	var skipped int64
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
			PageOffset:  skipped,
			PageSize:    evictionPageSize,
		})
		if err != nil {
			return err
		}
		if len(candidates) == 0 {
			// Everything left is held; releasing a hold trims again.
			return nil
		}
		for _, c := range candidates {
			if used <= limit {
				return nil
			}
			ok, err := s.evictBlob(ctx, bs, workspaceID, c.Sha256, c.LastAccessedAt)
			if err != nil {
				return err
			}
			if ok {
				used -= c.CompressedBytes
			} else {
				skipped++
			}
		}
	}
}

// evictBlob removes one unpinned blob's row and file unless the blob is
// held, or was pinned or read after listedAccessedAt. The file is removed
// inside the transaction that deletes the row, so a failed delete keeps
// both. A failed commit after that leaves a row with no file, which reads
// as evicted and downloads again.
func (s *Service) evictBlob(ctx context.Context, bs *BlobStore, workspaceID, sha, listedAccessedAt string) (bool, error) {
	c := &s.cache
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.holds[blobKey{workspaceID, sha}] > 0 {
		if c.pending == nil {
			c.pending = make(map[string]bool)
		}
		c.pending[workspaceID] = true
		return false, nil
	}
	var deleted int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.DeleteUnpinnedMailBlob(ctx, sqlcgen.DeleteUnpinnedMailBlobParams{
			WorkspaceID:      workspaceID,
			Sha256:           sha,
			ListedAccessedAt: listedAccessedAt,
		})
		if err != nil || n == 0 {
			// Pinned or read since it was listed, or already gone.
			return err
		}
		deleted = n
		return bs.Delete(workspaceID, sha)
	})
	if err != nil {
		return false, err
	}
	return deleted > 0, nil
}

// strayTempFileAge is how old an unfinished blob write must be before the
// sweep removes it.
const strayTempFileAge = time.Hour

// sweepStrayBlobsOnce removes, once per Workspace per process, blob files
// that no mail_blobs row registers: files a crash left between writing a
// blob and committing its row, or between removing a row and its file.
func (s *Service) sweepStrayBlobsOnce(ctx context.Context, bs *BlobStore, workspaceID string) error {
	c := &s.cache
	c.mu.Lock()
	done := c.swept[workspaceID]
	c.mu.Unlock()
	if done {
		return nil
	}
	files, err := bs.listWorkspaceFiles(workspaceID, strayTempFileAge)
	if err != nil {
		return err
	}
	registered, err := s.store.Queries().ListMailBlobDigests(ctx, workspaceID)
	if err != nil {
		return err
	}
	known := make(map[string]bool, len(registered))
	for _, sha := range registered {
		known[sha] = true
	}
	for _, sha := range files.digests {
		if known[sha] {
			continue
		}
		if err := s.removeStrayBlob(ctx, bs, workspaceID, sha); err != nil {
			return err
		}
	}
	for _, path := range files.staleTemps {
		bs.removeFile(path)
	}
	c.mu.Lock()
	if c.swept == nil {
		c.swept = make(map[string]bool)
	}
	c.swept[workspaceID] = true
	c.mu.Unlock()
	return nil
}

// removeStrayBlob deletes one blob file unless a writer holds it or its row
// was committed since the sweep listed the rows. Writers hold a blob from
// before its file is written until its row commits, so under the lock an
// unheld blob with no row is not being written. A held blob is checked again
// when its last hold is released.
func (s *Service) removeStrayBlob(ctx context.Context, bs *BlobStore, workspaceID, sha string) error {
	c := &s.cache
	c.mu.Lock()
	defer c.mu.Unlock()
	k := blobKey{workspaceID, sha}
	if c.holds[k] > 0 {
		if c.reapOnRelease == nil {
			c.reapOnRelease = make(map[blobKey]bool)
		}
		c.reapOnRelease[k] = true
		return nil
	}
	_, err := s.store.Queries().GetMailBlob(ctx, sqlcgen.GetMailBlobParams{WorkspaceID: workspaceID, Sha256: sha})
	if err == nil {
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return bs.Delete(workspaceID, sha)
}

// clearWorkspaceBlobCache removes a deleted Workspace's on-disk blob directory
// and clears its in-memory cache tracking state.
func (s *Service) clearWorkspaceBlobCache(bs *BlobStore, workspaceID string) {
	c := &s.cache
	c.mu.Lock()
	delete(c.pending, workspaceID)
	delete(c.swept, workspaceID)
	for k := range c.reapOnRelease {
		if k.workspaceID == workspaceID {
			delete(c.reapOnRelease, k)
		}
	}
	for k := range c.holds {
		if k.workspaceID == workspaceID {
			if c.reapOnRelease == nil {
				c.reapOnRelease = make(map[blobKey]bool)
			}
			c.reapOnRelease[k] = true
		}
	}
	err := bs.DeleteWorkspace(workspaceID)
	c.mu.Unlock()
	if err != nil {
		s.logger.Warn("mail: could not delete Workspace blob cache", "workspace_id", workspaceID, "error", err)
	}
}

// enforceCacheLimitLogged trims the cache and logs, rather than returns, a
// failure: the body that triggered it is already stored.
func (s *Service) enforceCacheLimitLogged(ctx context.Context, workspaceID string) {
	trimCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if err := s.enforceCacheLimit(trimCtx, workspaceID); err != nil {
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
