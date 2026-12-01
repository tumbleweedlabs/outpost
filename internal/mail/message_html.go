package mail

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/emersion/go-message"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mail/imageproxy"
	"github.com/tumbleweedlabs/outpost/internal/mail/mailhtml"
)

// ErrNoHTMLBody is returned when a message has no HTML part to show.
var ErrNoHTMLBody = errors.New("This message has no HTML body.")

// ErrInlinePartNotFound is returned when a message has no inline image with
// the requested Content-ID.
var ErrInlinePartNotFound = errors.New("Inline image not found.")

// MailMessageHTMLResource is a message's HTML body, sanitized for display.
type MailMessageHTMLResource struct {
	ID string `json:"id" doc:"Message ID."`
	// HTML is a complete document for a sandboxed iframe's srcdoc.
	HTML string `json:"html" doc:"Sanitized HTML document, for a sandboxed iframe's srcdoc. Scripts, frames, forms, unsafe URLs and unsafe CSS are removed. Inline images point at inline_images URLs."`
	// ContentSecurityPolicy is the policy the document carries in its meta
	// tag, for the iframe's csp attribute as well.
	ContentSecurityPolicy string `json:"content_security_policy" doc:"Content-Security-Policy the document enforces. Apply it to the iframe as well."`
	// RemoteContentBlocked says whether remote images, stylesheets or media
	// were removed.
	RemoteContentBlocked bool `json:"remote_content_blocked" doc:"True when remote images, stylesheets or media were removed from the message."`
	// BlockedRemoteCount counts the removed remote references.
	BlockedRemoteCount int `json:"blocked_remote_count" doc:"Number of remote references removed."`
	// InlineImages lists the inline parts the document references.
	InlineImages []MailInlineImageRef `json:"inline_images" doc:"Inline images the document references, with the authenticated URL each reference points at."`
	// RemoteImagesLoaded says whether remote images were let through, by
	// request or because the sender is always allowed.
	RemoteImagesLoaded bool `json:"remote_images_loaded" doc:"True when the document loads the message's remote images, through the Instance's image proxy or, when the Admin has switched the proxy off, straight from the sender with no referrer."`
	// RemoteImageCount counts the remote images loading would show.
	RemoteImageCount int `json:"remote_image_count" doc:"Number of remote images the message references that can be loaded. Remote stylesheets, media and blocked addresses are never loaded and are not counted."`
	// SenderAddress is the From address, lowercased, for the "always load
	// images from this sender" choice.
	SenderAddress string `json:"sender_address" doc:"The message's From address, lowercased. Empty when the message has none."`
	// SenderAlwaysLoads says whether the sender is on the allowed senders.
	SenderAlwaysLoads bool `json:"sender_always_loads" doc:"True when the sender is on the Workspace's allowed senders, so remote images load without asking."`
}

// MailInlineImageRef maps a cid: reference to the URL that serves it.
type MailInlineImageRef struct {
	ContentID string `json:"content_id" doc:"Content-ID of the inline part, without angle brackets."`
	URL       string `json:"url" doc:"Authenticated Outpost URL of the image. The HTML document uses this exact string in place of the cid: reference."`
}

// MailInlinePart is an inline image ready to serve.
type MailInlinePart struct {
	ContentType string
	Data        []byte
}

// inlineImageURL is the authenticated URL an inline part is served from.
func inlineImageURL(messageID, contentID string) string {
	return mailMessagesPath + "/" + url.PathEscape(messageID) + "/inline?cid=" + url.QueryEscape(contentID)
}

// GetMessageHTML sanitizes a message's HTML body. Remote images stay blocked
// unless loadRemote is true or the sender is on the Workspace's allowed
// senders; remote stylesheets and media are always blocked.
func (s *Service) GetMessageHTML(ctx context.Context, workspaceID, messageID string, loadRemote bool) (MailMessageHTMLResource, error) {
	row, raw, err := s.messageRow(ctx, workspaceID, messageID)
	if err != nil {
		return MailMessageHTMLResource{}, err
	}
	sender := normalizeSenderAddress(row.FromAddress)
	always, err := s.senderAlwaysLoads(ctx, workspaceID, sender)
	if err != nil {
		return MailMessageHTMLResource{}, err
	}
	var remote remoteImages
	if loadRemote || always {
		rewrite, csp, err := s.remoteImageRewrite()
		if err != nil {
			return MailMessageHTMLResource{}, err
		}
		remote = remoteImages{rewrite: rewrite, csp: csp}
	}
	res, err := sanitizeMessageHTML(raw, messageID, remote)
	if err != nil {
		return MailMessageHTMLResource{}, err
	}
	res.SenderAddress = sender
	res.SenderAlwaysLoads = always
	return res, nil
}

