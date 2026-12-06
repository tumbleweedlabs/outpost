package tasks

import (
	"testing"
	"time"
)

func TestNextBirthdayOccurrence(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		month     time.Month
		day       int
		minDate   string
		inclusive bool
		want      string
	}{
		{
			name:      "same day inclusive stays this year",
			month:     time.June,
			day:       15,
			minDate:   "2027-06-15",
			inclusive: true,
			want:      "2027-06-15",
		},
		{
			name:      "same day exclusive advances to next year",
			month:     time.June,
			day:       15,
			minDate:   "2027-06-15",
			inclusive: false,
			want:      "2028-06-15",
		},
		{
			name:      "past birthday this year inclusive rolls to next year",
			month:     time.June,
			day:       15,
			minDate:   "2027-06-16",
			inclusive: true,
			want:      "2028-06-15",
		},
		{
			name:      "leap day clamps to Feb 28 in non-leap year inclusive",
			month:     time.February,
			day:       29,
			minDate:   "2027-02-01",
			inclusive: true,
			want:      "2027-02-28",
		},
		{
			name:      "leap day on Feb 28 non-leap year inclusive matches Feb 28",
			month:     time.February,
			day:       29,
			minDate:   "2027-02-28",
			inclusive: true,
			want:      "2027-02-28",
		},
		{
			name:      "leap day after Feb 28 non-leap advances to Feb 29 in leap year",
			month:     time.February,
			day:       29,
			minDate:   "2027-02-28",
			inclusive: false,
			want:      "2028-02-29",
		},
		{
			name:      "leap day in leap year advances to Feb 28 in next non-leap year",
			month:     time.February,
			day:       29,
			minDate:   "2028-02-29",
			inclusive: false,
			want:      "2029-02-28",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := nextBirthdayOccurrence(tc.month, tc.day, tc.minDate, tc.inclusive)
			if err != nil {
				t.Fatalf("nextBirthdayOccurrence(%v, %d, %q, %v) error: %v", tc.month, tc.day, tc.minDate, tc.inclusive, err)
			}
			if got != tc.want {
				t.Fatalf("nextBirthdayOccurrence(%v, %d, %q, %v) = %q, want %q", tc.month, tc.day, tc.minDate, tc.inclusive, got, tc.want)
			}
		})
	}
}

func TestMatchesBirthdayMonthDay(t *testing.T) {
	t.Parallel()

	if !matchesBirthdayMonthDay("2027-02-28", time.February, 29) {
		t.Fatal("2027-02-28 should match Feb 29 in non-leap year 2027")
	}
	if matchesBirthdayMonthDay("2028-02-28", time.February, 29) {
		t.Fatal("2028-02-28 must not match Feb 29 in leap year 2028")
	}
	if !matchesBirthdayMonthDay("2028-02-29", time.February, 29) {
		t.Fatal("2028-02-29 should match Feb 29 in leap year 2028")
	}
	if !matchesBirthdayMonthDay("2027-06-15", time.June, 15) {
		t.Fatal("2027-06-15 should match June 15")
	}
	if matchesBirthdayMonthDay("2027-06-16", time.June, 15) {
		t.Fatal("2027-06-16 must not match June 15")
	}
}
