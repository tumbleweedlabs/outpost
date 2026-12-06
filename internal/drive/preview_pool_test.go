package drive

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"sync/atomic"
	"testing"
	"time"
)

type bytesReadSeekCloser struct {
	*bytes.Reader
}

func (bytesReadSeekCloser) Close() error { return nil }

func makeTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetRGBA(x, y, color.RGBA{R: uint8(x * 17), G: uint8(y * 19), B: 180, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	return buf.Bytes()
}

func makeInMemoryContent(id, name, etag string, raw []byte) *Content {
	return &Content{
		ID:         id,
		Name:       name,
		Path:       name,
		Size:       int64(len(raw)),
		ModifiedAt: time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC),
		ETag:       etag,
		Reader:     bytesReadSeekCloser{bytes.NewReader(raw)},
	}
}

func TestPreviewWorkerPoolDemandAndDiskCache(t *testing.T) {
	t.Parallel()
	pngBytes := makeTestPNG(t, 40, 30)
	cacheDir := t.TempDir()

	var opens atomic.Int32
	openFn := func(_ context.Context, item thumbnailItem) (*Content, error) {
		opens.Add(1)
		return makeInMemoryContent(item.itemID, "photo.png", `"etag-v1"`, pngBytes), nil
	}

	pool := newPreviewWorkerPool(previewPoolOptions{
		cacheDir:    cacheDir,
		cacheBytes:  4 << 20,
		workers:     1,
		tools:       &previewTools{},
		openContent: openFn,
	})
	defer pool.Close()

	item := thumbnailItem{workspaceID: "ws_1", itemID: "itm_1", variant: ThumbnailVariant}
	thumb, err := pool.OpenDerived(t.Context(), item, `"etag-v1"`)
	if err != nil {
		t.Fatalf("OpenDerived first call: %v", err)
	}
	if thumb == nil || len(thumb.Bytes) == 0 || thumb.MediaType == "" || thumb.ETag == "" {
		t.Fatalf("unexpected thumbnail: %+v", thumb)
	}

	// A second pool sharing the same cacheDir should serve from the persisted
	// disk cache in a single openContent call (no worker generation).
	var cacheOpens atomic.Int32
	pool2 := newPreviewWorkerPool(previewPoolOptions{
		cacheDir:   cacheDir,
		cacheBytes: 4 << 20,
		workers:    1,
		tools:      &previewTools{},
		openContent: func(_ context.Context, item thumbnailItem) (*Content, error) {
			cacheOpens.Add(1)
			return makeInMemoryContent(item.itemID, "photo.png", `"etag-v1"`, pngBytes), nil
		},
	})
	defer pool2.Close()

	cached, err := pool2.OpenDerived(t.Context(), item, `"etag-v1"`)
	if err != nil {
		t.Fatalf("OpenDerived cached call: %v", err)
	}
	if cached == nil || !bytes.Equal(cached.Bytes, thumb.Bytes) || cached.ETag != thumb.ETag {
		t.Fatalf("cached thumbnail mismatch: got ETag=%q len=%d, want ETag=%q len=%d", cached.ETag, len(cached.Bytes), thumb.ETag, len(thumb.Bytes))
	}
	if cacheOpens.Load() != 1 {
		t.Fatalf("cache hit openContent calls = %d, want 1 (stat/open only, no worker generation)", cacheOpens.Load())
	}
}

func TestPreviewWorkerPoolDeduplicatesInFlightDemand(t *testing.T) {
	t.Parallel()
	pngBytes := makeTestPNG(t, 32, 32)
	workerEntered := make(chan struct{})
	secondJoined := make(chan struct{})
	releaseWorker := make(chan struct{})

	var workerGenerates atomic.Int32
	var firstReadOnce atomic.Bool
	pool := newPreviewWorkerPool(previewPoolOptions{
		cacheDir:   t.TempDir(),
		cacheBytes: 0, // Disable disk cache so only in-flight deduplication avoids a second generation.
		workers:    2,
		tools:      &previewTools{},
		openContent: func(_ context.Context, item thumbnailItem) (*Content, error) {
			c := makeInMemoryContent(item.itemID, "dedupe.png", `"etag-d1"`, pngBytes)
			c.Reader = &gatedReadSeekCloser{
				bytesReadSeekCloser: bytesReadSeekCloser{bytes.NewReader(pngBytes)},
				onFullRead: func() {
					workerGenerates.Add(1)
					if firstReadOnce.CompareAndSwap(false, true) {
						close(workerEntered)
						<-releaseWorker
					}
				},
			}
			return c, nil
		},
	})
	pool.mu.Lock()
	pool.onJoin = func(thumbnailItem) { close(secondJoined) }
	pool.mu.Unlock()
	defer pool.Close()

	item := thumbnailItem{workspaceID: "ws_1", itemID: "itm_dedupe", variant: ThumbnailVariant}
	type callResult struct {
		thumb *Thumbnail
		err   error
	}
	res1 := make(chan callResult, 1)
	res2 := make(chan callResult, 1)

	go func() {
		th, err := pool.OpenDerived(t.Context(), item, `"etag-d1"`)
		res1 <- callResult{th, err}
	}()
	<-workerEntered

	go func() {
		th, err := pool.OpenDerived(t.Context(), item, `"etag-d1"`)
		res2 <- callResult{th, err}
	}()
	<-secondJoined
	close(releaseWorker)

	r1, r2 := <-res1, <-res2
	if r1.err != nil || r2.err != nil {
		t.Fatalf("OpenDerived errors: r1=%v r2=%v", r1.err, r2.err)
	}
	if r1.thumb == nil || r2.thumb == nil || r1.thumb.ETag != r2.thumb.ETag {
		t.Fatalf("deduplicated thumbnails mismatch: r1=%+v r2=%+v", r1.thumb, r2.thumb)
	}
	if workerGenerates.Load() != 1 {
		t.Fatalf("worker generated %d times, want 1", workerGenerates.Load())
	}
}

