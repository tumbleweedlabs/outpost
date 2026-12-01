package mail

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/emersion/go-message"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

// ErrNoAttachments is returned when a .zip is asked for a message with no
// attachments.
var ErrNoAttachments = errors.New("This message has no attachments.")

// maxArchiveNameBytes caps a .zip entry name, extension included, below
// the 255-byte limit of common file systems.
const maxArchiveNameBytes = 200

// messageTime is when the message arrived, for previews and .zip entries.
func messageTime(row sqlcgen.MailMessage) time.Time {
	t, err := time.Parse(db.TimestampFormat, row.ReceivedAt)
	if err != nil {
		return time.Time{}
	}
	return t
}

// InspectMessagePart describes one part for the Drive lightbox, deciding
// how to preview it from its bytes, as for a Drive file.
func (s *Service) InspectMessagePart(ctx context.Context, workspaceID, messageID, partID string) (drive.PreviewDetails, error) {
	part, err := s.OpenMessagePart(ctx, workspaceID, messageID, partID)
	if err != nil {
		return drive.PreviewDetails{}, err
	}
	defer func() { _ = part.Close() }()
	return part.PreviewDetails()
}

// PreviewDetails inspects the part's bytes with the Drive preview pipeline.
func (p *MessagePart) PreviewDetails() (drive.PreviewDetails, error) {
	return drive.InspectPreviewDetails(p.Filename, p.Size, p.Date, p.ETag, p.File)
}

// AttachmentsArchive is every attachment of one message, decoded into
// temporary files, ready to stream as a .zip. Close removes the files.
type AttachmentsArchive struct {
	Name    string // download name, ending in .zip
	date    time.Time
	entries []archiveEntry
}

type archiveEntry struct {
	name        string
	contentType string
	path        string
}

// Close removes the archive's temporary files.
func (a *AttachmentsArchive) Close() error {
	if a == nil {
		return nil
	}
	for _, e := range a.entries {
		if e.path != "" {
			_ = os.Remove(e.path)
		}
	}
	return nil
}

// WriteTo streams the archive to w one entry at a time, so memory stays
// small however large the attachments are.
func (a *AttachmentsArchive) WriteTo(w io.Writer) (int64, error) {
	cw := &countingWriter{w: w}
	zw := zip.NewWriter(cw)
	for _, e := range a.entries {
		if err := a.writeEntry(zw, e); err != nil {
			return cw.n, err
		}
	}
	if err := zw.Close(); err != nil {
		return cw.n, err
	}
	return cw.n, nil
}

