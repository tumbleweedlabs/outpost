package drive

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	_ "image/gif"
	"io"
	"net/http"
	"path"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// MaxTextPreviewBytes caps bounded text/code and CSV/TSV previews at 2 MiB.
	MaxTextPreviewBytes int64 = 2 << 20
	// MaxTablePreviewRows caps tabular CSV/TSV previews at 1,000 data rows.
	MaxTablePreviewRows = 1000

	sniffBufferSize       = 8192
	maxImageHeaderRead    = 1 << 20
	maxLocalZipHeaders    = 16
	zipLocalFileSignature = 0x04034b50
)

// PreviewMetadata describes a live file after content inspection so clients
// choose the appropriate lightbox handler and enforce safe serving semantics.
type PreviewMetadata struct {
	ItemID string `json:"item_id" doc:"Stable Drive item ID."`
	Path   string `json:"path" doc:"Workspace-relative item path."`
	PreviewDetails
}

// PreviewDetails describes a preview without its Workspace identifiers or path.
type PreviewDetails struct {
	Name                    string                `json:"name"`
	SizeBytes               int64                 `json:"size_bytes"`
	ModifiedAt              time.Time             `json:"modified_at"`
	ETag                    string                `json:"etag" doc:"Strong validator for the live file version."`
	MediaType               string                `json:"media_type" doc:"Content-inspected media type."`
	Category                string                `json:"category" enum:"image,text,code,table,document,office,archive,audio,video,binary"`
	Handler                 string                `json:"handler" enum:"image,svg,text,table,pdf,audio,video,fallback" doc:"Lightbox preview handler selected by content inspection."`
	Language                string                `json:"language,omitempty" doc:"Detected source language for text or source previews."`
	Delimiter               string                `json:"delimiter,omitempty" enum:"comma,tab" doc:"Field delimiter for tabular previews."`
	FallbackReason          string                `json:"fallback_reason,omitempty" enum:"unsupported,office,archive" doc:"Reason a fallback metadata and download card is shown."`
	Width                   *int                  `json:"width,omitempty" doc:"Image width in pixels when available from native image headers, adjusted when JPEG, PNG, or WebP EXIF orientation swaps the axes. AVIF dimensions describe the stored image."`
	Height                  *int                  `json:"height,omitempty" doc:"Image height in pixels when available from native image headers, adjusted when JPEG, PNG, or WebP EXIF orientation swaps the axes. AVIF dimensions describe the stored image."`
	ThumbnailSupported      bool                  `json:"thumbnail_supported,omitempty" doc:"True when this file is eligible for a generated thumbnail under the current preview capabilities."`
	PreserveAnimation       bool                  `json:"preserve_animation,omitempty" doc:"Use the original for playback of GIF or animated WebP in native image viewers."`
	DisplayPreviewSupported bool                  `json:"display_preview_supported,omitempty" doc:"True when this file is eligible for a generated display preview."`
	Video                   *VideoPreviewMetadata `json:"video,omitempty" doc:"Video dimensions, duration and codecs when available."`
	VideoMetadataPending    bool                  `json:"video_metadata_pending,omitempty" doc:"True while the video metadata worker is still running."`
	Audio                   *AudioPreviewMetadata `json:"audio,omitempty" doc:"Basic audio tags and embedded cover art when available."`
	MaxPreviewBytes         *int64                `json:"max_preview_bytes,omitempty" doc:"Byte cap applied to bounded text or tabular previews."`
	MaxPreviewRows          *int                  `json:"max_preview_rows,omitempty" doc:"Row cap applied to tabular previews."`
	Truncated               bool                  `json:"truncated" doc:"True when the live file exceeds the bounded preview byte cap."`
}

