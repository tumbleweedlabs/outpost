package drive

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

const (
	thumbnailWait    = 2 * time.Second
	thumbnailTimeout = 30 * time.Second
)

// A nil Thumbnail with no error means generation is pending.
type Thumbnail struct {
	Bytes     []byte
	MediaType string
	ETag      string
}

var (
	ErrThumbnailUnsupported = errors.New("drive: no thumbnail for this file")
	ErrThumbnailTooLarge    = errors.New("drive: thumbnail input exceeds limits")
	ErrThumbnailTimedOut    = errors.New("drive: thumbnail processing timed out")
	ErrThumbnailBusy        = errors.New("drive: thumbnail queue is full")
)

type thumbnailItem struct {
	workspaceID string
	itemID      string
	showHidden  bool
	shared      SharedLocation
}

type thumbnailSource struct {
	version string
	hash    string // Verified SHA-256 of the live local version, if indexed.
	alias   string // Provisional live version key when the hash is unknown.
}

type thumbnailProbe struct {
	version   string
	mediaType string
}

type thumbnailJob struct {
	item   thumbnailItem
	probe  thumbnailProbe
	done   chan struct{}
	source thumbnailSource
	result *Thumbnail
	err    error
}

type thumbnailPool struct {
	cache  *previewCache
	cancel context.CancelFunc
	wg     sync.WaitGroup
	demand chan *thumbnailJob
	eager  chan *thumbnailJob

	mu      sync.Mutex
	jobs    map[thumbnailItem]*thumbnailJob
	skipped map[thumbnailItem]thumbnailFailure
	onReady func(workspaceID, itemID string)
}

type thumbnailFailure struct {
	source thumbnailSource
	err    error
}

func (p *thumbnailPool) rememberFailure(item thumbnailItem, source thumbnailSource, err error) {
	if source.hash == "" && source.alias == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.skipped) >= 1024 {
		// Ordinary non-images should never displace a known slow decoder.
		for existing, failure := range p.skipped {
			if !errors.Is(failure.err, ErrThumbnailTimedOut) {
				delete(p.skipped, existing)
				break
			}
		}
	}
	if len(p.skipped) < 1024 {
		p.skipped[item] = thumbnailFailure{source, err}
	}
}

