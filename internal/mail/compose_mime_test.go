package mail

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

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
	} `json:"want"`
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
			if !parsed.HasHTML {
				t.Error("no HTML part")
			}
			html := htmlPart(t, built.Raw)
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
