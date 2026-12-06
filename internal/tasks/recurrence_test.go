package tasks

import (
	"errors"
	"slices"
	"testing"
	"time"
)

func intPtr(v int) *int { return &v }

func TestNormalizeRecurrence(t *testing.T) {
	t.Parallel()

	t.Run("daily defaults interval to 1", func(t *testing.T) {
		got, err := NormalizeRecurrence(TaskRecurrenceInput{Frequency: "DAILY"})
		if err != nil {
			t.Fatalf("NormalizeRecurrence(daily): %v", err)
		}
		if got == nil || got.Frequency != "daily" || got.Interval != 1 || len(got.Weekdays) != 0 || got.ShowDaysBeforeDue != nil {
			t.Fatalf("got %+v, want daily interval=1", got)
		}
	})

	t.Run("none clears recurrence", func(t *testing.T) {
		got, err := NormalizeRecurrence(TaskRecurrenceInput{Frequency: "none"})
		if err != nil {
			t.Fatalf("NormalizeRecurrence(none): %v", err)
		}
		if got != nil {
			t.Fatalf("got %+v, want nil", got)
		}
	})

	t.Run("weekly deduplicates and canonically orders weekdays", func(t *testing.T) {
		got, err := NormalizeRecurrence(TaskRecurrenceInput{
			Frequency: "weekly",
			Interval:  2,
			Weekdays:  []string{"fr", "MO", "we", "MO"},
		})
		if err != nil {
			t.Fatalf("NormalizeRecurrence(weekly): %v", err)
		}
		wantDays := []string{"MO", "WE", "FR"}
		if got == nil || got.Interval != 2 || !slices.Equal(got.Weekdays, wantDays) {
			t.Fatalf("got %+v, want interval=2 weekdays=%v", got, wantDays)
		}
	})

	t.Run("monthly and yearly accept show_days_before_due", func(t *testing.T) {
		got, err := NormalizeRecurrence(TaskRecurrenceInput{
			Frequency:         "monthly",
			Interval:          1,
			ShowDaysBeforeDue: intPtr(5),
		})
		if err != nil {
			t.Fatalf("NormalizeRecurrence(monthly): %v", err)
		}
		if got == nil || got.ShowDaysBeforeDue == nil || *got.ShowDaysBeforeDue != 5 {
			t.Fatalf("got %+v, want show_days_before_due=5", got)
		}
	})

	invalidCases := []struct {
		name  string
		input TaskRecurrenceInput
	}{
		{"unknown frequency", TaskRecurrenceInput{Frequency: "hourly"}},
		{"negative interval", TaskRecurrenceInput{Frequency: "daily", Interval: -1}},
		{"too large interval", TaskRecurrenceInput{Frequency: "daily", Interval: 1000}},
		{"weekdays on daily", TaskRecurrenceInput{Frequency: "daily", Weekdays: []string{"MO"}}},
		{"weekdays on monthly", TaskRecurrenceInput{Frequency: "monthly", Weekdays: []string{"MO"}}},
		{"invalid weekday code", TaskRecurrenceInput{Frequency: "weekly", Weekdays: []string{"XX"}}},
		{"show_days_before_due on daily", TaskRecurrenceInput{Frequency: "daily", ShowDaysBeforeDue: intPtr(2)}},
		{"show_days_before_due on weekly", TaskRecurrenceInput{Frequency: "weekly", ShowDaysBeforeDue: intPtr(2)}},
		{"negative show_days_before_due", TaskRecurrenceInput{Frequency: "monthly", ShowDaysBeforeDue: intPtr(-1)}},
		{"too large show_days_before_due", TaskRecurrenceInput{Frequency: "yearly", ShowDaysBeforeDue: intPtr(366)}},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NormalizeRecurrence(tc.input); !errors.Is(err, ErrValidation) {
				t.Fatalf("NormalizeRecurrence(%+v) err = %v, want ErrValidation", tc.input, err)
			}
		})
	}
}

