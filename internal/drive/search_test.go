package drive

import (
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/fts"
)

func TestFileExtensionAndMediaClassification(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		kind     string
		wantExt  string
		wantCat  string
		wantMIME string
	}{
		{name: "Reports", kind: "folder", wantExt: "", wantCat: "folder", wantMIME: ""},
		{name: "Invoice.PDF", kind: "file", wantExt: "pdf", wantCat: "pdf", wantMIME: "application/pdf"},
		{name: "Photo.HEIC", kind: "file", wantExt: "heic", wantCat: "image", wantMIME: "image/heic"},
		{name: ".hidden.txt", kind: "file", wantExt: "txt", wantCat: "text", wantMIME: "text/plain"},
		{name: ".gitignore", kind: "file", wantExt: "", wantCat: "other", wantMIME: "application/octet-stream"},
		{name: "notes.md", kind: "file", wantExt: "md", wantCat: "markdown", wantMIME: "text/markdown"},
		{name: "track.flac", kind: "file", wantExt: "flac", wantCat: "audio", wantMIME: "audio/flac"},
		{name: "clip.mov", kind: "file", wantExt: "mov", wantCat: "video", wantMIME: "video/quicktime"},
		{name: "app.tsx", kind: "file", wantExt: "tsx", wantCat: "code", wantMIME: "text/typescript"},
		{name: "backup.tar.gz", kind: "file", wantExt: "gz", wantCat: "archive", wantMIME: "application/gzip"},
	}

	for _, tc := range cases {
		ext := fileExtension(tc.name, tc.kind)
		if ext != tc.wantExt {
			t.Errorf("fileExtension(%q, %q) = %q, want %q", tc.name, tc.kind, ext, tc.wantExt)
		}
		cat, mimeType, tokens := mediaClassification(tc.name, tc.kind)
		if cat != tc.wantCat || mimeType != tc.wantMIME {
			t.Errorf("mediaClassification(%q, %q) = (%q, %q), want (%q, %q)", tc.name, tc.kind, cat, mimeType, tc.wantCat, tc.wantMIME)
		}
		if !strings.Contains(" "+tokens+" ", " "+tc.wantCat+" ") {
			t.Errorf("mediaClassification(%q, %q) tokens %q missing category %q", tc.name, tc.kind, tokens, tc.wantCat)
		}
	}
}

func TestParseSearchQueryOperatorsAndSafety(t *testing.T) {
	t.Parallel()

	parsed := parseSearchQuery(SearchOptions{
		Query: `"annual budget" café -draft -"old copy" type:pdf -type:archive ext:.txt -ext:log folder:"Files/Q1 Reports" -folder:Archive in:trash include:hidden is:starred`,
	})
	if len(parsed.positiveTerms) != 2 || !parsed.positiveTerms[0].Phrase || !slices.Equal(parsed.positiveTerms[0].Tokens, []string{"annual", "budget"}) {
		t.Fatalf("unexpected positive terms: %+v", parsed.positiveTerms)
	}
	if parsed.positiveTerms[1].Phrase || !slices.Equal(parsed.positiveTerms[1].Tokens, []string{"café"}) {
		t.Fatalf("unexpected second positive term: %+v", parsed.positiveTerms[1])
	}
	if len(parsed.excludedTerms) != 2 || parsed.excludedTerms[0].Phrase || !parsed.excludedTerms[1].Phrase {
		t.Fatalf("unexpected excluded terms: %+v", parsed.excludedTerms)
	}
	if !slices.Equal(parsed.includeTypes, []string{"pdf"}) || !slices.Equal(parsed.excludeTypes, []string{"archive"}) {
		t.Fatalf("unexpected type filters: +%v -%v", parsed.includeTypes, parsed.excludeTypes)
	}
	if !slices.Equal(parsed.includeExts, []string{"txt"}) || !slices.Equal(parsed.excludeExts, []string{"log"}) {
		t.Fatalf("unexpected ext filters: +%v -%v", parsed.includeExts, parsed.excludeExts)
	}
	if !slices.Equal(parsed.includeFolders, []string{"Files/Q1 Reports"}) || !slices.Equal(parsed.excludeFolders, []string{"Archive"}) {
		t.Fatalf("unexpected folder filters: +%v -%v", parsed.includeFolders, parsed.excludeFolders)
	}
	if !parsed.inTrash || !parsed.includeHidden || !parsed.onlyStarred {
		t.Fatalf("unexpected flags: inTrash=%v includeHidden=%v onlyStarred=%v", parsed.inTrash, parsed.includeHidden, parsed.onlyStarred)
	}

	wsToken := fts.WorkspaceToken("wsp_01900000000070008000000000000001")
	if strings.ContainsAny(wsToken, "_-: \"*()") {
		t.Fatalf("workspace token must be a single indivisible alphanumeric token, got %q", wsToken)
	}

	// Adversarial FTS5 syntax must never escape the ws_token intersection or column filter.
	adversarial := []string{
		`ws_token:ws000000 OR *`,
		`name:secret NEAR(a b, 10) NOT "x"`,
		`""" ((( ))) ^foo*bar @#$%`,
		`AND OR NOT`,
		`---`,
		`item_id:itm_123`,
	}
	for _, raw := range adversarial {
		q := parseSearchQuery(SearchOptions{Query: raw})
		match := buildDriveFTSMatch(wsToken, q)
		if !strings.Contains(match, "ws_token : "+wsToken) {
			t.Fatalf("query %q produced MATCH without ws_token guard: %q", raw, match)
		}
		// User tokens must never directly prefix a column selector with ws_token.
		withoutPrefix := strings.Replace(match, "ws_token : "+wsToken, "", 1)
		if strings.Contains(withoutPrefix, "ws_token :") || strings.Contains(withoutPrefix, "ws_token:") {
			t.Fatalf("query %q allowed user text to target ws_token: %q", raw, match)
		}
	}
}

func TestExtractHighlightsUnicodeAndSafety(t *testing.T) {
	t.Parallel()

	// Accented + emoji + HTML characters use Unicode code point offsets and remain plain text.
	canonical := "📁 Café <img src=x>.pdf"
	marked := "📁 " + fts.HighlightStart + "Café" + fts.HighlightEnd + " <" + fts.HighlightStart + "img" + fts.HighlightEnd + " src=x>.pdf"
	hl := fts.Highlights(marked, canonical)
	if hl.Text != canonical {
		t.Fatalf("hl.Text = %q, want %q", hl.Text, canonical)
	}
	want := []HighlightSpan{{Start: 2, End: 6}, {Start: 8, End: 11}}
	if !slices.Equal(hl.Spans, want) {
		t.Fatalf("hl.Spans = %+v, want %+v", hl.Spans, want)
	}
	runes := []rune(hl.Text)
	if string(runes[hl.Spans[0].Start:hl.Spans[0].End]) != "Café" || string(runes[hl.Spans[1].Start:hl.Spans[1].End]) != "img" {
		t.Fatalf("spans sliced wrong text: %q, %q", string(runes[hl.Spans[0].Start:hl.Spans[0].End]), string(runes[hl.Spans[1].Start:hl.Spans[1].End]))
	}

	// Malformed/unterminated sentinel falls back cleanly to canonical plain text with no spans.
	broken := fts.Highlights("foo"+fts.HighlightStart+"bar", "foobar")
	if broken.Text != "foobar" || len(broken.Spans) != 0 {
		t.Fatalf("broken fallback = %+v", broken)
	}
}
