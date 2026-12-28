package logging

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const maxErrorSummaryRunes = 300

var (
	reHTTPStatusCode = regexp.MustCompile(`\b(?:http(?:\s+status)?|status(?:\s+code)?|failed:)\s*([45]\d{2})\b`)
	reSMTPStatusCode = regexp.MustCompile(`\b([45][0-5]\d)\b(?:\s+[45]\.\d+\.\d+)?`)
	reIMAPRespCode   = regexp.MustCompile(`\[(NONEXISTENT|AUTHENTICATIONFAILED|OVERQUOTA|TRYCREATE|UNAVAILABLE|CLOSED|CANNOT|EXPIRED|NOPERM|READ-ONLY|INUSE|LIMIT|SERVERBUG|CLIENTBUG|ALERT)\]`)
)

// SummarizeError produces an allowlisted, privacy-safe summary of raw error
// text: an optional protocol prefix and fixed-phrase causes, never a substring
// copied from the error. Secrets, credentials, hostnames, email addresses, file
// paths, mail subjects and folder names therefore never reach an Admin. When
// nothing is recognised the summary is fallback followed by the redaction mark.
func SummarizeError(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)

	// 1. Optional media tools.
	for _, tool := range []string{"poppler", "pdftoppm", "pdftotext", "ffmpeg", "libvips", "vips"} {
		if strings.Contains(lower, tool) && (strings.Contains(lower, "not found") || strings.Contains(lower, "executable file not found")) {
			return fmt.Sprintf("optional media tool (%s) not found on PATH", tool)
		}
	}

	// 2. Authentication / sign-in failures.
	httpStatus := ""
	if m := reHTTPStatusCode.FindStringSubmatch(lower); len(m) == 2 {
		httpStatus = m[1]
	}
	switch {
	case strings.Contains(lower, "sign-in failed") || strings.Contains(lower, "authenticationfailed") ||
		strings.Contains(lower, "endpoint authentication failed") || strings.Contains(lower, "invalid credentials") ||
		strings.Contains(lower, "auth failed") || strings.Contains(lower, "unauthorized") || httpStatus == "401":
		return "authentication failed; reconnect or check credentials (" + RedactedValue + ")"
	}

	// 3. Determine optional protocol/subsystem prefix from allowlisted markers.
	prefix := ""
	switch {
	case strings.Contains(lower, "imap") || strings.Contains(lower, "uid search") ||
		strings.Contains(lower, "examine ") || strings.Contains(lower, "select ") ||
		strings.Contains(lower, "append draft") || strings.Contains(lower, "mailbox"):
		prefix = "IMAP error"
	case strings.Contains(lower, "smtp"):
		prefix = "SMTP error"
	case strings.Contains(lower, "pop3"):
		prefix = "POP3 error"
	case strings.Contains(lower, "caldav") || strings.Contains(lower, "carddav"):
		prefix = "DAV sync error"
	case strings.Contains(lower, "sqlite") || strings.Contains(lower, "database is locked"):
		prefix = "database error"
	case strings.Contains(lower, "s3://") || strings.Contains(lower, "s3 "):
		prefix = "S3 storage error"
	}

	// 4. Extract allowlisted failure causes (strictly fixed phrases or numeric/RFC codes).
	var causes []string
	addCause := func(c string) {
		if !slices.Contains(causes, c) {
			causes = append(causes, c)
		}
	}

	if m := reIMAPRespCode.FindStringSubmatch(strings.ToUpper(trimmed)); len(m) == 2 {
		if prefix == "" {
			prefix = "IMAP error"
		}
		addCause("[" + m[1] + "]")
	}

	if m := reHTTPStatusCode.FindStringSubmatch(lower); len(m) == 2 {
		if prefix == "" {
			prefix = "upstream HTTP error"
		}
		addCause("HTTP " + m[1])
	} else if prefix == "SMTP error" {
		if m := reSMTPStatusCode.FindStringSubmatch(trimmed); len(m) == 2 {
			addCause("SMTP " + m[1])
		}
	} else if m := reSMTPStatusCode.FindStringSubmatch(trimmed); len(m) == 2 &&
		(strings.Contains(lower, "recipient") || strings.Contains(lower, "relay") || strings.Contains(lower, "mailbox") || strings.Contains(lower, "rejected")) {
		if prefix == "" {
			prefix = "SMTP error"
		}
		addCause("SMTP " + m[1])
	}

	switch {
	case strings.Contains(lower, "no such host") || strings.Contains(lower, "lookup "):
		addCause("DNS lookup failed")
	case strings.Contains(lower, "connection refused"):
		addCause("connection refused")
	case strings.Contains(lower, "connection reset by peer"):
		addCause("connection reset by peer")
	case strings.Contains(lower, "i/o timeout") || strings.Contains(lower, "context deadline exceeded") || strings.Contains(lower, "timed out") || strings.Contains(lower, "timeout"):
		addCause("timed out")
	case strings.Contains(lower, "unexpected eof") || strings.HasSuffix(lower, ": eof") || lower == "eof":
		addCause("unexpected EOF")
	case strings.Contains(lower, "x509:") || strings.Contains(lower, "tls:") || strings.Contains(lower, "certificate"):
		addCause("TLS handshake or certificate error")
	case strings.Contains(lower, "network is unreachable") || strings.Contains(lower, "no route to host"):
		addCause("network unreachable")
	case strings.Contains(lower, "destination blocked") || strings.Contains(lower, "private address") || strings.Contains(lower, "loopback"):
		addCause("outbound address blocked by policy")
	}

	switch {
	case strings.Contains(lower, "permission denied"):
		addCause("permission denied")
	case strings.Contains(lower, "no such file or directory"):
		addCause("file not found")
	case strings.Contains(lower, "no space left on device"):
		addCause("no space left on device")
	case strings.Contains(lower, "database is locked") || strings.Contains(lower, "sqlite_busy"):
		addCause("database busy")
	case strings.Contains(lower, "context canceled"):
		addCause("operation cancelled")
	}

	var summary string
	switch {
	case prefix != "" && len(causes) > 0:
		summary = fmt.Sprintf("%s: %s (%s)", prefix, strings.Join(causes, ", "), RedactedValue)
	case prefix != "":
		summary = fmt.Sprintf("%s (%s)", prefix, RedactedValue)
	case len(causes) > 0:
		summary = fmt.Sprintf("%s (%s)", strings.Join(causes, ", "), RedactedValue)
	default:
		summary = fallback + " (" + RedactedValue + ")"
	}
	if utf8.RuneCountInString(summary) > maxErrorSummaryRunes {
		runes := []rune(summary)
		summary = strings.TrimSpace(string(runes[:maxErrorSummaryRunes-1])) + "…"
	}
	return summary
}