func TestNextOccurrenceScheduleMath(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		anchor    string
		today     string
		rule      TaskRecurrence
		weekStart string
		want      string
	}{
		// Daily
		{
			name:   "daily on time",
			anchor: "2026-12-06",
			today:  "2026-12-06",
			rule:   TaskRecurrence{Frequency: "daily", Interval: 1},
			want:   "2026-12-07",
		},
		{
			name:   "daily interval 3 early completion follows schedule",
			anchor: "2026-12-10",
			today:  "2026-12-06",
			rule:   TaskRecurrence{Frequency: "daily", Interval: 3},
			want:   "2026-12-13",
		},
		{
			name:   "daily interval 3 late completion skips missed occurrences preserving phase",
			anchor: "2026-12-01",
			today:  "2026-12-06",
			rule:   TaskRecurrence{Frequency: "daily", Interval: 3},
			// Schedule: Dec 1, Dec 4, Dec 7, Dec 10 -> next strictly after Dec 6 is Dec 7.
			want: "2026-12-07",
		},
		{
			name:   "daily interval 3 completed on scheduled day advances one interval",
			anchor: "2026-12-01",
			today:  "2026-12-07",
			rule:   TaskRecurrence{Frequency: "daily", Interval: 3},
			want:   "2026-12-10",
		},

		// Weekly without weekdays
		{
			name:   "weekly on time",
			anchor: "2026-12-06",
			today:  "2026-12-06",
			rule:   TaskRecurrence{Frequency: "weekly", Interval: 1},
			want:   "2026-12-13",
		},
		{
			name:   "biweekly late completion preserves 2-week phase",
			anchor: "2026-11-02", // Mon
			today:  "2026-12-06", // Sun
			rule:   TaskRecurrence{Frequency: "weekly", Interval: 2},
			// Schedule: Nov 2, Nov 16, Nov 30, Dec 14 -> next after Dec 6 is Dec 14.
			want: "2026-12-14",
		},

		// Weekly with weekdays
		{
			name:      "weekly Mon/Wed/Fri completed on Mon jumps to Wed",
			anchor:    "2026-12-07", // Mon
			today:     "2026-12-07",
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 1, Weekdays: []string{"MO", "WE", "FR"}},
			weekStart: "monday",
			want:      "2026-12-09", // Wed
		},
		{
			name:      "weekly Mon/Wed/Fri completed on Fri jumps to next Mon",
			anchor:    "2026-12-11", // Fri
			today:     "2026-12-11",
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 1, Weekdays: []string{"MO", "WE", "FR"}},
			weekStart: "monday",
			want:      "2026-12-14", // Mon
		},
		{
			name:      "biweekly Mon/Thu on Monday weekStart skips off week",
			anchor:    "2026-12-07", // Mon (active week: Dec 7-13)
			today:     "2026-12-10", // Thu (end of active week's selected days)
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 2, Weekdays: []string{"MO", "TH"}},
			weekStart: "monday",
			want:      "2026-12-21", // Mon of active week 2 (Dec 21-27)
		},
		{
			name:      "biweekly Sun/Wed respects Sunday weekStart",
			anchor:    "2026-12-06", // Sun (active Sun-Sat week: Dec 6-12)
			today:     "2026-12-06",
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 2, Weekdays: []string{"WE", "SU"}},
			weekStart: "sunday",
			want:      "2026-12-09", // Wed in same Sun-Sat active week
		},
		{
			name:      "biweekly Sun/Wed on Sunday weekStart jumps after Wed to Sun two weeks later",
			anchor:    "2026-12-06", // Sun (active Sun-Sat week: Dec 6-12)
			today:     "2026-12-09", // Wed
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 2, Weekdays: []string{"WE", "SU"}},
			weekStart: "sunday",
			want:      "2026-12-20", // Sun of next active Sun-Sat week (Dec 20-26)
		},
		{
			name:      "weekly with weekdays late completion jumps to next future weekday",
			anchor:    "2026-11-02", // Mon
			today:     "2026-12-08", // Tue
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 1, Weekdays: []string{"MO", "TH"}},
			weekStart: "monday",
			want:      "2026-12-10", // Thu
		},

		// Monthly + day-of-month clamping
		{
			name:   "monthly Jan 31 clamps to Feb 28 in non-leap year",
			anchor: "2026-01-31",
			today:  "2026-01-31",
			rule:   TaskRecurrence{Frequency: "monthly", Interval: 1},
			want:   "2026-02-28",
		},
		{
			name:   "monthly Jan 31 clamps to Feb 29 in leap year",
			anchor: "2024-01-31",
			today:  "2024-01-31",
			rule:   TaskRecurrence{Frequency: "monthly", Interval: 1},
			want:   "2024-02-29",
		},
		{
			name:   "monthly Mar 31 clamps to Apr 30",
			anchor: "2026-03-31",
			today:  "2026-03-31",
			rule:   TaskRecurrence{Frequency: "monthly", Interval: 1},
			want:   "2026-04-30",
		},
		{
			name:   "monthly Jan 31 late completion in early March hits Mar 31",
			anchor: "2026-01-31",
			today:  "2026-03-05",
			rule:   TaskRecurrence{Frequency: "monthly", Interval: 1},
			want:   "2026-03-31",
		},
		{
			name:   "every 2 months late completion preserves 2-month phase",
			anchor: "2026-01-15",
			today:  "2026-04-20",
			rule:   TaskRecurrence{Frequency: "monthly", Interval: 2},
			// Schedule: Jan 15, Mar 15, May 15 -> next after Apr 20 is May 15.
			want: "2026-05-15",
		},

		// Yearly + leap day clamping
		{
			name:   "yearly leap day Feb 29 clamps to Feb 28 in non-leap year",
			anchor: "2024-02-29",
			today:  "2024-02-29",
			rule:   TaskRecurrence{Frequency: "yearly", Interval: 1},
			want:   "2025-02-28",
		},
		{
			name:   "every 4 years on Feb 29 stays Feb 29",
			anchor: "2024-02-29",
			today:  "2024-02-29",
			rule:   TaskRecurrence{Frequency: "yearly", Interval: 4},
			want:   "2028-02-29",
		},
		{
			name:   "yearly leap day late completion skips to next future leap year",
			anchor: "2024-02-29",
			today:  "2027-06-01",
			rule:   TaskRecurrence{Frequency: "yearly", Interval: 1},
			// 2025-02-28, 2026-02-28, 2027-02-28 all passed; 2028 is leap -> 2028-02-29.
			want: "2028-02-29",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := NextOccurrence(tc.anchor, tc.today, tc.rule, tc.weekStart)
			if err != nil {
				t.Fatalf("NextOccurrence(%s, %s, %+v, %q): %v", tc.anchor, tc.today, tc.rule, tc.weekStart, err)
			}
			if got != tc.want {
				t.Fatalf("NextOccurrence(%s, %s, %+v, %q) = %s, want %s", tc.anchor, tc.today, tc.rule, tc.weekStart, got, tc.want)
			}
		})
	}
}

