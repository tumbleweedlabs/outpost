package notemeta

import (
	"strings"
	"testing"
)

func TestSearchTextSeparatesListItemsAndLeavesOutStruckText(t *testing.T) {
	doc := Parse([]byte("Shopping:\n\n- milk\n- [x] eggs\n- ~~butter~~ bread\n  - rye\n  - spelt\n\nAfter ~~gone~~ the list.\n"))
	got := strings.Join(strings.Fields(doc.SearchText()), " ")
	want := "Shopping: milk · eggs · bread rye · spelt After the list."
	if got != want {
		t.Fatalf("SearchText() = %q, want %q", got, want)
	}
}