func (a *AttachmentsArchive) writeEntry(zw *zip.Writer, e archiveEntry) error {
	f, err := os.Open(e.path)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	method := zip.Deflate
	if alreadyCompressed(e.contentType) {
		method = zip.Store
	}
	header := &zip.FileHeader{Name: e.name, Method: method, Modified: a.date}
	header.SetMode(0o644)
	dst, err := zw.CreateHeader(header)
	if err != nil {
		return err
	}
	_, err = io.Copy(dst, f)
	return err
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// alreadyCompressed reports whether deflating a declared type would only
// cost time.
func alreadyCompressed(contentType string) bool {
	switch {
	case strings.HasPrefix(contentType, "video/"),
		contentType == "image/jpeg", contentType == "image/png", contentType == "image/gif", contentType == "image/webp",
		contentType == "audio/mpeg", contentType == "audio/mp4", contentType == "audio/ogg", contentType == "audio/aac",
		contentType == "application/zip", contentType == "application/gzip", contentType == "application/x-7z-compressed",
		strings.Contains(contentType, "compressed"):
		return true
	}
	return false
}

// OpenAttachmentsArchive decodes every attachment the message lists into
// temporary files in one pass over the message, downloading the message
// body first when it is not stored. The message's digest is checked before
// the archive is returned.
func (s *Service) OpenAttachmentsArchive(ctx context.Context, workspaceID, messageID string) (*AttachmentsArchive, error) {
	slots := s.partSlots()
	select {
	case slots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	defer func() { <-slots }()

	row, release, err := s.ensureMessageBodyHeld(ctx, workspaceID, messageID)
	if err != nil {
		return nil, err
	}
	defer release()
	var atts []MailAttachmentMeta
	_ = json.Unmarshal([]byte(row.AttachmentsJson), &atts)
	if len(atts) == 0 {
		return nil, ErrNoAttachments
	}

	bs, err := s.BlobStore()
	if err != nil {
		return nil, err
	}
	src, err := bs.Open(workspaceID, row.RawBlobSha256)
	if err != nil {
		return nil, err
	}
	defer func() { _ = src.Close() }()

	names := archiveEntryNames(atts)
	archive := &AttachmentsArchive{Name: archiveName(row.Subject), date: messageTime(row)}
	byIndex := make(map[int]int, len(atts))
	for i, att := range atts {
		n, err := strconv.Atoi(att.PartID)
		if err != nil || !validPartID(att.PartID) {
			continue
		}
		byIndex[n] = i
	}
	ok := false
	defer func() {
		if !ok {
			_ = archive.Close()
		}
	}()
	if err := extractMIMEParts(src, byIndex, func(i int, body io.Reader) error {
		f, err := bs.partTempFile()
		if err != nil {
			return err
		}
		archive.entries = append(archive.entries, archiveEntry{
			name: names[i], contentType: strings.ToLower(atts[i].ContentType), path: f.Name(),
		})
		_, copyErr := io.Copy(f, io.LimitReader(body, maxBlobDecompressedBytes))
		closeErr := f.Close()
		if copyErr != nil {
			if errors.Is(copyErr, ErrBlobCorrupt) {
				return copyErr
			}
			return fmt.Errorf("decode mail part: %w", copyErr)
		}
		return closeErr
	}); err != nil {
		return nil, err
	}
	// Read the rest of the blob so its digest is checked before any byte
	// is served.
	if _, err := io.Copy(io.Discard, src); err != nil {
		return nil, err
	}
	if len(archive.entries) == 0 {
		return nil, ErrNoAttachments
	}
	_ = s.store.WriteQueries().TouchMailBlob(ctx, sqlcgen.TouchMailBlobParams{
		LastAccessedAt: db.FormatTime(s.clock.Now().UTC()),
		WorkspaceID:    workspaceID,
		Sha256:         row.RawBlobSha256,
	})
	ok = true
	return archive, nil
}

// extractMIMEParts walks a message's MIME leaves in the order ParseMIME
// numbers them and hands each leaf whose number is in want to fn, with the
// index want maps it to.
func extractMIMEParts(src io.Reader, want map[int]int, fn func(int, io.Reader) error) error {
	mr, err := gomail.CreateReader(src)
	if err != nil && !message.IsUnknownCharset(err) {
		return nil
	}
	defer func() { _ = mr.Close() }()
	index := 0
	for {
		p, nextErr := mr.NextPart()
		if errors.Is(nextErr, io.EOF) {
			return nil
		}
		if nextErr != nil && !(message.IsUnknownCharset(nextErr) && p != nil) {
			return nil
		}
		index++
		i, ok := want[index]
		if !ok {
			continue
		}
		if err := fn(i, p.Body); err != nil {
			return err
		}
	}
}

// archiveName is the .zip download name, from the message subject.
func archiveName(subject string) string {
	// A subject is not a path: keep all of it.
	subject = strings.NewReplacer("/", "_", `\`, "_").Replace(subject)
	name := cleanArchiveName(subject, maxArchiveNameBytes-len(".zip"))
	if name == "" {
		return "attachments.zip"
	}
	return name + ".zip"
}

// archiveEntryNames gives each attachment a file name that stays inside the
// archive on every common system: no folders, no characters Windows
// refuses, no reserved device names, and no two names that differ only in
// case.
func archiveEntryNames(atts []MailAttachmentMeta) []string {
	names := make([]string, len(atts))
	taken := make(map[string]bool, len(atts))
	for i, att := range atts {
		name := cleanArchiveName(att.Filename, maxArchiveNameBytes)
		if name == "" {
			name = "attachment-" + strconv.Itoa(i+1)
		}
		ext := path.Ext(name)
		if ext == name {
			ext = ""
		}
		stem := strings.TrimSuffix(name, ext)
		for n := 2; taken[strings.ToLower(name)]; n++ {
			suffix := " (" + strconv.Itoa(n) + ")"
			name = truncateUTF8(stem, maxArchiveNameBytes-len(suffix)-len(ext)) + suffix + ext
		}
		taken[strings.ToLower(name)] = true
		names[i] = name
	}
	return names
}

// cleanArchiveName keeps the last path segment of name, replaces
// characters a file system could refuse or treat as a path, and fits it in
// max bytes, keeping its extension. It returns "" when nothing usable is
// left.
func cleanArchiveName(name string, max int) string {
	name = strings.ReplaceAll(name, `\`, "/")
	if i := strings.LastIndex(name, "/"); i >= 0 {
		name = name[i+1:]
	}
	name = strings.Map(func(r rune) rune {
		switch {
		case r < 0x20 || r == 0x7f || r == utf8.RuneError:
			return -1
		case strings.ContainsRune(`<>:"|?*`, r):
			return '_'
		}
		return r
	}, name)
	name = strings.TrimLeft(name, " ")
	name = strings.TrimRight(name, " .")
	if name == "" || strings.Trim(name, ".") == "" {
		return ""
	}
	if reservedDeviceName(name) {
		name = "_" + name
	}
	if len(name) > max {
		ext := path.Ext(name)
		if len(ext) > max/4 {
			ext = ""
		}
		name = strings.TrimRight(truncateUTF8(strings.TrimSuffix(name, ext), max-len(ext)), " .") + ext
	}
	return name
}

// reservedDeviceName reports whether Windows treats name as a device,
// whatever its extension.
func reservedDeviceName(name string) bool {
	base := strings.ToUpper(name)
	if i := strings.IndexByte(base, '.'); i >= 0 {
		base = base[:i]
	}
	base = strings.TrimRight(base, " ")
	switch base {
	case "CON", "PRN", "AUX", "NUL":
		return true
	}
	if len(base) == 4 && (strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) && base[3] >= '1' && base[3] <= '9' {
		return true
	}
	return false
}

// truncateUTF8 cuts s to at most n bytes without splitting a character.
func truncateUTF8(s string, n int) string {
	if n <= 0 {
		return ""
	}
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