func TestComputeReturnDate(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		nextDue   string
		completed string
		rule      TaskRecurrence
		weekStart string
		want      string
	}{
		{
			name:      "daily hits next-day floor on Sunday weekStart",
			nextDue:   "2026-12-07", // Mon
			completed: "2026-12-06", // Sun
			rule:      TaskRecurrence{Frequency: "daily", Interval: 1},
			weekStart: "sunday",
			// Start of week of Mon Dec 7 (Sunday start) is Sun Dec 6, clamped to next-day floor Dec 7.
			want: "2026-12-07",
		},
		{
			name:      "weekly Sunday due returns Sunday under Sunday weekStart",
			nextDue:   "2026-12-13", // Sun
			completed: "2026-12-06", // Sun
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 1},
			weekStart: "sunday",
			want:      "2026-12-13",
		},
		{
			name:      "weekly Sunday due returns Monday of that week under Monday weekStart",
			nextDue:   "2026-12-13", // Sun
			completed: "2026-12-06", // Sun
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 1},
			weekStart: "monday",
			// Mon-Sun week containing Sun Dec 13 starts Mon Dec 7 (>= next-day floor Dec 7).
			want: "2026-12-07",
		},
		{
			name:      "weekly Wednesday due returns Sunday vs Monday depending on weekStart",
			nextDue:   "2026-12-16", // Wed
			completed: "2026-12-09", // Wed
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 1},
			weekStart: "sunday",
			want:      "2026-12-13", // Sun
		},
		{
			name:      "weekly Wednesday due returns Monday under Monday weekStart",
			nextDue:   "2026-12-16", // Wed
			completed: "2026-12-09", // Wed
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 1},
			weekStart: "monday",
			want:      "2026-12-14", // Mon
		},
		{
			name:      "weekly Wed/Fri next occurrence in same week hits next-day floor",
			nextDue:   "2026-12-11", // Fri
			completed: "2026-12-09", // Wed
			rule:      TaskRecurrence{Frequency: "weekly", Interval: 1, Weekdays: []string{"WE", "FR"}},
			weekStart: "monday",
			// Start of week is Mon Dec 7 (< Thu Dec 10), so next-day floor clamps to Thu Dec 10.
			want: "2026-12-10",
		},
		{
			name:      "monthly default returns at start of week due",
			nextDue:   "2027-01-15", // Fri
			completed: "2026-12-15",
			rule:      TaskRecurrence{Frequency: "monthly", Interval: 1},
			weekStart: "monday",
			want:      "2027-01-11", // Mon
		},
		{
			name:      "monthly show 5 days before due",
			nextDue:   "2027-01-15",
			completed: "2026-12-15",
			rule:      TaskRecurrence{Frequency: "monthly", Interval: 1, ShowDaysBeforeDue: intPtr(5)},
			weekStart: "sunday",
			want:      "2027-01-10",
		},
		{
			name:      "yearly show 14 days before due",
			nextDue:   "2027-03-01",
			completed: "2026-03-01",
			rule:      TaskRecurrence{Frequency: "yearly", Interval: 1, ShowDaysBeforeDue: intPtr(14)},
			weekStart: "sunday",
			want:      "2027-02-15",
		},
		{
			name:      "monthly show 0 days before due returns on due date",
			nextDue:   "2027-01-15",
			completed: "2026-12-15",
			rule:      TaskRecurrence{Frequency: "monthly", Interval: 1, ShowDaysBeforeDue: intPtr(0)},
			weekStart: "sunday",
			want:      "2027-01-15",
		},
		{
			name:      "monthly show 40 days before due clamps to next-day floor",
			nextDue:   "2027-01-15",
			completed: "2026-12-15",
			rule:      TaskRecurrence{Frequency: "monthly", Interval: 1, ShowDaysBeforeDue: intPtr(40)},
			weekStart: "sunday",
			// 2027-01-15 - 40 days = 2026-12-06 < next-day floor 2026-12-16 -> clamped to 2026-12-16.
			want: "2026-12-16",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ComputeReturnDate(tc.nextDue, tc.completed, tc.rule, tc.weekStart)
			if err != nil {
				t.Fatalf("ComputeReturnDate(%s, %s, %+v, %q): %v", tc.nextDue, tc.completed, tc.rule, tc.weekStart, err)
			}
			if got != tc.want {
				t.Fatalf("ComputeReturnDate(%s, %s, %+v, %q) = %s, want %s", tc.nextDue, tc.completed, tc.rule, tc.weekStart, got, tc.want)
			}
		})
	}
}

