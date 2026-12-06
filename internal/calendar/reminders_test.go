package calendar

import (
	"strings"
	"testing"
	"time"
)

func TestResolveReminderZone(t *testing.T) {
	t.Parallel()

	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	if got := ResolveReminderZone("America/New_York"); got.String() != ny.String() {
		t.Fatalf("ResolveReminderZone(America/New_York) = %q, want %q", got, ny)
	}
	for _, fallback := range []string{"", "   ", "Local", "Mars/Olympus_Mons"} {
		if got := ResolveReminderZone(fallback); got != time.UTC {
			t.Fatalf("ResolveReminderZone(%q) = %q, want UTC", fallback, got)
		}
	}
}

func TestReminderDetailForOccurrence(t *testing.T) {
	t.Parallel()

	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}

	series := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:series-detail@example.test",
		"DTSTAMP:20270301T000000Z",
		"SUMMARY:Daily Standup",
		"DTSTART:20270313T100000Z",
		"DTEND:20270313T103000Z",
		"RRULE:FREQ=DAILY;COUNT=3",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:series-detail@example.test",
		"DTSTAMP:20270301T000000Z",
		"RECURRENCE-ID:20270314T100000Z",
		"DTSTART:20270315T010000Z",
		"DTEND:20270315T013000Z",
		"SUMMARY:Moved Late Standup",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	// Normal occurrence uses master summary and occurrence date in requested zone.
	summary, date, ok := ReminderDetailForOccurrence(series, "2027-03-13T10:00:00Z", ny)
	if !ok || summary != "Daily Standup" || date != "2027-03-13" {
		t.Fatalf("normal occurrence = (%q, %q, %v), want (Daily Standup, 2027-03-13, true)", summary, date, ok)
	}

	// Detached exception uses overridden summary and moved DTSTART in America/New_York
	// (2027-03-15T01:00:00Z is 2027-03-14 21:00 EDT in New York, 2027-03-15 in UTC).
	summary, date, ok = ReminderDetailForOccurrence(series, "2027-03-14T10:00:00Z", ny)
	if !ok || summary != "Moved Late Standup" || date != "2027-03-14" {
		t.Fatalf("detached occurrence (NY) = (%q, %q, %v), want (Moved Late Standup, 2027-03-14, true)", summary, date, ok)
	}
	summary, date, ok = ReminderDetailForOccurrence(series, "2027-03-14T10:00:00Z", time.UTC)
	if !ok || summary != "Moved Late Standup" || date != "2027-03-15" {
		t.Fatalf("detached occurrence (UTC) = (%q, %q, %v), want (Moved Late Standup, 2027-03-15, true)", summary, date, ok)
	}

	// All-day event preserves calendar date regardless of viewer zone.
	allDay := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:allday-detail@example.test",
		"DTSTAMP:20270301T000000Z",
		"SUMMARY:Garden Day",
		"DTSTART;VALUE=DATE:20270315",
		"DTEND;VALUE=DATE:20270316",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	summary, date, ok = ReminderDetailForOccurrence(allDay, "", ny)
	if !ok || summary != "Garden Day" || date != "2027-03-15" {
		t.Fatalf("all-day event = (%q, %q, %v), want (Garden Day, 2027-03-15, true)", summary, date, ok)
	}
}
