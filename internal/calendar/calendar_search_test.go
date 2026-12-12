package calendar_test

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type calendarSearchHit struct {
	ID, Calendar, Start string
	CalendarID          string              `json:"calendar_id"`
	RecurrenceID        string              `json:"recurrence_id"`
	SummaryHighlight    fts.HighlightedText `json:"summary_highlight"`
	Snippet             *fts.HighlightedText
}

type calendarSearchPage struct {
	pagination.Page[calendarSearchHit]
	Incomplete bool
}

func searchCalendarHTTP(t *testing.T, f calendarFixture, query url.Values) calendarSearchPage {
	t.Helper()
	res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarSearchPath+"?"+query.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	if got := res.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy: %q", got)
	}
	return apiclient.Decode[calendarSearchPage](t, body)
}

func calendarSearchHits(t *testing.T, f calendarFixture, query string, count int) []calendarSearchHit {
	t.Helper()
	hits := searchCalendarHTTP(t, f, url.Values{"q": {query}}).Items
	if len(hits) != count {
		t.Fatalf("search %q: got %+v, want %d hits", query, hits, count)
	}
	return hits
}

func TestCalendarSearchLiveFields(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID, "start": "2027-03-14", "summary": "🌿 Café Check-in",
		"location": "Réunion Annex", "description": "🌲 <em>Woodland</em> west",
		"attendees": []string{"forest-guide@outpost.example"},
	}, "")
	for _, query := range []string{"caf", "reunion", "forest-guide@outpost.example", `"cafe check-in" -east`} {
		if got := calendarSearchHits(t, f, query, 1)[0]; got.ID != event.ID || got.CalendarID != cal.ID || got.Calendar != cal.Name {
			t.Fatalf("unexpected hit for %q: %+v", query, got)
		}
	}
	if got := calendarSearchHits(t, f, "caf", 1)[0].SummaryHighlight; got.Text != event.Summary ||
		len(got.Spans) != 1 || got.Spans[0] != (fts.HighlightSpan{Start: 2, End: 6}) {
		t.Fatalf("summary highlight: %+v", got)
	}
	if got := calendarSearchHits(t, f, "woodland", 1)[0].Snippet; got == nil || got.Text != "🌲 <em>Woodland</em> west" ||
		len(got.Spans) != 1 || got.Spans[0] != (fts.HighlightSpan{Start: 6, End: 14}) {
		t.Fatalf("description highlight: %+v", got)
	}

	for _, tc := range []struct {
		start, end string
		want       int
	}{{"2027-03-13", "2027-03-14", 0}, {"2027-03-14", "2027-03-15", 1}, {"2027-03-15", "2027-03-16", 0}} {
		page := searchCalendarHTTP(t, f, url.Values{"q": {"caf"}, "start": {tc.start}, "end": {tc.end}, "timezone": {"Asia/Tokyo"}})
		if page.Incomplete || len(page.Items) != tc.want {
			t.Fatalf("all-day half-open range [%s, %s) returned %+v", tc.start, tc.end, page)
		}
	}

	path := calendarEventsPath + "/" + event.ID
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = event.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, path, map[string]string{"location": "Basalt Hall"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	calendarSearchHits(t, f, "reunion", 0)
	calendarSearchHits(t, f, "basalt", 1)
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	calendarSearchHits(t, f, "basalt", 0)
}

