package fts

import (
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// NormalizeLocationKey produces the canonical case-insensitive comparison key
// for deduplicating Contact postal addresses against past Calendar event
// locations: trimmed, whitespace-collapsed, and lowercased.
func NormalizeLocationKey(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(s)), " "))
}

// FoldSearchText normalizes text for accent-insensitive, case-insensitive
// search by applying Unicode NFKD decomposition, stripping combining marks,
// collapsing whitespace, and lowercasing.
func FoldSearchText(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	lastSpace := true
	for _, r := range norm.NFKD.String(s) {
		if unicode.Is(unicode.Mn, r) {
			continue
		}
		if unicode.IsSpace(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(unicode.ToLower(r))
		lastSpace = false
	}
	return strings.TrimSpace(b.String())
}

// FoldSearchTokens splits raw text into accent-folded, lowercased alphanumeric
// tokens along whitespace and punctuation boundaries (matching SQLite FTS5's
// unicode61 tokenizer).
func FoldSearchTokens(s string) []string {
	var tokens []string
	var cur strings.Builder
	for _, r := range norm.NFKD.String(s) {
		if unicode.Is(unicode.Mn, r) {
			continue
		}
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			cur.WriteRune(unicode.ToLower(r))
			continue
		}
		if cur.Len() > 0 {
			tokens = append(tokens, cur.String())
			cur.Reset()
		}
	}
	if cur.Len() > 0 {
		tokens = append(tokens, cur.String())
	}
	return tokens
}

// EscapeLikePattern escapes SQLite LIKE wildcards ('%', '_', and '\') for use
// with ESCAPE '\'.
func EscapeLikePattern(s string) string {
	replacer := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return replacer.Replace(s)
}
