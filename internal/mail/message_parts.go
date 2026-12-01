package mail

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/emersion/go-message"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// maxConcurrentPartReads bounds how many message parts the Instance
// extracts at once. Each extraction streams one blob through a decoder into
// a temporary file, so memory stays small however large the part is.
const maxConcurrentPartReads = 4

// ErrPartNotFound is returned for a part ID the message does not list.
var ErrPartNotFound = errors.New("This message has no such part.")

// MessagePart is one attachment or inline part, decoded into a temporary
// file. Close removes the file.
type MessagePart struct {
	File        *os.File
	Size        int64
	ContentType string // declared type, lowercased, without parameters
	Filename    string
	ETag        string // strong: the message blob never changes for a digest
	path        string
}

// Close closes and removes the part's temporary file.
func (p *MessagePart) Close() error {
	if p == nil || p.File == nil {
		return nil
	}
	err := p.File.Close()
	_ = os.Remove(p.path)
	return err
}

// validPartID reports whether partID is a part number as ParseMIME assigns
// them: 1 to 99999 with no leading zero.
func validPartID(partID string) bool {
	if len(partID) == 0 || len(partID) > 5 || partID[0] == '0' {
		return false
	}
	for _, c := range partID {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// OpenMessagePart decodes one attachment or inline part of a message,
// downloading the message body first when it is not stored. partID is the
// part_id the message's attachments list gives.
func (s *Service) OpenMessagePart(ctx context.Context, workspaceID, messageID, partID string) (*MessagePart, error) {
	if !validPartID(partID) {
		return nil, ErrPartNotFound
	}
	row, err := s.EnsureMessageBody(ctx, workspaceID, messageID)
	if err != nil {
		return nil, err
	}
	var atts []MailAttachmentMeta
	_ = json.Unmarshal([]byte(row.AttachmentsJson), &atts)
	var meta *MailAttachmentMeta
	for i := range atts {
		if atts[i].PartID == partID {
			meta = &atts[i]
			break
		}
	}
	if meta == nil {
		return nil, ErrPartNotFound
	}

	release := s.holdBlob(workspaceID, row.RawBlobSha256)
	defer release()
	slots := s.partSlots()
	select {
	case slots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	defer func() { <-slots }()

	bs, err := s.BlobStore()
	if err != nil {
		return nil, err
	}
	src, err := bs.Open(workspaceID, row.RawBlobSha256)
	if errors.Is(err, ErrBlobNotFound) {
		// Evicted between the check and the hold; fetch it again.
		if row, err = s.EnsureMessageBody(ctx, workspaceID, messageID); err != nil {
			return nil, err
		}
		src, err = bs.Open(workspaceID, row.RawBlobSha256)
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = src.Close() }()

	f, err := bs.partTempFile()
	if err != nil {
		return nil, err
	}
	part := &MessagePart{
		File:        f,
		ContentType: strings.ToLower(meta.ContentType),
		Filename:    meta.Filename,
		ETag:        `"` + row.RawBlobSha256[:32] + "-" + partID + `"`,
		path:        f.Name(),
	}
	ok := false
	defer func() {
		if !ok {
			_ = part.Close()
		}
	}()

	found, err := copyMIMEPart(src, partID, f)
	if err != nil {
		return nil, err
	}
	// Read the rest of the blob so its digest is checked before any byte
	// is served.
	if _, err := io.Copy(io.Discard, src); err != nil {
		return nil, err
	}
	if !found {
		return nil, ErrPartNotFound
	}
	size, err := f.Seek(0, io.SeekCurrent)
	if err != nil {
		return nil, err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	part.Size = size

	_ = s.store.WriteQueries().TouchMailBlob(ctx, sqlcgen.TouchMailBlobParams{
		LastAccessedAt: db.FormatTime(s.clock.Now().UTC()),
		WorkspaceID:    workspaceID,
		Sha256:         row.RawBlobSha256,
	})
	ok = true
	return part, nil
}

// copyMIMEPart walks a message's MIME leaves in the order ParseMIME numbers
// them and copies the decoded body of leaf partID to dst.
func copyMIMEPart(src io.Reader, partID string, dst io.Writer) (bool, error) {
	want, _ := strconv.Atoi(partID)
	mr, err := gomail.CreateReader(src)
	if err != nil && !message.IsUnknownCharset(err) {
		return false, nil
	}
	defer func() { _ = mr.Close() }()
	index := 0
	for {
		p, nextErr := mr.NextPart()
		if errors.Is(nextErr, io.EOF) {
			return false, nil
		}
		if nextErr != nil && !(message.IsUnknownCharset(nextErr) && p != nil) {
			return false, nil
		}
		index++
		if index != want {
			continue
		}
		if _, err := io.Copy(dst, io.LimitReader(p.Body, maxBlobDecompressedBytes)); err != nil {
			if errors.Is(err, ErrBlobCorrupt) {
				return false, err
			}
			return false, fmt.Errorf("decode mail part: %w", err)
		}
		return true, nil
	}
}

// partTempFile creates a private temporary file for a decoded part, under
// the blob store so it stays on the Instance's data volume.
func (b *BlobStore) partTempFile() (*os.File, error) {
	dir := filepath.Join(b.root, ".parts")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("mail: create part directory: %w", err)
	}
	return os.CreateTemp(dir, "part-*")
}

// partInlineTypes are the types a part may be shown as inline: raster images
// and plain text, checked against the part's bytes. Everything else
// downloads.
var partInlineTypes = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true,
	"text/plain": true,
}

// partActiveTypes are declared types a browser could run as a document.
// They are served as application/octet-stream.
func partActiveType(ct string) bool {
	switch {
	case ct == "text/html", ct == "application/xhtml+xml", ct == "image/svg+xml",
		ct == "text/xml", ct == "application/xml", ct == "text/javascript",
		ct == "application/javascript", ct == "application/ecmascript",
		ct == "text/xsl":
		return true
	case strings.HasPrefix(ct, "multipart/"), strings.HasSuffix(ct, "+xml"):
		return true
	}
	return false
}

// partResponseType decides the Content-Type and Content-Disposition for a
// part. A part is inline only when the caller asks for it and its bytes are
// a raster image or plain text.
func partResponseType(p *MessagePart, wantInline bool) (contentType, disposition string) {
	head := make([]byte, 512)
	n, _ := p.File.ReadAt(head, 0)
	sniffed, _, _ := mime.ParseMediaType(http.DetectContentType(head[:n]))
	declared := p.ContentType
	if wantInline {
		switch {
		case strings.HasPrefix(sniffed, "image/") && partInlineTypes[sniffed]:
			return sniffed, "inline"
		case declared == "text/plain" && strings.HasPrefix(sniffed, "text/plain"):
			return "text/plain; charset=utf-8", "inline"
		}
	}
	switch {
	case declared == "" || partActiveType(declared):
		contentType = "application/octet-stream"
	case strings.HasPrefix(declared, "text/"):
		// go-message decodes text parts to UTF-8.
		contentType = declared + "; charset=utf-8"
	default:
		contentType = declared
	}
	return contentType, partAttachmentDisposition(p)
}

// partAttachmentDisposition names the download, with an RFC 2231 encoded
// name when it is not plain ASCII.
func partAttachmentDisposition(p *MessagePart) string {
	name := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == '/' || r == '\\' {
			return -1
		}
		return r
	}, p.Filename)
	name = strings.TrimSpace(name)
	if name == "" {
		return "attachment"
	}
	if d := mime.FormatMediaType("attachment", map[string]string{"filename": name}); d != "" {
		return d
	}
	return "attachment"
}