const searchSeries = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost Test//EN\r\n" +
	"BEGIN:VEVENT\r\nUID:search-series\r\nDTSTAMP:20260101T000000Z\r\n" +
	"DTSTART:20270308T233000Z\r\nDTEND:20270309T003000Z\r\nSUMMARY:Orchard regular\r\n" +
	"RRULE:FREQ=DAILY;COUNT=9\r\nEXDATE:20270309T233000Z\r\nEND:VEVENT\r\n" +
	"BEGIN:VEVENT\r\nUID:search-series\r\nDTSTAMP:20260101T000000Z\r\n" +
	"RECURRENCE-ID:20270310T233000Z\r\nDTSTART:20270320T000000Z\r\nSUMMARY:Orchard relocated\r\n" +
	"LOCATION:Granary\r\nEND:VEVENT\r\n" +
	"BEGIN:VEVENT\r\nUID:search-series\r\nDTSTAMP:20260101T000000Z\r\n" +
	"RECURRENCE-ID:20270311T233000Z\r\nDTSTART:20270311T233000Z\r\nSUMMARY:Orchard canceled\r\n" +
	"STATUS:CANCELLED\r\nEND:VEVENT\r\n" +
	"BEGIN:VEVENT\r\nUID:search-series\r\nDTSTAMP:20260101T000000Z\r\n" +
	"RECURRENCE-ID;RANGE=THISANDFUTURE:20270313T233000Z\r\nDTSTART:20270314T003000Z\r\n" +
	"SUMMARY:Orchard greenhouse\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

func TestCalendarSearchOccurrencesAndCursor(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": searchSeries}, "")
	calendarSearchHits(t, f, "orchard", 3)
	calendarSearchHits(t, f, "canceled", 0)
	for _, tc := range []struct {
		name, query, date, end, zone, want string
	}{
		{"overlap after midnight", "regular", "2027-03-09", "2027-03-10", "UTC", "2027-03-08T23:30:00Z"},
		{"before exclusive end", "regular", "2027-03-07", "2027-03-08", "UTC", ""},
		{"excluded and moved away", "orchard", "2027-03-10", "2027-03-11", "UTC", ""},
		{"canceled and moved away", "orchard", "2027-03-11", "2027-03-12", "UTC", ""},
		{"moved into range", "granary", "2027-03-20", "2027-03-21", "UTC", "2027-03-20T00:00:00Z"},
		{"viewer timezone", "granary", "2027-03-19", "2027-03-20", "America/Los_Angeles", "2027-03-20T00:00:00Z"},
		{"future range exception", "greenhouse", "2027-03-15", "2027-03-16", "UTC", "2027-03-15T00:30:00Z"},
		{"master text not applied to overridden date", "regular", "2027-03-15", "2027-03-16", "UTC", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			page := searchCalendarHTTP(t, f, url.Values{
				"q": {tc.query}, "calendar_id": {cal.ID}, "start": {tc.date}, "end": {tc.end}, "timezone": {tc.zone},
			})
			if tc.want == "" {
				if len(page.Items) != 0 {
					t.Fatalf("expected no match, got %+v", page)
				}
				return
			}
			if page.Incomplete || len(page.Items) != 1 || page.Items[0].ID != event.ID || page.Items[0].Start != tc.want {
				t.Fatalf("expected one occurrence at %s: %+v", tc.want, page)
			}
			hit := page.Items[0]
			values := url.Values{"date": {hit.Start[:10]}, "recurrence_id": {hit.RecurrenceID}}
			resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+hit.ID+"/occurrence?"+values.Encode(), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			got := apiclient.Decode[httpapi.CalendarEventResource](t, body)
			if got.Start != tc.want || got.Summary != hit.SummaryHighlight.Text || got.OccurrenceDetails == nil {
				t.Fatalf("deep link resolved to the wrong occurrence: %+v", got)
			}
		})
	}
	query := url.Values{"q": {"orchard"}, "start": {"2027-03-08"}, "end": {"2027-03-21"}, "limit": {"1"}}
	seen := map[string]bool{}
	for range 3 {
		page := searchCalendarHTTP(t, f, query)
		if len(page.Items) != 1 || seen[page.Items[0].RecurrenceID] {
			t.Fatalf("invalid keyset page: %+v", page)
		}
		seen[page.Items[0].RecurrenceID] = true
		if page.NextCursor != nil {
			query.Set("cursor", *page.NextCursor)
		}
		if page.HasMore != (len(seen) < 3) {
			t.Fatalf("wrong pagination state: %+v", page)
		}
	}
	query.Set("end", "2027-03-23")
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarSearchPath+"?"+query.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_cursor")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarSearchPath+"?start=2027-01-01", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_range")
}

func TestCalendarSearchWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	bob := calendarFixture{TI: f.TI, AliceCookie: f.BobCookie}
	aliceCal, bobCal := createCalendarHTTP(t, f), createCalendarHTTP(t, bob)
	aliceEvent := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": aliceCal.ID, "summary": "Private lilac Alice", "start": "2027-03-14"}, "")
	bobEvent := createCalendarEventHTTP(t, bob, map[string]string{"calendar_id": bobCal.ID, "summary": "Private lilac Bob", "start": "2027-03-14"}, "")
	if got := calendarSearchHits(t, f, "lilac", 1)[0]; got.ID != aliceEvent.ID {
		t.Fatalf("Alice's result: %+v", got)
	}
	if got := calendarSearchHits(t, bob, "lilac", 1)[0]; got.ID != bobEvent.ID {
		t.Fatalf("Bob's result: %+v", got)
	}
	for _, cookie := range []*http.Cookie{f.AliceCookie, f.AdminCookie} {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarSearchPath+"?q=lilac&calendar_id="+bobCal.ID, nil, cookie, nil)
		apiclient.AssertStatus(t, res, body, 404, "not_found")
	}
	for _, path := range []string{calendarSearchPath, unifiedSearchPath} {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path+"?q=lilac", nil, nil, nil)
		apiclient.AssertStatus(t, res, body, 401, "unauthenticated")
	}
	share := createShareLinkForTest(t, f, successfulUpload(t, f, "", "Public.txt", nil, nil).ID, "Public")
	res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarSearchPath+"?q=lilac", nil, nil, apiclient.BearerHeader(extractShareToken(t, share.URL)))
	apiclient.AssertStatus(t, res, body, 401, "unauthenticated")

	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	if status != 200 || tokens.Access == "" {
		t.Fatalf("exchange workspace:read token: %d", status)
	}
	bearerResults := searchWorkspace(t, f, nil, apiclient.BearerHeader(tokens.Access), url.Values{"q": {"calendar:lilac"}})
	if len(bearerResults.Calendar) != 1 || bearerResults.Calendar[0].ID != bobEvent.ID {
		t.Fatalf("OAuth Calendar scope: %+v", bearerResults)
	}
	adminResults := searchWorkspace(t, f, f.AdminCookie, nil, url.Values{"q": {"calendar:lilac"}})
	if len(adminResults.Calendar) != 0 {
		t.Fatalf("Admin search crossed Workspace boundary: %+v", adminResults)
	}

	// Alice's canonical row has Bob's token. Bob's canonical row has Alice's.
	// Each ownership check must reject one of these rows independently.
	for _, row := range []struct{ id, workspace string }{{aliceEvent.ID, f.Bob.WorkspaceID}, {bobEvent.ID, f.Alice.WorkspaceID}} {
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE calendar_fts SET ws_token = ? WHERE event_id = ?", fts.WorkspaceToken(row.workspace), row.id); err != nil {
			t.Fatal(err)
		}
	}
	for _, query := range []string{"lilac", `lilac OR {ws_token}:*`, "-missing"} {
		calendarSearchHits(t, f, query, 0)
		got := searchWorkspace(t, f, f.AliceCookie, nil, url.Values{"q": {"calendar:" + query}, "workspace_id": {f.Bob.WorkspaceID}})
		if len(got.Calendar) != 0 {
			t.Fatalf("unified search crossed Workspace boundary: %+v", got)
		}
	}
}

