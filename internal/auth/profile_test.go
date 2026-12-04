package auth

import (
	"errors"
	"strings"
	"testing"
)

func TestNormalizeDisplayName(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		in, want string
		ok       bool
	}{
		{"  Jane Doe  ", "Jane Doe", true},
		{"Zoë Ångström", "Zoë Ångström", true},
		{strings.Repeat("é", 128), strings.Repeat("é", 128), true},
		{strings.Repeat("é", 129), "", false},
		{"", "", false},
		{"   ", "", false},
		{"Jane\nDoe", "", false},
		{"Jane\u0000", "", false},
		{"Jane\u2028Doe", "", false},
		{"bad \xff text", "", false},
	} {
		got, err := NormalizeDisplayName(tc.in)
		if tc.ok && (err != nil || got != tc.want) {
			t.Errorf("NormalizeDisplayName(%q) = %q, %v; want %q", tc.in, got, err, tc.want)
		}
		if !tc.ok && !errors.Is(err, ErrValidation) {
			t.Errorf("NormalizeDisplayName(%q) error = %v; want ErrValidation", tc.in, err)
		}
	}
}