// remoteImages says how sanitizing treats remote images. The zero value
// blocks them.
type remoteImages struct {
	// rewrite maps a remote image address to the URL the document uses, or
	// false to block it.
	rewrite func(string) (string, bool)
	// csp is the document policy that lets the rewritten URLs load.
	csp string
}

// sanitizeMessageHTML sanitizes the HTML body of the raw message.
func sanitizeMessageHTML(raw []byte, messageID string, remote remoteImages) (MailMessageHTMLResource, error) {
	body, ok := findHTMLBody(raw)
	if !ok {
		return MailMessageHTMLResource{}, ErrNoHTMLBody
	}
	// Only cid: references to raster parts the message really has survive,
	// each spelled as the part's own Content-ID, so case variants of one
	// reference share a URL and the reader fetches each image once.
	known := inlineImageCIDs(raw)
	canonical := func(cid string) string { return known[strings.ToLower(trimAngleBrackets(cid))] }
	loadable, loaded := 0, 0
	res := mailhtml.Sanitize(body, mailhtml.Options{
		InlineURL: func(cid string) string {
			if c := canonical(cid); c != "" {
				return inlineImageURL(messageID, c)
			}
			return ""
		},
		RemoteURL: func(abs string) (string, bool) {
			if _, ok := imageproxy.CleanURL(abs); !ok {
				return "", false
			}
			loadable++
			if remote.rewrite == nil {
				return "", false
			}
			u, ok := remote.rewrite(abs)
			if ok {
				loaded++
			}
			return u, ok
		},
		CSP: remote.csp,
	})
	images := make([]MailInlineImageRef, 0, len(res.InlineContentIDs))
	listed := map[string]bool{}
	for _, cid := range res.InlineContentIDs {
		c := canonical(cid)
		if c == "" || listed[c] {
			continue
		}
		listed[c] = true
		images = append(images, MailInlineImageRef{ContentID: c, URL: inlineImageURL(messageID, c)})
	}
	return MailMessageHTMLResource{
		ID:                    messageID,
		HTML:                  res.HTML,
		ContentSecurityPolicy: res.CSP,
		RemoteContentBlocked:  res.RemoteBlocked > 0,
		BlockedRemoteCount:    res.RemoteBlocked,
		InlineImages:          images,
		RemoteImagesLoaded:    loaded > 0,
		RemoteImageCount:      loadable,
	}, nil
}

// GetMessageInlinePart returns the raster image part of a message whose
// Content-ID matches contentID.
func (s *Service) GetMessageInlinePart(ctx context.Context, workspaceID, messageID, contentID string) (MailInlinePart, error) {
	contentID = trimAngleBrackets(contentID)
	if contentID == "" {
		return MailInlinePart{}, ErrInlinePartNotFound
	}
	raw, err := s.messageRaw(ctx, workspaceID, messageID)
	if err != nil {
		return MailInlinePart{}, err
	}
	part, ok := findInlinePart(raw, contentID)
	if !ok {
		return MailInlinePart{}, ErrInlinePartNotFound
	}
	return part, nil
}

// messageRaw loads a message's stored raw source, scoped to the Workspace.
func (s *Service) messageRaw(ctx context.Context, workspaceID, messageID string) ([]byte, error) {
	_, raw, err := s.messageRow(ctx, workspaceID, messageID)
	return raw, err
}

// messageRow loads a message and its stored raw source, scoped to the
// Workspace.
func (s *Service) messageRow(ctx context.Context, workspaceID, messageID string) (sqlcgen.MailMessage, []byte, error) {
	// EnsureMessageBody downloads the body when it is older than the
	// local-copy window or was evicted from the cache.
	row, err := s.EnsureMessageBody(ctx, workspaceID, messageID)
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	bs, err := s.BlobStore()
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	release := s.holdBlob(workspaceID, row.RawBlobSha256)
	defer release()
	raw, err := bs.Get(workspaceID, row.RawBlobSha256)
	if errors.Is(err, ErrBlobNotFound) {
		// Evicted between the check and the hold; download it again.
		if row, err = s.EnsureMessageBody(ctx, workspaceID, messageID); err != nil {
			return sqlcgen.MailMessage{}, nil, err
		}
		raw, err = bs.Get(workspaceID, row.RawBlobSha256)
	}
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	// Best-effort LRU touch, so eviction keeps recently read messages.
	_ = s.store.WriteQueries().TouchMailBlob(ctx, sqlcgen.TouchMailBlobParams{
		LastAccessedAt: db.FormatTime(s.clock.Now().UTC()),
		WorkspaceID:    workspaceID,
		Sha256:         row.RawBlobSha256,
	})
	return row, raw, nil
}

