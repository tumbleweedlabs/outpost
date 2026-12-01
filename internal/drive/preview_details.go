package drive

import (
	"io"
	"time"
)

// InspectPreviewDetails runs the Drive preview pipeline on bytes that are not
// a Drive file, such as a mail attachment. It decides the handler from the
// bytes, as for a Drive file. Thumbnails and display previews are never
// offered, because only Drive files have them.
func InspectPreviewDetails(name string, size int64, modifiedAt time.Time, etag string, ra io.ReaderAt) (PreviewDetails, error) {
	meta, err := inspectPreview(&Content{Name: name, Size: size, ModifiedAt: modifiedAt, ETag: etag}, ra, true)
	if err != nil {
		return PreviewDetails{}, err
	}
	meta.ThumbnailSupported = false
	meta.DisplayPreviewSupported = false
	return meta.PreviewDetails, nil
}
