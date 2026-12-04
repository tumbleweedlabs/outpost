package calendar

import "testing"

func TestNextColor(t *testing.T) {
	if got := NextColor(nil); got != Palette[0] {
		t.Fatalf("first colour = %q, want %q", got, Palette[0])
	}
	if got := NextColor([]string{"#3B82F6", "#ea580c"}); got != Palette[1] {
		t.Fatalf("after blue and orange = %q, want %q (case-insensitive, first gap)", got, Palette[1])
	}
	used := append([]string{}, Palette...)
	if got := NextColor(used); got != Palette[0] {
		t.Fatalf("all taken = %q, want the palette to cycle to %q", got, Palette[0])
	}
	if got := NextColor(append(used, "#123456")); got != Palette[1] {
		t.Fatalf("all taken plus one = %q, want %q", got, Palette[1])
	}
}
