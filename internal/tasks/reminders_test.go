package tasks

import (
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func strPtr(v string) *string { return &v }

func TestNormalizeReminderValidation(t *testing.T) {
	t.Parallel()

	// Valid timed reminders.
	for _, tc := range []struct {
		name       string
		in         TaskReminderInput
		wantKind   string
		wantOffset int64
		wantHasOff bool
	}{
		{"none clears", TaskReminderInput{Kind: "none"}, ReminderKindNone, 0, false},
		{"empty clears", TaskReminderInput{Kind: ""}, ReminderKindNone, 0, false},
		{"at_time", TaskReminderInput{Kind: "at_time"}, ReminderKindAtTime, 0, false},
		{"minutes_before 15", TaskReminderInput{Kind: "minutes_before", OffsetMinutes: intPtr(15)}, ReminderKindMinutesBefore, 15, true},
		{"days_before default 1d", TaskReminderInput{Kind: "days_before"}, ReminderKindDaysBefore, 1440, true},
		{"days_before explicit 1440", TaskReminderInput{Kind: "days_before", OffsetMinutes: intPtr(1440)}, ReminderKindDaysBefore, 1440, true},
	} {
		t.Run("timed/"+tc.name, func(t *testing.T) {
			kind, off, tm, err := NormalizeReminder(tc.in, true, true)
			if err != nil {
				t.Fatalf("NormalizeReminder(%+v) unexpected error: %v", tc.in, err)
			}
			if kind != tc.wantKind || off.Valid != tc.wantHasOff || (tc.wantHasOff && off.Int64 != tc.wantOffset) || tm.Valid {
				t.Fatalf("got (%q, %+v, %+v), want (%q, valid=%v val=%d, no time)", kind, off, tm, tc.wantKind, tc.wantHasOff, tc.wantOffset)
			}
		})
	}

	// Valid date-only reminders.
	for _, tc := range []struct {
		name     string
		in       TaskReminderInput
		wantKind string
		wantTime string
	}{
		{"on_day default time", TaskReminderInput{Kind: "on_day"}, ReminderKindOnDay, ""},
		{"day_before explicit time", TaskReminderInput{Kind: "day_before", Time: strPtr("08:30")}, ReminderKindDayBefore, "08:30"},
	} {
		t.Run("date_only/"+tc.name, func(t *testing.T) {
			kind, off, tm, err := NormalizeReminder(tc.in, true, false)
			if err != nil {
				t.Fatalf("NormalizeReminder(%+v) unexpected error: %v", tc.in, err)
			}
			if kind != tc.wantKind || off.Valid || tm.String != tc.wantTime || tm.Valid != (tc.wantTime != "") {
				t.Fatalf("got (%q, %+v, %+v), want (%q, no offset, %q)", kind, off, tm, tc.wantKind, tc.wantTime)
			}
		})
	}

	// Invalid combinations.
	for _, tc := range []struct {
		name       string
		in         TaskReminderInput
		hasDueDate bool
		hasDueTime bool
	}{
		{"no due date", TaskReminderInput{Kind: "at_time"}, false, false},
		{"timed kind without due time", TaskReminderInput{Kind: "at_time"}, true, false},
		{"minutes_before missing offset", TaskReminderInput{Kind: "minutes_before"}, true, true},
		{"minutes_before zero offset", TaskReminderInput{Kind: "minutes_before", OffsetMinutes: intPtr(0)}, true, true},
		{"minutes_before negative offset", TaskReminderInput{Kind: "minutes_before", OffsetMinutes: intPtr(-5)}, true, true},
		{"days_before non-day multiple", TaskReminderInput{Kind: "days_before", OffsetMinutes: intPtr(90)}, true, true},
		{"timed with reminder time", TaskReminderInput{Kind: "at_time", Time: strPtr("09:00")}, true, true},
		{"date_only kind on timed task", TaskReminderInput{Kind: "on_day"}, true, true},
		{"date_only with offset", TaskReminderInput{Kind: "on_day", OffsetMinutes: intPtr(15)}, true, false},
		{"date_only bad time", TaskReminderInput{Kind: "on_day", Time: strPtr("25:00")}, true, false},
		{"unknown kind", TaskReminderInput{Kind: "weekly"}, true, true},
	} {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			if _, _, _, err := NormalizeReminder(tc.in, tc.hasDueDate, tc.hasDueTime); !errors.Is(err, ErrValidation) {
				t.Fatalf("NormalizeReminder(%+v) err = %v, want ErrValidation", tc.in, err)
			}
		})
	}
}

