package drive

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"path"
	"strings"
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

type thumbnailFailure struct {
	source thumbnailSource
	err    error
}

func (s *Service) SetOnPreviewReady(fn func(workspaceID, itemID, variant string)) {
	s.previews.SetOnReady(fn)
}

func (s *Service) queueUploadedThumbnail(workspaceID string, item Item) {
	s.previews.EnqueueUploaded(workspaceID, item)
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
	return s.previews.OpenDerived(ctx, thumbnailItem{workspaceID: workspaceID, itemID: itemID, showHidden: showHidden, variant: variant}, version)
}

func (s *Service) OpenSharedDerivedPreview(ctx context.Context, loc SharedLocation, variant PreviewVariant, version string) (*Thumbnail, error) {
	return s.previews.OpenDerived(ctx, thumbnailItem{workspaceID: loc.WorkspaceID, shared: loc, variant: variant}, version)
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
