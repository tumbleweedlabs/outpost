package app_test

import (
	"bufio"
	"context"
	"fmt"
	"io/fs"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const calendarsPath = "/api/v1/calendars"
const calendarEventsPath = "/api/v1/calendar/events"

func createCalendarHTTP(t *testing.T, f isolationFixture) httpapi.CalendarResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Personal"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 201, "")
	return decodeIsolation[httpapi.CalendarResource](t, body)
}

func createCalendarEventHTTP(t *testing.T, f isolationFixture, payload map[string]string, key string) httpapi.CalendarEventDocument {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	if key != "" {
		headers["Idempotency-Key"] = key
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, payload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	event := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if resp.Header.Get("ETag") != event.ETag || event.ETag == "" {
		t.Fatalf("missing or mismatched ETag: %s", body)
	}
	return event
}

const gardenEvent = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:fixture@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270314\r\nSUMMARY:Garden day\r\nX-CUSTOM;X-PARAM=\"a:b\":folded\r\n content\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

func TestCalendarAgendaHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	duplicate := createCalendarHTTP(t, f)
	if cal.Slug != "personal" || duplicate.Slug != "personal-2" {
		t.Fatalf("expected readable Calendar slugs, got %q and %q", cal.Slug, duplicate.Slug)
	}
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = cal.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, calendarsPath+"/"+cal.ID, map[string]string{"name": "Home"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	renamed := decodeIsolation[httpapi.CalendarResource](t, body)
	if !strings.HasPrefix(cal.ID, "cal_") || cal.ETag == "" || renamed.ETag == cal.ETag || cal.Slug == "" || renamed.Slug != cal.Slug || renamed.Name != "Home" {
		t.Fatalf("unexpected Calendar rename: before=%+v after=%+v", cal, renamed)
	}

	streamContext, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(streamContext, http.MethodGet, f.ti.URL+"/api/v1/events?pillars=calendar", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(f.aliceCookie)
	stream, err := f.ti.Client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK {
		t.Fatalf("Calendar event stream status = %d", stream.StatusCode)
	}
	reader := bufio.NewReader(stream.Body)
	readChange := func(expected httpapi.CalendarEventDocument) {
		t.Helper()
		var frame strings.Builder
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				t.Fatalf("read Calendar change: %v", err)
			}
			if strings.TrimSpace(line) == "" {
				break
			}
			frame.WriteString(line)
		}
		raw := frame.String()
		if !strings.Contains(raw, "event: item.changed") || !strings.Contains(raw, `"resource_id":"`+expected.ID+`"`) ||
			!strings.Contains(raw, strings.Trim(expected.ETag, `"`)) {
			t.Fatalf("unexpected Calendar change: %q", raw)
		}
	}

	key := uuid.NewString()
	payload := map[string]string{"calendar_id": cal.ID, "icalendar": gardenEvent}
	first := createCalendarEventHTTP(t, f, payload, key)
	if first.ICalendar != gardenEvent || first.Start != "2027-03-14" || !strings.HasPrefix(first.ID, "evt_") {
		t.Fatalf("unexpected event: %+v", first)
	}
	readChange(first)
	if replay := createCalendarEventHTTP(t, f, payload, key); replay != first {
		t.Fatalf("retry returned %+v, want %+v", replay, first)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	list := decodeIsolation[struct {
		Items []httpapi.CalendarEventResource
	}](t, body)
	if len(list.Items) != 1 || list.Items[0] != first.CalendarEventResource {
		t.Fatalf("unexpected Agenda: %s", body)
	}

	path := calendarEventsPath + "/" + first.ID
	edit := map[string]string{"summary": "Plant seedlings"}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, edit, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 428, "precondition_required")
	headers["If-Match"] = first.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, edit, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	updated := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	readChange(updated)
	expected := strings.Replace(gardenEvent, "SUMMARY:Garden day", "SUMMARY:Plant seedlings", 1)
	if updated.ICalendar != expected || first.ID != updated.ID || first.ETag == updated.ETag {
		t.Fatalf("unexpected patched event: %+v", updated)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, edit, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 412, "precondition_failed")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 412, "precondition_failed")
	headers["If-Match"] = updated.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 404, "not_found")

	for _, path := range []string{calendarsPath, calendarEventsPath} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.bobCookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		if !strings.Contains(string(body), `"items":[]`) {
			t.Fatalf("unexpected cross-Workspace list: %s", body)
		}
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?pillars=calendar", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	changes := decodeIsolation[struct {
		Items []struct {
			ResourceID string `json:"resource_id"`
			Op         string `json:"op"`
		}
	}](t, body)
	if len(changes.Items) != 6 || changes.Items[5].ResourceID != first.ID || changes.Items[5].Op != "delete" {
		t.Fatalf("unexpected Calendar delta: %s", body)
	}
}

func TestCalendarCollectionRetryHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = uuid.NewString()
	request := map[string]string{"name": "Personal"}
	resp, firstBody := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, request, f.aliceCookie, headers)
	assertAccountStatus(t, resp, firstBody, 201, "")
	resp, replay := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, request, f.aliceCookie, headers)
	assertAccountStatus(t, resp, replay, 201, "")
	if string(firstBody) != string(replay) {
		t.Fatalf("collection creation did not replay: %s, %s", firstBody, replay)
	}
	if next := createCalendarHTTP(t, f); next.Slug != "personal-2" {
		t.Fatalf("retry reserved another Calendar slug: %+v", next)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]string{
		"calendar_id": "", "summary": "Event", "start": "2027-03-14",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 422, "invalid_calendar_event")
}

func TestCalendarViewSettingsHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	path := calendarsPath + "/" + cal.ID
	headers := sameOriginHeaders(f.ti)
	settings := map[string]any{"color": "#a21caf", "hidden": true}
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, settings, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 428, "precondition_required")
	headers["If-Match"] = cal.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, settings, f.bobCookie, headers)
	assertAccountStatus(t, resp, body, 404, "not_found")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, settings, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	updated := decodeIsolation[struct {
		ID, Name, Color, ETag string
		Hidden                bool
	}](t, body)
	if updated.Color != "#a21caf" || !updated.Hidden || updated.Name != cal.Name || updated.ETag == cal.ETag {
		t.Fatalf("unexpected Calendar settings: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]bool{"hidden": false}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 412, "precondition_failed")
	headers["If-Match"] = updated.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, path, map[string]bool{"hidden": false}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	list := decodeIsolation[struct {
		Items []struct {
			Color  string
			Hidden bool
		}
	}](t, body)
	if len(list.Items) != 1 || list.Items[0].Color != "#a21caf" || list.Items[0].Hidden {
		t.Fatalf("unexpected Calendar settings on reload: %s", body)
	}

	const prefsPath = "/api/v1/me/preferences"
	resp, body = doJSONReq(t, f.ti, http.MethodGet, prefsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, prefsPath, map[string]string{"calendar_timezone": "Mars/Olympus_Mons"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 422, "validation_failed")
	prefs := map[string]string{"calendar_week_start": "monday", "calendar_time_format": "24h", "calendar_timezone": "America/Los_Angeles"}
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, prefsPath, prefs, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	for _, test := range []struct {
		cookie *http.Cookie
		want   map[string]string
	}{
		{f.aliceCookie, prefs},
		{f.bobCookie, map[string]string{"calendar_week_start": "sunday", "calendar_time_format": "12h", "calendar_timezone": ""}},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, prefsPath, nil, test.cookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		got := decodeIsolation[map[string]any](t, body)
		for field, value := range test.want {
			if got[field] != value {
				t.Fatalf("unexpected %s: %s", field, body)
			}
		}
	}
}

func TestCalendarStartProjectionHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	fixtures := []struct{ uid, line, start, zone string }{
		{"utc", "DTSTART:20270314T140000Z", "2027-03-14T14:00:00Z", ""},
		{"zoned", "DTSTART;TZID=America/New_York:20270314T090000", "2027-03-14T13:00:00Z", ""},
		{"gap", "DTSTART;TZID=America/New_York:20270314T023000", "2027-03-14T07:30:00Z", ""},
		{"overlap", "DTSTART;TZID=Europe/Berlin:20271031T023000", "2027-10-31T00:30:00Z", ""},
		{"custom", "DTSTART;TZID=Custom/Local:20271103T140000", "2027-11-03T14:00:00", "Custom/Local"},
	}
	var ids []string
	for _, fixture := range fixtures {
		raw := strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", fixture.line, 1)
		raw = strings.Replace(raw, "fixture@example.test", fixture.uid+"@example.test", 1)
		event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
		if event.Start != fixture.start || event.StartZone != fixture.zone || event.EditableStart || event.ICalendar != raw {
			t.Fatalf("expected start %s with unchanged iCalendar, got %+v", fixture.start, event)
		}
		ids = append(ids, event.ID)
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = event.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+event.ID, map[string]string{"start": "2027-03-14T10:00"}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, 422, "invalid_calendar_event")
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	list := decodeIsolation[struct {
		Items []httpapi.CalendarEventResource
	}](t, body)
	if len(list.Items) != len(fixtures) {
		t.Fatalf("unexpected time-zone events: %s", body)
	}
	for i, expected := range []string{ids[2], ids[1], ids[0], ids[3], ids[4]} {
		if list.Items[i].ID != expected {
			t.Fatalf("unexpected time-zone event order: %s", body)
		}
	}
}

func TestCalendarEndProjectionHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	fixtures := []struct{ uid, times, end string }{
		{"implicit-day", "DTSTART;VALUE=DATE:20270314", "2027-03-15"},
		{"explicit-days", "DTSTART;VALUE=DATE:20270314\r\nDTEND;VALUE=DATE:20270317", "2027-03-17"},
		{"nominal-day", "DTSTART;TZID=America/New_York:20270313T090000\r\nDURATION:P1DT1H", "2027-03-14T14:00:00Z"},
		{"zoned-end", "DTSTART;TZID=America/New_York:20270314T090000\r\nDTEND;TZID=America/Los_Angeles:20270314T080000", "2027-03-14T15:00:00Z"},
		{"floating-hours", "DTSTART:20270314T230000\r\nDURATION:PT2H", "2027-03-15T01:00:00"},
		{"implicit-instant", "DTSTART:20270314T140000Z", "2027-03-14T14:00:00Z"},
		{"invalid-end", "DTSTART:20270314T140000Z\r\nDTEND:invalid", "2027-03-14T14:00:00Z"},
	}
	want := map[string]string{}
	for _, fixture := range fixtures {
		raw := strings.NewReplacer("DTSTART;VALUE=DATE:20270314", fixture.times, "fixture@example.test", fixture.uid+"@example.test").Replace(gardenEvent)
		resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]string{
			"calendar_id": cal.ID, "icalendar": raw,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, 201, "")
		event := decodeIsolation[struct{ ID, End, ICalendar string }](t, body)
		if event.End != fixture.end || event.ICalendar != raw {
			t.Fatalf("%s: expected %q and unchanged payload, got %s", fixture.uid, fixture.end, body)
		}
		want[event.ID] = fixture.end
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	list := decodeIsolation[struct{ Items []struct{ ID, End string } }](t, body)
	for _, item := range list.Items {
		if item.End != want[item.ID] {
			t.Fatalf("unexpected Calendar end projection in list: %s", body)
		}
		delete(want, item.ID)
	}
	if len(want) != 0 {
		t.Fatalf("missing Calendar events: %v", want)
	}
}

func TestCalendarStartPatchPreservesEventHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	first := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": gardenEvent}, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = first.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+first.ID, map[string]string{"start": "2027-03-15T10:30"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	expected := strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", "DTSTART:20270315T103000", 1)
	if event := decodeIsolation[httpapi.CalendarEventDocument](t, body); event.ICalendar != expected || event.Start != "2027-03-15T10:30:00" {
		t.Fatalf("unexpected start patch: %+v", event)
	}

	raw := strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", "DTSTART;VALUE=DATE:20270314\r\nDTEND;VALUE=DATE:20270316", 1)
	raw = strings.Replace(raw, "fixture@example.test", "end@example.test", 1)
	withEnd := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
	headers["If-Match"] = withEnd.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+withEnd.ID, map[string]string{"start": "2027-03-15"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 422, "invalid_calendar_event")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+withEnd.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if event := decodeIsolation[httpapi.CalendarEventDocument](t, body); event != withEnd {
		t.Fatalf("rejected start patch changed the event: %+v", event)
	}
}

func TestCalendarRejectsRecurringMutationHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	raw := strings.Replace(gardenEvent, "SUMMARY:Garden day", "RRULE:FREQ=DAILY\r\nSUMMARY:Garden day", 1)
	raw = strings.Replace(raw, "END:VCALENDAR", "BEGIN:VEVENT\r\nUID:fixture@example.test\r\nRECURRENCE-ID;VALUE=DATE:20270315\r\nDTSTART;VALUE=DATE:20270316\r\nSUMMARY:Exception\r\nEND:VEVENT\r\nEND:VCALENDAR", 1)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
	if !event.Recurring || event.ICalendar != raw {
		t.Fatalf("series payload changed: %+v", event)
	}
	path := calendarEventsPath + "/" + event.ID
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = event.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, path, map[string]string{"summary": "Different"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 409, "recurring_event")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 409, "recurring_event")
	resp, body = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if live := decodeIsolation[httpapi.CalendarEventDocument](t, body); live != event {
		t.Fatalf("rejected mutation changed payload: %+v", live)
	}
}

func calendarIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	cal := createCalendarHTTP(t, f)
	return isolationTarget{id: cal.ID, headers: map[string]string{"If-Match": cal.ETag}}
}

func renameCalendarIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	target := calendarIsolationTarget(t, f)
	target.payload = map[string]string{"name": "Home"}
	return target
}

func calendarEventCreateIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	cal := createCalendarHTTP(t, f)
	return isolationTarget{id: cal.ID, payload: map[string]string{"calendar_id": cal.ID, "summary": "Walk", "start": "2027-03-14T09:30:00"}}
}

func calendarEventIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "summary": "Walk", "start": "2027-03-14T09:30:00"}, "")
	return isolationTarget{id: event.ID, headers: map[string]string{"If-Match": event.ETag}}
}

func editCalendarEventIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	target := calendarEventIsolationTarget(t, f)
	target.payload = map[string]string{"start": "2027-03-14T10:00:00"}
	return target
}

func TestCalendarForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := fstest.MapFS{}
	err := fs.WalkDir(db.MigrationsFS(), ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || path >= "00023" {
			return nil
		}
		data, err := fs.ReadFile(db.MigrationsFS(), path)
		if err != nil {
			return err
		}
		previous[path] = &fstest.MapFile{Data: data}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	old := testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	user, cookie := setupAdminHTTP(t, old, "calendar-upgrade@example.test", "upgrade", "long upgrade password")
	const noteContent = "# Before Calendar\n\nThis Note predates migration 23.\n"
	note := createNoteHTTP(t, isolationFixture{ti: old, aliceCookie: cookie}, map[string]any{
		"name": "Before Calendar.md", "content": noteContent,
	}, nil)
	resp, body := doJSONReq(t, old, http.MethodPost, appPasswordPath, map[string]string{
		"label": "Native client", "access": "read_only",
	}, cookie, sameOriginHeaders(old))
	assertAccountStatus(t, resp, body, 201, "")
	credential := decodeIsolation[struct{ ID, Password string }](t, body)
	if err := old.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	live := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	resp, body = doJSONReq(t, live, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if got := decodeIsolation[httpapi.UserProfileResponse](t, body); got.WorkspaceID != user.WorkspaceID || got.Email != user.Email {
		t.Fatalf("existing Workspace changed: %s", body)
	}
	if loaded := getNoteHTTP(t, live, cookie, note.ID); loaded.Content != noteContent {
		t.Fatal("existing Note content changed across migration")
	}
	verified, err := live.Instance.Auth().VerifyDAVPassword(t.Context(), "upgrade", credential.Password)
	if err != nil || verified.AppPasswordID != credential.ID || verified.CanWrite {
		t.Fatalf("existing read-only DAV credential did not survive migration: %v", err)
	}
	cal := createCalendarHTTP(t, isolationFixture{ti: live, aliceCookie: cookie})
	event := createCalendarEventHTTP(t, isolationFixture{ti: live, aliceCookie: cookie}, map[string]string{
		"calendar_id": cal.ID, "summary": "After upgrade", "start": "2027-03-14",
	}, "")
	if event.Summary != "After upgrade" {
		t.Fatalf("unexpected upgraded event: %+v", event)
	}
	backups, err := filepath.Glob(filepath.Join(live.DB.PreMigrationBackupDir(), "outpost-pre-migration-v22-*.db"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one version 22 pre-migration backup, got %v (%v)", backups, err)
	}
}

func TestCalendarViewProjectionForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := fstest.MapFS{}
	err := fs.WalkDir(db.MigrationsFS(), ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || path >= "00026" {
			return err
		}
		data, err := fs.ReadFile(db.MigrationsFS(), path)
		if err == nil {
			previous[path] = &fstest.MapFile{Data: data}
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	old := testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	user, cookie := setupAdminHTTP(t, old, "calendar-views@example.test", "views", "long upgrade password")
	raw := strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", "DTSTART;VALUE=DATE:20270314\r\nDTEND;VALUE=DATE:20270318", 1)
	calID, eventID := seedLegacyCalendarEvent(t, old, user.WorkspaceID, raw)
	var version int
	if err := old.DB.Reader().QueryRowContext(t.Context(), "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&version); err != nil {
		t.Fatal(err)
	}
	if err := old.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	live := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	resp, body := doJSONReq(t, live, http.MethodGet, calendarsPath+"/"+calID, nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if cal := decodeIsolation[httpapi.CalendarResource](t, body); cal.Hidden || cal.Color != "#3b82f6" || cal.Name != "Personal" {
		t.Fatalf("unexpected migrated Calendar: %s", body)
	}
	resp, body = doJSONReq(t, live, http.MethodGet, calendarEventsPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	list := decodeIsolation[struct {
		Items []httpapi.CalendarEventResource
	}](t, body)
	if len(list.Items) != 1 || list.Items[0].ID != eventID || list.Items[0].End != "2027-03-18" {
		t.Fatalf("unexpected migrated event projection: %s", body)
	}
	resp, body = doJSONReq(t, live, http.MethodGet, calendarEventsPath+"/"+eventID, nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if event := decodeIsolation[httpapi.CalendarEventDocument](t, body); event.ICalendar != raw || event.CalendarEventResource != list.Items[0] {
		t.Fatalf("legacy Calendar event changed: %s", body)
	}
	backups, err := filepath.Glob(filepath.Join(live.DB.PreMigrationBackupDir(), fmt.Sprintf("outpost-pre-migration-v%d-*.db", version)))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one pre-migration backup, got %v (%v)", backups, err)
	}
}

// Seed the historical schema while testing migrated records through HTTP.
func seedLegacyCalendarEvent(t *testing.T, ti *testutil.TestInstance, workspaceID, raw string) (string, string) {
	t.Helper()
	const calendarID = "cal_00000000-0000-7000-8000-000000000001"
	const eventID = "evt_00000000-0000-7000-8000-000000000001"
	_, err := ti.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO calendars (id, workspace_id, slug, name) VALUES (?, ?, 'personal', 'Personal')", calendarID, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO calendar_events
		(id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, editable_start, recurring)
		VALUES (?, ?, ?, 'fixture@example.test', ?, 'Garden day', '2027-03-14', '', 0, 0)`, eventID, workspaceID, calendarID, raw)
	if err != nil {
		t.Fatal(err)
	}
	return calendarID, eventID
}

func TestCalendarAgendaKeysetHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	cal := createCalendarHTTP(t, f)
	timed := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "summary": "Walk", "start": "2027-03-14T09:30"}, "")
	allDay := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "summary": "Garden day", "start": "2027-03-14"}, "")
	type page struct {
		Items   []httpapi.CalendarEventResource `json:"items"`
		Next    string                          `json:"next_cursor"`
		HasMore bool                            `json:"has_more"`
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"?limit=1", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	first := decodeIsolation[page](t, body)
	if len(first.Items) != 1 || first.Items[0].ID != allDay.ID || first.Next == "" || !first.HasMore {
		t.Fatalf("unexpected first Agenda page: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"?limit=1&after="+first.Next, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	second := decodeIsolation[page](t, body)
	if len(second.Items) != 1 || second.Items[0].ID != timed.ID || second.Next != "" || second.HasMore {
		t.Fatalf("unexpected second Agenda page: %s", body)
	}
}