func TestCalendarSearchBackfillAndSharedBatch(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	migrations := testutil.MigrationsBefore(t, "calendar_search")
	dataDir := t.TempDir()
	older, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: migrations})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(ctx); err != nil {
		_ = older.Close()
		t.Fatalf("migrate pre-migration db: %v", err)
	}
	const userID = "usr_01ab7736-a7a2-7000-8000-000000000091"
	const wsID = "wsp_01ab7736-a7a2-7000-8000-000000000091"
	const calID = "cal_01ab7736-a7a2-7000-8000-000000000091"
	const now = "2027-03-08T00:00:00Z"
	legacyID := id.MustNew(id.PrefixEvent)
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at) VALUES (?, 'cal-search@example.test', 'calsearch', 'Cal Search', 'active', 'calsearch', ?, ?)`,
		userID, now, now); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx,
		`INSERT INTO calendars (id, workspace_id, slug, name) VALUES (?, ?, 'personal', 'Personal')`, calID, wsID); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if _, err := older.Writer().ExecContext(ctx, `
INSERT INTO calendar_events (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, editable_start, recurring)
VALUES (?, ?, ?, 'search-series', ?, 'Orchard regular', '2027-03-08T23:30:00Z', '', FALSE, TRUE)`, legacyID, wsID, calID, searchSeries); err != nil {
		_ = older.Close()
		t.Fatal(err)
	}
	if err := older.Close(); err != nil {
		t.Fatal(err)
	}

	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	ftsCount := func(term string) (int, string, string) {
		t.Helper()
		rows, err := store.Reader().QueryContext(ctx,
			`SELECT event_id, recurrence_id FROM calendar_fts WHERE calendar_fts MATCH ?`,
			fmtFTSWorkspaceMatch(wsID, term))
		if err != nil {
			t.Fatalf("query calendar_fts %q: %v", term, err)
		}
		defer rows.Close()
		var n int
		var firstEvt, firstRec string
		for rows.Next() {
			var evt, rec string
			if err := rows.Scan(&evt, &rec); err != nil {
				t.Fatal(err)
			}
			if n == 0 {
				firstEvt, firstRec = evt, rec
			}
			n++
		}
		return n, firstEvt, firstRec
	}

	if n, gotID, gotRec := ftsCount("granary"); n != 1 || gotID != legacyID || gotRec != "2027-03-10T23:30:00Z" {
		t.Fatalf("backfill did not include moved exceptions: count=%d id=%q rec=%q", n, gotID, gotRec)
	}

	newID := id.MustNew(id.PrefixEvent)
	newPayload := strings.ReplaceAll(searchSeries, "search-series", "new-series")
	mutate := func(finish error) error {
		return store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for _, row := range []struct{ id, uid, raw string }{
				{legacyID, "search-series", strings.ReplaceAll(searchSeries, "Orchard", "Firgrove")},
				{newID, "new-series", strings.ReplaceAll(newPayload, "Orchard", "Firgrove")},
			} {
				_, err := q.DB().ExecContext(ctx, `
