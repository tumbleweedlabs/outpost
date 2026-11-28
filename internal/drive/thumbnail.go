package drive

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"path"
	"path/filepath"
	"runtime"
	"strings"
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
	video     *VideoPreviewMetadata
}

var (
	ErrThumbnailUnsupported = errors.New("drive: no thumbnail for this file")
	ErrThumbnailTooLarge    = errors.New("drive: thumbnail input exceeds limits")
	ErrThumbnailTimedOut    = errors.New("drive: thumbnail processing timed out")
	ErrThumbnailBusy        = errors.New("drive: thumbnail queue is full")
)

type PreviewVariant string

const (
	ThumbnailVariant      PreviewVariant = "thumb"
	DisplayPreviewVariant PreviewVariant = "preview"
)

func (v PreviewVariant) cachePrefix() string {
	if v == DisplayPreviewVariant {
		return "preview-v1-"
	}
	return thumbnailCachePrefix
}

type thumbnailItem struct {
	workspaceID string
	itemID      string
	showHidden  bool
	variant     PreviewVariant
	shared      SharedLocation
}

type thumbnailSource struct {
	version string
	hash    string // Verified SHA-256 of the live local version, if indexed.
	alias   string // Provisional live version key when the hash is unknown.
	profile string // Decoder profile for TIFF-based RAW filename hints.
}

type thumbnailProbe struct {
	version   string
	mediaType string
}

type thumbnailJob struct {
	item   thumbnailItem
	eager  bool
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
	onReady func(workspaceID, itemID, variant string)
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

func (s *Service) SetOnPreviewReady(fn func(workspaceID, itemID, variant string)) {
	s.thumbnails.mu.Lock()
	defer s.thumbnails.mu.Unlock()
	s.thumbnails.onReady = fn
}

func (s *Service) queueUploadedThumbnail(workspaceID string, item Item) {
	if item.Kind != "file" || item.SizeBytes <= 0 {
		return
	}
	s.thumbnails.queue(thumbnailItem{workspaceID: workspaceID, itemID: item.ID, showHidden: item.Hidden, variant: ThumbnailVariant}, s.thumbnails.eager, thumbnailProbe{})
}

func (p *thumbnailPool) queue(item thumbnailItem, queue chan *thumbnailJob, probe thumbnailProbe) *thumbnailJob {
	p.mu.Lock()
	defer p.mu.Unlock()
	if job := p.jobs[item]; job != nil {
		return job
	}
	job := &thumbnailJob{item: item, eager: queue == p.eager, probe: probe, done: make(chan struct{})}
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
		job.source, job.result, job.err = s.generateThumbnail(jobCtx, job)
		if errors.Is(jobCtx.Err(), context.DeadlineExceeded) {
			job.result, job.err = nil, ErrThumbnailTimedOut
		}
		cancel()
		if errors.Is(job.err, ErrThumbnailUnsupported) || errors.Is(job.err, ErrThumbnailTooLarge) || errors.Is(job.err, ErrThumbnailTimedOut) {
			p.rememberFailure(job.item, job.source, job.err)
		}
		p.mu.Lock()
		delete(p.jobs, job.item)
		notify := p.onReady
		close(job.done)
		p.mu.Unlock()
		if job.err == nil && len(job.result.Bytes) != 0 && notify != nil {
			notify(job.item.workspaceID, job.item.itemID, string(job.item.variant))
		}
	}
}

func (s *Service) OpenThumbnail(ctx context.Context, workspaceID, itemID string, showHidden bool) (*Thumbnail, error) {
	thumbnail, err := s.OpenDerivedPreview(ctx, workspaceID, itemID, showHidden, ThumbnailVariant, "")
	if thumbnail != nil && len(thumbnail.Bytes) == 0 {
		return nil, ErrThumbnailUnsupported
	}
	return thumbnail, err
}

// OpenDerivedPreview returns a cached or newly generated representation of a
// live Drive item. An optional source version pins the result to previously
// inspected metadata.
func (s *Service) OpenDerivedPreview(ctx context.Context, workspaceID, itemID string, showHidden bool, variant PreviewVariant, version string) (*Thumbnail, error) {
	return s.openDerivedPreview(ctx, thumbnailItem{workspaceID: workspaceID, itemID: itemID, showHidden: showHidden, variant: variant}, version)
}

