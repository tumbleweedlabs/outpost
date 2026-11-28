package app_test

import (
	"bytes"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

func TestCalendarOccurrenceMutationsHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": scopedCalendarFixture(
		"UID:occurrence-scope@example.test", "DTSTART;VALUE=DATE:20270301", "DTEND;VALUE=DATE:20270302",
		"RRULE:FREQ=DAILY;COUNT=4", "SUMMARY:Workshop", "X-KEPT;VALUE=TEXT:Original",
		"BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Reminder", "END:VALARM",
	)}, "")
	path := scopedEventPath(event.ID, "occurrence", "2027-03-02")
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{"summary": "Edit this"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 428, "precondition_required")
	headers["If-Match"] = event.ETag
	for _, method := range []string{http.MethodPatch, http.MethodDelete} {
		resp, body = doJSONReq(t, f.ti, method, path, map[string]string{"summary": "Edit this"}, f.bobCookie, headers)
		assertAccountStatus(t, resp, body, 404, "not_found")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{"summary": "Moved", "start": "2027-03-05"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	first := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if first.ID != event.ID || strings.Count(first.ICalendar, "BEGIN:VALARM") != 2 ||
		strings.Count(first.ICalendar, "X-KEPT;VALUE=TEXT:Original") != 2 {
		t.Fatalf("the edit must preserve the original object and copy untouched fields to the override: %s", first.ICalendar)
	}
	assertScopedStarts(t, f, []string{
		"2027-03-01/2027-03-01/Workshop", "2027-03-02/2027-03-05/Moved",
		"2027-03-03/2027-03-03/Workshop", "2027-03-04/2027-03-04/Workshop",
	})
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 412, "precondition_failed")

	headers["If-Match"] = first.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{"location": "Studio"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	second := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if strings.Count(second.ICalendar, "RECURRENCE-ID;VALUE=DATE:20270302") != 1 ||
		!strings.Contains(second.ICalendar, "DTEND;VALUE=DATE:20270306") ||
		!strings.Contains(second.ICalendar, "LOCATION:Studio") {
		t.Fatalf("editing an override must keep the recurrence ID, moved end and unchanged fields: %s", second.ICalendar)
	}
	headers["If-Match"] = second.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	after := readScopedEvent(t, f, event.ID)
	if !strings.Contains(after.ICalendar, "EXDATE;VALUE=DATE:20270302") || strings.Contains(after.ICalendar, "RECURRENCE-ID") {
		t.Fatalf("expected an exclusion in place of the override: %s", after.ICalendar)
	}
	headers["If-Match"] = after.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 404, "occurrence_not_found")
	assertScopedStarts(t, f, []string{
		"2027-03-01/2027-03-01/Workshop", "2027-03-03/2027-03-03/Workshop", "2027-03-04/2027-03-04/Workshop",
	})
}