// walkMIMEParts calls fn for each leaf part of raw, in the order ParseMIME
// reads them, until fn returns false.
func walkMIMEParts(raw []byte, fn func(h gomail.PartHeader, body io.Reader) bool) {
	mr, err := gomail.CreateReader(bytes.NewReader(raw))
	if err != nil && !message.IsUnknownCharset(err) {
		return
	}
	defer func() { _ = mr.Close() }()
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			return
		}
		if err != nil && !(message.IsUnknownCharset(err) && part != nil) {
			return
		}
		if !fn(part.Header, part.Body) {
			return
		}
	}
}

// findHTMLBody returns the first text/html body part, decoded to UTF-8, as
// ParseMIME picks it.
func findHTMLBody(raw []byte) (string, bool) {
	var body string
	found := false
	walkMIMEParts(raw, func(ph gomail.PartHeader, r io.Reader) bool {
		h, ok := ph.(*gomail.InlineHeader)
		if !ok {
			return true
		}
		ct, _, _ := h.ContentType()
		disp, _, _ := h.ContentDisposition()
		if !strings.EqualFold(strings.TrimSpace(ct), "text/html") || strings.EqualFold(disp, "attachment") {
			return true
		}
		b, _ := io.ReadAll(io.LimitReader(r, maxMIMEPartBytes))
		body, found = string(b), true
		return false
	})
	return body, found
}

// inlineImageTypes are the image types an inline part may be served as.
// Anything else (SVG above all, which can carry script) is refused.
var inlineImageTypes = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/gif":  true,
	"image/webp": true,
	"image/avif": true,
	"image/bmp":  true,
}

// Limits on the inline images one message's HTML may show. References past
// them are dropped, so a message can't make the reader fetch and embed an
// unbounded amount of image data.
const (
	maxInlineImages     = 32
	maxInlineImageBytes = 25 << 20
)

// inlineImageCIDs returns the raster inline parts of raw that the HTML body
// may reference, keyed by lowercased Content-ID, valued by the Content-ID as
// the part spells it. It stops at maxInlineImages parts or
// maxInlineImageBytes of image data, whichever comes first.
func inlineImageCIDs(raw []byte) map[string]string {
	out := map[string]string{}
	total := 0
	walkMIMEParts(raw, func(ph gomail.PartHeader, r io.Reader) bool {
		var h message.Header
		switch t := ph.(type) {
		case *gomail.InlineHeader:
			h = t.Header
		case *gomail.AttachmentHeader:
			h = t.Header
		default:
			return true
		}
		cid := trimAngleBrackets(h.Get("Content-ID"))
		key := strings.ToLower(cid)
		if cid == "" || out[key] != "" {
			return true
		}
		data, err := io.ReadAll(io.LimitReader(r, maxAttachmentBytes+1))
		if err != nil || len(data) == 0 || len(data) > maxAttachmentBytes || sniffImageType(data) == "" {
			return true
		}
		if total+len(data) > maxInlineImageBytes {
			return false
		}
		total += len(data)
		out[key] = cid
		return len(out) < maxInlineImages
	})
	return out
}

// findInlinePart returns the raster image part whose Content-ID matches.
func findInlinePart(raw []byte, contentID string) (MailInlinePart, bool) {
	var out MailInlinePart
	found := false
	walkMIMEParts(raw, func(ph gomail.PartHeader, r io.Reader) bool {
		var h message.Header
		switch t := ph.(type) {
		case *gomail.InlineHeader:
			h = t.Header
		case *gomail.AttachmentHeader:
			h = t.Header
		default:
			return true
		}
		cid := trimAngleBrackets(h.Get("Content-ID"))
		if cid == "" || (cid != contentID && !strings.EqualFold(cid, contentID)) {
			return true
		}
		data, err := io.ReadAll(io.LimitReader(r, maxAttachmentBytes+1))
		if err != nil || len(data) == 0 || len(data) > maxAttachmentBytes {
			return false
		}
		ct := sniffImageType(data)
		if ct == "" {
			return false
		}
		out, found = MailInlinePart{ContentType: ct, Data: data}, true
		return false
	})
	return out, found
}

// sniffImageType returns the raster type the bytes actually are, whatever
// the part claims, or "" when they are not an allowed image.
func sniffImageType(data []byte) string {
	if len(data) >= 12 && string(data[4:8]) == "ftyp" && (string(data[8:12]) == "avif" || string(data[8:12]) == "avis") {
		return "image/avif"
	}
	ct := http.DetectContentType(data)
	if i := strings.IndexByte(ct, ';'); i >= 0 {
		ct = ct[:i]
	}
	if inlineImageTypes[ct] {
		return ct
	}
	return ""
}
