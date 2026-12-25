package calendar_test

import (
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func reminderPath(from, through, zone string) string {
	return remindersPath + "?" + (url.Values{
		"from": {from}, "through": {through}, "timezone": {zone}, "limit": {"1"},
	}).Encode()
}

func TestCalendarAlarmOffsetsHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	editable := "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER;RELATED=START:-PT15M\r\nDESCRIPTION:Folded display\r\n description\r\nX-APPLE-LOCAL:KEEP\r\nEND:VALARM\r\n"
	opaque := "BEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER;VALUE=DATE-TIME:20270312T180000Z\r\nATTACH:CID:sound@example.test\r\nEND:VALARM\r\n"
	source := strings.Replace(gardenEvent, "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\n", opaque+editable, 1)
	event := createCalendarEventHTTP(t, f, map[string]any{"calendar_id": cal.ID, "icalendar": source}, "")
	if event.ICalendar != source || event.OtherAlarms != 1 || !reflect.DeepEqual(event.AlarmOffsets, []calendar.AlarmOffset{{Position: 2, MinutesBefore: 15}}) {
		t.Fatalf("wrong projection of imported alarms: %+v", event)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	path := calendarEventsPath + "/" + event.ID
	patch := func(current httpapi.CalendarEventDocument, data map[string]any) httpapi.CalendarEventDocument {
		t.Helper()
		headers["If-Match"] = current.ETag
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, data, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, 200, "")
		return apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	}

	renamed := patch(event, map[string]any{"summary": "Garden planning"})
	if !strings.Contains(renamed.ICalendar, opaque+editable) {
		t.Fatalf("unrelated edit changed VALARM bytes: %s", renamed.ICalendar)
	}
	headers["If-Match"] = renamed.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]any{
		"alarm_offsets": []map[string]int{{"position": 1, "minutes_before": 45}},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_event")

	updated := patch(renamed, map[string]any{"alarm_offsets": []map[string]int{
		{"position": 2, "minutes_before": 45}, {"minutes_before": 0},
	}})
	if !strings.Contains(updated.ICalendar, opaque+strings.Replace(editable, "-PT15M", "-PT45M", 1)) ||
		!strings.Contains(updated.ICalendar, "TRIGGER:PT0M\r\nDESCRIPTION:Garden planning") {
		t.Fatalf("alarm edit changed unrelated native data: %s", updated.ICalendar)
	}
	setup := readDAVSetup(t, f.TI, f.AliceCookie)
	credential, _ := createAppPassword(t, f, f.AliceCookie, "Native alarm sync", "")
	davPath := "/dav/" + setup.Username + "/calendars/" + cal.Slug + "/" + event.ID + ".ics"
	davResponse, davRaw := davRequest(t, f.TI, http.MethodGet, davPath, "", setup.Username, credential.Password, nil)
	assertDAVStatus(t, davResponse, davRaw, 200)
	if davRaw != updated.ICalendar {
		t.Fatalf("DAV response diverged from edited canonical data: %s", davRaw)
	}

	cleared := patch(updated, map[string]any{"alarm_offsets": []any{}})
	if len(cleared.AlarmOffsets) != 0 || cleared.OtherAlarms != 1 ||
		!strings.Contains(cleared.ICalendar, opaque) || strings.Count(cleared.ICalendar, "BEGIN:VALARM") != 1 {
		t.Fatalf("clear removed more than editable offsets: %+v", cleared)
	}
}