func TestCalendarSplitSeriesCountAndExceptionsHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": scopedCalendarFixture(
		"UID:count-split@example.test", "DTSTART;VALUE=DATE:20270301", "RRULE:FREQ=DAILY;COUNT=7",
		"SUMMARY:Workshop", "EXDATE;VALUE=DATE:20270302,20270305", "RDATE;VALUE=DATE:20270228,20270308",
		"END:VEVENT", "BEGIN:VEVENT", "UID:count-split@example.test", "DTSTAMP:20260101T000000Z",
		"RECURRENCE-ID;VALUE=DATE:20270303", "DTSTART;VALUE=DATE:20270312", "SUMMARY:Past moved later",
		"END:VEVENT", "BEGIN:VEVENT", "UID:count-split@example.test", "DTSTAMP:20260101T000000Z",
		"RECURRENCE-ID;VALUE=DATE:20270306", "DTSTART;VALUE=DATE:20270303", "SUMMARY:Future moved earlier",
	)}, "")
	since := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	setup := readDAVSetup(t, f.ti, f.aliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	collection := principal.Path + "calendars/" + cal.Slug + "/"
	credential, _ := f.createAppPassword(t, f.aliceCookie, "Calendar client", "")
	path := scopedEventPath(event.ID, "following", "2027-03-04")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = event.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{"summary": "New", "calendar_id": "cal_018e44e2-1996-7cc0-8ead-2c3ea2bb0fb3"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 404, "not_found")
	if unchanged := readScopedEvent(t, f, event.ID); unchanged.ETag != event.ETag || unchanged.ICalendar != event.ICalendar {
		t.Fatalf("failed split changed the series: %+v", unchanged)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{"summary": "New"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	future := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	past := readScopedEvent(t, f, event.ID)
	if future.ID == past.ID || future.ETag != resp.Header.Get("ETag") || past.ETag == event.ETag {
		t.Fatalf("split must change the past ETag and create a distinct event: past=%+v future=%+v", past, future)
	}
	for _, check := range []struct {
		raw  string
		want []string
	}{
		{past.ICalendar, []string{"RRULE:FREQ=DAILY;UNTIL=20270303", "UID:count-split@example.test",
			"EXDATE;VALUE=DATE:20270302", "RDATE;VALUE=DATE:20270228", "RECURRENCE-ID;VALUE=DATE:20270303"}},
		{future.ICalendar, []string{"RRULE:FREQ=DAILY;COUNT=4", "UID:" + future.ID,
			"DTSTART;VALUE=DATE:20270304", "EXDATE;VALUE=DATE:20270305", "RDATE;VALUE=DATE:20270308", "RECURRENCE-ID;VALUE=DATE:20270306"}},
	} {
		for _, want := range check.want {
			if !strings.Contains(check.raw, want+"\r\n") {
				t.Fatalf("split export is missing %q:\n%s", want, check.raw)
			}
		}
	}
	if strings.Contains(future.ICalendar, "UID:count-split@example.test") || strings.Count(future.ICalendar, "UID:"+future.ID) != 2 {
		t.Fatalf("future master and override should share a fresh UID: %s", future.ICalendar)
	}
	deltaPath := "/api/v1/sync/changes?pillars=calendar&since=" + strconv.FormatInt(since, 10)
	resp, body = doJSONReq(t, f.ti, http.MethodGet, deltaPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	changes := decodeIsolation[httpapi.SyncChangesResponseBody](t, body).Items
	if len(changes) != 2 || changes[0].ResourceID != past.ID || changes[1].ResourceID != future.ID {
		t.Fatalf("expected only the two committed Calendar upserts: %s", body)
	}
	beforeConflict := body
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{"summary": "Duplicate branch"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 412, "precondition_failed")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, deltaPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if !bytes.Equal(body, beforeConflict) {
		t.Fatalf("stale split changed Workspace history: %s", body)
	}
	for _, event := range []httpapi.CalendarEventDocument{past, future} {
		got := readScopedEvent(t, f, event.ID)
		if got.ETag != event.ETag || got.ICalendar != event.ICalendar {
			t.Fatalf("stale split changed event %s", event.ID)
		}
	}
	for _, event := range []httpapi.CalendarEventDocument{past, future} {
		response, raw := davRequest(t, f.ti, http.MethodGet, collection+event.ID+".ics", "", setup.Username, credential.Password, nil)
		assertDAVStatus(t, response, raw, 200)
		if response.Header.Get("ETag") != event.ETag || raw != event.ICalendar {
			t.Fatalf("DAV GET did not return the stored split object: %s", raw)
		}
		response, raw = davRequest(t, f.ti, http.MethodPut, collection+event.ID+".ics", raw, setup.Username, credential.Password,
			map[string]string{"If-Match": event.ETag})
		assertDAVStatus(t, response, raw, 204)
	}
	want := []string{
		"2027-02-28/2027-02-28/Workshop", "2027-03-01/2027-03-01/Workshop", "2027-03-03/2027-03-12/Past moved later",
		"2027-03-04/2027-03-04/New", "2027-03-06/2027-03-03/Future moved earlier", "2027-03-07/2027-03-07/New", "2027-03-08/2027-03-08/New",
	}
	assertScopedStarts(t, f, want)
	assertScopedStarts(t, f, want)
}

func TestCalendarSplitSeriesAfterAnEarlierExclusionHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID, "summary": "Morning", "start": "2027-03-01T09:00",
		"end": "2027-03-01T10:00", "timezone": "America/New_York",
		"recurrence": map[string]any{"frequency": "daily", "count": 5},
	}, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = event.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodDelete,
		scopedEventPath(event.ID, "occurrence", "2027-03-02T14:00:00Z"), nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")

	headers["If-Match"] = readScopedEvent(t, f, event.ID).ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch,
		scopedEventPath(event.ID, "following", "2027-03-04T14:00:00Z"),
		map[string]string{"start": "2027-03-06T09:00", "summary": "Moved"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	future := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	past := readScopedEvent(t, f, event.ID)
	if !strings.Contains(past.ICalendar, "EXDATE;TZID=America/New_York:20270302T090000") ||
		strings.Contains(future.ICalendar, "EXDATE") ||
		!strings.Contains(future.ICalendar, "RRULE:FREQ=DAILY;COUNT=2") {
		t.Fatalf("expected the exclusion in the past half and two shifted future occurrences:\n%s\n%s", past.ICalendar, future.ICalendar)
	}
	assertScopedStarts(t, f, []string{
		"2027-03-01T14:00:00Z/2027-03-01T14:00:00Z/Morning",
		"2027-03-03T14:00:00Z/2027-03-03T14:00:00Z/Morning",
		"2027-03-06T14:00:00Z/2027-03-06T14:00:00Z/Moved",
		"2027-03-07T14:00:00Z/2027-03-07T14:00:00Z/Moved",
	})
}

func TestCalendarSplitSeriesUntilAcrossDSTHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID, "summary": "Morning", "start": "2027-03-12T09:00",
		"end": "2027-03-12T10:00", "timezone": "America/New_York",
		"recurrence": map[string]any{"frequency": "daily", "until": "2027-03-16"},
	}, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = event.ETag
	path := scopedEventPath(event.ID, "following", "2027-03-14T13:00:00Z")
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{"start": "2027-03-14T11:00", "summary": "Later"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	future := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	past := readScopedEvent(t, f, event.ID)
	if !strings.Contains(past.ICalendar, "RRULE:FREQ=DAILY;UNTIL=20270313T140000Z") ||
		!strings.Contains(future.ICalendar, "RRULE:FREQ=DAILY;UNTIL=20270317T035959Z") ||
		!strings.Contains(future.ICalendar, "DTEND;TZID=America/New_York:20270314T120000") {
		t.Fatalf("expected inclusive UTC limits and preservation of duration:\n%s\n%s", past.ICalendar, future.ICalendar)
	}
	headers["If-Match"] = future.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, scopedEventPath(future.ID, "following", "2027-03-15T15:00:00Z"), nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	assertScopedStarts(t, f, []string{
		"2027-03-12T14:00:00Z/2027-03-12T14:00:00Z/Morning",
		"2027-03-13T14:00:00Z/2027-03-13T14:00:00Z/Morning",
		"2027-03-14T15:00:00Z/2027-03-14T15:00:00Z/Later",
	})
	headers["If-Match"] = readScopedEvent(t, f, future.ID).ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, scopedEventPath(future.ID, "following", "2027-03-14T15:00:00Z"), nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+future.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 404, "not_found")
}

