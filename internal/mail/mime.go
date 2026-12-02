package mail

import (
	"bytes"
	"errors"
	"fmt"
	"html"
	"io"
	"mime"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/emersion/go-message"
	_ "github.com/emersion/go-message/charset"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/id"
)

const (
	maxMIMEPartBytes    = 8 << 20 // 8 MiB read cap per extracted text part
	maxAttachmentBytes  = 32 << 20
	maxSnippetRunes     = 200
	maxSourceHeaderRows = 256
)

var (
	htmlBlockNoiseRe = regexp.MustCompile(`(?is)<(script|style|head)[^>]*>.*?</(script|style|head)>`)
	htmlTagRe        = regexp.MustCompile(`<[^>]+>`)
	whitespaceRunRe  = regexp.MustCompile(`\s+`)
)

// MailAddress represents a parsed email participant.
type MailAddress struct {
	Name    string `json:"name,omitempty"`
	Address string `json:"address"`
}

// MailAttachmentMeta summarizes a MIME attachment or inline cid: part.
type MailAttachmentMeta struct {
	ID          string `json:"id"`
	PartID      string `json:"part_id"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentID   string `json:"content_id,omitempty"`
	Inline      bool   `json:"inline"`
}

// MailHeader is one ordered RFC 5322 header field for the source/headers viewer.
type MailHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// ParsedMIME holds the structured metadata, threading headers, plain-text body,
// attachment inventory, and header list extracted from a raw RFC 5322 message.
type ParsedMIME struct {
	Subject     string
	From        []MailAddress
	To          []MailAddress
	Cc          []MailAddress
	Bcc         []MailAddress
	ReplyTo     []MailAddress
	Date        time.Time
	MessageID   string
	InReplyTo   string
	References  []string
	TextBody    string
	HasHTML     bool
	Snippet     string
	Attachments []MailAttachmentMeta
	Headers     []MailHeader
}

// ParseMIME parses an RFC 5322 / MIME message using emersion/go-message.
// Partial or slightly malformed MIME parts are tolerated so a single unusual
// message never breaks mailbox sync.
func ParseMIME(raw []byte) (ParsedMIME, error) {
	var out ParsedMIME
	if len(raw) == 0 {
		return out, nil
	}

	mr, err := gomail.CreateReader(bytes.NewReader(raw))
	if err != nil && !message.IsUnknownCharset(err) {
		// Fall back to reading top-level headers directly so malformed MIME still yields headers/snippet.
		ent, entErr := message.Read(bytes.NewReader(raw))
		if entErr != nil && !message.IsUnknownCharset(entErr) {
			return out, fmt.Errorf("mail: parse mime: %w", err)
		}
		mh := gomail.Header{Header: ent.Header}
		populateMIMEHeaders(&out, mh)
		bodyBytes, _ := io.ReadAll(io.LimitReader(ent.Body, maxMIMEPartBytes))
		out.TextBody = normalizeTextBody(string(bodyBytes))
		out.Snippet = makeSnippet(out.TextBody)
		return out, nil
	}
	defer func() { _ = mr.Close() }()

	populateMIMEHeaders(&out, mr.Header)

	var (
		htmlFallback string
		partIndex    int
	)
	for {
		part, nextErr := mr.NextPart()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			if message.IsUnknownCharset(nextErr) && part != nil {
				// Continue reading raw bytes even if charset is unknown.
			} else {
				break
			}
		}
		partIndex++
		partID := fmt.Sprintf("%d", partIndex)

		switch h := part.Header.(type) {
		case *gomail.InlineHeader:
			ct, params, _ := h.ContentType()
			ct = strings.ToLower(strings.TrimSpace(ct))
			if ct == "" {
				ct = "text/plain"
			}
			cid := trimAngleBrackets(h.Get("Content-ID"))
			disp, dispParams, _ := h.ContentDisposition()
			isInlineMedia := !strings.HasPrefix(ct, "text/") || strings.EqualFold(disp, "attachment")
			if isInlineMedia {
				n, _ := io.Copy(io.Discard, io.LimitReader(part.Body, maxAttachmentBytes))
				filename := dispParams["filename"]
				if filename == "" {
					filename = params["name"]
				}
				attID, _ := id.New(id.PrefixMailAttachment)
				out.Attachments = append(out.Attachments, MailAttachmentMeta{
					ID:          attID,
					PartID:      partID,
					Filename:    filename,
					ContentType: ct,
					SizeBytes:   n,
					ContentID:   cid,
					Inline:      !strings.EqualFold(disp, "attachment"),
				})
				continue
			}

			bodyBytes, _ := io.ReadAll(io.LimitReader(part.Body, maxMIMEPartBytes))
			text := string(bodyBytes)
			switch ct {
			case "text/plain":
				if out.TextBody == "" {
					out.TextBody = normalizeTextBody(text)
				}
			case "text/html":
				out.HasHTML = true
				if htmlFallback == "" {
					htmlFallback = text
				}
			default:
				if out.TextBody == "" {
					out.TextBody = normalizeTextBody(text)
				}
			}

		case *gomail.AttachmentHeader:
			filename, _ := h.Filename()
			ct, _, _ := h.ContentType()
			ct = strings.ToLower(strings.TrimSpace(ct))
			if ct == "" {
				ct = "application/octet-stream"
			}
			n, _ := io.Copy(io.Discard, io.LimitReader(part.Body, maxAttachmentBytes))
			attID, _ := id.New(id.PrefixMailAttachment)
			out.Attachments = append(out.Attachments, MailAttachmentMeta{
				ID:          attID,
				PartID:      partID,
				Filename:    filename,
				ContentType: ct,
				SizeBytes:   n,
				ContentID:   trimAngleBrackets(h.Get("Content-ID")),
				Inline:      false,
			})
		}
	}

	if out.TextBody != "" {
		out.Snippet = makeSnippet(out.TextBody)
	} else if htmlFallback != "" {
		out.Snippet = makeSnippet(stripHTMLToText(htmlFallback))
	}

	return out, nil
}

func populateMIMEHeaders(out *ParsedMIME, h gomail.Header) {
	if subj, err := h.Subject(); err == nil {
		out.Subject = strings.TrimSpace(subj)
	} else if rawSubj := strings.TrimSpace(h.Get("Subject")); rawSubj != "" {
		out.Subject = decodeRFC2047(rawSubj)
	}

	out.From = parseAddressHeader(h, "From")
	out.To = parseAddressHeader(h, "To")
	out.Cc = parseAddressHeader(h, "Cc")
	out.Bcc = parseAddressHeader(h, "Bcc")
	out.ReplyTo = parseAddressHeader(h, "Reply-To")

	if dt, err := h.Date(); err == nil && !dt.IsZero() {
		out.Date = dt.UTC()
	}

	if msgID, err := h.MessageID(); err == nil && msgID != "" {
		out.MessageID = trimAngleBrackets(msgID)
	} else if raw := strings.TrimSpace(h.Get("Message-ID")); raw != "" {
		out.MessageID = trimAngleBrackets(raw)
	}

	if irt, err := h.MsgIDList("In-Reply-To"); err == nil && len(irt) > 0 {
		out.InReplyTo = trimAngleBrackets(irt[0])
	} else if raw := strings.TrimSpace(h.Get("In-Reply-To")); raw != "" {
		out.InReplyTo = trimAngleBrackets(raw)
	}

	if refs, err := h.MsgIDList("References"); err == nil && len(refs) > 0 {
		out.References = make([]string, 0, len(refs))
		for _, r := range refs {
			if cleaned := trimAngleBrackets(r); cleaned != "" {
				out.References = append(out.References, cleaned)
			}
		}
	} else if raw := strings.TrimSpace(h.Get("References")); raw != "" {
		for _, tok := range strings.Fields(raw) {
			if cleaned := trimAngleBrackets(tok); cleaned != "" {
				out.References = append(out.References, cleaned)
			}
		}
	}

	fields := h.Fields()
	for fields.Next() && len(out.Headers) < maxSourceHeaderRows {
		val, err := fields.Text()
		if err != nil {
			val = fields.Value()
		}
		out.Headers = append(out.Headers, MailHeader{
			Name:  fields.Key(),
			Value: strings.TrimSpace(val),
		})
	}
}

func parseAddressHeader(h gomail.Header, key string) []MailAddress {
	addrs, err := h.AddressList(key)
	if err != nil || len(addrs) == 0 {
		return nil
	}
	out := make([]MailAddress, 0, len(addrs))
	for _, a := range addrs {
		if a == nil {
			continue
		}
		addr := strings.TrimSpace(a.Address)
		name := strings.TrimSpace(a.Name)
		if addr == "" && name == "" {
			continue
		}
		out = append(out, MailAddress{Name: name, Address: addr})
	}
	return out
}

func decodeRFC2047(raw string) string {
	dec := new(mime.WordDecoder)
	s, err := dec.DecodeHeader(raw)
	if err != nil {
		return raw
	}
	return s
}

func trimAngleBrackets(s string) string {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "<")
	s = strings.TrimSuffix(s, ">")
	return strings.TrimSpace(s)
}

func normalizeTextBody(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return strings.TrimRight(s, "\n")
}

func stripHTMLToText(rawHTML string) string {
	cleaned := htmlBlockNoiseRe.ReplaceAllString(rawHTML, " ")
	cleaned = htmlTagRe.ReplaceAllString(cleaned, " ")
	return html.UnescapeString(cleaned)
}

func makeSnippet(text string) string {
	collapsed := strings.TrimSpace(whitespaceRunRe.ReplaceAllString(text, " "))
	if collapsed == "" {
		return ""
	}
	if utf8.RuneCountInString(collapsed) <= maxSnippetRunes {
		return collapsed
	}
	runes := []rune(collapsed)
	return strings.TrimSpace(string(runes[:maxSnippetRunes])) + "…"
}