func TestCalendarFollowingAlarmEditPreservesDetachedAlarmHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID,
		"icalendar": scopedCalendarFixture(
			"UID:split-reminders@example.test", "DTSTART:20270301T090000Z", "RRULE:FREQ=DAILY;COUNT=4",
			"SUMMARY:Workshop", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Master alarm", "END:VALARM",
			"END:VEVENT", "BEGIN:VEVENT", "UID:split-reminders@example.test", "DTSTAMP:20260101T000000Z",
			"RECURRENCE-ID:20270303T090000Z", "DTSTART:20270303T100000Z", "SUMMARY:Moved",
			"BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT5M", "DESCRIPTION:Detached alarm", "END:VALARM",
		)}, "")
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = event.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch,
		scopedEventPath(event.ID, "following", "2027-03-03T09:00:00Z"),
		map[string]any{"alarm_offsets": []map[string]int{{"position": 1, "minutes_before": 30}}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	future := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	past := readScopedEvent(t, f, event.ID)
	if !strings.Contains(past.ICalendar, "TRIGGER:-PT15M\r\nDESCRIPTION:Master alarm") ||
		!strings.Contains(future.ICalendar, "TRIGGER:-PT30M\r\nDESCRIPTION:Master alarm") ||
		!strings.Contains(future.ICalendar, "TRIGGER:-PT5M\r\nDESCRIPTION:Detached alarm") {
		t.Fatalf("split did not preserve the past and detached alarms:\n%s\n%s", past.ICalendar, future.ICalendar)
	}
}

func TestCalendarRemindersHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	const seriesStart = "2027-03-13T09:00:00"
	series := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID, "summary": "Daily reminder", "start": seriesStart, "timezone": "America/New_York",
		"recurrence":    map[string]any{"frequency": "daily", "count": 3},
		"alarm_offsets": []map[string]int{{"minutes_before": 30}, {"minutes_before": 30}},
	}, "")
	other := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID, "summary": "Second alarm", "start": "2027-03-14T13:00:00", "timezone": "UTC",
		"alarm_offsets": []map[string]int{{"minutes_before": 30}},
	}, "")
	read := func(path string, cookie *http.Cookie) []httpapi.CalendarReminderResource {
		t.Helper()
		var result []httpapi.CalendarReminderResource
		for pageCount, next := 0, path; next != ""; pageCount++ {
			if pageCount > 5 {
				t.Fatal("reminder pagination did not advance")
			}
			resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, next, nil, cookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
				t.Fatalf("wrong cache policy: %s", got)
			}
			page := apiclient.Decode[pagination.Page[httpapi.CalendarReminderResource]](t, body)
			result = append(result, page.Items...)
			next = ""
			if page.NextCursor != nil {
				next = path + "&after=" + url.QueryEscape(*page.NextCursor)
			}
		}
		return result
	}
	path := reminderPath("2027-03-14T12:29:00Z", "2027-03-14T12:30:00Z", "America/New_York")
	items := read(path, f.AliceCookie)
	if len(items) != 2 {
		t.Fatalf("expected two scoped reminders: %+v", items)
	}
	for _, item := range items {
		if len(item.DueAt) != 1 || item.DueAt[0].Format(time.RFC3339) != "2027-03-14T12:30:00Z" || item.Date != "2027-03-14" {
			t.Fatalf("wrong due time or start date: %+v", item)
		}
		switch item.EventID {
		case series.ID:
			if item.RecurrenceID != "2027-03-14T13:00:00Z" || item.Summary != series.Summary {
				t.Fatalf("wrong occurrence: %+v", item)
			}
		case other.ID:
			if item.RecurrenceID != "" || item.Summary != other.Summary {
				t.Fatalf("wrong single event: %+v", item)
			}
		default:
			t.Fatalf("unexpected reminder: %+v", item)
		}
	}
	for _, cookie := range []*http.Cookie{f.BobCookie, f.AdminCookie} {
		if got := read(path, cookie); len(got) != 0 {
			t.Fatalf("unrelated Workspace received reminders: %+v", got)
		}
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, nil, nil)
	apiclient.AssertStatus(t, resp, body, 401, "unauthenticated")
	if got := read(reminderPath("2027-03-14T12:30:00Z", "2027-03-14T12:31:00Z", "UTC"), f.AliceCookie); len(got) != 0 {
		t.Fatalf("already passed reminders leaked over the range edge: %+v", got)
	}
	// 25-hour lookahead window succeeds (for single-boot local timer scheduling), while >48h is rejected.
	if got := read(reminderPath("2027-03-13T12:00:00Z", "2027-03-14T13:00:00Z", "America/New_York"), f.AliceCookie); len(got) < 2 {
		t.Fatalf("25-hour reminder lookahead returned %+v, want at least 2 reminders", got)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, reminderPath("2027-03-13T12:00:00Z", "2027-03-15T13:00:00Z", "UTC"), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_range")
}

func TestCalendarNotificationPreferenceHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	const path = "/api/v1/me/preferences"
	get := func(cookie *http.Cookie) settings.Preferences {
		t.Helper()
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, cookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		return apiclient.Decode[settings.Preferences](t, body)
	}
	prefs := get(f.AliceCookie)
	if prefs.CalendarDesktopNotifications {
		t.Fatal("desktop reminders must default off")
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = prefs.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]bool{"calendar_desktop_notifications": true}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if !get(f.AliceCookie).CalendarDesktopNotifications || get(f.BobCookie).CalendarDesktopNotifications || get(f.AdminCookie).CalendarDesktopNotifications {
		t.Fatal("desktop notification opt-in did not persist for just the requesting User")
	}
}

func TestCalendarImportedRemindersHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	seriesText := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:imported-alarms", "DTSTAMP:20270301T000000Z", "SUMMARY:Daily",
		"DTSTART:20270313T100000Z", "RRULE:FREQ=DAILY;COUNT=3", "EXDATE:20270315T100000Z",
		"BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Prepare", "END:VALARM",
		"END:VEVENT",
		"BEGIN:VEVENT", "UID:imported-alarms", "DTSTAMP:20270301T000000Z", "SUMMARY:Moved",
		"RECURRENCE-ID:20270314T100000Z", "DTSTART:20270314T160000Z", "DTEND:20270314T170000Z",
		"BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER;RELATED=END:-PT5M", "DESCRIPTION:Wrap up", "END:VALARM",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	series := createCalendarEventHTTP(t, f, map[string]any{"calendar_id": cal.ID, "icalendar": seriesText}, "")
	// A nominal day is measured in the viewer's time zone for an all-day event.
	allday := strings.NewReplacer("20270314", "20270315", "-PT15M", "-P1D", "BEGIN:VALARM", "BEGIN:VA\r\n LARM").Replace(gardenEvent)
	dateEvent := createCalendarEventHTTP(t, f, map[string]any{"calendar_id": cal.ID, "icalendar": allday}, "")
	for _, tc := range []struct {
		time, eventID, date, recurrenceID, title string
	}{
		{"2027-03-13T09:45:00Z", series.ID, "2027-03-13", "2027-03-13T10:00:00Z", "Daily"},
		{"2027-03-14T05:00:00Z", dateEvent.ID, "2027-03-15", "", "Garden day"},
		{"2027-03-14T09:45:00Z", "", "", "", ""},
		{"2027-03-14T16:55:00Z", series.ID, "2027-03-14", "2027-03-14T10:00:00Z", "Moved"},
		{"2027-03-15T09:45:00Z", "", "", "", ""},
	} {
		at, err := time.Parse(time.RFC3339, tc.time)
		if err != nil {
			t.Fatal(err)
		}
		path := reminderPath(at.Add(-time.Second).Format(time.RFC3339), tc.time, "America/New_York")
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		page := apiclient.Decode[pagination.Page[httpapi.CalendarReminderResource]](t, body)
		if tc.eventID == "" {
			if len(page.Items) != 0 {
				t.Fatalf("unexpected reminder at %s: %s", tc.time, body)
			}
			continue
		}
		if len(page.Items) != 1 {
			t.Fatalf("missing reminder at %s: %s", tc.time, body)
		}
		reminder := page.Items[0]
		if reminder.EventID != tc.eventID || reminder.Date != tc.date ||
			reminder.RecurrenceID != tc.recurrenceID || reminder.Summary != tc.title {
			t.Fatalf("wrong occurrence at %s: %+v", tc.time, reminder)
		}
	}
}
