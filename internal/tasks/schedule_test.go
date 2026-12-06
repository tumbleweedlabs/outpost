package tasks

import (
	"database/sql"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestEvaluateFloatingClockTime(t *testing.T) {
	t.Parallel()

	la, err := time.LoadLocation("America/Los_Angeles")
	if err != nil {
		t.Fatalf("load LA location: %v", err)
	}
	tokyo, err := time.LoadLocation("Asia/Tokyo")
	if err != nil {
		t.Fatalf("load Tokyo location: %v", err)
	}

	// Same floating clock time "17:00" on 2026-12-06 stays 17:00 local in every timezone.
	gotLA, err := EvaluateFloatingClockTime("2026-12-06", "17:00", la)
	if err != nil {
		t.Fatalf("EvaluateFloatingClockTime LA: %v", err)
	}
	if gotLA.Hour() != 17 || gotLA.Minute() != 0 || gotLA.Format("2006-01-02") != "2026-12-06" {
		t.Fatalf("LA wall time = %v, want 2026-12-06 17:00 PST", gotLA)
	}
	if wantUTC := time.Date(2026, 12, 7, 1, 0, 0, 0, time.UTC); !gotLA.UTC().Equal(wantUTC) {
		t.Fatalf("LA UTC instant = %v, want %v", gotLA.UTC(), wantUTC)
	}

	gotTokyo, err := EvaluateFloatingClockTime("2026-12-06", "17:00", tokyo)
	if err != nil {
		t.Fatalf("EvaluateFloatingClockTime Tokyo: %v", err)
	}
	if gotTokyo.Hour() != 17 || gotTokyo.Minute() != 0 || gotTokyo.Format("2006-01-02") != "2026-12-06" {
		t.Fatalf("Tokyo wall time = %v, want 2026-12-06 17:00 JST", gotTokyo)
	}
	if wantUTC := time.Date(2026, 12, 6, 8, 0, 0, 0, time.UTC); !gotTokyo.UTC().Equal(wantUTC) {
		t.Fatalf("Tokyo UTC instant = %v, want %v", gotTokyo.UTC(), wantUTC)
	}

	// Across DST boundary (America/Los_Angeles: PST -08:00 in Jan vs PDT -07:00 in Jul),
	// floating "17:00" stays 17:00 local wall clock in both seasons.
	winter, err := EvaluateFloatingClockTime("2026-01-15", "17:00", la)
	if err != nil {
		t.Fatalf("winter: %v", err)
	}
	summer, err := EvaluateFloatingClockTime("2026-07-15", "17:00", la)
	if err != nil {
		t.Fatalf("summer: %v", err)
	}
	if winter.Hour() != 17 || summer.Hour() != 17 {
		t.Fatalf("DST drift: winter=%v summer=%v", winter, summer)
	}
	_, winterOff := winter.Zone()
	_, summerOff := summer.Zone()
	if winterOff == summerOff {
		t.Fatalf("expected different UTC offsets across DST: winter=%d summer=%d", winterOff, summerOff)
	}

	// Empty time evaluates to local midnight 00:00.
	dateOnly, err := EvaluateFloatingClockTime("2026-12-06", "", la)
	if err != nil {
		t.Fatalf("dateOnly: %v", err)
	}
	if dateOnly.Hour() != 0 || dateOnly.Minute() != 0 || dateOnly.Format("2006-01-02") != "2026-12-06" {
		t.Fatalf("dateOnly = %v, want local midnight", dateOnly)
	}

	// Invalid date or time returns ErrValidation.
	if _, err := EvaluateFloatingClockTime("2026-13-01", "17:00", la); err == nil {
		t.Fatal("expected error for invalid date")
	}
	if _, err := EvaluateFloatingClockTime("2026-12-06", "25:00", la); err == nil {
		t.Fatal("expected error for invalid time")
	}
}

func TestScheduleVisibilityHelpers(t *testing.T) {
	t.Parallel()

	la, err := time.LoadLocation("America/Los_Angeles")
	if err != nil {
		t.Fatalf("load LA: %v", err)
	}

	// Future start_date hides open task from Board and shows in Upcoming.
	futureStart := sqlcgen.Task{
		StartDate: sql.NullString{String: "2026-12-08", Valid: true},
		UpdatedAt: "2026-12-06T18:00:00.000000Z",
	}
	if !IsUpcomingTask(futureStart, "2026-12-06") {
		t.Fatal("expected task with start_date=2026-12-08 to be upcoming on 2026-12-06")
	}
	if show := EffectiveShowDate(futureStart, "2026-12-06"); show != "2026-12-08" {
		t.Fatalf("EffectiveShowDate = %q, want 2026-12-08", show)
	}

	// On its start_date (2026-12-08), it leaves Upcoming and is a fresh arrival at top of Column.
	if IsUpcomingTask(futureStart, "2026-12-08") {
		t.Fatal("expected task to leave upcoming on its start_date")
	}
	if arrived, date := FreshArrivalDate(futureStart, "2026-12-08", la); !arrived || date != "2026-12-08" {
		t.Fatalf("FreshArrivalDate on start_date = (%v, %q), want (true, 2026-12-08)", arrived, date)
	}

	// Once updated/reordered on or after its start_date, it is no longer pinned as a fresh arrival.
	reordered := futureStart
	reordered.UpdatedAt = "2026-12-08T16:00:00.000000Z" // 08:00 local on 2026-12-08 in LA
	if arrived, _ := FreshArrivalDate(reordered, "2026-12-08", la); arrived {
		t.Fatal("expected reordered task on start_date not to be pinned as fresh arrival")
	}

	// Finished recurring task waiting to return shows in Upcoming under return_date.
	waitingReturn := sqlcgen.Task{
		CompletedAt: sql.NullString{String: "2026-12-06T18:00:00.000000Z", Valid: true},
		ReturnDate:  sql.NullString{String: "2026-12-14", Valid: true},
	}
	if !IsUpcomingTask(waitingReturn, "2026-12-06") {
		t.Fatal("expected completed recurring task with future return_date to be upcoming")
	}
	if show := EffectiveShowDate(waitingReturn, "2026-12-06"); show != "2026-12-14" {
		t.Fatalf("EffectiveShowDate = %q, want 2026-12-14", show)
	}
}
