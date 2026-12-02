package mail

import (
	"strings"
	"testing"
	"time"
)

func TestParseMIMEPlainAndThreadingHeaders(t *testing.T) {
	t.Parallel()
	raw := strings.Join([]string{
		"From: Samira Chen <samira@studio.example>",
		"To: Alex <alex@example.test>, team@example.test",
		"Cc: Devon Ortiz <devon@workshop.example>",
		"Reply-To: replies@studio.example",
		"Subject: =?UTF-8?Q?Re:_Caf=C3=A9_plans_for_Friday?=",
		"Date: Mon, 30 Nov 2026 18:15:00 +0000",
		"Message-ID: <msg-2@studio.example>",
		"In-Reply-To: <msg-1@studio.example>",
		"References: <msg-0@studio.example> <msg-1@studio.example>",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: quoted-printable",
		"",
		"Hi Alex,=0D=0A",
		"Meet at the caf=C3=A9 at 5pm.",
		"",
	}, "\r\n")

	parsed, err := ParseMIME([]byte(raw))
	if err != nil {
		t.Fatalf("ParseMIME: %v", err)
	}
	if parsed.Subject != "Re: Café plans for Friday" {
		t.Fatalf("Subject = %q, want decoded UTF-8", parsed.Subject)
	}
	if len(parsed.From) != 1 || parsed.From[0].Name != "Samira Chen" || parsed.From[0].Address != "samira@studio.example" {
		t.Fatalf("From = %+v", parsed.From)
	}
	if len(parsed.To) != 2 || parsed.To[0].Address != "alex@example.test" || parsed.To[1].Address != "team@example.test" {
		t.Fatalf("To = %+v", parsed.To)
	}
	if len(parsed.Cc) != 1 || parsed.Cc[0].Address != "devon@workshop.example" {
		t.Fatalf("Cc = %+v", parsed.Cc)
	}
	if len(parsed.ReplyTo) != 1 || parsed.ReplyTo[0].Address != "replies@studio.example" {
		t.Fatalf("ReplyTo = %+v", parsed.ReplyTo)
	}
	wantDate := time.Date(2026, 11, 30, 18, 15, 0, 0, time.UTC)
	if !parsed.Date.Equal(wantDate) {
		t.Fatalf("Date = %v, want %v", parsed.Date, wantDate)
	}
	if parsed.MessageID != "msg-2@studio.example" {
		t.Fatalf("MessageID = %q", parsed.MessageID)
	}
	if parsed.InReplyTo != "msg-1@studio.example" {
		t.Fatalf("InReplyTo = %q", parsed.InReplyTo)
	}
	if len(parsed.References) != 2 || parsed.References[0] != "msg-0@studio.example" || parsed.References[1] != "msg-1@studio.example" {
		t.Fatalf("References = %+v", parsed.References)
	}
	if !strings.Contains(parsed.TextBody, "Meet at the café at 5pm.") {
		t.Fatalf("TextBody = %q", parsed.TextBody)
	}
	if parsed.HasHTML {
		t.Fatal("expected HasHTML=false for plain-text message")
	}
	if !strings.Contains(parsed.Snippet, "Meet at the café at 5pm.") {
		t.Fatalf("Snippet = %q", parsed.Snippet)
	}
	if len(parsed.Headers) == 0 {
		t.Fatal("expected parsed headers for source viewer")
	}
}

func TestParseMIMEMultipartAlternativeAndAttachment(t *testing.T) {
	t.Parallel()
	raw := strings.Join([]string{
		"From: Billing <billing@northwind.example>",
		"To: alex@example.test",
		"Subject: Invoice attached",
		"Date: Tue, 01 Dec 2026 09:00:00 +0000",
		"Message-ID: <inv-1@northwind.example>",
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="outer-bound"`,
		"",
		"--outer-bound",
		`Content-Type: multipart/alternative; boundary="inner-bound"`,
		"",
		"--inner-bound",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Your November invoice is attached.",
		"--inner-bound",
		"Content-Type: text/html; charset=utf-8",
		"",
		"<p>Your <b>November</b> invoice is attached.</p>",
		"--inner-bound--",
		"--outer-bound",
		`Content-Type: application/pdf; name="invoice.pdf"`,
		`Content-Disposition: attachment; filename="invoice.pdf"`,
		"Content-Transfer-Encoding: base64",
		"",
		"JVBERi0xLjQK",
		"--outer-bound--",
		"",
	}, "\r\n")

	parsed, err := ParseMIME([]byte(raw))
	if err != nil {
		t.Fatalf("ParseMIME: %v", err)
	}
	if strings.TrimSpace(parsed.TextBody) != "Your November invoice is attached." {
		t.Fatalf("TextBody = %q", parsed.TextBody)
	}
	if !parsed.HasHTML {
		t.Fatal("expected HasHTML=true")
	}
	if len(parsed.Attachments) != 1 {
		t.Fatalf("Attachments len = %d, want 1: %+v", len(parsed.Attachments), parsed.Attachments)
	}
	att := parsed.Attachments[0]
	if att.Filename != "invoice.pdf" || att.ContentType != "application/pdf" || att.SizeBytes != 9 || att.Inline {
		t.Fatalf("unexpected attachment: %+v", att)
	}
}

func TestParseMIMEHTMLOnlyFallsBackSnippetWithoutRawTags(t *testing.T) {
	t.Parallel()
	raw := strings.Join([]string{
		"From: News <news@example.test>",
		"To: alex@example.test",
		"Subject: Weekly digest",
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=utf-8",
		"",
		"<html><body><h1>Top Story</h1><p>Hello &amp; welcome to the digest.</p></body></html>",
		"",
	}, "\r\n")

	parsed, err := ParseMIME([]byte(raw))
	if err != nil {
		t.Fatalf("ParseMIME: %v", err)
	}
	if !parsed.HasHTML {
		t.Fatal("expected HasHTML=true")
	}
	if parsed.TextBody != "" {
		t.Fatalf("expected empty TextBody for HTML-only message, got %q", parsed.TextBody)
	}
	if !strings.Contains(parsed.Snippet, "Top Story") || !strings.Contains(parsed.Snippet, "Hello & welcome") || strings.Contains(parsed.Snippet, "<h1>") {
		t.Fatalf("unexpected HTML fallback snippet: %q", parsed.Snippet)
	}
}
