package drive

import (
	"bytes"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestValidUTF8Prefix(t *testing.T) {
	t.Parallel()
	if got := validUTF8Prefix(nil); got != "" {
		t.Fatalf("nil = %q, want empty", got)
	}
	if got := validUTF8Prefix([]byte("hello")); got != "hello" {
		t.Fatalf("ascii = %q, want hello", got)
	}
	// Truncate a 4-byte emoji mid-sequence at 1, 2, and 3 trailing bytes.
	full := []byte("note " + "😀")
	for cut := 1; cut <= 3; cut++ {
		if got := validUTF8Prefix(full[:len(full)-cut]); got != "note " {
			t.Fatalf("cut=%d: got %q, want %q", cut, got, "note ")
		}
	}
	// Invalid UTF-8 bytes earlier in the buffer are rejected instead of mangled.
	if got := validUTF8Prefix([]byte{'a', 0xff, 'b', 'c', 'd'}); got != "" {
		t.Fatalf("invalid utf8 = %q, want empty", got)
	}
}

func TestParseNoteProjectionPreview(t *testing.T) {
	t.Parallel()
	opts := noteProjectionOptions{metadata: true, preview: true}

	t.Run("strips closed frontmatter including large frontmatter", func(t *testing.T) {
		hugeYAML := "---\n" + strings.Repeat("key: value-padding-line\n", 150) + "---\n\n# Plan\n\nVisible body after large frontmatter.\n"
		if len(hugeYAML) <= notePreviewBytes {
			t.Fatalf("fixture too short: %d", len(hugeYAML))
		}
		got := parseNoteProjection([]byte(hugeYAML), opts).previewMarkdown
		if strings.Contains(got, "value-padding-line") {
			t.Fatalf("frontmatter leaked into preview: %q", got)
		}
		if !strings.Contains(got, "Visible body after large frontmatter.") {
			t.Fatalf("missing body after large frontmatter: %q", got)
		}
	})

	t.Run("preserves horizontal rule immediately following frontmatter", func(t *testing.T) {
		src := "---\ntags: [work]\n---\n---\nAfter rule.\n"
		got := parseNoteProjection([]byte(src), opts).previewMarkdown
		if !strings.HasPrefix(got, "\n---\n") || !strings.Contains(got, "After rule.") {
			t.Fatalf("unexpected preview after rule: %q", got)
		}
	})

	t.Run("keeps unclosed frontmatter identifiable so client suppresses it", func(t *testing.T) {
		for _, src := range []string{
			"---\nsecret: hidden\n",
			"\uFEFF---\nsecret: hidden\n",
		} {
			got := parseNoteProjection([]byte(src), opts).previewMarkdown
			if !strings.HasPrefix(got, "---\n") {
				t.Fatalf("unclosed frontmatter prefix was altered: %q", got)
			}
		}
	})

	t.Run("bounds preview length without splitting a UTF-8 rune", func(t *testing.T) {
		src := bytes.Repeat([]byte("a"), notePreviewBytes-2)
		src = append(src, []byte("😀tail")...)
		got := parseNoteProjection(src, opts).previewMarkdown
		if !utf8.ValidString(got) || len(got) != notePreviewBytes-2 {
			t.Fatalf("len=%d valid=%v, want %d valid", len(got), utf8.ValidString(got), notePreviewBytes-2)
		}
	})
}
