package tasks_test

import (
	"errors"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

func TestOrderKeysInitialAndRebalance(t *testing.T) {
	t.Parallel()

	defaults := tasks.InitialKeys(4)
	want := []string{"C", "P", "b", "o"}
	if len(defaults) != len(want) {
		t.Fatalf("InitialKeys(4) len = %d, want %d", len(defaults), len(want))
	}
	for i := range want {
		if defaults[i] != want[i] {
			t.Fatalf("InitialKeys(4)[%d] = %q, want %q", i, defaults[i], want[i])
		}
	}

	for _, n := range []int{0, 1, 2, 10, 60, 61, 62, 150, 500} {
		keys := tasks.InitialKeys(n)
		if len(keys) != n {
			t.Fatalf("InitialKeys(%d) len = %d", n, len(keys))
		}
		for i, k := range keys {
			if !tasks.IsValidOrderKey(k) {
				t.Fatalf("InitialKeys(%d)[%d] = %q is invalid", n, i, k)
			}
			if i > 0 && !(keys[i-1] < k) {
				t.Fatalf("InitialKeys(%d) not strictly sorted at %d: %q >= %q", n, i, keys[i-1], k)
			}
		}
	}
}

func TestOrderKeyBetweenEdgeCases(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		prev, next string
	}{
		{"empty bounds", "", ""},
		{"before single", "", "C"},
		{"before 1", "", "1"},
		{"before 01", "", "01"},
		{"after single", "o", ""},
		{"after z", "z", ""},
		{"after zz", "zz", ""},
		{"wide gap", "C", "P"},
		{"adjacent digits", "V", "W"},
		{"adjacent with trailing z", "Vz", "W"},
		{"adjacent with trailing zzz", "Vzzz", "W"},
		{"prefix pair", "V", "V1"},
		{"prefix pair with 01", "V", "V01"},
		{"deep prefix", "a0z", "a1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := tasks.KeyBetween(tc.prev, tc.next)
			if err != nil {
				t.Fatalf("KeyBetween(%q, %q) error = %v", tc.prev, tc.next, err)
			}
			if !tasks.IsValidOrderKey(got) {
				t.Fatalf("KeyBetween(%q, %q) = %q is invalid", tc.prev, tc.next, got)
			}
			if tc.prev != "" && !(tc.prev < got) {
				t.Fatalf("expected %q < %q", tc.prev, got)
			}
			if tc.next != "" && !(got < tc.next) {
				t.Fatalf("expected %q < %q", got, tc.next)
			}
		})
	}
}

func TestOrderKeyRepeatedPrependsAppendsAndBisections(t *testing.T) {
	t.Parallel()

	// 150 repeated prepends.
	cur, err := tasks.KeyBetween("", "")
	if err != nil {
		t.Fatalf("initial key: %v", err)
	}
	for i := 0; i < 150; i++ {
		prev, err := tasks.KeyBetween("", cur)
		if err != nil {
			t.Fatalf("prepend %d before %q: %v", i, cur, err)
		}
		if !tasks.IsValidOrderKey(prev) || !(prev < cur) {
			t.Fatalf("prepend %d produced %q not < %q", i, prev, cur)
		}
		cur = prev
	}

	// 150 repeated appends.
	cur, _ = tasks.KeyBetween("", "")
	for i := 0; i < 150; i++ {
		next, err := tasks.KeyBetween(cur, "")
		if err != nil {
			t.Fatalf("append %d after %q: %v", i, cur, err)
		}
		if !tasks.IsValidOrderKey(next) || !(cur < next) {
			t.Fatalf("append %d produced %q not > %q", i, next, cur)
		}
		cur = next
	}

	// 150 repeated bisections between the same two tightening bounds.
	lo, hi := "C", "P"
	for i := 0; i < 150; i++ {
		mid, err := tasks.KeyBetween(lo, hi)
		if err != nil {
			t.Fatalf("bisect %d (%q, %q): %v", i, lo, hi, err)
		}
		if !tasks.IsValidOrderKey(mid) || !(lo < mid && mid < hi) {
			t.Fatalf("bisect %d: want %q < %q < %q", i, lo, mid, hi)
		}
		if i%2 == 0 {
			lo = mid
		} else {
			hi = mid
		}
	}
}

func TestOrderKeyRejectsInvalidBounds(t *testing.T) {
	t.Parallel()

	bad := [][2]string{
		{"P", "C"},
		{"P", "P"},
		{"0", "P"},
		{"C0", "P"},
		{"C", "P0"},
		{"C!", "P"},
		{"C", "P-"},
	}
	for _, pair := range bad {
		if got, err := tasks.KeyBetween(pair[0], pair[1]); !errors.Is(err, tasks.ErrInvalidOrderBounds) {
			t.Fatalf("KeyBetween(%q, %q) = (%q, %v), want ErrInvalidOrderBounds", pair[0], pair[1], got, err)
		}
	}
}
