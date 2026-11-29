package app_test

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const connectionsPath = "/api/v1/sync/connections"
const fixturePublicIP = "93.184.216.34"
const fixturePrivateIP = "192.168.55.10"
const feedName = "Published Schedule"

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

func syncFeedNow(t *testing.T, f isolationFixture, connectionID string) string {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/"+connectionID+"/refresh", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 202, "")
	return decodeIsolation[struct {
		JobID string `json:"job_id"`
	}](t, body).JobID
}

func feedDisconnect(t *testing.T, f isolationFixture, connectionID string, count int, keep bool, status int) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/"+connectionID+"/disconnect",
		map[string]any{"expected_events": count, "keep_copies": keep}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, status, "")
}

func TestCalendarSubscriptionLifecycleHTTP(t *testing.T) {
	t.Parallel()
	const oldTag = `"fixture-one"`
	const lastModified = "Mon, 16 Nov 2026 09:00:00 GMT"
	const feedStart = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n"
	const feedEnd = "END:VCALENDAR\r\n"
	garden := strings.TrimSuffix(strings.TrimPrefix(gardenEvent, feedStart), feedEnd)
	const recurring = "BEGIN:VEVENT\r\nUID:removed\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270315\r\n" +
		"SUMMARY:Remove me\r\nRRULE:FREQ=WEEKLY;COUNT=2\r\nEND:VEVENT\r\n" +
		"BEGIN:VEVENT\r\nUID:removed\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270323\r\n" +
		"RECURRENCE-ID;VALUE=DATE:20270322\r\nSUMMARY:Moved provider occurrence\r\nEND:VEVENT\r\n"
	var mu sync.Mutex
	body, tag, notModified := feedStart+garden+recurring+feedEnd, oldTag, false
	var seen []http.Header
	server, _, opt := testFeed(t, func(w http.ResponseWriter, req *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		seen = append(seen, req.Header.Clone())
		if req.URL.Path == "/entry" {
			http.Redirect(w, req, "/feed?token=private-fixture-url", http.StatusFound)
			return
		}
		if notModified && req.Header.Get("If-None-Match") == tag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", tag)
		w.Header().Set("Last-Modified", lastModified)
		_, _ = w.Write([]byte(body))
	})
	setResponse := func(raw, etag string, unchanged bool) {
		mu.Lock()
		defer mu.Unlock()
		body, tag, notModified = raw, etag, unchanged
	}
	f := newIsolationFixture(t, opt)
	source := feedAddress(server, "published.example.test") + "/entry?token=private-fixture-url"
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/calendar-feed/test",
		map[string]string{"url": source}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, 200, "")
	if got := decodeIsolation[struct{ Events int }](t, raw).Events; got != 2 {
		t.Fatalf("test counted %d events, want 2", got)
	}

	streamCtx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(streamCtx, http.MethodGet, f.ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(f.aliceCookie)
	stream, err := f.ti.Client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	key := uuid.NewString()
	job := submitSubscription(t, f, source, key)
	doneFeedJob(t, f, job, "succeeded")
	if replay := submitSubscription(t, f, source, key); replay != job {
		t.Fatalf("retry spawned another subscription job: %s", replay)
	}
	connections := listConnections(t, f, f.aliceCookie)
	if len(connections) != 1 || connections[0].State != "ready" || connections[0].LastSuccessAt == "" {
		t.Fatalf("wrong connection status: %+v", connections)
	}
	connection := connections[0]
	if connection.Origin != feedAddress(server, "published.example.test") || strings.Contains(f.ti.Logs.String(), "private-fixture-url") {
		t.Fatal("the feed URL secret appeared in the connection origin or logs")
	}
	var stored string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT source_cipher FROM calendar_subscriptions WHERE connection_id = ?", connection.ID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored == "" || strings.Contains(stored, "private-fixture-url") {
		t.Fatal("the source URL was not encrypted")
	}
	events := subscriptionEvents(t, f)
	first := events["Garden day"]
	removed := events["Remove me"]
	if len(events) != 2 || first.ID == "" || removed.ID == "" || !removed.Recurring {
		t.Fatalf("wrong imported events: %+v", events)
	}
	streamScanner := bufio.NewScanner(stream.Body)
	var sawSync, sawJob, sawItem bool
	for (!sawSync || !sawJob || !sawItem) && streamScanner.Scan() {
		line := streamScanner.Text()
		sawSync = sawSync || line == "event: sync.status"
		sawJob = sawJob || line == "event: job.updated"
		sawItem = sawItem || strings.Contains(line, first.ID)
	}
	if !sawSync || !sawJob || !sawItem {
		t.Fatalf("SSE signals missing: sync=%t job=%t item=%t", sawSync, sawJob, sawItem)
	}
	cancel()

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/calendar/occurrences?start=2027-03-21&end=2027-03-25&timezone=UTC", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, 200, "")
	occurrences := decodeIsolation[struct {
		Items []httpapi.CalendarEventResource
	}](t, raw).Items
	if len(occurrences) != 1 || occurrences[0].ID != removed.ID || occurrences[0].Start != "2027-03-23" ||
		occurrences[0].Summary != "Moved provider occurrence" {
		t.Fatalf("unexpected imported recurrence exception: %s", raw)
	}

	calPath := calendarsPath + "/" + connection.CalendarID
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, calPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, 200, "")
	cal := decodeIsolation[httpapi.CalendarResource](t, raw)
	if !cal.ReadOnly || cal.DAVExposed || cal.SyncConnectionID != connection.ID {
		t.Fatalf("unexpected subscription Calendar: %+v", cal)
	}
	targetPath := calendarEventsPath + "/" + first.ID
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, targetPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, 200, "")
	if document := decodeIsolation[httpapi.CalendarEventDocument](t, raw); document.ICalendar != gardenEvent {
		t.Fatalf("canonical event did not preserve folded and alarm lines: %+v", document)
	}
	if len(listConnections(t, f, f.bobCookie)) != 0 || len(listConnections(t, f, f.adminCookie)) != 0 {
		t.Fatal("subscription leaked outside the Workspace")
	}

	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = first.ETag
	for _, method := range []string{http.MethodPatch, http.MethodDelete} {
		var data any
		if method == http.MethodPatch {
			data = map[string]string{"summary": "Unwanted write"}
		}
		resp, raw = doJSONReq(t, f.ti, method, targetPath, data, f.aliceCookie, headers)
		assertAccountStatus(t, resp, raw, 403, "read_only_calendar")
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath,
		map[string]string{"calendar_id": cal.ID, "summary": "Unwanted write", "start": first.Start}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, 403, "read_only_calendar")
	local := createCalendarHTTP(t, f)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, targetPath+"/duplicate", map[string]string{"calendar_id": local.ID}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, 201, "")
	copy := decodeIsolation[httpapi.CalendarEventDocument](t, raw)
	if copy.ID == first.ID || copy.CalendarID != local.ID || !strings.Contains(copy.ICalendar, "BEGIN:VALARM") {
		t.Fatalf("copy did not create a separate local event: %+v", copy)
	}

	credential, _ := f.createAppPassword(t, f.aliceCookie, "Read calendar feed", "")
	dav := readDAVSetup(t, f.ti, f.aliceCookie)
	href := "/dav/" + dav.Username + "/calendars/" + cal.Slug + "/" + first.ID + ".ics"
	davResp, davRaw := davRequest(t, f.ti, http.MethodGet, href, "", dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, davRaw, 404)
	calHeaders := sameOriginHeaders(f.ti)
	calHeaders["If-Match"] = cal.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, calPath, map[string]bool{"dav_exposed": true}, f.aliceCookie, calHeaders)
	assertAccountStatus(t, resp, raw, 200, "")
	davResp, davRaw = davRequest(t, f.ti, http.MethodGet, href, "", dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, davRaw, 200)
	davResp, davRaw = davRequest(t, f.ti, http.MethodDelete, href, "", dav.Username, credential.Password, map[string]string{"If-Match": first.ETag})
	assertDAVStatus(t, davResp, davRaw, 403)

	setResponse("", oldTag, true)
	doneFeedJob(t, f, syncFeedNow(t, f, connection.ID), "succeeded")
	mu.Lock()
	latest := seen[len(seen)-1].Clone()
	redirect := seen[len(seen)-2].Clone()
	mu.Unlock()
	if redirect.Get("If-None-Match") != "" || redirect.Get("If-Modified-Since") != "" {
		t.Fatalf("conditional validators leaked to the redirecting resource: %v", redirect)
	}
	if latest.Get("If-None-Match") != oldTag || latest.Get("If-Modified-Since") != lastModified {
		t.Fatalf("refresh omitted conditional validators: %v", latest)
	}
	if got := subscriptionEvents(t, f)["Remove me"]; got.ETag != removed.ETag {
		t.Fatal("304 changed an event version")
	}

	setResponse("not a calendar", `"bad"`, false)
	doneFeedJob(t, f, syncFeedNow(t, f, connection.ID), "failed")
	if current := listConnections(t, f, f.aliceCookie)[0]; current.State != "error" || !strings.Contains(current.Detail, "valid iCalendar") {
		t.Fatalf("malformed feed failure was hidden: %+v", current)
	}
	setResponse(feedStart+feedEnd, `"empty"`, false)
	doneFeedJob(t, f, syncFeedNow(t, f, connection.ID), "succeeded")
	if current := listConnections(t, f, f.aliceCookie)[0]; current.State != "empty_guard" || len(subscriptionEvents(t, f)) != 2 {
		t.Fatalf("unexpected empty feed was not guarded: %+v", current)
	}

	changed := strings.Replace(garden, "Garden day", "Changed garden", 1)
	setResponse(feedStart+changed+feedEnd, `"fixture-two"`, false)
	f.ti.Clock.Advance(60 * time.Minute)
	waitUntilApp(t, func() bool {
		for _, updated := range listConnections(t, f, f.aliceCookie) {
			if updated.JobID != "" && updated.JobStatus == "succeeded" && updated.State == "ready" {
				return subscriptionEvents(t, f)["Changed garden"].ID == first.ID
			}
		}
		return false
	}, "automatic subscription poll")
	events = subscriptionEvents(t, f)
	if events["Changed garden"].ETag == first.ETag || events["Remove me"].ID != "" {
		t.Fatalf("poll did not reconcile changed and removed events: %+v", events)
	}
	feedDisconnect(t, f, connection.ID, 2, false, 409)
	feedDisconnect(t, f, connection.ID, 1, false, 204)
	if len(listConnections(t, f, f.aliceCookie)) != 0 || len(subscriptionEvents(t, f)) != 1 {
		t.Fatal("default disconnect did not remove exactly the synced copies")
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?pillars=calendar&limit=200", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, 200, "")
	deltas := decodeIsolation[httpapi.SyncChangesResponseBody](t, raw)
	for _, item := range []struct{ id, op string }{{first.ID, "upsert"}, {first.ID, "delete"}, {removed.ID, "delete"}, {connection.ID, "delete"}} {
		found := false
		for _, delta := range deltas.Items {
			found = found || delta.ResourceID == item.id && delta.Op == item.op
		}
		if !found {
			t.Errorf("missing shared Calendar change %s %s", item.op, item.id)
		}
	}
}