func TestDefaultReminderColumns(t *testing.T) {
	t.Parallel()

	defaults := ReminderDefaults{
		TimedReminder:    "15m",
		DateReminder:     "day_before",
		DateReminderTime: "08:15",
	}

	kind, off, tm := DefaultReminderColumns(defaults, true, true)
	if kind != ReminderKindMinutesBefore || !off.Valid || off.Int64 != 15 || tm.Valid {
		t.Fatalf("timed default = (%q, %+v, %+v), want minutes_before 15", kind, off, tm)
	}

	kind, off, tm = DefaultReminderColumns(defaults, true, false)
	if kind != ReminderKindDayBefore || off.Valid || tm.Valid {
		t.Fatalf("date-only default = (%q, %+v, %+v), want day_before with nil time (tracks pref)", kind, off, tm)
	}

	kind, off, tm = DefaultReminderColumns(ReminderDefaults{}, true, true)
	if kind != ReminderKindAtTime || off.Valid || tm.Valid {
		t.Fatalf("zero defaults timed = (%q, %+v, %+v), want at_time", kind, off, tm)
	}

	kind, off, tm = DefaultReminderColumns(ReminderDefaults{}, true, false)
	if kind != ReminderKindNone || off.Valid || tm.Valid {
		t.Fatalf("zero defaults date-only = (%q, %+v, %+v), want none", kind, off, tm)
	}

	kind, off, tm = DefaultReminderColumns(defaults, false, false)
	if kind != ReminderKindNone || off.Valid || tm.Valid {
		t.Fatalf("undated task = (%q, %+v, %+v), want none", kind, off, tm)
	}
}

func TestEvaluateTaskReminderDueAtDSTAndDateOnly(t *testing.T) {
	t.Parallel()

	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatalf("load America/New_York: %v", err)
	}

	// 2027-03-14 is US spring-forward day (02:00 EST -> 03:00 EDT).
	// 1. Timed at_time: 2027-03-14 10:00 EDT == 14:00:00Z.
	at, ok := EvaluateTaskReminderDueAt(sqlcgen.Task{
		DueDate:      sql.NullString{String: "2027-03-14", Valid: true},
		DueTime:      sql.NullString{String: "10:00", Valid: true},
		ReminderKind: ReminderKindAtTime,
	}, ny, "09:00")
	want := time.Date(2027, 3, 14, 14, 0, 0, 0, time.UTC)
	if !ok || !at.Equal(want) {
		t.Fatalf("at_time = (%v, %v), want (%v, true)", at, ok, want)
	}

	// 2. Timed minutes_before across spring-forward: 03:10 EDT (07:10Z) - 15m == 06:55Z (01:55 EST).
	at, ok = EvaluateTaskReminderDueAt(sqlcgen.Task{
		DueDate:               sql.NullString{String: "2027-03-14", Valid: true},
		DueTime:               sql.NullString{String: "03:10", Valid: true},
		ReminderKind:          ReminderKindMinutesBefore,
		ReminderOffsetMinutes: sql.NullInt64{Int64: 15, Valid: true},
	}, ny, "09:00")
	want = time.Date(2027, 3, 14, 6, 55, 0, 0, time.UTC)
	if !ok || !at.Equal(want) {
		t.Fatalf("minutes_before across DST = (%v, %v), want (%v, true)", at, ok, want)
	}

	// 3. Timed days_before across DST: 1 day before 2027-03-15 09:00 EDT is 2027-03-14 09:00 EDT (13:00Z),
	//    and 1 day before 2027-03-14 09:00 EDT is 2027-03-13 09:00 EST (14:00Z)!
	at, ok = EvaluateTaskReminderDueAt(sqlcgen.Task{
		DueDate:               sql.NullString{String: "2027-03-14", Valid: true},
		DueTime:               sql.NullString{String: "09:00", Valid: true},
		ReminderKind:          ReminderKindDaysBefore,
		ReminderOffsetMinutes: sql.NullInt64{Int64: 1440, Valid: true},
	}, ny, "09:00")
	want = time.Date(2027, 3, 13, 14, 0, 0, 0, time.UTC)
	if !ok || !at.Equal(want) {
		t.Fatalf("days_before across DST = (%v, %v), want (%v, true)", at, ok, want)
	}

	// 4. Date-only day_before using preference clock time 08:30:
	//    2027-03-15 day_before -> 2027-03-14 08:30 EDT == 12:30:00Z.
	at, ok = EvaluateTaskReminderDueAt(sqlcgen.Task{
		DueDate:      sql.NullString{String: "2027-03-15", Valid: true},
		ReminderKind: ReminderKindDayBefore,
	}, ny, "08:30")
	want = time.Date(2027, 3, 14, 12, 30, 0, 0, time.UTC)
	if !ok || !at.Equal(want) {
		t.Fatalf("date-only day_before = (%v, %v), want (%v, true)", at, ok, want)
	}

	// 5. Date-only on_day with explicit per-task reminder_time overriding pref:
	//    2027-03-14 07:45 EDT == 11:45:00Z.
	at, ok = EvaluateTaskReminderDueAt(sqlcgen.Task{
		DueDate:      sql.NullString{String: "2027-03-14", Valid: true},
		ReminderKind: ReminderKindOnDay,
		ReminderTime: sql.NullString{String: "07:45", Valid: true},
	}, ny, "09:00")
	want = time.Date(2027, 3, 14, 11, 45, 0, 0, time.UTC)
	if !ok || !at.Equal(want) {
		t.Fatalf("date-only on_day override = (%v, %v), want (%v, true)", at, ok, want)
	}

	// 6. ReminderKindNone returns ok=false.
	if _, ok := EvaluateTaskReminderDueAt(sqlcgen.Task{
		DueDate:      sql.NullString{String: "2027-03-14", Valid: true},
		DueTime:      sql.NullString{String: "10:00", Valid: true},
		ReminderKind: ReminderKindNone,
	}, ny, "09:00"); ok {
		t.Fatal("expected ReminderKindNone to return ok=false")
	}
}