func TestRecurrenceDSTFloatingClockTimePreserved(t *testing.T) {
	t.Parallel()

	la, err := time.LoadLocation("America/Los_Angeles")
	if err != nil {
		t.Fatalf("LoadLocation: %v", err)
	}

	// Spring-forward: 2026-03-08 (PST -08:00 -> PDT -07:00)
	nextSpring, err := NextOccurrence("2026-03-07", "2026-03-07", TaskRecurrence{Frequency: "daily", Interval: 1}, "sunday")
	if err != nil {
		t.Fatalf("NextOccurrence(spring): %v", err)
	}
	if nextSpring != "2026-03-08" {
		t.Fatalf("nextSpring = %s, want 2026-03-08", nextSpring)
	}
	beforeSpring, err := EvaluateFloatingClockTime("2026-03-07", "09:00", la)
	if err != nil {
		t.Fatalf("EvaluateFloatingClockTime(before spring): %v", err)
	}
	afterSpring, err := EvaluateFloatingClockTime(nextSpring, "09:00", la)
	if err != nil {
		t.Fatalf("EvaluateFloatingClockTime(after spring): %v", err)
	}
	if afterSpring.Hour() != 9 || afterSpring.Minute() != 0 {
		t.Fatalf("spring-forward wall clock = %02d:%02d, want 09:00", afterSpring.Hour(), afterSpring.Minute())
	}
	if diff := afterSpring.Sub(beforeSpring); diff != 23*time.Hour {
		t.Fatalf("spring-forward elapsed = %v, want 23h", diff)
	}

	// Fall-back: 2026-11-01 (PDT -07:00 -> PST -08:00)
	nextFall, err := NextOccurrence("2026-10-31", "2026-10-31", TaskRecurrence{Frequency: "daily", Interval: 1}, "sunday")
	if err != nil {
		t.Fatalf("NextOccurrence(fall): %v", err)
	}
	if nextFall != "2026-11-01" {
		t.Fatalf("nextFall = %s, want 2026-11-01", nextFall)
	}
	beforeFall, err := EvaluateFloatingClockTime("2026-10-31", "09:00", la)
	if err != nil {
		t.Fatalf("EvaluateFloatingClockTime(before fall): %v", err)
	}
	afterFall, err := EvaluateFloatingClockTime(nextFall, "09:00", la)
	if err != nil {
		t.Fatalf("EvaluateFloatingClockTime(after fall): %v", err)
	}
	if afterFall.Hour() != 9 || afterFall.Minute() != 0 {
		t.Fatalf("fall-back wall clock = %02d:%02d, want 09:00", afterFall.Hour(), afterFall.Minute())
	}
	if diff := afterFall.Sub(beforeFall); diff != 25*time.Hour {
		t.Fatalf("fall-back elapsed = %v, want 25h", diff)
	}
}