func (s *Service) OpenSharedDerivedPreview(ctx context.Context, loc SharedLocation, variant PreviewVariant, version string) (*Thumbnail, error) {
	return s.openDerivedPreview(ctx, thumbnailItem{workspaceID: loc.WorkspaceID, shared: loc, variant: variant}, version)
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

func (s *Service) openDerivedPreview(ctx context.Context, item thumbnailItem, version string) (*Thumbnail, error) {
	if item.variant != ThumbnailVariant && item.variant != DisplayPreviewVariant {
		return nil, ErrThumbnailUnsupported
	}
	waitCtx, cancel := context.WithTimeout(ctx, thumbnailWait)
	defer cancel()
	content, err := s.openThumbnailInput(waitCtx, item)
	if err != nil {
		return nil, err
	}
	item.itemID = content.ID
	defer content.Reader.Close()
	if version != "" && version != content.ETag {
		return nil, ErrContentChanged
	}
	if item.variant == DisplayPreviewVariant && content.Size > maxThumbnailBytes {
		return nil, ErrThumbnailTooLarge
	}
	source := content.thumbnailSource()
	p := s.thumbnails
	if thumbnail := s.cachedDerivedPreview(item.variant, source); thumbnail != nil {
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
		mediaType, err := s.probeThumbnail(content, item.variant)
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
		if version != "" && live.ETag != version {
			return nil, ErrContentChanged
		}
		if live.thumbnailSource().version != job.source.version {
			return nil, nil
		}
		return job.result, nil
	}
}

// Probe with a bounded range so a non-image does not enter the worker queue
// or start an open-ended S3 transfer.
func (s *Service) probeThumbnail(content *Content, variant PreviewVariant) (string, error) {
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
	inspectMagic(&meta, head, strings.ToLower(path.Ext(content.Name)), false, isTextContent(head, content.Size > int64(len(head))))
	caps := s.PreviewToolCapabilities()
	if meta.Handler == "video" && variant == ThumbnailVariant && (caps.VideoPoster || caps.VideoMetadata) {
		return meta.MediaType, nil
	}
	if content.Size > maxThumbnailBytes {
		return "", ErrThumbnailTooLarge
	}
	if variant == DisplayPreviewVariant && meta.PreserveAnimation {
		return "", ErrThumbnailUnsupported
	}
	switch meta.MediaType {
	case rawPreviewMediaType:
		return meta.MediaType, nil
	case "image/heic", "image/tiff":
		if caps.HEICTIFF {
			return meta.MediaType, nil
		}
	case "application/pdf":
		if caps.PDFCover && variant == ThumbnailVariant {
			return meta.MediaType, nil
		}
	}
	if meta.Handler != "image" {
		return "", ErrThumbnailUnsupported
	}
	if variant == DisplayPreviewVariant && content.Size <= displayPreviewBytes {
		inspectNativeImage(&meta.PreviewDetails, content, readerAt)
		if !oversizedImage(meta.PreviewDetails) {
			return "", ErrThumbnailUnsupported
		}
	}
	return meta.MediaType, nil
}

func (s *Service) generateThumbnail(ctx context.Context, job *thumbnailJob) (thumbnailSource, *Thumbnail, error) {
	item, probe := job.item, job.probe
	eagerThumbnail := job.eager && item.variant == ThumbnailVariant
	content, err := s.openThumbnailInput(ctx, item)
	if err != nil {
		return thumbnailSource{}, nil, err
	}
	defer content.Reader.Close()
	source := content.thumbnailSource()
	if item.variant == DisplayPreviewVariant && content.Size > maxThumbnailBytes {
		return source, nil, ErrThumbnailTooLarge
	}
	cached := s.cachedDerivedPreview(item.variant, source)
	if cached != nil && !eagerThumbnail {
		return source, cached, nil
	}

	mediaType := probe.mediaType
	if mediaType == "" || probe.version != source.version {
		mediaType, err = s.probeThumbnail(content, item.variant)
		if err != nil {
			return source, nil, err
		}
	}
	if eagerThumbnail && strings.HasPrefix(mediaType, "image/") {
		// Only an image may need a second representation. Queue it after
		// inspecting the upload so text and other thumbnails leave room.
		if mediaType, err := s.probeThumbnail(content, DisplayPreviewVariant); err == nil {
			display := item
			display.variant = DisplayPreviewVariant
			s.thumbnails.queue(display, s.thumbnails.eager, thumbnailProbe{source.version, mediaType})
		}
	}
	if cached != nil {
		return source, cached, nil
	}
	if strings.HasPrefix(mediaType, "video/") {
		result, err := s.previewTools.renderVideo(ctx, content, mediaType)
		if err != nil {
			return source, nil, err
		}
		if err := ctx.Err(); err != nil {
			return source, nil, err
		}
		hash := source.hash
		if hash == "" && source.alias == "" {
			return source, nil, ErrThumbnailUnsupported
		}
		if hash == "" {
			// A bounded read cannot establish a whole-object hash. Keep the
			// provisional version key until a full content hash is known.
			hash = fmt.Sprintf("%x", sha256.Sum256([]byte("video-version:"+source.alias)))
		}
		profile := source.videoProfile(s.PreviewToolCapabilities())
		result.ETag = `"` + profile.cacheKey(item.variant, hash) + `"`
		s.thumbnails.cache.put(item.variant, profile, hash, result)
		return source, result, nil
	}
	raw := make([]byte, content.Size)
	input := cancelableCopy{ctx: ctx, input: content.Reader}
	if _, err := io.ReadFull(input, raw); err != nil {
		return source, nil, err
	}
	hash := source.hash
	if hash == "" {
		hash = fmt.Sprintf("%x", sha256.Sum256(raw))
		if thumbnail := s.thumbnails.cache.get(item.variant, thumbnailSource{hash: hash, profile: source.profile}); thumbnail != nil {
			s.thumbnails.cache.put(item.variant, source, hash, thumbnail)
			return source, thumbnail, nil
		}
	}
	orientation := 0
	if mediaType == rawPreviewMediaType {
		raw, orientation = embeddedRawJPEG(raw)
		if raw == nil {
			return source, nil, ErrThumbnailUnsupported
		}
		mediaType = "image/jpeg"
	}
	var data []byte
	var outputType string
	switch mediaType {
	case "image/heic", "image/tiff", "application/pdf":
		data, outputType, err = s.previewTools.renderPhotoOrPDF(ctx, raw, mediaType, item.variant)
	default:
		data, outputType, err = renderThumbnail(ctx, raw, mediaType, item.variant, orientation)
	}
	if err != nil {
		return source, nil, err
	}
	if err := ctx.Err(); err != nil {
		return source, nil, err
	}
	result := &Thumbnail{Bytes: data, MediaType: outputType, ETag: `"` + source.cacheKey(item.variant, hash) + `"`}
	s.thumbnails.cache.put(item.variant, source, hash, result)
	return source, result, nil
}

func (c *Content) thumbnailSource() thumbnailSource {
	version := c.ETag + "\x00" + c.thumbnailOrigin
	source := thumbnailSource{version: version, hash: c.contentHash}
	if rawTIFFExtension(strings.ToLower(path.Ext(c.Name))) {
		source.profile = "raw-"
		source.version += "\x00raw"
	}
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
	source.alias = fmt.Sprintf("%x", sha256.Sum256([]byte(provisional)))
	return source
}

func (s thumbnailSource) cacheKey(variant PreviewVariant, hash string) string {
	return variant.cachePrefix() + s.profile + hash
}

func (s thumbnailSource) aliasKey(variant PreviewVariant) string {
	return s.cacheKey(variant, "ref-"+s.alias)
}

func (s thumbnailSource) videoProfile(caps PreviewToolCapabilities) thumbnailSource {
	// Adding a helper should make previously partial video results eligible
	// for regeneration without invalidating standard image cache entries.
	s.profile += fmt.Sprintf("video-%t-%t-", caps.VideoPoster, caps.VideoMetadata)
	return s
}

func (s *Service) cachedDerivedPreview(variant PreviewVariant, source thumbnailSource) *Thumbnail {
	cache := s.thumbnails.cache
	if result := cache.get(variant, source); result != nil {
		return result
	}
	if caps := s.PreviewToolCapabilities(); variant == ThumbnailVariant && (caps.VideoPoster || caps.VideoMetadata) {
		return cache.get(variant, source.videoProfile(caps))
	}
	return nil
}