INSERT INTO calendar_events (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, editable_start, recurring, dav_name)
VALUES (?, ?, ?, ?, ?, 'Firgrove regular', '2027-03-08T23:30:00Z', '', FALSE, TRUE, ?)
ON CONFLICT (id) DO UPDATE SET ical = excluded.ical, summary = excluded.summary
`, row.id, wsID, calID, row.uid, row.raw, row.id+".ics")
				if err != nil {
					return err
				}
			}
			return finish
		})
	}
	rollback := errors.New("rollback batch")
	if err := mutate(rollback); !errors.Is(err, rollback) {
		t.Fatalf("rollback: %v", err)
	}
	if n, _, _ := ftsCount("firgrove"); n != 0 {
		t.Fatalf("rollback left %d firgrove FTS rows", n)
	}
	if err := mutate(nil); err != nil {
		t.Fatal(err)
	}
	if n, _, _ := ftsCount("firgrove"); n != 6 {
		t.Fatalf("commit produced %d firgrove FTS rows, want 6", n)
	}
	if n, _, _ := ftsCount("orchard"); n != 0 {
		t.Fatalf("stale orchard FTS rows remain: %d", n)
	}

	if _, err := store.Writer().ExecContext(ctx, "DELETE FROM calendars WHERE id = ?", calID); err != nil {
		t.Fatal(err)
	}
	var indexed int
	if err := store.Reader().QueryRowContext(ctx, "SELECT count(*) FROM calendar_fts").Scan(&indexed); err != nil || indexed != 0 {
		t.Fatalf("cascade left %d FTS documents: %v", indexed, err)
	}
}

func fmtFTSWorkspaceMatch(wsID, term string) string {
	return "{ws_token}:" + fts.WorkspaceToken(wsID) + " AND " + term
}

func TestCalendarSearchDAVWrites(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	setup := readDAVSetup(t, f.TI, f.AliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	credential, _ := createAppPassword(t, f, f.AliceCookie, "Calendar search client", "")
	path := principal.Path + "calendars/" + cal.Slug + "/search-life.ics"
	resp, body := davRequest(t, f.TI, http.MethodPut, path, gardenEvent, setup.Username, credential.Password, map[string]string{"If-None-Match": "*"})
	assertDAVStatus(t, resp, body, 201)
	calendarSearchHits(t, f, "garden", 1)
	edit := strings.Replace(gardenEvent, "SUMMARY:Garden day", "SUMMARY:Wildflower day", 1)
	resp, body = davRequest(t, f.TI, http.MethodPut, path, edit, setup.Username, credential.Password, map[string]string{"If-Match": resp.Header.Get("ETag")})
	assertDAVStatus(t, resp, body, 204)
	calendarSearchHits(t, f, "garden", 0)
	calendarSearchHits(t, f, "wildflower", 1)
	resp, body = davRequest(t, f.TI, http.MethodDelete, path, "", setup.Username, credential.Password, map[string]string{"If-Match": resp.Header.Get("ETag")})
	assertDAVStatus(t, resp, body, 204)
	calendarSearchHits(t, f, "wildflower", 0)
}

func TestCalendarSearchFollowsScopedOccurrenceEdits(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": scopedCalendarFixture(
		"UID:search-scope@example.test", "DTSTART;VALUE=DATE:20270301", "RRULE:FREQ=DAILY;COUNT=6", "SUMMARY:Pottery class",
	)}, "")
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = event.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, scopedEventPath(event.ID, "occurrence", "2027-03-02"),
		map[string]string{"location": "Kiln room"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := calendarSearchHits(t, f, "kiln", 1)[0]; got.ID != event.ID || got.RecurrenceID != "2027-03-02" {
		t.Fatalf("a single-occurrence edit should be found as its exception: %+v", got)
	}
	// One series and one exception, not six occurrences.
	calendarSearchHits(t, f, "pottery", 2)

	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, scopedEventPath(event.ID, "following", "2027-03-04"),
		map[string]string{"summary": "Glazing class"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	future := apiclient.Decode[httpapi.CalendarEventDocument](t, body)
	if got := calendarSearchHits(t, f, "glazing", 1)[0]; got.ID != future.ID || got.Start != "2027-03-04" {
		t.Fatalf("the split-off series should be searchable at once: %+v", got)
	}
	for _, tc := range []struct{ query, start, end, want string }{
		{"pottery", "2027-03-05", "2027-03-06", ""},
		{"glazing", "2027-03-05", "2027-03-06", future.ID},
		{"pottery", "2027-03-03", "2027-03-04", event.ID},
	} {
		page := searchCalendarHTTP(t, f, url.Values{"q": {tc.query}, "start": {tc.start}, "end": {tc.end}})
		if (tc.want == "") != (len(page.Items) == 0) || (tc.want != "" && page.Items[0].ID != tc.want) {
			t.Fatalf("%s on %s: %+v, want %q", tc.query, tc.start, page.Items, tc.want)
		}
	}
}

func TestCalendarOccurrenceLookupAcceptsViewerDay(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	series := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": searchSeries}, "")
	single := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "start": "2027-03-14", "summary": "Single"}, "")
	lookup := func(event, recurrenceID, date string, status int) httpapi.CalendarEventResource {
		t.Helper()
		values := url.Values{"date": {date}, "recurrence_id": {recurrenceID}}
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+event+"/occurrence?"+values.Encode(), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, status, map[int]string{404: "not_found"}[status])
		if status != 200 {
			return httpapi.CalendarEventResource{}
		}
		return apiclient.Decode[httpapi.CalendarEventResource](t, body)
	}
	// 23:30 UTC on 8 March is already 9 March for a viewer in Tokyo.
	for _, date := range []string{"2027-03-08", "2027-03-09"} {
		if got := lookup(series.ID, "2027-03-08T23:30:00Z", date, 200); got.Start != "2027-03-08T23:30:00Z" || got.Summary != "Orchard regular" {
			t.Fatalf("lookup on %s: %+v", date, got)
		}
	}
	lookup(series.ID, "2027-03-08T23:30:00Z", "2027-03-12", 404)
	lookup(series.ID, "2027-03-09T23:30:00Z", "2027-03-09", 404) // excluded
	lookup(series.ID, "2027-03-11T23:30:00Z", "2027-03-11", 404) // cancelled
	lookup(single.ID, "2027-03-14", "2027-03-14", 404)
}

func TestCalendarSearchSeriesOpensNextOccurrenceAndIgnoresMovedCopies(t *testing.T) {
	t.Parallel()
	// The harness clock starts on 2026-11-26.
	f := newSingleUserCalendarFixture(t)
	cal := createCalendarHTTP(t, f)
	const standup = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost Test//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:standup\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20250106\r\n" +
		"RRULE:FREQ=WEEKLY\r\nSUMMARY:Standup\r\nLOCATION:Loft\r\nEND:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nUID:standup\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID;VALUE=DATE:20261130\r\n" +
		"DTSTART;VALUE=DATE:20261201\r\nSUMMARY:Standup\r\nLOCATION:Loft\r\nEND:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nUID:standup\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID;VALUE=DATE:20261207\r\n" +
		"DTSTART;VALUE=DATE:20261208\r\nSUMMARY:Standup\r\nLOCATION:Loft\r\nEND:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nUID:standup\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID;VALUE=DATE:20261214\r\n" +
		"DTSTART;VALUE=DATE:20261214\r\nSUMMARY:Standup\r\nLOCATION:Rooftop\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": standup}, "")

	// Instances that only moved share the series row; a changed location does not.
	hits := calendarSearchHits(t, f, "standup", 2)
	if hits[0].ID != event.ID || hits[1].ID != event.ID {
		t.Fatalf("unexpected hits: %+v", hits)
	}
	if got := calendarSearchHits(t, f, "loft", 1)[0]; got.RecurrenceID != "2026-11-30" || got.Start != "2026-12-01" {
		t.Fatalf("a series hit should open its next occurrence, here the moved one: %+v", got)
	}
	if got := calendarSearchHits(t, f, "rooftop", 1)[0]; got.RecurrenceID != "2026-12-14" {
		t.Fatalf("changed exception: %+v", got)
	}
	page := searchCalendarHTTP(t, f, url.Values{"q": {"loft"}, "start": {"2026-12-08"}, "end": {"2026-12-09"}})
	if len(page.Items) != 1 || page.Items[0].RecurrenceID != "2026-12-07" || page.Items[0].Start != "2026-12-08" {
		t.Fatalf("a date filter should still find a moved copy through the series row: %+v", page)
	}
	page = searchCalendarHTTP(t, f, url.Values{"q": {"loft"}, "start": {"2026-12-14"}, "end": {"2026-12-15"}})
	if len(page.Items) != 0 {
		t.Fatalf("the changed exception no longer shows the series location: %+v", page)
	}
}
