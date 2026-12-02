package mail

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-message"
	gomail "github.com/emersion/go-message/mail"
)

type composeCorpusCase struct {
	Input struct {
		From    MailAddress   `json:"from"`
		To      []MailAddress `json:"to"`
		Cc      []MailAddress `json:"cc"`
		Bcc     []MailAddress `json:"bcc"`
		Subject string        `json:"subject"`
		HTML    string        `json:"html"`
		// PlainText sends Text as the only body, with no HTML part.
		PlainText   bool                `json:"plain_text"`
		Text        string              `json:"text"`
		Attachments []composeCorpusPart `json:"attachments"`
		Inline      []composeCorpusPart `json:"inline"`
	} `json:"input"`
	Want struct {
		Subject      string   `json:"subject"`
		From         []string `json:"from"`
		To           []string `json:"to"`
		Cc           []string `json:"cc"`
		Recipients   []string `json:"recipients"`
		Text         string   `json:"text"`
		HTMLContains []string `json:"html_contains"`
		HTMLExcludes []string `json:"html_excludes"`
		RawExcludes  []string `json:"raw_excludes"`
		// Structure is the MIME tree, such as
		// multipart/mixed(multipart/alternative(text/plain,text/html),application/pdf).
		Structure   string                  `json:"structure"`
		NoHTML      bool                    `json:"no_html"`
		Attachments []composeCorpusWantPart `json:"attachments"`
	} `json:"want"`
}