func TestCalendarSubscriptionDisconnectFencesHTTP(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	server, _, opt := testFeed(t, func(w http.ResponseWriter, req *http.Request) {
		raw := gardenEvent
		if calls.Add(1) == 2 {
			close(entered)
			select {
			case <-release:
			case <-req.Context().Done():
				return
			}
			raw = strings.Replace(raw, "Garden day", "Late provider change", 1)
		}
		_, _ = fmt.Fprint(w, raw)
	})
	f := newIsolationFixture(t, opt)
	defer close(release)
	source := feedAddress(server, "published.example.test") + "/feed"
	doneFeedJob(t, f, submitSubscription(t, f, source, ""), "succeeded")
	connection := listConnections(t, f, f.aliceCookie)[0]
	initial := subscriptionEvents(t, f)["Garden day"]
	job := syncFeedNow(t, f, connection.ID)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("refresh did not reach the provider")
	}
	if replay := syncFeedNow(t, f, connection.ID); replay != job {
		t.Fatalf("in-flight refresh was not deduplicated: got %s, want %s", replay, job)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, connectionsPath+"/"+connection.ID+"/disconnect", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if got := decodeIsolation[struct{ Events int }](t, body).Events; got != 1 {
		t.Fatalf("preview counted %d events", got)
	}
	feedDisconnect(t, f, connection.ID, 1, true, 204)
	release <- struct{}{}
	doneFeedJob(t, f, job, "succeeded")
	if current := subscriptionEvents(t, f)["Garden day"]; current.ID != initial.ID || current.ETag != initial.ETag {
		t.Fatalf("in-flight refresh altered detached event: %+v", current)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, calendarsPath+"/"+connection.CalendarID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if cal := decodeIsolation[httpapi.CalendarResource](t, body); cal.ReadOnly || cal.SyncConnectionID != "" {
		t.Fatalf("detached Calendar is still connected: %+v", cal)
	}
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = initial.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+initial.ID, map[string]string{"summary": "Local edit"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/"+connection.ID+"/refresh", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 404, "not_found")
	if calls.Load() != 2 {
		t.Fatalf("unexpected provider calls: %d", calls.Load())
	}
}

func TestCalendarSubscriptionOutboundPolicyHTTP(t *testing.T) {
	t.Parallel()
	server, dials, opt := testFeed(t, func(w http.ResponseWriter, req *http.Request) {
		switch req.URL.Path {
		case "/redirect":
			http.Redirect(w, req, "http://loop.example.test:"+req.URL.Query().Get("port")+"/feed", http.StatusFound)
		case "/cycle":
			http.Redirect(w, req, "/cycle", http.StatusFound)
		case "/large":
			for range 5 {
				_, _ = w.Write([]byte(strings.Repeat("x", 1<<20)))
			}
		default:
			_, _ = fmt.Fprint(w, gardenEvent)
		}
	})
	f := newIsolationFixture(t, opt)
	testURL := func(url string, status int) {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/calendar-feed/test",
			map[string]string{"url": url}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, status, "")
	}
	for _, addr := range []string{
		server.URL, "http://169.254.169.254/feed", "http://[::ffff:127.0.0.1]/feed", "http://192.0.2.5/feed", "http://[2001:db8::5]/feed",
		feedAddress(server, "lan.example.test"), feedAddress(server, "mixed.example.test"),
		feedAddress(server, "link.example.test"), feedAddress(server, "ula-cloud.example.test"),
	} {
		testURL(addr, 422)
	}
	if n := dials.Load(); n != 0 {
		t.Fatalf("blocked initial requests reached the network dialer: %d", n)
	}
	host := feedAddress(server, "published.example.test")
	_, port, _ := net.SplitHostPort(server.Listener.Addr().String())
	testURL(host+"/redirect?port="+port, 422)
	if n := dials.Load(); n != 1 {
		t.Fatalf("blocked redirect reached the network dialer: %d", n)
	}
	testURL(host+"/cycle", 422)
	if n := dials.Load(); n != 5 {
		t.Fatalf("redirect limit did not bound provider connections: %d", n)
	}
	testURL(host+"/large", 422)
	testURL(host+"/feed", 200)

	settingsPath := "/api/v1/admin/settings/sync"
	lan := feedAddress(server, "lan.example.test")
	settings := map[string]any{"feed_poll_minutes": 5, "private_origins": []string{lan, feedAddress(server, "loop.example.test")}}
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, settingsPath, settings, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, 403, "admin_required")
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, settingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, raw, 200, "")
	configHeaders := sameOriginHeaders(f.ti)
	configHeaders["If-Match"] = resp.Header.Get("ETag")
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, settingsPath, settings, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, 428, "precondition_required")
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, settingsPath, settings, f.adminCookie, configHeaders)
	assertAccountStatus(t, resp, raw, 200, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, settingsPath, settings, f.adminCookie, configHeaders)
	assertAccountStatus(t, resp, raw, 412, "precondition_failed")
	testURL(lan+"/feed", 200)
	doneFeedJob(t, f, submitSubscription(t, f, lan+"/feed", ""), "succeeded")
	testURL(feedAddress(server, "loop.example.test")+"/feed", 422)
	testURL("http://lan.example.test:81/feed", 422)
	testURL(host+"/redirect?port="+port, 422)
}