func TestNextOccurrenceAfterNoMonthEndOrLeapDayDrift(t *testing.T) {
	t.Parallel()

	// Monthly anchored on Jan 31 must clamp to Feb 28 / Apr 30 and bounce back to the 31st.
	monthlyAnchor := "2026-01-31"
	monthlyRule := TaskRecurrence{Frequency: "monthly", Interval: 1}
	wantMonthly := []string{"2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"}
	cur := monthlyAnchor
	for i, want := range wantMonthly {
		next, err := NextOccurrenceAfter(monthlyAnchor, cur, monthlyRule, "sunday")
		if err != nil {
			t.Fatalf("monthly step %d: %v", i+1, err)
		}
		if next != want {
			t.Fatalf("monthly step %d from %s = %s, want %s", i+1, cur, next, want)
		}
		cur = next
	}

	// Yearly anchored on leap day Feb 29 must clamp to Feb 28 in non-leap years and return to Feb 29 in 2028.
	yearlyAnchor := "2024-02-29"
	yearlyRule := TaskRecurrence{Frequency: "yearly", Interval: 1}
	wantYearly := []string{"2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"}
	cur = yearlyAnchor
	for i, want := range wantYearly {
		next, err := NextOccurrenceAfter(yearlyAnchor, cur, yearlyRule, "sunday")
		if err != nil {
			t.Fatalf("yearly step %d: %v", i+1, err)
		}
		if next != want {
			t.Fatalf("yearly step %d from %s = %s, want %s", i+1, cur, next, want)
		}
		cur = next
	}
}
