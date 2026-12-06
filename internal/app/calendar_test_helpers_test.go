package app_test

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	calendarsPath       = "/api/v1/calendars"
	calendarEventsPath  = "/api/v1/calendar/events"
	calendarSearchPath  = "/api/v1/calendar/search"
	calendarImportsPath = "/api/v1/calendar/imports"
	connectionsPath     = "/api/v1/sync/connections"
	fixturePublicIP     = "93.184.216.34"
	fixturePrivateIP    = "192.168.55.10"
	feedName            = "Published Schedule"

	gardenEvent = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:fixture@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270314\r\nSUMMARY:Garden day\r\nX-CUSTOM;X-PARAM=\"a:b\":folded\r\n content\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

	searchSeries = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost Test//EN\r\n" +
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

type importPreview struct {
	Events     int
	Components int
	Collisions []struct {
		UID  string
		ETag string
	}
	Warnings []struct {
		Entry   int
		Message string
	}
}

type importProgress struct {
	CalendarID string `json:"calendar_id"`
	Total      int
	Processed  int
	Created    int
	Updated    int
	Skipped    int
	Warnings   int
}

func createCalendarHTTP(t *testing.T, f isolationFixture) httpapi.CalendarResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Personal"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 201, "")
	return decodeIsolation[httpapi.CalendarResource](t, body)
}

func createCalendarEventHTTP(t *testing.T, f isolationFixture, payload any, key string) httpapi.CalendarEventDocument {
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

func duplicateCalendarEventIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	target := calendarEventIsolationTarget(t, f)
	target.payload = map[string]string{"calendar_id": createCalendarHTTP(t, f).ID}
	return target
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

func searchCalendarHTTP(t *testing.T, f isolationFixture, query url.Values) calendarSearchPage {
	t.Helper()
	res, body := doJSONReq(t, f.ti, http.MethodGet, calendarSearchPath+"?"+query.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, body, 200, "")
	if got := res.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy: %q", got)
	}
	return decodeIsolation[calendarSearchPage](t, body)
}

func calendarSearchHits(t *testing.T, f isolationFixture, query string, count int) []calendarSearchHit {
	t.Helper()
	hits := searchCalendarHTTP(t, f, url.Values{"q": {query}}).Items
	if len(hits) != count {
		t.Fatalf("search %q: got %+v, want %d hits", query, hits, count)
	}
	return hits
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

func testFeed(t *testing.T, handler http.HandlerFunc) (*httptest.Server, *atomic.Int32, testutil.Option) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	dials := new(atomic.Int32)
	return server, dials, testutil.WithProviderNetwork(outbound.Network{
		LookupIP: func(_ context.Context, _, hostname string) ([]netip.Addr, error) {
			addresses := map[string][]string{
				"published.example.test.": {fixturePublicIP},
				"alternate.example.test.": {fixturePublicIP},
				"lan.example.test.":       {fixturePrivateIP},
				"loop.example.test.":      {"127.0.0.1"},
				"link.example.test.":      {"169.254.169.254"},
				"mixed.example.test.":     {fixturePublicIP, "127.0.0.1"},
				"ula-cloud.example.test.": {"fd20:ce::254"},
			}
			var ips []netip.Addr
			for _, ip := range addresses[hostname] {
				ips = append(ips, netip.MustParseAddr(ip))
			}
			return ips, nil
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, _ := net.SplitHostPort(address)
			_, fixturePort, _ := net.SplitHostPort(server.Listener.Addr().String())
			if (host != fixturePublicIP && host != fixturePrivateIP) || port != fixturePort {
				return nil, errors.New("unexpected provider dial")
			}
			dials.Add(1)
			return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
		},
	})
}

func feedAddress(server *httptest.Server, host string) string {
	return strings.Replace(server.URL, "127.0.0.1", host, 1)
}

func submitSubscription(t *testing.T, f isolationFixture, source, idempotencyKey string) string {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	if idempotencyKey != "" {
		headers["Idempotency-Key"] = idempotencyKey
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/calendar-feed",
		map[string]string{"url": source, "name": feedName}, f.aliceCookie, headers)
	if resp.StatusCode != 202 {
		t.Log(f.ti.Logs.String())
	}
	assertAccountStatus(t, resp, body, 202, "")
	job := decodeIsolation[struct {
		JobID string `json:"job_id"`
	}](t, body).JobID
	if job == "" || resp.Header.Get("Location") != "/api/v1/jobs/"+job {
		t.Fatalf("invalid subscription acceptance: %s, %#v", body, resp.Header)
	}
	return job
}

func listConnections(t *testing.T, f isolationFixture, cookie *http.Cookie) []httpapi.SyncConnectionResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, connectionsPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[struct {
		Items []httpapi.SyncConnectionResource
	}](t, body).Items
}

func subscriptionEvents(t *testing.T, f isolationFixture) map[string]httpapi.CalendarEventResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	items := decodeIsolation[struct {
		Items []httpapi.CalendarEventResource
	}](t, body).Items
	events := make(map[string]httpapi.CalendarEventResource, len(items))
	for _, item := range items {
		events[item.Summary] = item
	}
	return events
}

func doneFeedJob(t *testing.T, f isolationFixture, jobID, status string) {
	t.Helper()
	waitUntilApp(t, func() bool {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/jobs/"+jobID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		got := decodeIsolation[httpapi.JobResponseBody](t, body)
		switch got.Status {
		case "succeeded", "failed", "cancelled":
			if got.Status != status {
				t.Fatalf("job status %s, want %s: %s", got.Status, status, body)
			}
			return true
		default:
			return false
		}
	}, "subscription job "+jobID)
}

func feedDisconnect(t *testing.T, f isolationFixture, connectionID string, count int, keep bool, status int) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/"+connectionID+"/disconnect",
		map[string]any{"expected_events": count, "keep_copies": keep}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, status, "")
}

func awaitCalendarImport(t *testing.T, f isolationFixture, location string) importProgress {
	t.Helper()
	var progress importProgress
	driveUploadEventually(t, "Calendar import job", func() bool {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, location, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, 200, "")
		job := decodeIsolation[httpapi.JobResponseBody](t, raw)
		switch job.Status {
		case "failed", "cancelled":
			t.Fatalf("import job stopped: %s", raw)
		case "succeeded":
			progress = decodeIsolation[importProgress](t, job.Progress)
			return true
		}
		return false
	})
	return progress
}