// InlineContentType returns the safe Content-Type header for GET/HEAD /content.
// HTML and active text formats are always delivered as text/plain to prevent
// script execution; SVG is delivered as image/svg+xml alongside a sandbox CSP
// and attachment disposition when navigated to directly.
func (m PreviewDetails) InlineContentType() string {
	switch m.Handler {
	case "image", "pdf", "audio", "video":
		return m.MediaType
	case "svg":
		return "image/svg+xml"
	case "text", "table":
		return "text/plain; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}

// RequiresAttachment reports whether direct navigation to /content must force
// Content-Disposition: attachment. SVG allows inline display strictly for
// browser image subresource loads (Sec-Fetch-Dest: image).
func (m PreviewDetails) RequiresAttachment(secFetchDest string) bool {
	if m.Handler == "svg" {
		return !strings.EqualFold(strings.TrimSpace(secFetchDest), "image")
	}
	return m.Handler == "fallback"
}

// InspectPreview opens a live file, inspects its bytes, and returns preview
// metadata (including native image dimensions) without holding the file open.
func (s *Service) InspectPreview(ctx context.Context, workspaceID, itemID string, showHidden bool) (PreviewMetadata, error) {
	content, meta, err := s.openPreview(ctx, workspaceID, itemID, showHidden, true)
	if err != nil {
		return PreviewMetadata{}, err
	}
	_ = content.Reader.Close()
	s.inspectPreviewRepresentations(ctx, thumbnailItem{workspaceID: workspaceID, itemID: itemID, showHidden: showHidden}, &meta)
	return meta, nil
}

func (s *Service) InspectSharedPreview(ctx context.Context, loc SharedLocation) (PreviewMetadata, error) {
	content, meta, err := s.openSharedPreview(ctx, loc, true)
	if err != nil {
		return PreviewMetadata{}, err
	}
	_ = content.Reader.Close()
	s.inspectPreviewRepresentations(ctx, thumbnailItem{workspaceID: loc.WorkspaceID, itemID: content.ID, shared: loc}, &meta)
	return meta, nil
}

func (s *Service) inspectPreviewRepresentations(ctx context.Context, item thumbnailItem, meta *PreviewMetadata) {
	caps := s.PreviewToolCapabilities()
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
			result, err := s.openDerivedPreview(ctx, item, meta.ETag)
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

// OpenPreviewContent opens a live file once, inspects its leading bytes on the
// opened descriptor, and rewinds the reader to offset 0 for streaming.
func (s *Service) OpenPreviewContent(ctx context.Context, workspaceID, itemID string, showHidden bool) (*Content, PreviewMetadata, error) {
	return s.openPreview(ctx, workspaceID, itemID, showHidden, false)
}

func (s *Service) openPreview(ctx context.Context, workspaceID, itemID string, showHidden, withDetails bool) (*Content, PreviewMetadata, error) {
	content, err := s.OpenBrowsableContent(ctx, workspaceID, itemID, showHidden)
	if err != nil {
		return nil, PreviewMetadata{}, err
	}
	return previewOpenedContent(content, withDetails)
}

// OpenSharedPreview applies the Drive preview pipeline to a scoped file.
func (s *Service) OpenSharedPreview(ctx context.Context, loc SharedLocation) (*Content, PreviewMetadata, error) {
	return s.openSharedPreview(ctx, loc, false)
}

func (s *Service) openSharedPreview(ctx context.Context, loc SharedLocation, withDetails bool) (*Content, PreviewMetadata, error) {
	content, err := s.OpenSharedContent(ctx, loc)
	if err != nil {
		return nil, PreviewMetadata{}, err
	}
	return previewOpenedContent(content, withDetails)
}

func previewOpenedContent(content *Content, withDetails bool) (*Content, PreviewMetadata, error) {
	ra, ok := content.Reader.(io.ReaderAt)
	if !ok {
		_ = content.Reader.Close()
		return nil, PreviewMetadata{}, ErrUnavailable
	}
	meta, err := inspectPreview(content, ra, withDetails)
	if err != nil {
		_ = content.Reader.Close()
		return nil, PreviewMetadata{}, err
	}
	if _, err := content.Reader.Seek(0, io.SeekStart); err != nil {
		_ = content.Reader.Close()
		return nil, PreviewMetadata{}, err
	}
	return content, meta, nil
}

func inspectPreview(content *Content, ra io.ReaderAt, withDetails bool) (PreviewMetadata, error) {
	meta := PreviewMetadata{
		ItemID: content.ID,
		Path:   content.Path,
		PreviewDetails: PreviewDetails{
			Name:       content.Name,
			SizeBytes:  content.Size,
			ModifiedAt: content.ModifiedAt,
			ETag:       content.ETag,
		},
	}
	headLen := int(min(content.Size, sniffBufferSize))
	head := make([]byte, headLen)
	if headLen > 0 {
		n, err := ra.ReadAt(head, 0)
		if err != nil && !errors.Is(err, io.EOF) {
			return PreviewMetadata{}, err
		}
		head = head[:n]
	}

	ext := strings.ToLower(path.Ext(content.Name))
	isText := len(head) > 0 && isTextContent(head, content.Size > int64(len(head)))

	// 1. Magic-byte inspection always takes precedence over filename extension.
	if handled := inspectMagic(&meta, head, ext, withDetails, isText); handled {
		if withDetails && meta.Handler == "image" {
			inspectNativeImage(&meta.PreviewDetails, content, ra)
			meta.DisplayPreviewSupported = meta.ThumbnailSupported && !meta.PreserveAnimation && oversizedImage(meta.PreviewDetails)
		}
		if withDetails && meta.MediaType == rawPreviewMediaType && content.Size <= maxThumbnailBytes {
			meta.ThumbnailSupported, meta.DisplayPreviewSupported = true, true
		}
		if withDetails && meta.Handler == "audio" {
			meta.Audio = inspectAudioTags(meta.MediaType, head, ra, content.Size)
		}
		return meta, nil
	}

	// 2. Empty files use extension hints for non-text containers so 0-byte
	// archives, Office files, or images never render broken viewers.
	if len(head) == 0 {
		classifyEmptyFile(&meta, ext)
		return meta, nil
	}

	// 3. Binary detection before any text-based handler.
	if !isText {
		meta.MediaType = "application/octet-stream"
		meta.Category = "binary"
		meta.Handler = "fallback"
		meta.FallbackReason = "unsupported"
		return meta, nil
	}

	// 4. SVG content inspection (regardless of filename extension).
	if looksLikeSVG(head) {
		meta.MediaType = "image/svg+xml"
		meta.Category = "image"
		meta.Handler = "svg"
		return meta, nil
	}

	// 5. HTML content inspection (always displayed as read-only source code).
	if isHTMLContent(head, ext) {
		meta.MediaType = "text/html"
		meta.Category = "code"
		meta.Handler = "text"
		meta.Language = "html"
		applyTextBounds(&meta)
		return meta, nil
	}

	// 6. Tabular CSV / TSV files (verified text, non-HTML, non-SVG).
	if ext == ".csv" || ext == ".tsv" {
		if ext == ".csv" {
			meta.MediaType = "text/csv"
			meta.Delimiter = "comma"
		} else {
			meta.MediaType = "text/tab-separated-values"
			meta.Delimiter = "tab"
		}
		meta.Category = "table"
		meta.Handler = "table"
		applyTextBounds(&meta)
		maxRows := MaxTablePreviewRows
		meta.MaxPreviewRows = &maxRows
		return meta, nil
	}

	// 7. Plain text and source code.
	classifyTextOrCode(&meta, head, ext)
	applyTextBounds(&meta)
	return meta, nil
}

func inspectNativeImage(meta *PreviewDetails, content *Content, ra io.ReaderAt) {
	if meta.Width == nil {
		headerEnd := min(content.Size, maxImageHeaderRead)
		if meta.MediaType == "image/avif" {
			headerEnd = avifMetadataEnd(ra, content.Size)
		}
		input := io.NewSectionReader(ra, 0, headerEnd)
		if cfg, err := decodeThumbnailConfig(input, meta.MediaType); err == nil && cfg.Width > 0 && cfg.Height > 0 {
			meta.Width, meta.Height = &cfg.Width, &cfg.Height
		}
	}
	if meta.Width != nil && meta.Height != nil {
		meta.ThumbnailSupported = content.Size <= maxThumbnailBytes && thumbnailDimensionsOK(*meta.Width, *meta.Height)
		if imageOrientation(ra, content.Size, meta.MediaType) >= 5 {
			meta.Width, meta.Height = meta.Height, meta.Width
		}
	}
}

func oversizedImage(meta PreviewDetails) bool {
	return meta.SizeBytes > displayPreviewBytes ||
		meta.Width != nil && meta.Height != nil && *meta.Height > 0 && *meta.Width > displayPreviewPixels / *meta.Height
}

func applyTextBounds(meta *PreviewMetadata) {
	capBytes := MaxTextPreviewBytes
	meta.MaxPreviewBytes = &capBytes
	meta.Truncated = meta.SizeBytes > MaxTextPreviewBytes
}

func inspectMagic(meta *PreviewMetadata, head []byte, ext string, withDimensions, isText bool) bool {
	// Native web images
	if bytes.HasPrefix(head, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		meta.MediaType = "image/png"
		meta.Category = "image"
		meta.Handler = "image"
		return true
	}
	if bytes.HasPrefix(head, []byte{0xff, 0xd8, 0xff}) {
		meta.MediaType = "image/jpeg"
		meta.Category = "image"
		meta.Handler = "image"
		return true
	}
	if !isText && (bytes.HasPrefix(head, []byte("GIF87a")) || bytes.HasPrefix(head, []byte("GIF89a"))) {
		meta.MediaType = "image/gif"
		meta.Category = "image"
		meta.Handler = "image"
		meta.PreserveAnimation = true
		return true
	}
	if !isText && len(head) >= 12 && bytes.Equal(head[0:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WEBP")) {
		meta.MediaType = "image/webp"
		meta.Category = "image"
		meta.Handler = "image"
		meta.PreserveAnimation = len(head) >= 21 && string(head[12:16]) == "VP8X" && head[20]&0x02 != 0
		if withDimensions {
			if w, h, ok := parseWebPDimensions(head); ok {
				meta.Width, meta.Height = &w, &h
			}
		}
		return true
	}
	if !isText {
		if w, h, ok := parseBMPDimensions(head); ok {
			meta.MediaType = "image/bmp"
			meta.Category = "image"
			meta.Handler = "image"
			if withDimensions {
				meta.Width, meta.Height = &w, &h
			}
			return true
		}
	}
	if !isText {
		if kind, mimeType := inspectISOBMFF(head); kind != "" {
			meta.MediaType = mimeType
			switch kind {
			case "avif":
				meta.Category = "image"
				meta.Handler = "image"
			case "heic", "raw":
				meta.Category = "image"
				meta.Handler = "fallback"
				meta.FallbackReason = "unsupported"
			case "audio", "video":
				meta.Category = kind
				meta.Handler = kind
			}
			return true
		}
	}
	if bytes.HasPrefix(head, []byte("II\x2a\x00")) || bytes.HasPrefix(head, []byte("MM\x00\x2a")) ||
		bytes.HasPrefix(head, []byte("II\x2b\x00")) || bytes.HasPrefix(head, []byte("MM\x00\x2b")) {
		meta.MediaType = "image/tiff"
		if rawTIFFExtension(ext) || (len(head) >= 12 && bytes.Equal(head[8:12], []byte("CR\x02\x00"))) {
			meta.MediaType = rawPreviewMediaType
		}
		meta.Category = "image"
		meta.Handler = "fallback"
		meta.FallbackReason = "unsupported"
		return true
	}

	// PDF (anchored at offset 0 after optional BOM/whitespace with valid version header)
	if pdfPrefix(head) {
		meta.MediaType = "application/pdf"
		meta.Category = "document"
		meta.Handler = "pdf"
		return true
	}

	// ZIP container: inspect only bounded local headers inside the 8 KB sniff
	// buffer (never parsing the full central directory) plus extension hints.
	if isZipMagic(head) {
		inspectZipContainer(meta, head, ext)
		return true
	}

	// Legacy OLE2 Office compound document
	if bytes.HasPrefix(head, []byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}) {
		meta.MediaType = ole2MediaType(ext)
		meta.Category = "office"
		meta.Handler = "fallback"
		meta.FallbackReason = "office"
		return true
	}

	// Other archives
	if archiveMIME := inspectArchiveMagic(head, isText); archiveMIME != "" {
		meta.MediaType = archiveMIME
		meta.Category = "archive"
		meta.Handler = "fallback"
		meta.FallbackReason = "archive"
		return true
	}

	// Audio & video containers
	if !isText {
		if category, mediaType := inspectMediaMagic(head); category != "" {
			meta.MediaType = mediaType
			meta.Category = category
			meta.Handler = category
			return true
		}
	}

	// Common binary executable/database headers
	if bytes.HasPrefix(head, []byte{0x7f, 'E', 'L', 'F'}) ||
		bytes.HasPrefix(head, []byte{0x00, 'a', 's', 'm'}) ||
		bytes.HasPrefix(head, []byte("SQLite format 3\x00")) {
		meta.MediaType = "application/octet-stream"
		meta.Category = "binary"
		meta.Handler = "fallback"
		meta.FallbackReason = "unsupported"
		return true
	}

	return false
}

func pdfPrefix(head []byte) bool {
	s := bytes.TrimPrefix(head, []byte{0xef, 0xbb, 0xbf})
	s = bytes.TrimLeft(s, " \t\r\n")
	return len(s) >= 8 && bytes.HasPrefix(s, []byte("%PDF-")) &&
		s[5] >= '0' && s[5] <= '9' && s[6] == '.' && s[7] >= '0' && s[7] <= '9'
}

func isZipMagic(head []byte) bool {
	return bytes.HasPrefix(head, []byte{'P', 'K', 0x03, 0x04}) ||
		bytes.HasPrefix(head, []byte{'P', 'K', 0x05, 0x06}) ||
		bytes.HasPrefix(head, []byte{'P', 'K', 0x07, 0x08})
}

func inspectZipContainer(meta *PreviewMetadata, head []byte, ext string) {
	// Walk only local file headers that fit completely within the bounded sniff
	// buffer. This detects ODF (mimetype first by spec) and renamed OOXML files
	// in O(1) memory without ever reading or allocating the central directory.
	offset := 0
	for count := 0; count < maxLocalZipHeaders && offset+30 <= len(head); count++ {
		if binary.LittleEndian.Uint32(head[offset:offset+4]) != zipLocalFileSignature {
			break
		}
		flags := binary.LittleEndian.Uint16(head[offset+6 : offset+8])
		method := binary.LittleEndian.Uint16(head[offset+8 : offset+10])
		compSize := int(binary.LittleEndian.Uint32(head[offset+18 : offset+22]))
		nameLen := int(binary.LittleEndian.Uint16(head[offset+26 : offset+28]))
		extraLen := int(binary.LittleEndian.Uint16(head[offset+28 : offset+30]))
		nameStart := offset + 30
		nameEnd := nameStart + nameLen
		if nameEnd > len(head) {
			break
		}
		entryName := string(head[nameStart:nameEnd])
		switch {
		case entryName == "word/document.xml" || strings.HasPrefix(entryName, "word/"):
			meta.MediaType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
			meta.Category = "office"
			meta.Handler = "fallback"
			meta.FallbackReason = "office"
			return
		case entryName == "xl/workbook.xml" || strings.HasPrefix(entryName, "xl/"):
			meta.MediaType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
			meta.Category = "office"
			meta.Handler = "fallback"
			meta.FallbackReason = "office"
			return
		case entryName == "ppt/presentation.xml" || strings.HasPrefix(entryName, "ppt/"):
			meta.MediaType = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
			meta.Category = "office"
			meta.Handler = "fallback"
			meta.FallbackReason = "office"
			return
		case entryName == "mimetype" && method == 0 && compSize > 0 && compSize <= 128:
			dataStart := nameEnd + extraLen
			dataEnd := dataStart + compSize
			if dataEnd <= len(head) {
				mt := strings.TrimSpace(string(head[dataStart:dataEnd]))
				if strings.HasPrefix(mt, "application/vnd.oasis.opendocument.") {
					meta.MediaType = mt
					meta.Category = "office"
					meta.Handler = "fallback"
					meta.FallbackReason = "office"
					return
				}
			}
		}
		// Data descriptor (bit 3) leaves compSize unknown in the local header.
		if flags&0x08 != 0 || compSize < 0 {
			break
		}
		next := nameEnd + extraLen + compSize
		if next <= offset || next > len(head) {
			break
		}
		offset = next
	}
	if officeMIME := officeExtensionMIME(ext); officeMIME != "" {
		meta.MediaType = officeMIME
		meta.Category = "office"
		meta.Handler = "fallback"
		meta.FallbackReason = "office"
		return
	}
	meta.MediaType = "application/zip"
	meta.Category = "archive"
	meta.Handler = "fallback"
	meta.FallbackReason = "archive"
}

func inspectArchiveMagic(head []byte, isText bool) string {
	switch {
	case bytes.HasPrefix(head, []byte{0x1f, 0x8b}):
		return "application/gzip"
	case !isText && (len(head) >= 263 && bytes.Equal(head[257:263], []byte("ustar\x00")) ||
		len(head) >= 263 && bytes.Equal(head[257:263], []byte("ustar "))):
		return "application/x-tar"
	case bytes.HasPrefix(head, []byte{'7', 'z', 0xbc, 0xaf, 0x27, 0x1c}):
		return "application/x-7z-compressed"
	case bytes.HasPrefix(head, []byte{'R', 'a', 'r', '!', 0x1a, 0x07}):
		return "application/vnd.rar"
	case !isText && len(head) >= 10 && bytes.HasPrefix(head, []byte("BZh")) &&
		head[3] >= '1' && head[3] <= '9' &&
		bytes.Equal(head[4:10], []byte{0x31, 0x41, 0x59, 0x26, 0x53, 0x59}):
		return "application/x-bzip2"
	case bytes.HasPrefix(head, []byte{0xfd, '7', 'z', 'X', 'Z', 0x00}):
		return "application/x-xz"
	case bytes.HasPrefix(head, []byte{0x28, 0xb5, 0x2f, 0xfd}):
		return "application/zstd"
	default:
		return ""
	}
}

func inspectMediaMagic(head []byte) (category, mediaType string) {
	switch {
	case bytes.HasPrefix(head, []byte{0x1a, 0x45, 0xdf, 0xa3}):
		if bytes.Contains(head[:min(len(head), 128)], []byte("webm")) {
			return "video", "video/webm"
		}
		return "video", "video/x-matroska"
	case len(head) >= 12 && bytes.Equal(head[0:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("AVI ")):
		return "video", "video/x-msvideo"
	case len(head) >= 12 && bytes.Equal(head[0:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WAVE")):
		return "audio", "audio/wav"
	case bytes.HasPrefix(head, []byte("fLaC")):
		return "audio", "audio/flac"
	case bytes.HasPrefix(head, []byte("OggS")):
		if len(head) > 27 {
			packet := 27 + int(head[26])
			if packet <= len(head) && bytes.HasPrefix(head[packet:], []byte("\x80theora")) {
				return "video", "video/ogg"
			}
		}
		return "audio", "audio/ogg"
	case len(head) >= 7 && head[0] == 0xff && head[1]&0xf6 == 0xf0:
		return "audio", "audio/aac"
	case bytes.HasPrefix(head, []byte("ID3")):
		return "audio", "audio/mpeg"
	case len(head) >= 2 && head[0] == 0xff && (head[1]&0xe0) == 0xe0 && (head[1]&0x06) != 0:
		return "audio", "audio/mpeg"
	default:
		return "", ""
	}
}

func inspectISOBMFF(head []byte) (kind, mediaType string) {
	if len(head) < 12 || !bytes.Equal(head[4:8], []byte("ftyp")) {
		return "", ""
	}
	boxSize := int(binary.BigEndian.Uint32(head[0:4]))
	if boxSize < 12 {
		return "", ""
	}
	limit := min(len(head), boxSize)
	brands := make([]string, 0, 8)
	brands = append(brands, string(head[8:12]))
	for off := 16; off+4 <= limit; off += 4 {
		brands = append(brands, string(head[off:off+4]))
	}
	for _, b := range brands {
		if b == "crx " {
			return "raw", rawPreviewMediaType
		}
	}
	for _, b := range brands {
		if b == "avif" || b == "avis" {
			return "avif", "image/avif"
		}
	}
	for _, b := range brands {
		switch b {
		case "heic", "heix", "hevc", "hevx", "mif1", "msf1":
			return "heic", "image/heic"
		}
	}
	for _, b := range brands {
		switch b {
		case "M4A ", "M4B ":
			return "audio", "audio/mp4"
		case "qt  ":
			return "video", "video/quicktime"
		case "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "M4V ", "avc1", "av01", "hvc1", "hev1", "vp09":
			return "video", "video/mp4"
		}
	}
	return "", ""
}

func parseWebPDimensions(head []byte) (int, int, bool) {
	if len(head) < 30 || !bytes.Equal(head[0:4], []byte("RIFF")) || !bytes.Equal(head[8:12], []byte("WEBP")) {
		return 0, 0, false
	}
	chunk := string(head[12:16])
	switch chunk {
	case "VP8X":
		w := (int(head[24]) | int(head[25])<<8 | int(head[26])<<16) + 1
		h := (int(head[27]) | int(head[28])<<8 | int(head[29])<<16) + 1
		return w, h, w > 0 && h > 0
	case "VP8 ":
		if len(head) >= 30 && head[23] == 0x9d && head[24] == 0x01 && head[25] == 0x2a {
			w := int(binary.LittleEndian.Uint16(head[26:28]) & 0x3fff)
			h := int(binary.LittleEndian.Uint16(head[28:30]) & 0x3fff)
			return w, h, w > 0 && h > 0
		}
	case "VP8L":
		if len(head) >= 25 && head[20] == 0x2f {
			bits := binary.LittleEndian.Uint32(head[21:25])
			w := int(bits&0x3fff) + 1
			h := int((bits>>14)&0x3fff) + 1
			return w, h, w > 0 && h > 0
		}
	}
	return 0, 0, false
}

func parseBMPDimensions(head []byte) (int, int, bool) {
	if len(head) < 26 || head[0] != 'B' || head[1] != 'M' {
		return 0, 0, false
	}
	dibSize := binary.LittleEndian.Uint32(head[14:18])
	switch dibSize {
	case 12:
		w := int(binary.LittleEndian.Uint16(head[18:20]))
		h := int(binary.LittleEndian.Uint16(head[20:22]))
		return w, h, w > 0 && h > 0
	case 40, 52, 56, 108, 124:
		w := int(int32(binary.LittleEndian.Uint32(head[18:22])))
		h := int(int32(binary.LittleEndian.Uint32(head[22:26])))
		if h < 0 {
			h = -h
		}
		return w, h, w > 0 && h > 0
	default:
		return 0, 0, false
	}
}

func isTextContent(head []byte, truncatedAtSniff bool) bool {
	if bytes.IndexByte(head, 0) >= 0 {
		return false
	}
	sample := head
	if truncatedAtSniff {
		// Trim up to 3 trailing bytes in case the sniff buffer split a multi-byte UTF-8 rune.
		for trim := 0; trim < 3 && len(sample) > 0 && !utf8.Valid(sample); trim++ {
			sample = sample[:len(sample)-1]
		}
	}
	if !utf8.Valid(sample) {
		return false
	}
	for _, b := range sample {
		if b < 0x20 && b != '\t' && b != '\n' && b != '\r' && b != '\f' && b != '\v' && b != '\b' && b != 0x1b {
			return false
		}
	}
	return true
}

func looksLikeSVG(head []byte) bool {
	s := bytes.TrimPrefix(head, []byte{0xef, 0xbb, 0xbf})
	for {
		s = bytes.TrimLeft(s, " \t\r\n")
		switch {
		case bytes.HasPrefix(s, []byte("<?")):
			end := bytes.Index(s[2:], []byte("?>"))
			if end < 0 {
				return false
			}
			s = s[2+end+2:]
		case bytes.HasPrefix(s, []byte("<!--")):
			end := bytes.Index(s[4:], []byte("-->"))
			if end < 0 {
				return false
			}
			s = s[4+end+3:]
		case len(s) >= 9 && strings.EqualFold(string(s[:9]), "<!doctype"):
			end := bytes.IndexByte(s[9:], '>')
			if end < 0 {
				return false
			}
			s = s[9+end+1:]
		default:
			if len(s) < 4 || !strings.EqualFold(string(s[:4]), "<svg") {
				return false
			}
			if len(s) == 4 {
				return true
			}
			next := s[4]
			return next == '>' || next == '/' || next == ' ' || next == '\t' || next == '\r' || next == '\n'
		}
	}
}

func isHTMLContent(head []byte, ext string) bool {
	if ext == ".html" || ext == ".htm" || ext == ".xhtml" {
		return true
	}
	if ext == ".md" || ext == ".markdown" {
		return false
	}
	s := bytes.TrimPrefix(head, []byte{0xef, 0xbb, 0xbf})
	if strings.HasPrefix(http.DetectContentType(s), "text/html") {
		return true
	}
	trimmed := bytes.TrimLeft(s, " \t\r\n")
	for _, prefix := range []string{"<!doctype html", "<html", "<head", "<body", "<script", "<iframe", "<style"} {
		if len(trimmed) >= len(prefix) && strings.EqualFold(string(trimmed[:len(prefix)]), prefix) {
			if len(trimmed) == len(prefix) {
				return true
			}
			next := trimmed[len(prefix)]
			if next == '>' || next == '/' || next == ' ' || next == '\t' || next == '\r' || next == '\n' {
				return true
			}
		}
	}
	return false
}

func classifyEmptyFile(meta *PreviewMetadata, ext string) {
	if officeMIME := officeExtensionMIME(ext); officeMIME != "" {
		meta.MediaType = officeMIME
		meta.Category = "office"
		meta.Handler = "fallback"
		meta.FallbackReason = "office"
		return
	}
	if archiveMIME := archiveExtensionMIME(ext); archiveMIME != "" {
		meta.MediaType = archiveMIME
		meta.Category = "archive"
		meta.Handler = "fallback"
		meta.FallbackReason = "archive"
		return
	}
	switch ext {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".svg", ".heic", ".tiff", ".tif", ".dng", ".cr2", ".cr3", ".nef", ".arw",
		".pdf", ".mp3", ".wav", ".flac", ".ogg", ".m4a", ".mp4", ".webm", ".mov", ".mkv", ".avi",
		".bin", ".exe", ".dll", ".so", ".wasm", ".sqlite", ".db":
		meta.MediaType = "application/octet-stream"
		meta.Category = "binary"
		meta.Handler = "fallback"
		meta.FallbackReason = "unsupported"
		return
	case ".html", ".htm", ".xhtml":
		meta.MediaType = "text/html"
		meta.Category = "code"
		meta.Handler = "text"
		meta.Language = "html"
		applyTextBounds(meta)
		return
	case ".csv":
		meta.MediaType = "text/csv"
		meta.Category = "table"
		meta.Handler = "table"
		meta.Delimiter = "comma"
		applyTextBounds(meta)
		maxRows := MaxTablePreviewRows
		meta.MaxPreviewRows = &maxRows
		return
	case ".tsv":
		meta.MediaType = "text/tab-separated-values"
		meta.Category = "table"
		meta.Handler = "table"
		meta.Delimiter = "tab"
		applyTextBounds(meta)
		maxRows := MaxTablePreviewRows
		meta.MaxPreviewRows = &maxRows
		return
	}
	classifyTextOrCode(meta, nil, ext)
	applyTextBounds(meta)
}

func classifyTextOrCode(meta *PreviewMetadata, head []byte, ext string) {
	meta.Handler = "text"
	meta.MediaType = "text/plain"
	meta.Category = "text"
	switch ext {
	case ".json", ".jsonc":
		meta.MediaType, meta.Category, meta.Language = "application/json", "code", "json"
	case ".xml":
		meta.MediaType, meta.Category, meta.Language = "application/xml", "code", "xml"
	case ".js", ".mjs", ".cjs", ".jsx":
		meta.MediaType, meta.Category, meta.Language = "text/javascript", "code", "javascript"
	case ".ts", ".mts", ".cts", ".tsx":
		meta.MediaType, meta.Category, meta.Language = "text/typescript", "code", "typescript"
	case ".go":
		meta.MediaType, meta.Category, meta.Language = "text/x-go", "code", "go"
	case ".py":
		meta.MediaType, meta.Category, meta.Language = "text/x-python", "code", "python"
	case ".css":
		meta.MediaType, meta.Category, meta.Language = "text/css", "code", "css"
	case ".yaml", ".yml":
		meta.MediaType, meta.Category, meta.Language = "application/yaml", "code", "yaml"
	case ".toml":
		meta.MediaType, meta.Category, meta.Language = "application/toml", "code", "toml"
	case ".sh", ".bash", ".zsh":
		meta.MediaType, meta.Category, meta.Language = "text/x-shellscript", "code", "shell"
	case ".sql":
		meta.MediaType, meta.Category, meta.Language = "application/sql", "code", "sql"
	case ".rs":
		meta.MediaType, meta.Category, meta.Language = "text/x-rust", "code", "rust"
	case ".c", ".h", ".cpp", ".hpp", ".cc":
		meta.MediaType, meta.Category, meta.Language = "text/x-c", "code", "c"
	case ".java":
		meta.MediaType, meta.Category, meta.Language = "text/x-java", "code", "java"
	case ".md", ".markdown":
		meta.MediaType, meta.Category, meta.Language = "text/markdown", "text", "markdown"
	default:
		trimmed := bytes.TrimLeft(bytes.TrimPrefix(head, []byte{0xef, 0xbb, 0xbf}), " \t\r\n")
		switch {
		case bytes.HasPrefix(trimmed, []byte("<?xml")):
			meta.MediaType, meta.Category, meta.Language = "application/xml", "code", "xml"
		case bytes.HasPrefix(trimmed, []byte("#!")):
			line, _, _ := bytes.Cut(trimmed, []byte("\n"))
			if bytes.Contains(line, []byte("python")) {
				meta.MediaType, meta.Category, meta.Language = "text/x-python", "code", "python"
			} else if bytes.Contains(line, []byte("sh")) {
				meta.MediaType, meta.Category, meta.Language = "text/x-shellscript", "code", "shell"
			}
		}
	}
}

func ole2MediaType(ext string) string {
	switch ext {
	case ".doc":
		return "application/msword"
	case ".xls":
		return "application/vnd.ms-excel"
	case ".ppt":
		return "application/vnd.ms-powerpoint"
	default:
		return "application/x-ole-storage"
	}
}

func officeExtensionMIME(ext string) string {
	switch ext {
	case ".docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case ".pptx":
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	case ".doc":
		return "application/msword"
	case ".xls":
		return "application/vnd.ms-excel"
	case ".ppt":
		return "application/vnd.ms-powerpoint"
	case ".odt":
		return "application/vnd.oasis.opendocument.text"
	case ".ods":
		return "application/vnd.oasis.opendocument.spreadsheet"
	case ".odp":
		return "application/vnd.oasis.opendocument.presentation"
	default:
		return ""
	}
}

func archiveExtensionMIME(ext string) string {
	switch ext {
	case ".zip":
		return "application/zip"
	case ".tar":
		return "application/x-tar"
	case ".gz", ".tgz":
		return "application/gzip"
	case ".7z":
		return "application/x-7z-compressed"
	case ".rar":
		return "application/vnd.rar"
	case ".bz2":
		return "application/x-bzip2"
	case ".xz":
		return "application/x-xz"
	case ".zst":
		return "application/zstd"
	default:
		return ""
	}
}
