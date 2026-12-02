package mail

import (
	"testing"
	"time"
)

// A day whose midnight is skipped by a clock change starts at the first
// moment that is on that day, not in the last hour of the day before.
func TestParseSearchDateStartsOnTheNamedDay(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		zone, value, want string
	}{
		{"America/Sao_Paulo", "2018-11-04", "2018-11-04T01:00:00-02:00"},
		{"America/Sao_Paulo", "2018/11/03", "2018-11-03T00:00:00-03:00"},
		{"Pacific/Kiritimati", "2026-11-30", "2026-11-30T00:00:00+14:00"},
	} {
		loc, err := time.LoadLocation(tc.zone)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := parseSearchDate(tc.value, loc)
		if !ok || got.Format(time.RFC3339) != tc.want {
			t.Errorf("parseSearchDate(%q, %s) = %s, %v; want %s", tc.value, tc.zone, got.Format(time.RFC3339), ok, tc.want)
		}
	}
}
