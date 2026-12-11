package calendar_test

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestCalendarAgendaHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	duplicate := createCalendarHTTP(t, f)
	if cal.Slug != "personal" || duplicate.Slug != "personal-2" {
		t.Fatalf("expected readable Calendar slugs, got %q and %q", cal.Slug, duplicate.Slug)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = cal.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarsPath+"/"+cal.ID, map[string]string{"name": "Home"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	renamed := apiclient.Decode[httpapi.CalendarResource](t, body)
	if !strings.HasPrefix(cal.ID, "cal_") || cal.ETag == "" || renamed.ETag == cal.ETag || cal.Slug == "" || renamed.Slug != cal.Slug || renamed.Name != "Home" {
		t.Fatalf("unexpected Calendar rename: before=%+v after=%+v", cal, renamed)
	}

	streamContext, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(streamContext, http.MethodGet, f.TI.URL+"/api/v1/events?pillars=calendar", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(f.AliceCookie)
	stream, err := f.TI.Client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK {
		t.Fatalf("Calendar event stream status = %d", stream.StatusCode)
	}
	reader := bufio.NewScanner(stream.Body)
	readChange := func(expected httpapi.CalendarEventDocument) {
		t.Helper()
		change := apiclient.ReadWorkspaceEvent(t, reader)
		if change.Pillar != "calendar" || change.ResourceID != expected.ID || change.ETag == nil || *change.ETag != expected.ETag {
			t.Fatalf("unexpected Calendar change: %+v", change)
		}
	}

	key := uuid.NewString()
	payload := map[string]string{"calendar_id": cal.ID, "icalendar": gardenEvent}
	first := createCalendarEventHTTP(t, f, payload, key)
	if first.ICalendar != gardenEvent || first.Start != "2027-03-14" || !strings.HasPrefix(first.ID, "evt_") {
		t.Fatalf("unexpected event: %+v", first)
	}
	readChange(first)
	if replay := createCalendarEventHTTP(t, f, payload, key); !reflect.DeepEqual(replay, first) {
		t.Fatalf("retry returned %+v, want %+v", replay, first)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	list := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, body)
	if len(list.Items) != 1 || list.Items[0] != first.CalendarEventResource {
		t.Fatalf("unexpected Agenda: %s", body)
	}

	path := calendarEventsPath + "/" + first.ID
	edit := map[string]string{"summary": "Plant seedlings"}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, edit, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 428, "precondition_required")
	headers["If-Match"] = first.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, edit, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	updated := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	readChange(updated)
	expected := strings.Replace(gardenEvent, "SUMMARY:Garden day", "SUMMARY:Plant seedlings", 1)
	if updated.ICalendar != expected || first.ID != updated.ID || first.ETag == updated.ETag {
		t.Fatalf("unexpected patched event: %+v", updated)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, edit, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 412, "precondition_failed")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 412, "precondition_failed")
	headers["If-Match"] = updated.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")

	// Bob sees the Calendar his own Workspace started with, and nothing of Alice's.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if bobs := apiclient.Decode[struct{ Items []httpapi.CalendarResource }](t, body).Items; len(bobs) != 1 || bobs[0].ID == cal.ID || bobs[0].Name != "Calendar" {
		t.Fatalf("unexpected cross-Workspace list: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if !strings.Contains(string(body), `"items":[]`) {
		t.Fatalf("unexpected cross-Workspace list: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=calendar", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	changes := apiclient.Decode[struct {
		Items []struct {
			ResourceID string `json:"resource_id"`
			Op         string `json:"op"`
		}
	}](t, body)
	// The first change is the Calendar the Workspace started with.
	if len(changes.Items) != 7 || changes.Items[6].ResourceID != first.ID || changes.Items[6].Op != "delete" {
		t.Fatalf("unexpected Calendar delta: %s", body)
	}
}

func TestCalendarCollectionRetryHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = uuid.NewString()
	request := map[string]string{"name": "Personal"}
	resp, firstBody := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, request, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, firstBody, 201, "")
	resp, replay := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, request, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, replay, 201, "")
	if string(firstBody) != string(replay) {
		t.Fatalf("collection creation did not replay: %s, %s", firstBody, replay)
	}
	if next := createCalendarHTTP(t, f); next.Slug != "personal-2" {
		t.Fatalf("retry reserved another Calendar slug: %+v", next)
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarEventsPath, map[string]string{
		"calendar_id": "", "summary": "Event", "start": "2027-03-14",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_event")
}

func TestCalendarViewSettingsHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	path := calendarsPath + "/" + cal.ID
	headers := apiclient.SameOriginHeaders(f.TI)
	settings := map[string]any{"color": "#a21caf", "hidden": true}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, settings, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 428, "precondition_required")
	headers["If-Match"] = cal.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, settings, f.BobCookie, headers)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, settings, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	updated := apiclient.Decode[struct {
		ID, Name, Color, ETag string
		Hidden                bool
	}](t, body)
	if updated.Color != "#a21caf" || !updated.Hidden || updated.Name != cal.Name || updated.ETag == cal.ETag {
		t.Fatalf("unexpected Calendar settings: %s", body)
	}
	// Local Calendars are writable. The web grid reads this flag to offer
	// drag, resize and editor actions.
	if !strings.Contains(string(body), `"read_only":false`) {
		t.Fatalf("expected a local Calendar to report read_only false: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]bool{"hidden": false}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 412, "precondition_failed")
	headers["If-Match"] = updated.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]bool{"hidden": false}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	list := apiclient.Decode[struct {
		Items []struct {
			ID, Color string
			Hidden    bool
		}
	}](t, body)
	// The list also holds the Calendar the Workspace started with, unchanged.
	saved := 0
	for _, item := range list.Items {
		if item.ID == cal.ID && item.Color == "#a21caf" && !item.Hidden {
			saved++
		}
	}
	if len(list.Items) != 2 || saved != 1 {
		t.Fatalf("unexpected Calendar settings on reload: %s", body)
	}

	const prefsPath = "/api/v1/me/preferences"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, prefsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, prefsPath, map[string]string{"calendar_timezone": "Mars/Olympus_Mons"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 422, "validation_failed")
	prefs := map[string]string{"calendar_week_start": "monday", "calendar_time_format": "24h", "calendar_timezone": "America/Los_Angeles"}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, prefsPath, prefs, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	for _, test := range []struct {
		cookie *http.Cookie
		want   map[string]string
	}{
		{f.AliceCookie, prefs},
		{f.BobCookie, map[string]string{"calendar_week_start": "sunday", "calendar_time_format": "12h", "calendar_timezone": ""}},
	} {
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, prefsPath, nil, test.cookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		got := apiclient.Decode[map[string]any](t, body)
		for field, value := range test.want {
			if got[field] != value {
				t.Fatalf("unexpected %s: %s", field, body)
			}
		}
	}
}

func TestCalendarStartProjectionHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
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
		headers := apiclient.SameOriginHeaders(f.TI)
		headers["If-Match"] = event.ETag
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+event.ID, map[string]string{"start": "2027-03-14T25:00"}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_event")
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	list := apiclient.Decode[struct {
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
	f := newCalendarFixture(t)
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
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarEventsPath, map[string]string{
			"calendar_id": cal.ID, "icalendar": raw,
		}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, 201, "")
		event := apiclient.Decode[struct{ ID, End, ICalendar string }](t, body)
		if event.End != fixture.end || event.ICalendar != raw {
			t.Fatalf("%s: expected %q and unchanged payload, got %s", fixture.uid, fixture.end, body)
		}
		want[event.ID] = fixture.end
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	list := apiclient.Decode[struct{ Items []struct{ ID, End string } }](t, body)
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
	f := newCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	first := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": gardenEvent}, "")
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = first.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+first.ID, map[string]string{"start": "2027-03-15T10:30"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	expected := strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", "DTSTART:20270315T103000", 1)
	if event := apiclient.Decode[httpapi.CalendarEventDocument](t, body); event.ICalendar != expected || event.Start != "2027-03-15T10:30:00" {
		t.Fatalf("unexpected start patch: %+v", event)
	}

	raw := strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", "DTSTART;VALUE=DATE:20270314\r\nDTEND;VALUE=DATE:20270316", 1)
	raw = strings.Replace(raw, "fixture@example.test", "end@example.test", 1)
	withEnd := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
	headers["If-Match"] = withEnd.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+withEnd.ID, map[string]string{"start": "2027-03-16"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_event")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+withEnd.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if event := apiclient.Decode[httpapi.CalendarEventDocument](t, body); !reflect.DeepEqual(event, withEnd) {
		t.Fatalf("rejected start patch changed the event: %+v", event)
	}
}

func TestCalendarRejectsRecurringMutationHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	raw := strings.Replace(gardenEvent, "SUMMARY:Garden day", "RRULE:FREQ=DAILY\r\nSUMMARY:Garden day", 1)
	raw = strings.Replace(raw, "END:VCALENDAR", "BEGIN:VEVENT\r\nUID:fixture@example.test\r\nRECURRENCE-ID;VALUE=DATE:20270315\r\nDTSTART;VALUE=DATE:20270316\r\nSUMMARY:Exception\r\nEND:VEVENT\r\nEND:VCALENDAR", 1)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
	if !event.Recurring || event.ICalendar != raw {
		t.Fatalf("series payload changed: %+v", event)
	}
	path := calendarEventsPath + "/" + event.ID
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = event.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]string{"summary": "Different"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 409, "recurring_event")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 409, "recurring_event")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if live := apiclient.Decode[httpapi.CalendarEventDocument](t, body); !reflect.DeepEqual(live, event) {
		t.Fatalf("rejected mutation changed payload: %+v", live)
	}

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, path+"/duplicate", map[string]string{"calendar_id": cal.ID}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	copy := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if !copy.Recurring || copy.ID == event.ID || copy.ICalendar != strings.ReplaceAll(raw, "UID:fixture@example.test", "UID:"+copy.ID) {
		t.Fatalf("series duplicate must preserve exceptions with a new UID: %s", body)
	}
}

func TestCalendarForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "calendar")

	dir := t.TempDir()
	old := testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	user, cookie := apiclient.SetupAdmin(t, old, "calendar-upgrade@example.test", "upgrade", "long upgrade password")
	const noteContent = "# Before Calendar\n\nThis Note predates migration 23.\n"
	note := createNoteHTTP(t, calendarFixture{TI: old, AliceCookie: cookie}, map[string]any{
		"name": "Before Calendar.md", "content": noteContent,
	}, nil)
	resp, body := apiclient.DoJSON(t, old, http.MethodPost, appPasswordPath, map[string]string{
		"label": "Native client", "access": "read_only",
	}, cookie, apiclient.SameOriginHeaders(old))
	apiclient.AssertStatus(t, resp, body, 201, "")
	credential := apiclient.Decode[struct{ ID, Password string }](t, body)
	if err := old.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	live := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	resp, body = apiclient.DoJSON(t, live, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[httpapi.UserProfileResponse](t, body); got.WorkspaceID != user.WorkspaceID || got.Email != user.Email {
		t.Fatalf("existing Workspace changed: %s", body)
	}
	if loaded := getNoteHTTP(t, live, cookie, note.ID); loaded.Content != noteContent {
		t.Fatal("existing Note content changed across migration")
	}
	verified, err := live.Instance.Auth().VerifyDAVPassword(t.Context(), "upgrade", credential.Password)
	if err != nil || verified.AppPasswordID != credential.ID || verified.CanWrite {
		t.Fatalf("existing read-only DAV credential did not survive migration: %v", err)
	}
	cal := createCalendarHTTP(t, calendarFixture{TI: live, AliceCookie: cookie})
	event := createCalendarEventHTTP(t, calendarFixture{TI: live, AliceCookie: cookie}, map[string]string{
		"calendar_id": cal.ID, "summary": "After upgrade", "start": "2027-03-14",
	}, "")
	if event.Summary != "After upgrade" {
		t.Fatalf("unexpected upgraded event: %+v", event)
	}
	version := testutil.MigrationVersionBefore(t, "calendar")
	backups, err := filepath.Glob(filepath.Join(live.DB.PreMigrationBackupDir(), fmt.Sprintf("outpost-pre-migration-v%d-*.db", version)))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one version %d pre-migration backup, got %v (%v)", version, backups, err)
	}
}

func TestCalendarViewProjectionForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "calendar_views")

	dir := t.TempDir()
	old := testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	user, cookie := apiclient.SetupAdmin(t, old, "calendar-views@example.test", "views", "long upgrade password")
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
	resp, body := apiclient.DoJSON(t, live, http.MethodGet, calendarsPath+"/"+calID, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if cal := apiclient.Decode[httpapi.CalendarResource](t, body); cal.Hidden || cal.Color != "#3b82f6" || cal.Name != "Personal" {
		t.Fatalf("unexpected migrated Calendar: %s", body)
	}
	resp, body = apiclient.DoJSON(t, live, http.MethodGet, calendarEventsPath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	list := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, body)
	if len(list.Items) != 1 || list.Items[0].ID != eventID || list.Items[0].End != "2027-03-18" {
		t.Fatalf("unexpected migrated event projection: %s", body)
	}
	resp, body = apiclient.DoJSON(t, live, http.MethodGet, calendarEventsPath+"/"+eventID, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if event := apiclient.Decode[httpapi.CalendarEventDocument](t, body); event.ICalendar != raw || event.CalendarEventResource != list.Items[0] {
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
	f := newCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	timed := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "summary": "Walk", "start": "2027-03-14T09:30"}, "")
	allDay := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "summary": "Garden day", "start": "2027-03-14"}, "")
	type page struct {
		Items   []httpapi.CalendarEventResource `json:"items"`
		Next    string                          `json:"next_cursor"`
		HasMore bool                            `json:"has_more"`
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"?limit=1", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	first := apiclient.Decode[page](t, body)
	if len(first.Items) != 1 || first.Items[0].ID != allDay.ID || first.Next == "" || !first.HasMore {
		t.Fatalf("unexpected first Agenda page: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"?limit=1&after="+first.Next, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	second := apiclient.Decode[page](t, body)
	if len(second.Items) != 1 || second.Items[0].ID != timed.ID || second.Next != "" || second.HasMore {
		t.Fatalf("unexpected second Agenda page: %s", body)
	}
}

func TestCalendarFullEditorHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	source := createCalendarHTTP(t, f)
	target := createCalendarHTTP(t, f)
	foreign := createCalendarHTTP(t, calendarFixture{TI: f.TI, AliceCookie: f.BobCookie})
	raw := strings.Replace(gardenEvent, "DTSTART;VALUE=DATE:20270314", "DTSTART;TZID=America/New_York:20270314T090000\r\nDURATION:PT1H", 1)
	raw = strings.Replace(raw, "BEGIN:VALARM",
		"DESCRIPTION;LANGUAGE=en;ALTREP=\"cid:desc;a\":Old text\r\n"+
			"X-ALT-DESC;FMTTYPE=text/html:<p>Old text</p>\r\n"+
			"LOCATION;ALTREP=\"cid:location\":Old room\r\n"+
			"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice@example.test\r\n"+
			"ATTENDEE;CN=Dial-in:urn:uuid:room\r\nBEGIN:VALARM", 1)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": source.ID, "icalendar": raw}, "")
	path := calendarEventsPath + "/" + event.ID
	headers := apiclient.SameOriginHeaders(f.TI)
	description := "Review results\n" + strings.Repeat("é", 100)
	edit := map[string]any{
		"calendar_id": target.ID, "summary": "Planning", "start": "2027-03-14T10:30", "end": "2027-03-14T11:45",
		"timezone": "America/Los_Angeles", "location": "Room 3, west", "url": "https://meet.example.test/team",
		"description": description, "availability": "free",
		"attendees": []string{"alice@EXAMPLE.TEST", "bob@example.test"},
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, edit, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 428, "precondition_required")
	headers["If-Match"] = event.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]any{"calendar_id": foreign.ID}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
	for _, invalid := range []map[string]any{
		{"url": "javascript:alert(1)"},
		{"attendees": []string{"a@example.test\r\nSUMMARY:Injected"}},
		{"timezone": "Not/AZone"},
		{"start": "2027-03-14T09:00", "end": "2027-03-14T08:00", "timezone": "UTC"},
	} {
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, invalid, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_event")
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, edit, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	saved := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if saved.ID != event.ID || saved.ETag == event.ETag || saved.CalendarID != target.ID ||
		saved.Start != "2027-03-14T17:30:00Z" || saved.End != "2027-03-14T18:45:00Z" {
		t.Fatalf("unexpected edited event: %s", body)
	}
	expected := map[string]any{
		"summary": "Planning", "wall_start": "2027-03-14T10:30:00", "wall_end": "2027-03-14T11:45:00",
		"timezone": "America/Los_Angeles", "location": "Room 3, west", "url": "https://meet.example.test/team",
		"description": description, "availability": "free",
		"attendees": []any{"alice@example.test", "bob@example.test"},
	}
	for key, value := range expected {
		if actual := apiclient.Decode[map[string]any](t, body)[key]; !reflect.DeepEqual(value, actual) {
			t.Fatalf("%s = %#v, want %#v", key, actual, value)
		}
	}
	for _, untouched := range []string{
		"UID:fixture@example.test\r\n", "X-CUSTOM;X-PARAM=\"a:b\":folded\r\n content\r\n",
		"BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\n",
		"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice@example.test\r\n",
		"ATTENDEE;CN=Dial-in:urn:uuid:room\r\n",
	} {
		if !strings.Contains(saved.ICalendar, untouched) {
			t.Fatalf("lost untouched iCalendar %q: %s", untouched, saved.ICalendar)
		}
	}
	if strings.Contains(saved.ICalendar, "DURATION:") {
		t.Fatal("explicit end must replace DURATION")
	}
	if strings.Contains(saved.ICalendar, "ALTREP") || strings.Contains(saved.ICalendar, "X-ALT-DESC") ||
		!strings.Contains(saved.ICalendar, "DESCRIPTION;LANGUAGE=en:") {
		t.Fatalf("editing text must remove stale alternatives and retain unrelated parameters: %s", saved.ICalendar)
	}
	for _, physicalLine := range strings.Split(saved.ICalendar, "\r\n") {
		if len(physicalLine) > 75 || !utf8.ValidString(physicalLine) {
			t.Fatalf("content line is too long or splits UTF-8: %q", physicalLine)
		}
	}
	if strings.Index(saved.ICalendar, "LOCATION:") >= strings.Index(saved.ICalendar, "BEGIN:VALARM") {
		t.Fatal("new VEVENT properties must precede nested alarms")
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, edit, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 412, "precondition_failed")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if live := apiclient.Decode[httpapi.CalendarEventDocument](t, body); !reflect.DeepEqual(live, saved) {
		t.Fatalf("GET returned a different event: %s", body)
	}

	headers["If-Match"] = saved.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]any{
		"start": "2027-03-14", "end": "2027-03-16", "timezone": "", "location": "", "attendees": []string{},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	allDay := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if allDay.Start != "2027-03-14" || allDay.End != "2027-03-16" ||
		!strings.Contains(allDay.ICalendar, "DTEND;VALUE=DATE:20270316\r\n") ||
		strings.Contains(allDay.ICalendar, "LOCATION:") || strings.Contains(allDay.ICalendar, "mailto:") ||
		!strings.Contains(allDay.ICalendar, "ATTENDEE;CN=Dial-in:urn:uuid:room\r\n") {
		t.Fatalf("unexpected all-day conversion: %s", body)
	}
}

func TestCalendarDuplicateHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	source := createCalendarHTTP(t, f)
	target := createCalendarHTTP(t, f)
	foreign := createCalendarHTTP(t, calendarFixture{TI: f.TI, AliceCookie: f.BobCookie})
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": source.ID, "icalendar": gardenEvent}, "")
	path := calendarEventsPath + "/" + event.ID + "/duplicate"
	headers := apiclient.SameOriginHeaders(f.TI)
	payload := map[string]string{"calendar_id": target.ID}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, path, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 428, "precondition_required")
	headers["If-Match"] = "\"stale\""
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, path, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 412, "precondition_failed")
	headers["If-Match"] = event.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, path, map[string]string{"calendar_id": foreign.ID}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
	headers["Idempotency-Key"] = uuid.NewString()
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, path, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	copy := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	expected := strings.Replace(gardenEvent, "UID:fixture@example.test", "UID:"+copy.ID, 1)
	if copy.ID == event.ID || copy.CalendarID != target.ID || copy.ICalendar != expected ||
		copy.ETag == event.ETag || copy.ETag != resp.Header.Get("ETag") {
		t.Fatalf("unexpected duplicate: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, path, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	if replay := apiclient.Decode[httpapi.CalendarEventDocument](t, body); !reflect.DeepEqual(replay, copy) {
		t.Fatalf("retry duplicated the event twice: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+event.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if live := apiclient.Decode[httpapi.CalendarEventDocument](t, body); !reflect.DeepEqual(live, event) {
		t.Fatalf("duplicate changed the source: %s", body)
	}
}
func TestCalendarConferenceFieldsHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	cal := createCalendarHTTP(t, f)

	raw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:conf-http@example.test", "DTSTAMP:20260101T000000Z",
		"DTSTART:20270314T150000Z", "DTEND:20270314T160000Z",
		"SUMMARY:Product review",
		"LOCATION:Room 4 https://maps.example.test/r4",
		"URL:https://example.test/agenda",
		"DESCRIPTION:Read https://docs.example.test/brief",
		"CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.example.test/review",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	created := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": raw}, "")
	if created.ConferenceURL != "https://video.example.test/review" ||
		created.URL != "https://example.test/agenda" ||
		created.Description != "Read https://docs.example.test/brief" ||
		created.Location != "Room 4 https://maps.example.test/r4" {
		t.Fatalf("created event details = %+v", created.Details)
	}
	if created.ICalendar != raw {
		t.Fatalf("raw iCalendar was modified:\n%s", created.ICalendar)
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+created.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	fetched := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if fetched.ConferenceURL != "https://video.example.test/review" || fetched.ICalendar != raw {
		t.Fatalf("GET event conference_url = %q", fetched.ConferenceURL)
	}

	recurringRaw := strings.Join([]string{
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:conf-recurring@example.test", "DTSTAMP:20260101T000000Z",
		"DTSTART:20270315T150000Z", "DTEND:20270315T160000Z",
		"RRULE:FREQ=DAILY;COUNT=2",
		"SUMMARY:Daily standup",
		"X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
		"END:VEVENT", "END:VCALENDAR", "",
	}, "\r\n")
	recurring := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": recurringRaw}, "")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/calendar/occurrences?start=2027-03-15&end=2027-03-17&timezone=UTC", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	occPage := apiclient.Decode[httpapi.CalendarOccurrencePage](t, body)
	found := 0
	for _, item := range occPage.Items {
		if item.ID != recurring.ID {
			continue
		}
		found++
		if item.OccurrenceDetails == nil || item.OccurrenceDetails.ConferenceURL != "https://meet.google.com/abc-defg-hij" {
			t.Fatalf("occurrence details missing conference_url: %+v", item.OccurrenceDetails)
		}
	}
	if found != 2 {
		t.Fatalf("found %d recurring occurrences, want 2", found)
	}

	unsafeRaw := strings.Replace(raw, "UID:conf-http@example.test", "UID:conf-unsafe@example.test", 1)
	unsafeRaw = strings.Replace(unsafeRaw, "https://video.example.test/review", "javascript:alert(1)", 1)
	unsafe := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": unsafeRaw}, "")
	if unsafe.ConferenceURL != "" {
		t.Fatalf("unsafe conference_url leaked: %q", unsafe.ConferenceURL)
	}

	// POST with structured fields sets conference_url and url independently.
	structured := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id":    cal.ID,
		"summary":        "Quarterly sync",
		"start":          "2027-03-16T15:00:00",
		"end":            "2027-03-16T16:00:00",
		"timezone":       "UTC",
		"url":            "https://docs.example.test/q1",
		"conference_url": "https://video.example.test/q1",
	}, "")
	if structured.ConferenceURL != "https://video.example.test/q1" || structured.URL != "https://docs.example.test/q1" {
		t.Fatalf("structured POST details = %+v", structured.Details)
	}
	if !strings.Contains(structured.ICalendar, "CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://video.example.test/q1\r\n") {
		t.Fatalf("structured POST missing RFC 7986 CONFERENCE:\n%s", structured.ICalendar)
	}

	// PATCH edits conference_url while keeping url intact.
	patchHeaders := func(etag string) map[string]string {
		h := apiclient.SameOriginHeaders(f.TI)
		h["If-Match"] = etag
		return h
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+structured.ID, map[string]any{
		"conference_url": "https://video.example.test/q1-updated",
	}, f.AliceCookie, patchHeaders(structured.ETag))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	edited := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if edited.ConferenceURL != "https://video.example.test/q1-updated" || edited.URL != "https://docs.example.test/q1" {
		t.Fatalf("PATCH conference_url details = %+v", edited.Details)
	}

	// PATCH clears conference_url with empty string while keeping url intact.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+structured.ID, map[string]any{
		"conference_url": "",
	}, f.AliceCookie, patchHeaders(edited.ETag))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	cleared := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if cleared.ConferenceURL != "" || cleared.URL != "https://docs.example.test/q1" {
		t.Fatalf("PATCH clear conference_url details = %+v", cleared.Details)
	}
	if strings.Contains(cleared.ICalendar, "CONFERENCE") {
		t.Fatalf("cleared event still has CONFERENCE:\n%s", cleared.ICalendar)
	}

	// POST and PATCH reject invalid conference_url with 422.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, calendarEventsPath, map[string]any{
		"calendar_id":    cal.ID,
		"summary":        "Bad link",
		"start":          "2027-03-16T17:00:00",
		"timezone":       "UTC",
		"conference_url": "https://user:pass@video.example.test/room",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_calendar_event")

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+cleared.ID, map[string]any{
		"conference_url": "javascript:alert(1)",
	}, f.AliceCookie, patchHeaders(cleared.ETag))
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_calendar_event")
}