type gatedReadSeekCloser struct {
	bytesReadSeekCloser
	onFullRead func()
}

func (g *gatedReadSeekCloser) Read(p []byte) (int, error) {
	if g.onFullRead != nil {
		fn := g.onFullRead
		g.onFullRead = nil
		fn()
	}
	return g.bytesReadSeekCloser.Read(p)
}

var _ io.ReaderAt = (*gatedReadSeekCloser)(nil)

func TestPreviewWorkerPoolEagerQueueNotifiesOnReady(t *testing.T) {
	t.Parallel()
	pngBytes := makeTestPNG(t, 24, 24)
	pool := newPreviewWorkerPool(previewPoolOptions{
		cacheDir:   t.TempDir(),
		cacheBytes: 4 << 20,
		workers:    1,
		tools:      &previewTools{},
		openContent: func(_ context.Context, item thumbnailItem) (*Content, error) {
			return makeInMemoryContent(item.itemID, "eager.png", `"etag-e1"`, pngBytes), nil
		},
	})
	defer pool.Close()

	type readyEvent struct {
		ws, id, variant string
	}
	readyCh := make(chan readyEvent, 1)
	pool.SetOnReady(func(workspaceID, itemID, variant string) {
		readyCh <- readyEvent{workspaceID, itemID, variant}
	})

	pool.EnqueueUploaded("ws_eager", Item{ID: "itm_eager", Kind: "file", SizeBytes: int64(len(pngBytes))})
	ev := <-readyCh
	if ev.ws != "ws_eager" || ev.id != "itm_eager" || ev.variant != string(ThumbnailVariant) {
		t.Fatalf("ready event = %+v, want ws_eager/itm_eager/thumb", ev)
	}
}

func TestPreviewWorkerPoolRemembersUnsupportedAndCapabilities(t *testing.T) {
	t.Parallel()
	plainBytes := []byte("just plain text, not an image")
	pool := newPreviewWorkerPool(previewPoolOptions{
		cacheDir:   t.TempDir(),
		cacheBytes: 4 << 20,
		workers:    1,
		tools: &previewTools{
			prlimit:    "/usr/bin/prlimit",
			vips:       "/usr/bin/vips",
			vipsHeader: "/usr/bin/vipsheader",
			pdf:        "/usr/bin/pdftoppm",
			ffmpeg:     "/usr/bin/ffmpeg",
		},
		openContent: func(_ context.Context, item thumbnailItem) (*Content, error) {
			return makeInMemoryContent(item.itemID, "readme.txt", `"etag-t1"`, plainBytes), nil
		},
	})
	defer pool.Close()

	caps := pool.Capabilities()
	if !caps.HEICTIFF || !caps.PDFCover || !caps.VideoPoster || caps.VideoMetadata {
		t.Fatalf("Capabilities() = %+v, want HEICTIFF=true PDFCover=true VideoPoster=true VideoMetadata=false", caps)
	}

	item := thumbnailItem{workspaceID: "ws_1", itemID: "itm_txt", variant: ThumbnailVariant}
	if _, err := pool.OpenDerived(t.Context(), item, ""); !errors.Is(err, ErrThumbnailUnsupported) {
		t.Fatalf("first OpenDerived(text) = %v, want ErrThumbnailUnsupported", err)
	}
	// Second call hits skipped failure memory directly.
	if _, err := pool.OpenDerived(t.Context(), item, ""); !errors.Is(err, ErrThumbnailUnsupported) {
		t.Fatalf("second OpenDerived(text) = %v, want ErrThumbnailUnsupported", err)
	}
}
