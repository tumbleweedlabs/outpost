package tasks_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

func TestFormatRefAndParseLookup(t *testing.T) {
	t.Parallel()

	if got := tasks.FormatRef(1); got != "T-01" {
		t.Fatalf("FormatRef(1) = %q, want T-01", got)
	}
	if got := tasks.FormatRef(99); got != "T-99" {
		t.Fatalf("FormatRef(99) = %q, want T-99", got)
	}
	if got := tasks.FormatRef(100); got != "T-100" {
		t.Fatalf("FormatRef(100) = %q, want T-100", got)
	}

	validID := id.MustNew(id.PrefixTask)
	gotID, gotNum, ok := tasks.ParseLookup(validID)
	if !ok || gotID != validID || gotNum != 0 {
		t.Fatalf("ParseLookup(%q) = (%q, %d, %v)", validID, gotID, gotNum, ok)
	}

	for _, tc := range []struct {
		raw  string
		want int64
	}{
		{"T-1", 1},
		{"T-01", 1},
		{"T-12", 12},
		{"T-012", 12},
		{"t-12", 12},
		{"t-00105", 105},
	} {
		gotID, gotNum, ok := tasks.ParseLookup(tc.raw)
		if !ok || gotID != "" || gotNum != tc.want {
			t.Fatalf("ParseLookup(%q) = (%q, %d, %v), want (\"\", %d, true)", tc.raw, gotID, gotNum, ok, tc.want)
		}
	}

	for _, bad := range []string{"", "T-", "T-0", "T-00", "T--1", "T-abc", "X-12", "col_123", id.MustNew(id.PrefixTaskColumn)} {
		if _, _, ok := tasks.ParseLookup(bad); ok {
			t.Fatalf("ParseLookup(%q) unexpectedly succeeded", bad)
		}
	}
}
