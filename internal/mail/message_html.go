package mail

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/emersion/go-message"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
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
	HTML string `json:"html" doc:"Sanitized HTML document, for a sandboxed iframe's srcdoc. Scripts, frames, forms, unsafe URLs and unsafe CSS are removed. Inline images point at inline_images URLs, or are embedded as base64 data: URLs when inline_cid=true and within size caps."`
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
// senders; remote stylesheets and media are always blocked. When inlineCID is
// true, small raster cid: images (<= 128 KiB each, <= 512 KiB total per
// message, MIME and magic-byte validated) are embedded directly as base64 data:
// URLs while larger images stay on authenticated /inline URLs.
func (s *Service) GetMessageHTML(ctx context.Context, workspaceID, messageID string, loadRemote, inlineCID bool) (MailMessageHTMLResource, error) {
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
	res, err := sanitizeMessageHTML(raw, messageID, remote, inlineCID)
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
func sanitizeMessageHTML(raw []byte, messageID string, remote remoteImages, inlineCID bool) (MailMessageHTMLResource, error) {
	body, ok := findHTMLBody(raw)
	if !ok {
		return MailMessageHTMLResource{}, ErrNoHTMLBody
	}
	// Only cid: references to raster parts the message really has survive,
	// each spelled as the part's own Content-ID, so case variants of one
	// reference share a URL and the reader fetches each image once.
	parts := inlineImageParts(raw, inlineCID)
	inlinedRawBytes := 0
	dataURLCache := map[string]string{}
	urlReferenced := map[string]bool{}
	loadable, loaded := 0, 0
	res := mailhtml.Sanitize(body, mailhtml.Options{
		InlineURL: func(cid string) string {
			p, ok := parts[strings.ToLower(trimAngleBrackets(cid))]
			if !ok {
				return ""
			}
			if inlineCID && len(p.Data) > 0 && len(p.Data) <= maxInlineCIDBytes && inlinedRawBytes+len(p.Data) <= maxInlineCIDTotalBytes {
				inlinedRawBytes += len(p.Data)
				if dataURL, cached := dataURLCache[p.ContentID]; cached {
					return dataURL
				}
				dataURL := "data:" + p.ContentType + ";base64," + base64.StdEncoding.EncodeToString(p.Data)
				dataURLCache[p.ContentID] = dataURL
				return dataURL
			}
			urlReferenced[p.ContentID] = true
			return inlineImageURL(messageID, p.ContentID)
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
	images := make([]MailInlineImageRef, 0, len(urlReferenced))
	listed := map[string]bool{}
	for _, cid := range res.InlineContentIDs {
		p, ok := parts[strings.ToLower(trimAngleBrackets(cid))]
		if !ok || !urlReferenced[p.ContentID] || listed[p.ContentID] {
			continue
		}
		listed[p.ContentID] = true
		images = append(images, MailInlineImageRef{ContentID: p.ContentID, URL: inlineImageURL(messageID, p.ContentID)})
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
	if authctx.IsBackgroundActivity(ctx) {
		existing, err := s.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: workspaceID,
			ID:          messageID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.MailMessage{}, nil, ErrMessageNotFound
		}
		if err != nil {
			return sqlcgen.MailMessage{}, nil, err
		}
		if existing.BodyFetched == 0 || existing.RawBlobSha256 == "" {
			return sqlcgen.MailMessage{}, nil, ErrMessageNotFound
		}
	}
	// The body downloads when it is older than the local-copy window or
	// was evicted from the cache, and stays held while it is read.
	row, release, err := s.ensureMessageBodyHeld(ctx, workspaceID, messageID)
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	defer release()
	bs, err := s.BlobStore()
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	raw, err := bs.Get(workspaceID, row.RawBlobSha256)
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
	maxInlineImages        = 32
	maxInlineImageBytes    = 25 << 20
	maxInlineCIDBytes      = 128 << 10 // 128 KiB per inlined cid: raster image
	maxInlineCIDTotalBytes = 512 << 10 // 512 KiB cumulative raw bytes inlined per message
)

type inlineCIDPart struct {
	ContentID   string
	ContentType string
	Data        []byte
}

func inlinePartHeaderAndDeclaredCT(ph gomail.PartHeader) (message.Header, string, bool) {
	switch t := ph.(type) {
	case *gomail.InlineHeader:
		return t.Header, rawPartMediaType(t.Header), true
	case *gomail.AttachmentHeader:
		return t.Header, rawPartMediaType(t.Header), true
	default:
		return message.Header{}, "", false
	}
}

// rawPartMediaType returns the lowercased media type from a part's raw
// Content-Type header (before any ';' parameter separator), or "" when the
// header is absent. Reading the raw header avoids go-message's text/plain
// default on missing headers and tolerates unquoted parameter values from
// older or non-compliant mailers.
func rawPartMediaType(h message.Header) string {
	raw := strings.TrimSpace(h.Get("Content-Type"))
	if raw == "" {
		return ""
	}
	if semi := strings.IndexByte(raw, ';'); semi >= 0 {
		raw = raw[:semi]
	}
	return strings.ToLower(strings.TrimSpace(raw))
}

// declaredInlineMIMEAllowed ensures a MIME part's declared Content-Type is not
// an active or non-raster media type (such as image/svg+xml or text/html)
// before trusting magic-byte sniffing. Missing headers, application/octet-stream,
// and legacy raster aliases (image/jpg, image/x-png, image/pjpeg) are allowed
// while sniffImageType still requires valid raster magic bytes.
func declaredInlineMIMEAllowed(ct string) bool {
	switch ct {
	case "", "application/octet-stream", "image/jpg", "image/x-png", "image/pjpeg":
		return true
	default:
		return inlineImageTypes[ct]
	}
}

// inlineImageParts returns the raster inline parts of raw that the HTML body
// may reference, keyed by lowercased Content-ID. When retainSmallBytes is true,
// parts <= maxInlineCIDBytes retain their decoded bytes for direct data: URL
// embedding; larger parts keep only metadata so memory stays bounded.
func inlineImageParts(raw []byte, retainSmallBytes bool) map[string]inlineCIDPart {
	out := map[string]inlineCIDPart{}
	total := 0
	walkMIMEParts(raw, func(ph gomail.PartHeader, r io.Reader) bool {
		h, declaredCT, ok := inlinePartHeaderAndDeclaredCT(ph)
		if !ok {
			return true
		}
		cid := trimAngleBrackets(h.Get("Content-ID"))
		key := strings.ToLower(cid)
		if cid == "" || out[key].ContentID != "" || !declaredInlineMIMEAllowed(declaredCT) {
			return true
		}
		data, err := io.ReadAll(io.LimitReader(r, maxAttachmentBytes+1))
		if err != nil || len(data) == 0 || len(data) > maxAttachmentBytes {
			return true
		}
		ct := sniffImageType(data)
		if ct == "" {
			return true
		}
		if total+len(data) > maxInlineImageBytes {
			return false
		}
		total += len(data)
		part := inlineCIDPart{
			ContentID:   cid,
			ContentType: ct,
		}
		if retainSmallBytes && len(data) <= maxInlineCIDBytes {
			part.Data = data
		}
		out[key] = part
		return len(out) < maxInlineImages
	})
	return out
}

// inlineImageCIDs returns the raster inline parts of raw that the HTML body
// may reference, keyed by lowercased Content-ID, valued by the Content-ID as
// the part spells it.
func inlineImageCIDs(raw []byte) map[string]string {
	parts := inlineImageParts(raw, false)
	out := make(map[string]string, len(parts))
	for k, p := range parts {
		out[k] = p.ContentID
	}
	return out
}

// findInlinePart returns the raster image part whose Content-ID matches.
func findInlinePart(raw []byte, contentID string) (MailInlinePart, bool) {
	var out MailInlinePart
	found := false
	walkMIMEParts(raw, func(ph gomail.PartHeader, r io.Reader) bool {
		h, declaredCT, ok := inlinePartHeaderAndDeclaredCT(ph)
		if !ok {
			return true
		}
		cid := trimAngleBrackets(h.Get("Content-ID"))
		if cid == "" || (cid != contentID && !strings.EqualFold(cid, contentID)) {
			return true
		}
		if !declaredInlineMIMEAllowed(declaredCT) {
			return true
		}
		data, err := io.ReadAll(io.LimitReader(r, maxAttachmentBytes+1))
		if err != nil || len(data) == 0 || len(data) > maxAttachmentBytes {
			return true
		}
		ct := sniffImageType(data)
		if ct == "" {
			return true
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