type composeCorpusPart struct {
	Source      string `json:"source"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	Data        string `json:"data"`
}

type composeCorpusWantPart struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	Data        string `json:"data"`
	Inline      bool   `json:"inline"`
}

func corpusParts(in []composeCorpusPart) []OutgoingPart {
	out := make([]OutgoingPart, len(in))
	for i, p := range in {
		out[i] = OutgoingPart{Source: p.Source, Filename: p.Filename, ContentType: p.ContentType, Data: []byte(p.Data)}
	}
	return out
}

// mimeTree describes a message's MIME structure as nested content types and
// collects every leaf that is not a text body, with its decoded bytes and
// the Content-ID each one carries.
func mimeTree(t *testing.T, e *message.Entity, leaves *[]mimeLeaf) string {
	t.Helper()
	ct, _, err := e.Header.ContentType()
	if err != nil {
		t.Fatalf("Content-Type: %v", err)
	}
	mr := e.MultipartReader()
	if mr == nil {
		body, err := io.ReadAll(e.Body)
		if err != nil {
			t.Fatal(err)
		}
		disp, params, _ := e.Header.ContentDisposition()
		*leaves = append(*leaves, mimeLeaf{
			contentType: ct, disposition: disp, filename: params["filename"],
			contentID: strings.Trim(e.Header.Get("Content-Id"), "<>"), data: string(body),
		})
		return ct
	}
	var children []string
	for {
		p, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("NextPart: %v", err)
		}
		children = append(children, mimeTree(t, p, leaves))
	}
	return ct + "(" + strings.Join(children, ",") + ")"
}

type mimeLeaf struct {
	contentType, disposition, filename, contentID, data string
}

func formatAddresses(in []MailAddress) []string {
	out := make([]string, len(in))
	for i, a := range in {
		if a.Name == "" {
			out[i] = a.Address
		} else {
			out[i] = a.Name + " <" + a.Address + ">"
		}
	}
	return out
}

func sameStrings(got, want []string) bool {
	if len(got) == 0 && len(want) == 0 {
		return true
	}
	return slices.Equal(got, want)
}

// htmlPart returns the decoded text/html part of a built message.
func htmlPart(t *testing.T, raw []byte) string {
	t.Helper()
	mr, err := gomail.CreateReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("CreateReader: %v", err)
	}
	for {
		p, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			t.Fatal("no text/html part")
		}
		if err != nil {
			t.Fatalf("NextPart: %v", err)
		}
		if h, ok := p.Header.(*gomail.InlineHeader); ok {
			if ct, _, _ := h.ContentType(); ct == "text/html" {
				b, err := io.ReadAll(p.Body)
				if err != nil {
					t.Fatal(err)
				}
				return string(b)
			}
		}
	}
}

// TestComposeMIMERoundTripCorpus builds each message in testdata/compose,
// parses it back, and checks the headers, both bodies and the raw bytes.
func TestComposeMIMERoundTripCorpus(t *testing.T) {
	t.Parallel()
	files, err := filepath.Glob("testdata/compose/*.json")
	if err != nil || len(files) == 0 {
		t.Fatalf("corpus: %v, %d files", err, len(files))
	}
	date := time.Date(2026, 11, 30, 9, 15, 0, 0, time.FixedZone("", 3600))
	for _, file := range files {
		t.Run(strings.TrimSuffix(filepath.Base(file), ".json"), func(t *testing.T) {
			t.Parallel()
			data, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var tc composeCorpusCase
			dec := json.NewDecoder(bytes.NewReader(data))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&tc); err != nil {
				t.Fatalf("decode %s: %v", file, err)
			}
			built, err := BuildMessage(OutgoingMessage{
				From: tc.Input.From, To: tc.Input.To, Cc: tc.Input.Cc, Bcc: tc.Input.Bcc,
				Subject: tc.Input.Subject, HTML: tc.Input.HTML, Date: date,
				PlainText: tc.Input.PlainText, Text: tc.Input.Text,
				Attachments: corpusParts(tc.Input.Attachments), Inline: corpusParts(tc.Input.Inline),
			})
			if err != nil {
				t.Fatalf("BuildMessage: %v", err)
			}

			for i, line := range bytes.Split(built.Raw, []byte("\r\n")) {
				if len(line) > 998 {
					t.Errorf("line %d is %d bytes long", i, len(line))
				}
				if bytes.ContainsAny(line, "\r\n") {
					t.Errorf("line %d has a bare CR or LF", i)
				}
			}
			for i, b := range built.Raw {
				if b >= 0x80 || (b < 0x20 && b != '\r' && b != '\n' && b != '\t') {
					t.Fatalf("byte %d is %#x, want 7-bit text", i, b)
				}
			}
			for _, s := range tc.Want.RawExcludes {
				if bytes.Contains(built.Raw, []byte(s)) {
					t.Errorf("raw message contains %q", s)
				}
			}

			parsed, err := ParseMIME(built.Raw)
			if err != nil {
				t.Fatalf("ParseMIME: %v", err)
			}
			if parsed.Subject != tc.Want.Subject {
				t.Errorf("Subject = %q, want %q", parsed.Subject, tc.Want.Subject)
			}
			if got := formatAddresses(parsed.From); !sameStrings(got, tc.Want.From) {
				t.Errorf("From = %q, want %q", got, tc.Want.From)
			}
			if got := formatAddresses(parsed.To); !sameStrings(got, tc.Want.To) {
				t.Errorf("To = %q, want %q", got, tc.Want.To)
			}
			if got := formatAddresses(parsed.Cc); !sameStrings(got, tc.Want.Cc) {
				t.Errorf("Cc = %q, want %q", got, tc.Want.Cc)
			}
			if len(parsed.Bcc) != 0 {
				t.Errorf("Bcc header written: %v", parsed.Bcc)
			}
			if tc.Want.Recipients != nil && !slices.Equal(built.Recipients, tc.Want.Recipients) {
				t.Errorf("Recipients = %q, want %q", built.Recipients, tc.Want.Recipients)
			}
			if parsed.MessageID != built.MessageID || !strings.HasSuffix(built.MessageID, "@"+strings.SplitN(tc.Input.From.Address, "@", 2)[1]) {
				t.Errorf("Message-ID = %q (built %q)", parsed.MessageID, built.MessageID)
			}
			if !parsed.Date.Equal(date) {
				t.Errorf("Date = %v, want %v", parsed.Date, date)
			}
			if parsed.TextBody != tc.Want.Text {
				t.Errorf("text body\n got: %q\nwant: %q", parsed.TextBody, tc.Want.Text)
			}
			if built.Text != tc.Want.Text {
				t.Errorf("built.Text = %q", built.Text)
			}
			entity, err := message.Read(bytes.NewReader(built.Raw))
			if err != nil {
				t.Fatalf("message.Read: %v", err)
			}
			var leaves []mimeLeaf
			structure := mimeTree(t, entity, &leaves)
			if tc.Want.Structure != "" && structure != tc.Want.Structure {
				t.Errorf("structure\n got: %s\nwant: %s", structure, tc.Want.Structure)
			}
			if tc.Want.Attachments != nil {
				var got []composeCorpusWantPart
				for _, l := range leaves {
					if l.disposition == "" {
						continue // a text body
					}
					got = append(got, composeCorpusWantPart{Filename: l.filename, ContentType: l.contentType, Data: l.data, Inline: l.disposition == "inline"})
				}
				if !slices.Equal(got, tc.Want.Attachments) {
					t.Errorf("attachments\n got: %+v\nwant: %+v", got, tc.Want.Attachments)
				}
			}
			if tc.Want.NoHTML {
				if parsed.HasHTML {
					t.Error("plain-text message has an HTML part")
				}
				return
			}
			if !parsed.HasHTML {
				t.Error("no HTML part")
			}
			html := htmlPart(t, built.Raw)
			// Every cid: the HTML uses names an inline part of the message.
			for _, m := range regexp.MustCompile(`cid:([^"]+)`).FindAllStringSubmatch(html, -1) {
				if !slices.ContainsFunc(leaves, func(l mimeLeaf) bool { return l.contentID == m[1] && l.disposition == "inline" }) {
					t.Errorf("HTML refers to cid:%s, which no inline part carries", m[1])
				}
			}
			for _, s := range tc.Want.HTMLContains {
				if !strings.Contains(html, s) {
					t.Errorf("HTML lacks %q:\n%s", s, html)
				}
			}
			for _, s := range tc.Want.HTMLExcludes {
				if strings.Contains(html, s) {
					t.Errorf("HTML still has %q:\n%s", s, html)
				}
			}
		})
	}
}