func (s *Service) startThumbnailPool(workers int, cacheBytes int64) {
	cache, err := openPreviewCache(filepath.Join(s.dataDir, "cache", "previews"), cacheBytes)
	if err != nil && s.logger != nil {
		s.logger.Warn("could not initialize Drive preview cache", "error", err)
	}
	if workers == 0 {
		workers = min(2, runtime.GOMAXPROCS(0), runtime.NumCPU())
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &thumbnailPool{
		cache: cache, cancel: cancel, demand: make(chan *thumbnailJob, 64), eager: make(chan *thumbnailJob, 32),
		jobs: make(map[thumbnailItem]*thumbnailJob), skipped: make(map[thumbnailItem]thumbnailFailure),
	}
	s.thumbnails = p
	for range workers {
		p.wg.Go(func() { s.runThumbnails(ctx) })
	}
}

func (s *Service) SetOnThumbnailReady(fn func(workspaceID, itemID string)) {
	s.thumbnails.mu.Lock()
	defer s.thumbnails.mu.Unlock()
	s.thumbnails.onReady = fn
}

func (s *Service) queueUploadedThumbnail(workspaceID string, item Item) {
	if item.Kind == "file" && item.SizeBytes > 0 && item.SizeBytes <= maxThumbnailBytes {
		s.thumbnails.queue(thumbnailItem{workspaceID: workspaceID, itemID: item.ID, showHidden: item.Hidden}, s.thumbnails.eager, thumbnailProbe{})
	}
}

func (p *thumbnailPool) queue(item thumbnailItem, queue chan *thumbnailJob, probe thumbnailProbe) *thumbnailJob {
	p.mu.Lock()
	defer p.mu.Unlock()
	if job := p.jobs[item]; job != nil {
		return job
	}
	job := &thumbnailJob{item: item, probe: probe, done: make(chan struct{})}
	select {
	case queue <- job:
		p.jobs[item] = job
		return job
	default:
		return nil
	}
}

func (s *Service) runThumbnails(ctx context.Context) {
	p := s.thumbnails
	for ctx.Err() == nil {
		var job *thumbnailJob
		select {
		case job = <-p.demand:
		default:
			select {
			case <-ctx.Done():
				return
			case job = <-p.demand:
			case job = <-p.eager:
			}
		}
		jobCtx, cancel := context.WithTimeout(ctx, thumbnailTimeout)
		job.source, job.result, job.err = s.generateThumbnail(jobCtx, job.item, job.probe)
		cancel()
		if errors.Is(job.err, ErrThumbnailUnsupported) || errors.Is(job.err, ErrThumbnailTooLarge) || errors.Is(job.err, ErrThumbnailTimedOut) {
			p.rememberFailure(job.item, job.source, job.err)
		}
		p.mu.Lock()
		delete(p.jobs, job.item)
		notify := p.onReady
		close(job.done)
		p.mu.Unlock()
		if job.err == nil && notify != nil {
			notify(job.item.workspaceID, job.item.itemID)
		}
	}
}

func (s *Service) OpenThumbnail(ctx context.Context, workspaceID, itemID string, showHidden bool) (*Thumbnail, error) {
	return s.openThumbnail(ctx, thumbnailItem{workspaceID: workspaceID, itemID: itemID, showHidden: showHidden})
}

func (s *Service) OpenSharedThumbnail(ctx context.Context, loc SharedLocation) (*Thumbnail, error) {
	return s.openThumbnail(ctx, thumbnailItem{workspaceID: loc.WorkspaceID, shared: loc})
}

func (s *Service) openThumbnailInput(ctx context.Context, item thumbnailItem) (*Content, error) {
	if item.shared.FolderID == "" {
		return s.OpenBrowsableContent(ctx, item.workspaceID, item.itemID, item.showHidden)
	}
	content, err := s.OpenSharedContent(ctx, item.shared)
	if err == nil && item.itemID != "" && content.ID != item.itemID {
		_ = content.Reader.Close()
		return nil, ErrNotFound
	}
	return content, err
}

func (s *Service) openThumbnail(ctx context.Context, item thumbnailItem) (*Thumbnail, error) {
	waitCtx, cancel := context.WithTimeout(ctx, thumbnailWait)
	defer cancel()
	content, err := s.openThumbnailInput(waitCtx, item)
	if err != nil {
		return nil, err
	}
	item.itemID = content.ID
	defer content.Reader.Close()
	if content.Size > maxThumbnailBytes {
		return nil, ErrThumbnailTooLarge
	}
	source := content.thumbnailSource()
	p := s.thumbnails
	if thumbnail := p.cache.get(source); thumbnail != nil {
		return thumbnail, nil
	}
	p.mu.Lock()
	skipped, seen := p.skipped[item]
	job := p.jobs[item]
	p.mu.Unlock()
	if seen && skipped.source == source {
		return nil, skipped.err
	}
	if job == nil {
		mediaType, err := probeThumbnail(content)
		if err != nil && waitCtx.Err() == nil {
			if errors.Is(err, ErrThumbnailUnsupported) {
				p.rememberFailure(item, source, err)
			}
			if errors.Is(err, ErrContentChanged) {
				return nil, nil
			}
			return nil, err
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		job = p.queue(item, p.demand, thumbnailProbe{source.version, mediaType})
		if job == nil {
			return nil, ErrThumbnailBusy
		}
	}
	select {
	case <-waitCtx.Done():
		return nil, ctx.Err() // A request deadline reports pending work.
	case <-job.done:
		if job.err != nil {
			if (job.source.version != "" && job.source.version != source.version) || errors.Is(job.err, ErrContentChanged) {
				return nil, nil
			}
			return nil, job.err
		}
		// The item could have moved, disappeared, or changed while waiting.
		live, err := s.openThumbnailInput(waitCtx, item)
		if err != nil {
			if waitCtx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		_ = live.Reader.Close()
		if live.thumbnailSource().version != job.source.version {
			return nil, nil
		}
		return job.result, nil
	}
}

// Probe with a bounded range so a non-image does not enter the worker queue
// or start an open-ended S3 transfer.
func probeThumbnail(content *Content) (string, error) {
	head := make([]byte, min(content.Size, sniffBufferSize))
	if len(head) == 0 {
		return "", ErrThumbnailUnsupported
	}
	readerAt, ok := content.Reader.(io.ReaderAt)
	if !ok {
		return "", ErrUnavailable
	}
	if _, err := readerAt.ReadAt(head, 0); err != nil {
		return "", err
	}
	meta := PreviewMetadata{}
	if !inspectMagic(&meta, head, "", false, isTextContent(head, content.Size > int64(len(head)))) || meta.Handler != "image" {
		return "", ErrThumbnailUnsupported
	}
	return meta.MediaType, nil
}

func (s *Service) generateThumbnail(ctx context.Context, item thumbnailItem, probe thumbnailProbe) (thumbnailSource, *Thumbnail, error) {
	content, err := s.openThumbnailInput(ctx, item)
	if err != nil {
		return thumbnailSource{}, nil, err
	}
	defer content.Reader.Close()
	source := content.thumbnailSource()
	if content.Size > maxThumbnailBytes {
		return source, nil, ErrThumbnailTooLarge
	}
	if thumbnail := s.thumbnails.cache.get(source); thumbnail != nil {
		return source, thumbnail, nil
	}

	mediaType := probe.mediaType
	if mediaType == "" || probe.version != source.version {
		mediaType, err = probeThumbnail(content)
		if err != nil {
			return source, nil, err
		}
	}
	raw := make([]byte, content.Size)
	input := cancelableCopy{ctx: ctx, input: content.Reader}
	if _, err := io.ReadFull(input, raw); err != nil {
		return source, nil, err
	}
	hash := source.hash
	if hash == "" {
		hash = fmt.Sprintf("%x", sha256.Sum256(raw))
		if thumbnail := s.thumbnails.cache.get(thumbnailSource{hash: hash}); thumbnail != nil {
			s.thumbnails.cache.put(source, hash, thumbnail.Bytes)
			return source, thumbnail, nil
		}
	}
	data, outputType, err := renderThumbnail(ctx, raw, mediaType)
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return source, nil, ErrThumbnailTimedOut
	}
	if err != nil {
		return source, nil, err
	}
	if err := ctx.Err(); err != nil {
		return source, nil, err
	}
	s.thumbnails.cache.put(source, hash, data)
	return source, &Thumbnail{
		Bytes: data, MediaType: outputType, ETag: `"` + thumbnailCachePrefix + hash + `"`,
	}, nil
}

func (c *Content) thumbnailSource() thumbnailSource {
	version := c.ETag + "\x00" + c.thumbnailOrigin
	source := thumbnailSource{version: version, hash: c.contentHash}
	if source.hash != "" {
		return source
	}
	provisional := version
	if c.thumbnailOrigin != "" {
		// Scope a provisional S3 validator to the bound prefix. It survives
		// S3 copy-and-delete moves that preserve the ETag but change mtime.
		if c.thumbnailS3Tag == "" {
			return source
		}
		provisional = fmt.Sprintf("s3:%s\x00%d\x00%s", c.thumbnailOrigin, c.Size, c.thumbnailS3Tag)
	}
	source.alias = thumbnailCachePrefix + "ref-" + fmt.Sprintf("%x", sha256.Sum256([]byte(provisional)))
	return source
}
