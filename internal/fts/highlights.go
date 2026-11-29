package fts

import (
	"strings"
	"unicode/utf8"
)

const (
	HighlightStart = "\uE001\uE002"
	HighlightEnd   = "\uE003\uE004"
)

// HighlightSpan marks a half-open [Start, End) range in Unicode code points
// within a HighlightedText's plain Text string.
type HighlightSpan struct {
	Start int `json:"start" doc:"Inclusive Unicode code point offset."`
	End   int `json:"end" doc:"Exclusive Unicode code point offset."`
}

// HighlightedText carries plain unescaped text alongside explicit highlight
// spans so clients never render raw HTML from search results.
type HighlightedText struct {
	Text  string          `json:"text" doc:"Plain unescaped text."`
	Spans []HighlightSpan `json:"spans" doc:"Sorted, non-overlapping highlight spans in Unicode code points."`
}

// Highlights converts FTS5 sentinel-wrapped text into plain text plus
// non-overlapping Unicode code point spans. If markers are malformed or the
// stripped text disagrees with canonical, it safely falls back to plain
// canonical text with empty spans.
func Highlights(marked, canonical string) HighlightedText {
	if !strings.Contains(marked, HighlightStart) {
		return HighlightedText{Text: canonical, Spans: make([]HighlightSpan, 0)}
	}
	var plain strings.Builder
	spans := make([]HighlightSpan, 0, 4)
	runePos := 0
	rest := marked
	for len(rest) > 0 {
		startIdx := strings.Index(rest, HighlightStart)
		if startIdx < 0 {
			plain.WriteString(rest)
			break
		}
		prefix := rest[:startIdx]
		plain.WriteString(prefix)
		runePos += utf8.RuneCountInString(prefix)
		rest = rest[startIdx+len(HighlightStart):]

		endIdx := strings.Index(rest, HighlightEnd)
		if endIdx < 0 {
			return HighlightedText{Text: canonical, Spans: make([]HighlightSpan, 0)}
		}
		segment := rest[:endIdx]
		plain.WriteString(segment)
		segLen := utf8.RuneCountInString(segment)
		if segLen > 0 {
			spanStart := runePos
			spanEnd := runePos + segLen
			if len(spans) > 0 && spans[len(spans)-1].End == spanStart {
				spans[len(spans)-1].End = spanEnd
			} else {
				spans = append(spans, HighlightSpan{Start: spanStart, End: spanEnd})
			}
			runePos = spanEnd
		}
		rest = rest[endIdx+len(HighlightEnd):]
	}
	if plain.String() != canonical {
		return HighlightedText{Text: canonical, Spans: make([]HighlightSpan, 0)}
	}
	return HighlightedText{Text: canonical, Spans: spans}
}

var snippetMarkers = strings.NewReplacer(HighlightStart, "", HighlightEnd, "")

func Snippet(marked string) *HighlightedText {
	if !strings.Contains(marked, HighlightStart) {
		return nil
	}
	snippet := Highlights(marked, snippetMarkers.Replace(marked))
	if len(snippet.Spans) == 0 {
		return nil
	}
	// FTS5 bounds the token count, but a single token can be very long.
	// Bound the returned excerpt around the first match in code points.
	const maxRunes = 320
	text := []rune(snippet.Text)
	if len(text) <= maxRunes {
		return &snippet
	}
	start := min(max(0, snippet.Spans[0].Start-maxRunes/4), len(text)-maxRunes)
	end := start + maxRunes
	snippet.Text = string(text[start:end])
	offset := 0
	if start > 0 {
		snippet.Text = "…" + snippet.Text
		offset = 1
	}
	if end < len(text) {
		snippet.Text += "…"
	}
	spans := snippet.Spans[:0]
	for _, span := range snippet.Spans {
		if lo, hi := max(span.Start, start), min(span.End, end); lo < hi {
			spans = append(spans, HighlightSpan{Start: lo - start + offset, End: hi - start + offset})
		}
	}
	snippet.Spans = spans
	return &snippet
}
