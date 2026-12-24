package calendar_test

import (
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestCalendarRecurringSeriesHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID, "summary": "Night shift", "start": "2027-03-12T02:30",
		"end": "2027-03-12T03:30", "timezone": "America/New_York",
		"recurrence": map[string]any{"frequency": "daily", "count": 4},
	}, "")
	if !event.Recurring || !strings.Contains(event.ICalendar, "RRULE:FREQ=DAILY;COUNT=4") {
		t.Fatalf("expected authored RRULE: %s", event.ICalendar)
	}
	rangePath := calendarOccurrencesPath + "?start=2027-03-12&end=2027-03-18&timezone=America%2FNew_York&limit=2"
	starts := func() []string {
		t.Helper()
		path := rangePath
		var result []string
		for {
			resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			page := apiclient.Decode[pagination.Page[httpapi.CalendarEventResource]](t, body)
			for _, item := range page.Items {
				if item.ID != event.ID || item.EditableStart || !item.Recurring {
					t.Fatalf("expected a guarded occurrence of the series: %+v", item)
				}
				result = append(result, item.Start)
			}
			if page.NextCursor == nil {
				return result
			}
			path = rangePath + "&after=" + *page.NextCursor
		}
	}
	if got, want := starts(), []string{"2027-03-12T07:30:00Z", "2027-03-13T07:30:00Z", "2027-03-14T07:30:00Z", "2027-03-15T06:30:00Z"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("occurrences = %v, want %v", got, want)
	}

	path := calendarEventsPath + "/" + event.ID
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = event.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path+"?scope=series", map[string]any{
		"recurrence": map[string]any{"frequency": "daily", "interval": 2, "until": "2027-03-16"},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	changed := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if !strings.Contains(changed.ICalendar, "RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20270317T035959Z") {
		t.Fatalf("expected inclusive local date in the rule: %s", changed.ICalendar)
	}
	if got, want := starts(), []string{"2027-03-12T07:30:00Z", "2027-03-14T07:30:00Z", "2027-03-16T06:30:00Z"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("edited occurrences = %v, want %v", got, want)
	}
	headers["If-Match"] = changed.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, path+"?scope=series", nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	if got := starts(); len(got) != 0 {
		t.Fatalf("deleted series still has occurrences: %v", got)
	}
}

func TestCalendarRecurrenceTimingEditsHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	for _, tc := range []struct {
		name string
		rule map[string]any
		edit map[string]string
		want string
	}{
		{"end date follows the new zone", map[string]any{"frequency": "daily", "until": "2027-02-22"},
			map[string]string{"timezone": "Asia/Tokyo"}, "RRULE:FREQ=DAILY;UNTIL=20270222T145959Z"},
		{"ordinal follows the new start", map[string]any{"frequency": "monthly", "monthly_by": "weekday"},
			map[string]string{"start": "2027-02-16T09:00", "end": "2027-02-16T10:00"}, "RRULE:FREQ=MONTHLY;BYDAY=3TU"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			event := createCalendarEventHTTP(t, f, map[string]any{
				"calendar_id": cal.ID, "summary": "Roundtable", "start": "2027-02-09T09:00",
				"end": "2027-02-09T10:00", "timezone": "America/New_York", "recurrence": tc.rule,
			}, "")
			headers := apiclient.SameOriginHeaders(f.TI)
			headers["If-Match"] = event.ETag
			path := calendarEventsPath + "/" + event.ID + "?scope=series"
			resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, tc.edit, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 200, "")
			edited := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
			if edited.Recurrence == nil || !strings.Contains(edited.ICalendar, tc.want) {
				t.Fatalf("want editable recurrence with %q: %s", tc.want, edited.ICalendar)
			}
		})
	}
}

func TestCalendarImportedDateOnlyRecurrenceBoundsHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT",
		"UID:date-only-bounds@example.test", "DTSTAMP:20260101T000000Z",
		"DTSTART;TZID=America/New_York:20270301T090000", "SUMMARY:Imported date bounds",
		"RRULE:FREQ=DAILY;UNTIL=20270304;", "EXDATE;VALUE=DATE:20270302",
		"EXDATE:20270303T090000", "END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
	path := calendarOccurrencesPath + "?start=2027-03-01&end=2027-03-07"
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	page := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body)
	var starts []string
	for _, occurrence := range page.Items {
		starts = append(starts, occurrence.Start)
	}
	if want := []string{"2027-03-01T14:00:00Z", "2027-03-04T14:00:00Z"}; page.Incomplete || !reflect.DeepEqual(starts, want) {
		t.Fatalf("occurrences = %v, want %v (incomplete %t)", starts, want, page.Incomplete)
	}
}

func TestCalendarImportedSeriesHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VTIMEZONE", "TZID:America/New_York", "BEGIN:STANDARD",
		"DTSTART:19700101T000000", "TZOFFSETFROM:+0300", "TZOFFSETTO:+0300",
		"END:STANDARD", "END:VTIMEZONE",
		"BEGIN:VEVENT", "UID:imported@example.test", "DTSTAMP:20260101T000000Z",
		"DTSTART;TZID=America/New_York:20270301T090000", "DURATION:PT1H",
		"RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;",
		" BYSETPOS=1;COUNT=3",
		"EXDATE;TZID=America/New_York:20270301T090000,20270503T090000",
		"RDATE;VALUE=PERIOD;TZID=America/New_York:20270408T090000/PT3H,20270409T090000/PT2H",
		"SUMMARY:Imported", "END:VEVENT",
		"BEGIN:VEVENT", "UID:imported@example.test", "DTSTAMP:20260101T000000Z",
		"RECURRENCE-ID;TZID=America/New_York:20270401T090000",
		"DTSTART;TZID=America/New_York:20270402T110000", "SUMMARY:Moved", "END:VEVENT",
		"END:VCALENDAR", "",
	}, "\r\n")
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
	if event.Recurrence != nil || !strings.Contains(event.RecurrenceSummary, "exceptions") {
		t.Fatalf("expected an advanced recurrence summary: %+v", event)
	}
	path := calendarEventsPath + "/" + event.ID
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = event.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path+"?scope=series", map[string]string{"summary": "New title"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	edited := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	wantRaw := strings.Replace(raw, "SUMMARY:Imported", "SUMMARY:New title", 1)
	if edited.ICalendar != wantRaw {
		t.Fatalf("series edit changed unrelated bytes:\n%s", edited.ICalendar)
	}

	rangePath := calendarOccurrencesPath + "?start=2027-03-01&end=2027-06-01"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, rangePath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	got := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body)
	if got.Incomplete || len(got.Items) != 3 {
		t.Fatalf("expected moved instance and added dates, got %s", body)
	}
	for i, want := range []struct{ original, start, end, summary string }{
		{"2027-04-01T06:00:00Z", "2027-04-02T08:00:00Z", "2027-04-02T08:00:00Z", "Moved"},
		{"2027-04-08T06:00:00Z", "2027-04-08T06:00:00Z", "2027-04-08T09:00:00Z", "New title"},
		{"2027-04-09T06:00:00Z", "2027-04-09T06:00:00Z", "2027-04-09T08:00:00Z", "New title"},
	} {
		item := got.Items[i]
		if item.RecurrenceID != want.original || item.Start != want.start || item.End != want.end || item.Summary != want.summary {
			t.Fatalf("occurrence %d = %+v, want %+v", i, item, want)
		}
	}

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, rangePath, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if leaked := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body).Items; len(leaked) != 0 {
		t.Fatalf("another workspace's occurrences leaked: %+v", leaked)
	}

	headers["If-Match"] = edited.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path+"?scope=series", map[string]any{
		"recurrence": map[string]any{"frequency": "daily", "until": "2027-03-02"},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	replaced := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	zoneStart, zoneEnd := strings.Index(raw, "BEGIN:VTIMEZONE"), strings.Index(raw, "END:VTIMEZONE")+len("END:VTIMEZONE")
	if !strings.Contains(replaced.ICalendar, raw[zoneStart:zoneEnd]) ||
		!strings.Contains(replaced.ICalendar, "RRULE:FREQ=DAILY;UNTIL=20270302T205959Z") ||
		strings.Contains(replaced.ICalendar, "RECURRENCE-ID") || strings.Contains(replaced.ICalendar, "EXDATE") ||
		strings.Contains(replaced.ICalendar, "RDATE") {
		t.Fatalf("explicit schedule replacement should retain the imported timezone and clear old exceptions: %s", replaced.ICalendar)
	}
}

func TestCalendarRecurringTimezoneHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID, "summary": "Friday call", "start": "2027-03-12T09:00",
		"end": "2027-03-12T10:00", "timezone": "America/New_York",
		"recurrence": map[string]any{"frequency": "weekly"},
	}, "")
	raw := event.ICalendar
	_, zone, ok := strings.Cut(raw, "BEGIN:VTIMEZONE")
	if !ok {
		t.Fatalf("missing generated VTIMEZONE: %s", raw)
	}
	zone, _, _ = strings.Cut(zone, "END:VTIMEZONE")
	if !strings.Contains(zone, "20270314T020000") || strings.Count(zone, "RRULE:FREQ=YEARLY") != 2 {
		t.Fatalf("open series timezone needs start-year and ongoing transitions, got %d bytes and %d/yearly rules", len(zone), strings.Count(zone, "RRULE:FREQ=YEARLY"))
	}

	// A client that omits the Outpost marker must still get the same
	// transition behavior from the exported observances alone.
	raw = strings.ReplaceAll(raw, event.ID, "round-trip@example.test")
	raw = strings.ReplaceAll(raw, "X-OUTPOST-GENERATED-TIMEZONE:TRUE\r\n", "")
	roundTrip := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
	path := calendarOccurrencesPath + "?start=2052-11-01&end=2052-11-11"
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	page := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body)
	var starts []string
	for _, item := range page.Items {
		if item.ID == roundTrip.ID {
			starts = append(starts, item.Start)
		}
	}
	if want := []string{"2052-11-01T13:00:00Z", "2052-11-08T14:00:00Z"}; page.Incomplete || !reflect.DeepEqual(starts, want) {
		t.Fatalf("exported observances produced %v, want %v (incomplete %t)", starts, want, page.Incomplete)
	}
}

func TestCalendarRecurrencePresetsHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	for _, tc := range []struct {
		name, start, from, to string
		rule                  map[string]any
		want                  []string
	}{
		{"weekdays", "2027-03-12", "2027-03-12", "2027-03-19",
			map[string]any{"frequency": "weekly", "weekdays": []string{"MO", "TU", "WE", "TH", "FR"}, "until": "2027-03-16"},
			[]string{"2027-03-12", "2027-03-15", "2027-03-16"}},
		{"monthly date", "2027-01-31", "2027-02-01", "2027-04-02",
			map[string]any{"frequency": "monthly", "monthly_by": "date"},
			[]string{"2027-03-31"}},
		{"monthly ordinal", "2027-03-14", "2027-04-01", "2027-06-01",
			map[string]any{"frequency": "monthly", "monthly_by": "weekday"},
			[]string{"2027-04-11", "2027-05-09"}},
		{"yearly leap day", "2028-02-29", "2032-02-28", "2032-03-03",
			map[string]any{"frequency": "yearly"},
			[]string{"2032-02-29"}},
		{"custom weeks", "2027-03-15", "2027-03-15", "2027-04-10",
			map[string]any{"frequency": "weekly", "interval": 2, "weekdays": []string{"MO", "WE"}, "count": 4},
			[]string{"2027-03-15", "2027-03-17", "2027-03-29", "2027-03-31"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			event := createCalendarEventHTTP(t, f, map[string]any{
				"calendar_id": cal.ID, "summary": tc.name, "start": tc.start, "recurrence": tc.rule,
			}, "")
			if event.Recurrence == nil {
				t.Fatalf("authored rule is not editable: %+v", event)
			}
			path := calendarOccurrencesPath + "?start=" + tc.from + "&end=" + tc.to + "&timezone=Pacific%2FAuckland"
			resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			page := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body)
			var got []string
			for _, item := range page.Items {
				if item.ID == event.ID {
					got = append(got, item.Start)
					if item.RecurrenceID != item.Start || item.End <= item.Start || len(item.End) != len("2027-03-12") {
						t.Fatalf("expected all-day instance with exclusive date end: %+v", item)
					}
				}
			}
			if page.Incomplete || !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("occurrences = %v, want %v (incomplete %t)", got, tc.want, page.Incomplete)
			}
		})
	}
	// A 370-day window (2027-01-01 to 2028-01-06 exclusive) is accepted and
	// expands both daily and multi-daily (3x/day) series completely without
	// hitting maxOccurrences/maxCandidates.
	daily := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Daily 370",
		"start":       "2027-01-01",
		"recurrence":  map[string]any{"frequency": "daily", "count": 400},
	}, "")
	multiDailyICal := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:multi-daily-370@example.test", "DTSTAMP:20270101T000000Z",
		"SUMMARY:Three Times Daily",
		"DTSTART:20270101T080000Z", "DTEND:20270101T083000Z",
		"RRULE:FREQ=DAILY;BYHOUR=8,14,20",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	multiDaily := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"icalendar":   multiDailyICal,
	}, "")

	var dailyCount, multiDailyCount int
	var anyIncomplete bool
	for after := ""; ; {
		path := calendarOccurrencesPath + "?start=2027-01-01&end=2028-01-06&timezone=UTC&limit=1000"
		if after != "" {
			path += "&after=" + url.QueryEscape(after)
		}
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		page := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body)
		anyIncomplete = anyIncomplete || page.Incomplete
		for _, item := range page.Items {
			switch item.ID {
			case daily.ID:
				dailyCount++
			case multiDaily.ID:
				multiDailyCount++
			}
		}
		if !page.HasMore {
			break
		}
		if page.NextCursor == nil {
			t.Fatalf("missing next_cursor when has_more=true: %+v", page)
		}
		after = *page.NextCursor
	}
	if anyIncomplete || dailyCount != 370 || multiDailyCount != 1110 {
		t.Fatalf("370-day expansion = (daily=%d, multiDaily=%d, incomplete=%t), want (370, 1110, false)",
			dailyCount, multiDailyCount, anyIncomplete)
	}
	// A 371-day window (2027-01-01 to 2028-01-07 exclusive) is rejected.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarOccurrencesPath+"?start=2027-01-01&end=2028-01-07", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_range")
	// Calendar search retains its 93-day bound per ADR-0010.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarSearchPath+"?q=Daily&start=2027-01-01&end=2027-04-05", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_range")
}
