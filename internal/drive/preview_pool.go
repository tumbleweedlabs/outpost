package drive

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path"
	"runtime"
	"strings"
	"sync"
)

type previewPoolOptions struct {
	cacheDir    string
	cacheBytes  int64
	workers     int
	tools       *previewTools
	logger      *slog.Logger
	openContent func(ctx context.Context, item thumbnailItem) (*Content, error)
}

// previewWorkerPool owns external CLI preview/thumbnail tool discovery, the
// bounded disk LRU preview cache, and the demand/eager worker goroutines.
type previewWorkerPool struct {
	tools       previewTools
	cache       *previewCache
	openContent func(ctx context.Context, item thumbnailItem) (*Content, error)
	cancel      context.CancelFunc
	wg          sync.WaitGroup
	demand      chan *thumbnailJob
	eager       chan *thumbnailJob

	mu      sync.Mutex
	jobs    map[thumbnailItem]*thumbnailJob
	skipped map[thumbnailItem]thumbnailFailure
	onReady func(workspaceID, itemID, variant string)
	// onJoin runs when OpenDerived attaches to an already in-flight job.
	// Tests use it to observe deduplication without sleeping.
	onJoin func(thumbnailItem)
}

func newPreviewWorkerPool(opts previewPoolOptions) *previewWorkerPool {
	var tools previewTools
	if opts.tools != nil {
		tools = *opts.tools
	} else {
		tools = detectPreviewTools()
	}
	cache, err := openPreviewCache(opts.cacheDir, opts.cacheBytes)
	if err != nil && opts.logger != nil {
		opts.logger.Warn("could not initialize Drive preview cache", "error", err)
	}
	workers := opts.workers
	if workers == 0 {
		workers = min(2, runtime.GOMAXPROCS(0), runtime.NumCPU())
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &previewWorkerPool{
		tools:       tools,
		cache:       cache,
		openContent: opts.openContent,
		cancel:      cancel,
		demand:      make(chan *thumbnailJob, 64),
		eager:       make(chan *thumbnailJob, 32),
		jobs:        make(map[thumbnailItem]*thumbnailJob),
		skipped:     make(map[thumbnailItem]thumbnailFailure),
	}
	for range workers {
		p.wg.Go(func() { p.run(ctx) })
	}
	return p
}

func (p *previewWorkerPool) Close() {
	if p == nil {
		return
	}
	p.cancel()
	p.wg.Wait()
}

func (p *previewWorkerPool) Capabilities() PreviewToolCapabilities {
	if p == nil {
		return PreviewToolCapabilities{}
	}
	return p.tools.capabilities()
}

func (p *previewWorkerPool) SetOnReady(fn func(workspaceID, itemID, variant string)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.onReady = fn
}

func (p *previewWorkerPool) EnqueueUploaded(workspaceID string, item Item) {
	if item.Kind != "file" || item.SizeBytes <= 0 {
		return
	}
	p.queue(thumbnailItem{workspaceID: workspaceID, itemID: item.ID, showHidden: item.Hidden, variant: ThumbnailVariant}, p.eager, thumbnailProbe{})
}

func (p *previewWorkerPool) InspectRepresentations(ctx context.Context, item thumbnailItem, meta *PreviewMetadata) {
	caps := p.Capabilities()
	switch meta.MediaType {
	case "image/heic", "image/tiff":
		meta.ThumbnailSupported = caps.HEICTIFF && meta.SizeBytes <= maxThumbnailBytes
		meta.DisplayPreviewSupported = meta.ThumbnailSupported
	case "application/pdf":
		meta.ThumbnailSupported = caps.PDFCover && meta.SizeBytes <= maxThumbnailBytes
	}
	if meta.Handler == "video" {
		meta.ThumbnailSupported = caps.VideoPoster
		if caps.VideoMetadata || caps.VideoPoster {
			item.variant = ThumbnailVariant
			result, err := p.OpenDerived(ctx, item, meta.ETag)
			pending := result == nil && (err == nil || errors.Is(err, ErrThumbnailBusy))
			meta.VideoMetadataPending = caps.VideoMetadata && pending
			meta.ThumbnailSupported = caps.VideoPoster && pending
			if result != nil {
				meta.Video = result.video
				meta.ThumbnailSupported = len(result.Bytes) > 0
			}
		}
	}
}

func (p *previewWorkerPool) OpenDerived(ctx context.Context, item thumbnailItem, version string) (*Thumbnail, error) {
	if item.variant != ThumbnailVariant && item.variant != DisplayPreviewVariant {
		return nil, ErrThumbnailUnsupported
	}
	waitCtx, cancel := context.WithTimeout(ctx, thumbnailWait)
	defer cancel()
	content, err := p.openContent(waitCtx, item)
	if err != nil {
		if waitCtx.Err() != nil {
			return nil, ctx.Err()
		}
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
	if thumbnail := p.cached(item.variant, source); thumbnail != nil {
		return thumbnail, nil
	}
	p.mu.Lock()
	skipped, seen := p.skipped[item]
	job := p.jobs[item]
	onJoin := p.onJoin
	p.mu.Unlock()
	if seen && skipped.source == source {
		return nil, skipped.err
	}
	if job != nil && onJoin != nil {
		onJoin(item)
	}
	if job == nil {
		mediaType, err := p.probe(content, item.variant)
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
		live, err := p.openContent(waitCtx, item)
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

func (p *previewWorkerPool) rememberFailure(item thumbnailItem, source thumbnailSource, err error) {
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

func (p *previewWorkerPool) queue(item thumbnailItem, queue chan *thumbnailJob, probe thumbnailProbe) *thumbnailJob {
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

func (p *previewWorkerPool) run(ctx context.Context) {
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
		job.source, job.result, job.err = p.generate(jobCtx, job)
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

// Probe with a bounded range so a non-image does not enter the worker queue
// or start an open-ended S3 transfer.
func (p *previewWorkerPool) probe(content *Content, variant PreviewVariant) (string, error) {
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
	caps := p.Capabilities()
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

func (p *previewWorkerPool) generate(ctx context.Context, job *thumbnailJob) (thumbnailSource, *Thumbnail, error) {
	item, probe := job.item, job.probe
	eagerThumbnail := job.eager && item.variant == ThumbnailVariant
	content, err := p.openContent(ctx, item)
	if err != nil {
		return thumbnailSource{}, nil, err
	}
	defer content.Reader.Close()
	source := content.thumbnailSource()
	if item.variant == DisplayPreviewVariant && content.Size > maxThumbnailBytes {
		return source, nil, ErrThumbnailTooLarge
	}
	cached := p.cached(item.variant, source)
	if cached != nil && !eagerThumbnail {
		return source, cached, nil
	}

	mediaType := probe.mediaType
	if mediaType == "" || probe.version != source.version {
		mediaType, err = p.probe(content, item.variant)
		if err != nil {
			return source, nil, err
		}
	}
	if eagerThumbnail && strings.HasPrefix(mediaType, "image/") {
		// Only an image may need a second representation. Queue it after
		// inspecting the upload so text and other thumbnails leave room.
		if mediaType, err := p.probe(content, DisplayPreviewVariant); err == nil {
			display := item
			display.variant = DisplayPreviewVariant
			p.queue(display, p.eager, thumbnailProbe{source.version, mediaType})
		}
	}
	if cached != nil {
		return source, cached, nil
	}
	if strings.HasPrefix(mediaType, "video/") {
		result, err := p.tools.renderVideo(ctx, content, mediaType)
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
		profile := source.videoProfile(p.Capabilities())
		result.ETag = `"` + profile.cacheKey(item.variant, hash) + `"`
		p.cache.put(item.variant, profile, hash, result)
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
		if thumbnail := p.cache.get(item.variant, thumbnailSource{hash: hash, profile: source.profile}); thumbnail != nil {
			p.cache.put(item.variant, source, hash, thumbnail)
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
		data, outputType, err = p.tools.renderPhotoOrPDF(ctx, raw, mediaType, item.variant)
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
	p.cache.put(item.variant, source, hash, result)
	return source, result, nil
}

func (p *previewWorkerPool) cached(variant PreviewVariant, source thumbnailSource) *Thumbnail {
	if result := p.cache.get(variant, source); result != nil {
		return result
	}
	if caps := p.Capabilities(); variant == ThumbnailVariant && (caps.VideoPoster || caps.VideoMetadata) {
		return p.cache.get(variant, source.videoProfile(caps))
	}
	return nil
}