func scopedCalendarFixture(eventLines ...string) string {
	lines := []string{"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "DTSTAMP:20260101T000000Z"}
	lines = append(lines, eventLines...)
	lines = append(lines, "END:VEVENT", "END:VCALENDAR", "")
	return strings.Join(lines, "\r\n")
}

func scopedEventPath(id, scope, recurrenceID string) string {
	query := url.Values{"scope": {scope}, "recurrence_id": {recurrenceID}}
	return calendarEventsPath + "/" + id + "?" + query.Encode()
}

func readScopedEvent(t *testing.T, f isolationFixture, id string) httpapi.CalendarEventDocument {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+id, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.CalendarEventDocument](t, body)
}

func assertScopedStarts(t *testing.T, f isolationFixture, want []string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarOccurrencesPath+"?start=2027-02-25&end=2027-03-20", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	page := decodeIsolation[httpapi.CalendarOccurrencePage](t, body)
	var got []string
	for _, occurrence := range page.Items {
		got = append(got, occurrence.RecurrenceID+"/"+occurrence.Start+"/"+occurrence.Summary)
	}
	slices.Sort(got)
	slices.Sort(want)
	if page.Incomplete || !slices.Equal(got, want) {
		t.Fatalf("occurrences = %v, want %v (incomplete %t)", got, want, page.Incomplete)
	}
}

func TestCalendarSplitSeriesImportedRangeHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": scopedCalendarFixture(
		"UID:range-split@example.test", "DTSTART:20270301T090000", "DURATION:PT1H",
		"RRULE:FREQ=DAILY;COUNT=6", "SUMMARY:Original", "EXDATE:20270303T090000",
		"END:VEVENT", "BEGIN:VEVENT", "UID:range-split@example.test", "DTSTAMP:20260101T000000Z",
		"RECURRENCE-ID;RANGE=THISANDFUTURE:20270302T090000", "DTSTART:20270302T110000",
		"DURATION:PT2H", "SUMMARY:Range", "X-LEGACY:Kept",
		"END:VEVENT", "BEGIN:VEVENT", "UID:range-split@example.test", "DTSTAMP:20260101T000000Z",
		"RECURRENCE-ID:20270305T090000", "DTSTART:20270305T130000", "SUMMARY:Exact",
	)}, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = event.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(event.ID, "occurrence", "2027-03-02T09:00:00"),
		map[string]string{"summary": "One only"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	changed := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if !strings.Contains(changed.ICalendar, "RECURRENCE-ID;RANGE=THISANDFUTURE:20270304T090000") {
		t.Fatalf("expected range to continue after the edited occurrence and exclusion: %s", changed.ICalendar)
	}
	headers["If-Match"] = changed.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(event.ID, "following", "2027-03-05T09:00:00"),
		map[string]string{"summary": "New"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	future := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if !strings.Contains(future.ICalendar, "RECURRENCE-ID;RANGE=THISANDFUTURE:20270306T090000") ||
		!strings.Contains(future.ICalendar, "X-LEGACY:Kept") {
		t.Fatalf("expected imported range semantics to continue beyond the exact override: %s", future.ICalendar)
	}
	assertScopedStarts(t, f, []string{
		"2027-03-01T09:00:00/2027-03-01T09:00:00/Original",
		"2027-03-02T09:00:00/2027-03-02T11:00:00/One only",
		"2027-03-04T09:00:00/2027-03-04T11:00:00/Range",
		"2027-03-05T09:00:00/2027-03-05T13:00:00/New",
		"2027-03-06T09:00:00/2027-03-06T11:00:00/New",
	})
}

func TestCalendarSplitSeriesAdvancedClockEditHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": scopedCalendarFixture(
		"UID:advanced-clock@example.test", "DTSTART:20270301T090000Z", "DURATION:PT1H",
		"RRULE;X-CUSTOM=YES:FREQ=DAILY;UNTIL=20270305T090000Z", "SUMMARY:Original",
		"EXDATE:20270303T090000Z", "RDATE;VALUE=PERIOD:20270307T090000Z/20270307T120000Z",
		"END:VEVENT", "BEGIN:VEVENT", "UID:advanced-clock@example.test", "DTSTAMP:20260101T000000Z",
		"RECURRENCE-ID:20270304T090000Z", "DTSTART:20270304T130000Z", "SUMMARY:Moved",
	)}, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = event.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, scopedEventPath(event.ID, "following", "2027-03-02T09:00:00Z"),
		map[string]string{"start": "2027-03-02T10:00", "summary": "Later"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	future := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	for _, line := range []string{
		"RRULE;X-CUSTOM=YES:FREQ=DAILY;UNTIL=20270305T100000Z",
		"EXDATE:20270303T100000Z", "RDATE;VALUE=PERIOD:20270307T100000Z/20270307T130000Z",
		"RECURRENCE-ID:20270304T100000Z",
	} {
		if !strings.Contains(future.ICalendar, line+"\r\n") {
			t.Fatalf("expected shifted exception or limit %q: %s", line, future.ICalendar)
		}
	}
	assertScopedStarts(t, f, []string{
		"2027-03-01T09:00:00Z/2027-03-01T09:00:00Z/Original",
		"2027-03-02T10:00:00Z/2027-03-02T10:00:00Z/Later",
		"2027-03-04T10:00:00Z/2027-03-04T13:00:00Z/Moved",
		"2027-03-05T10:00:00Z/2027-03-05T10:00:00Z/Later",
		"2027-03-07T10:00:00Z/2027-03-07T10:00:00Z/Later",
	})
}
