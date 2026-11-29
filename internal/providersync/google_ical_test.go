package providersync

import (
	"strings"
	"testing"
)

func TestGoogleObjectsSeries(t *testing.T) {
	master := GoogleEvent{
		ID: "series", ICalUID: "series@google.com", Summary: "Book club; monthly, \\ shared", Status: "confirmed",
		Start: &GoogleTime{Date: "2027-03-01"}, End: &GoogleTime{Date: "2027-03-02"},
		Recurrence: []string{"RRULE:FREQ=MONTHLY;COUNT=3", "X-INJECT:nope", "RRULE:FREQ=DAILY\r\nATTENDEE:mailto:evil@example.test"},
		Attendees: []GoogleAttendee{
			{Email: "ann@example.test", DisplayName: `Ann "the host"`, ResponseStatus: "declined"},
			{Email: "not an address", ResponseStatus: "accepted"},
			{Email: "room@example.test", Resource: true},
		},
		Reminders: &GoogleReminders{UseDefault: false},
	}
	cancelled := GoogleEvent{ID: "series_20270401", Status: "cancelled", RecurringEventID: "series", OriginalStartTime: &GoogleTime{Date: "2027-04-01"}}
	moved := GoogleEvent{
		ID: "series_20270501", ICalUID: "series@google.com", RecurringEventID: "series", Summary: "Book club (moved)",
		OriginalStartTime: &GoogleTime{Date: "2027-05-01"}, Start: &GoogleTime{Date: "2027-05-02"}, End: &GoogleTime{Date: "2027-05-03"},
	}
	defaults := []GoogleReminder{{Method: "popup", Minutes: 15}}
	objects := GoogleObjects([]GoogleEvent{moved, cancelled, master}, defaults)
	if len(objects) != 1 || objects[0].Href != "series@google.com" {
		t.Fatalf("a series should be one object: %+v", objects)
	}
	data := strings.ReplaceAll(objects[0].Data, "\r\n ", "")
	for _, want := range []string{
		"SUMMARY:Book club\\; monthly\\, \\\\ shared\r\n",
		"RRULE:FREQ=MONTHLY;COUNT=3\r\n",
		"EXDATE;VALUE=DATE:20270401\r\n",
		"RECURRENCE-ID;VALUE=DATE:20270501\r\n",
		`ATTENDEE;CN="Ann the host";ROLE=REQ-PARTICIPANT;PARTSTAT=DECLINED:mailto:ann@example.test` + "\r\n",
		"ATTENDEE;CUTYPE=RESOURCE;ROLE=REQ-PARTICIPANT:mailto:room@example.test\r\n",
	} {
		if !strings.Contains(data, want) {
			t.Errorf("missing %q in:\n%s", want, data)
		}
	}
	for _, unwanted := range []string{"X-INJECT", "evil@example.test", "not an address", "FREQ=DAILY"} {
		if strings.Contains(data, unwanted) {
			t.Errorf("unsafe content %q reached the object:\n%s", unwanted, data)
		}
	}
	// The master asked for no reminders; the moved instance uses the defaults.
	if strings.Count(data, "BEGIN:VALARM") != 1 || !strings.Contains(data, "TRIGGER:-PT15M") {
		t.Errorf("unexpected alarms:\n%s", data)
	}
	// The result does not depend on the order Google listed the pieces in.
	if again := GoogleObjects([]GoogleEvent{master, cancelled, moved}, defaults); again[0].ETag != objects[0].ETag {
		t.Error("the etag depends on listing order")
	}
	if changed := GoogleObjects([]GoogleEvent{master, moved}, defaults); changed[0].ETag == objects[0].ETag {
		t.Error("removing an exception kept the etag")
	}
}

func TestGoogleObjectsWithoutSeries(t *testing.T) {
	invite := GoogleEvent{
		ID: "party_20270320T230000Z", ICalUID: "party@other.example.test", RecurringEventID: "party", Summary: "Party",
		OriginalStartTime: &GoogleTime{DateTime: "2027-03-20T23:00:00Z"},
		Start:             &GoogleTime{DateTime: "2027-03-20T23:00:00Z"}, End: &GoogleTime{DateTime: "2027-03-21T01:00:00Z"},
	}
	objects := GoogleObjects([]GoogleEvent{invite}, nil)
	if len(objects) != 1 || objects[0].Href != GoogleInstancePrefix+invite.ID ||
		!strings.Contains(objects[0].Data, "UID:"+invite.ID+"\r\n") || !strings.Contains(objects[0].Data, "DTSTART:20270320T230000Z\r\n") ||
		strings.Contains(objects[0].Data, "RECURRENCE-ID") {
		t.Fatalf("a lone instance should stand alone: %+v", objects)
	}
	cancelledMaster := GoogleEvent{ID: "gone", ICalUID: "gone@google.com", Status: "cancelled"}
	if objects := GoogleObjects([]GoogleEvent{cancelledMaster, {ID: "gone_1", RecurringEventID: "gone", Summary: "x",
		OriginalStartTime: &GoogleTime{Date: "2027-01-01"}, Start: &GoogleTime{Date: "2027-01-02"}}}, nil); len(objects) != 0 {
		t.Fatalf("a deleted series kept objects: %+v", objects)
	}
	// Two masters importing the same UID keep both events.
	a := GoogleEvent{ID: "a", ICalUID: "shared@example.test", Summary: "A", Start: &GoogleTime{Date: "2027-01-01"}}
	b := GoogleEvent{ID: "b", ICalUID: "shared@example.test", Summary: "B", Start: &GoogleTime{Date: "2027-01-02"}}
	if objects := GoogleObjects([]GoogleEvent{b, a}, nil); len(objects) != 2 || objects[0].Href != "shared@example.test" || objects[1].Href != GoogleInstancePrefix+"b" {
		t.Fatalf("duplicate UIDs: %+v", objects)
	}
}

func TestGoogleTimeZones(t *testing.T) {
	for _, tc := range []struct {
		in       GoogleTime
		fallback string
		params   string
		value    string
	}{
		{GoogleTime{DateTime: "2027-07-01T09:00:00-04:00", TimeZone: "America/New_York"}, "", ";TZID=America/New_York", "20270701T090000"},
		{GoogleTime{DateTime: "2027-07-01T13:00:00Z"}, "Europe/Paris", ";TZID=Europe/Paris", "20270701T150000"},
		{GoogleTime{DateTime: "2027-07-01T13:00:00Z", TimeZone: "Not/AZone"}, "", "", "20270701T130000Z"},
		{GoogleTime{DateTime: "2027-07-01T13:00:00Z", TimeZone: "Evil\r\nZone"}, "", "", "20270701T130000Z"},
	} {
		params, value, ok := googleTime(&tc.in, tc.fallback)
		if !ok || params != tc.params || value != tc.value {
			t.Errorf("googleTime(%+v) = %q %q %v", tc.in, params, value, ok)
		}
	}
}

func TestICalLineFolding(t *testing.T) {
	var out strings.Builder
	writeICalLine(&out, "SUMMARY:"+strings.Repeat("é", 60))
	for _, line := range strings.Split(strings.TrimSuffix(out.String(), "\r\n"), "\r\n") {
		if len(line) > 75 || !strings.HasPrefix(line, "SUMMARY") && !strings.HasPrefix(line, " ") {
			t.Fatalf("bad fold %q", line)
		}
	}
	if strings.ReplaceAll(out.String(), "\r\n ", "") != "SUMMARY:"+strings.Repeat("é", 60)+"\r\n" {
		t.Fatal("folding lost characters")
	}
}
