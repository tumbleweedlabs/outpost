package virtualdav

import (
	"strings"
	"unicode/utf8"
)

// EscapeICalText escapes RFC 5545 Section 3.3.11 TEXT values deterministically.
func EscapeICalText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	var out strings.Builder
	out.Grow(len(s))
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			out.WriteString(`\\`)
		case ';':
			out.WriteString(`\;`)
		case ',':
			out.WriteString(`\,`)
		case '\n':
			out.WriteString(`\n`)
		default:
			out.WriteByte(s[i])
		}
	}
	return out.String()
}

// WriteICalLine writes one RFC 5545 content line folded at 75 octets on UTF-8
// rune boundaries with CRLF line endings.
func WriteICalLine(out *strings.Builder, line string) {
	width := 75
	for len(line) > width {
		cut := width
		for cut > 0 && !utf8.RuneStart(line[cut]) {
			cut--
		}
		if cut == 0 {
			cut = width
		}
		out.WriteString(line[:cut])
		out.WriteString("\r\n ")
		line = line[cut:]
		width = 74
	}
	out.WriteString(line)
	out.WriteString("\r\n")
}