func TestComposeBuildMessageRefusesBadInput(t *testing.T) {
	t.Parallel()
	ok := OutgoingMessage{From: MailAddress{Address: "alice@example.test"}, To: []MailAddress{{Address: "bob@example.test"}}}
	for name, mutate := range map[string]func(*OutgoingMessage){
		"no recipients":          func(m *OutgoingMessage) { m.To = nil },
		"bad from":               func(m *OutgoingMessage) { m.From.Address = "alice" },
		"address with CRLF":      func(m *OutgoingMessage) { m.To = []MailAddress{{Address: "bob@example.test\r\nBcc: x@y.test"}} },
		"address with brackets":  func(m *OutgoingMessage) { m.Cc = []MailAddress{{Address: "<bob@example.test>"}} },
		"message ID with spaces": func(m *OutgoingMessage) { m.MessageID = "a b@example.test" },
		"reference with CRLF":    func(m *OutgoingMessage) { m.References = []string{"a@b\r\nX: y"} },
	} {
		t.Run(name, func(t *testing.T) {
			m := ok
			mutate(&m)
			if _, err := BuildMessage(m); !errors.Is(err, ErrInvalidCompose) {
				t.Fatalf("err = %v, want ErrInvalidCompose", err)
			}
		})
	}

	t.Run("recipients are deduplicated without regard to case", func(t *testing.T) {
		m := ok
		m.Cc = []MailAddress{{Address: "BOB@example.test"}}
		m.Bcc = []MailAddress{{Address: "carol@example.test"}}
		built, err := BuildMessage(m)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(built.Recipients, []string{"bob@example.test", "carol@example.test"}) {
			t.Fatalf("Recipients = %q", built.Recipients)
		}
	})

	t.Run("reply headers are written", func(t *testing.T) {
		m := ok
		m.InReplyTo = "<parent@example.test>"
		m.References = []string{"root@example.test", "<parent@example.test>"}
		built, err := BuildMessage(m)
		if err != nil {
			t.Fatal(err)
		}
		parsed, err := ParseMIME(built.Raw)
		if err != nil {
			t.Fatal(err)
		}
		if parsed.InReplyTo != "parent@example.test" || !slices.Equal(parsed.References, []string{"root@example.test", "parent@example.test"}) {
			t.Fatalf("In-Reply-To %q, References %q", parsed.InReplyTo, parsed.References)
		}
	})
}

func TestComposeParseRecipient(t *testing.T) {
	t.Parallel()
	for in, want := range map[string]MailAddress{
		"bob@example.test":                    {Address: "bob@example.test"},
		"Bob Example <bob@example.test>":      {Name: "Bob Example", Address: "bob@example.test"},
		`"Example, Bob" <bob@example.test>`:   {Name: "Example, Bob", Address: "bob@example.test"},
		"  José Müller <jose@example.test>  ": {Name: "José Müller", Address: "jose@example.test"},
	} {
		got, err := ParseRecipient(in)
		if err != nil || got != want {
			t.Errorf("ParseRecipient(%q) = %+v, %v; want %+v", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "bob", "bob@", "@example.test", "a@b.test, c@d.test", "bob@example.test\r\nBcc: x@y.test", "a..b@example.test", ".bob@example.test", strings.Repeat("a", 700) + "@b.test"} {
		if _, err := ParseRecipient(bad); !errors.Is(err, ErrInvalidCompose) {
			t.Errorf("ParseRecipient(%q) err = %v, want ErrInvalidCompose", bad, err)
		}
	}
}
