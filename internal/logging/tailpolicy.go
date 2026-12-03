package logging

import (
	"log/slog"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/id"
)

// The Admin log tail is read by an Admin, who must never see inside a
// Workspace. Redaction (redactingHandler) removes secrets from every log
// destination, but it is a blocklist: a request path, a folder name inside an
// IMAP error or a file name inside a filesystem error passes it untouched. So
// the tail keeps an attribute only when it is safe by construction, and the
// server's own log output keeps the full detail for the operator.
//
// What reaches the tail:
//   - numbers, booleans, durations and times, which cannot carry a name;
//   - an error (an error value, or the text under an error-like key) as the
//     allowlisted summary from SummarizeError, never its raw text;
//   - a string under one of tailShownKeys, whose values are written by
//     Outpost itself (an HTTP method, a matched route pattern, a job kind);
//   - a string under a key ending in "_id" when it parses as an Outpost ID;
//   - anything else as RedactedValue.
//
// Log messages are code constants and are kept as they are.

var tailShownKeys = map[string]struct{}{
	"request_id":   {},
	"method":       {},
	"route":        {},
	"kind":         {},
	"pool":         {},
	"op":           {},
	"action":       {},
	"format":       {},
	"notice":       {},
	"listen_addr":  {},
	"addr":         {},
	"public_url":   {},
	"from_version": {},
	"file_mode":    {},
}

var tailErrorKeys = map[string]struct{}{
	"error":  {},
	"err":    {},
	"reason": {},
	"cause":  {},
	"panic":  {},
}

const (
	tailErrorFallback = "error"
	maxTailValueRunes = 200
)

// tailAttrValue returns what the Admin log tail shows for one attribute. key
// is the attribute's own key, without any group prefix.
func tailAttrValue(key string, v slog.Value) string {
	if v.Kind() == slog.KindAny {
		if err, ok := v.Any().(error); ok && err != nil {
			return SummarizeError(err.Error(), tailErrorFallback)
		}
	}
	if _, ok := tailErrorKeys[key]; ok {
		return SummarizeError(formatSlogValue(v), tailErrorFallback)
	}
	switch v.Kind() {
	case slog.KindInt64, slog.KindUint64, slog.KindFloat64, slog.KindBool, slog.KindDuration, slog.KindTime:
		return formatSlogValue(v)
	}
	s := formatSlogValue(v)
	if _, ok := tailShownKeys[key]; ok {
		return truncateRunes(s, maxTailValueRunes)
	}
	if key == "id" || strings.HasSuffix(key, "_id") {
		if _, _, err := id.ParseAny(s); err == nil {
			return s
		}
	}
	return RedactedValue
}

func truncateRunes(s string, limit int) string {
	if utf8.RuneCountInString(s) <= limit {
		return s
	}
	return string([]rune(s)[:limit-1]) + "…"
}
