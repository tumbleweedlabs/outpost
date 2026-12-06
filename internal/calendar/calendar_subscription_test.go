package calendar_test

import (
	"bufio"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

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

func submitSubscription(t *testing.T, f calendarFixture, source, idempotencyKey string) string {
	t.Helper()
	headers := apiclient.SameOriginHeaders(f.TI)
	if idempotencyKey != "" {
		headers["Idempotency-Key"] = idempotencyKey
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/calendar-feed",
		map[string]string{"url": source, "name": feedName}, f.AliceCookie, headers)
	if resp.StatusCode != 202 {
		t.Log(f.TI.Logs.String())
	}
	apiclient.AssertStatus(t, resp, body, 202, "")
	job := apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body).JobID
	if job == "" || resp.Header.Get("Location") != "/api/v1/jobs/"+job {
		t.Fatalf("invalid subscription acceptance: %s, %#v", body, resp.Header)
	}
	return job
}

func listConnections(t *testing.T, f calendarFixture, cookie *http.Cookie) []httpapi.SyncConnectionResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, connectionsPath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[struct {
		Items []httpapi.SyncConnectionResource
	}](t, body).Items
}

func subscriptionEvents(t *testing.T, f calendarFixture) map[string]httpapi.CalendarEventResource {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	items := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, body).Items
	events := make(map[string]httpapi.CalendarEventResource, len(items))
	for _, item := range items {
		events[item.Summary] = item
	}
	return events
}

func doneFeedJob(t *testing.T, f calendarFixture, jobID, status string) {
	t.Helper()
	eventuallyCalendar(t, "subscription job "+jobID, func() bool {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+jobID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		got := apiclient.Decode[httpapi.JobResponseBody](t, body)
		switch got.Status {
		case "succeeded", "failed", "cancelled":
			if got.Status != status {
				t.Fatalf("job status %s, want %s: %s", got.Status, status, body)
			}
			return true
		default:
			return false
		}
	})
}

func syncFeedNow(t *testing.T, f calendarFixture, connectionID string) string {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/"+connectionID+"/refresh", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 202, "")
	return apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body).JobID
}

func feedDisconnect(t *testing.T, f calendarFixture, connectionID string, count int, keep bool, status int) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/"+connectionID+"/disconnect",
		map[string]any{"expected_events": count, "keep_copies": keep}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, status, "")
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
	f := newCalendarFixture(t, opt)
	source := feedAddress(server, "published.example.test") + "/entry?token=private-fixture-url"
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/calendar-feed/test",
		map[string]string{"url": source}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, 200, "")
	if got := apiclient.Decode[struct{ Events int }](t, raw).Events; got != 2 {
		t.Fatalf("test counted %d events, want 2", got)
	}

	streamCtx, cancel := context.WithTimeout(t.Context(), calendarWaitLimit)
	defer cancel()
	request, err := http.NewRequestWithContext(streamCtx, http.MethodGet, f.TI.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(f.AliceCookie)
	stream, err := f.TI.Client.Do(request)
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
	connections := listConnections(t, f, f.AliceCookie)
	if len(connections) != 1 || connections[0].State != "ready" || connections[0].LastSuccessAt == "" {
		t.Fatalf("wrong connection status: %+v", connections)
	}
	connection := connections[0]
	if connection.Origin != feedAddress(server, "published.example.test") || strings.Contains(f.TI.Logs.String(), "private-fixture-url") {
		t.Fatal("the feed URL secret appeared in the connection origin or logs")
	}
	var stored string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), "SELECT source_cipher FROM calendar_subscriptions WHERE connection_id = ?", connection.ID).Scan(&stored); err != nil {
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

	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/calendar/occurrences?start=2027-03-21&end=2027-03-25&timezone=UTC", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	occurrences := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, raw).Items
	if len(occurrences) != 1 || occurrences[0].ID != removed.ID || occurrences[0].Start != "2027-03-23" ||
		occurrences[0].Summary != "Moved provider occurrence" {
		t.Fatalf("unexpected imported recurrence exception: %s", raw)
	}

	calPath := calendarsPath + "/" + connection.CalendarID
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, calPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	cal := apiclient.Decode[httpapi.CalendarResource](t, raw)
	if !cal.ReadOnly || cal.DAVExposed || cal.SyncConnectionID != connection.ID {
		t.Fatalf("unexpected subscription Calendar: %+v", cal)
	}
	targetPath := calendarEventsPath + "/" + first.ID
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, targetPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	if document := apiclient.Decode[httpapi.CalendarEventDocument](t, raw); document.ICalendar != gardenEvent {
		t.Fatalf("canonical event did not preserve folded and alarm lines: %+v", document)
	}
	if len(listConnections(t, f, f.BobCookie)) != 0 || len(listConnections(t, f, f.AdminCookie)) != 0 {
		t.Fatal("subscription leaked outside the Workspace")
	}

	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = first.ETag
	for _, method := range []string{http.MethodPatch, http.MethodDelete} {
		var data any
		if method == http.MethodPatch {
			data = map[string]string{"summary": "Unwanted write"}
		}
		resp, raw = apiclient.DoJSON(t, f.TI, method, targetPath, data, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, 403, "read_only_calendar")
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, calendarEventsPath,
		map[string]string{"calendar_id": cal.ID, "summary": "Unwanted write", "start": first.Start}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, 403, "read_only_calendar")
	local := createCalendarHTTP(t, f)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, targetPath+"/duplicate", map[string]string{"calendar_id": local.ID}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, 201, "")
	copy := apiclient.Decode[httpapi.CalendarEventDocument](t, raw)
	if copy.ID == first.ID || copy.CalendarID != local.ID || !strings.Contains(copy.ICalendar, "BEGIN:VALARM") {
		t.Fatalf("copy did not create a separate local event: %+v", copy)
	}
	// Alarms written by a feed's author stay in the payload but do not notify
	// the User; a local copy keeps them as the User's own reminders.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet,
		"/api/v1/calendar/reminders?from=2027-03-13T23:30:00Z&through=2027-03-14T00:15:00Z&timezone=UTC", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	reminders := apiclient.Decode[struct {
		Items []httpapi.CalendarReminderResource
	}](t, raw).Items
	if len(reminders) != 1 || reminders[0].EventID != copy.ID {
		t.Fatalf("subscription alarms became reminders: %s", raw)
	}

	credential, _ := createAppPassword(t, f, f.AliceCookie, "Read calendar feed", "")
	dav := readDAVSetup(t, f.TI, f.AliceCookie)
	href := "/dav/" + dav.Username + "/calendars/" + cal.Slug + "/" + first.ID + ".ics"
	davResp, davRaw := davRequest(t, f.TI, http.MethodGet, href, "", dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, davRaw, 404)
	calHeaders := apiclient.SameOriginHeaders(f.TI)
	calHeaders["If-Match"] = cal.ETag
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, calPath, map[string]bool{"dav_exposed": true}, f.AliceCookie, calHeaders)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	davResp, davRaw = davRequest(t, f.TI, http.MethodGet, href, "", dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, davRaw, 200)
	davResp, davRaw = davRequest(t, f.TI, http.MethodDelete, href, "", dav.Username, credential.Password, map[string]string{"If-Match": first.ETag})
	assertDAVStatus(t, davResp, davRaw, 403)
	davResp, davRaw = davRequest(t, f.TI, http.MethodOptions, href, "", dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, davRaw, 204)
	if allow := davResp.Header.Get("Allow"); strings.Contains(allow, "PUT") || strings.Contains(allow, "DELETE") {
		t.Fatalf("read-only event advertises writes: %q", allow)
	}
	// The collection stays read-only for events, but a native client can
	// recolor it like the browser can, and it syncs like any other collection.
	collection := "/dav/" + dav.Username + "/calendars/" + cal.Slug + "/"
	davResp, davRaw = davRequest(t, f.TI, "PROPFIND", collection,
		`<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-privilege-set/></D:prop></D:propfind>`,
		dav.Username, credential.Password, map[string]string{"Depth": "0"})
	assertDAVStatus(t, davResp, davRaw, 207)
	if !strings.Contains(davRaw, "<write-properties") || strings.Contains(davRaw, "<bind") || strings.Contains(davRaw, "<write-content") {
		t.Fatalf("read-only subscription advertises the wrong privileges: %s", davRaw)
	}
	davResp, davRaw = davRequest(t, f.TI, "PROPPATCH", collection,
		`<D:propertyupdate xmlns:D="DAV:" xmlns:A="http://apple.com/ns/ical/"><D:set><D:prop><A:calendar-color>#113355FF</A:calendar-color></D:prop></D:set></D:propertyupdate>`,
		dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, davRaw, 207)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, calPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	if got := apiclient.Decode[httpapi.CalendarResource](t, raw); got.Color != "#113355" || !got.ReadOnly {
		t.Fatalf("native recolor did not reach the subscription Calendar: %+v", got)
	}
	davResp, davRaw = davRequest(t, f.TI, "REPORT", collection, syncDAVReport("", ""), dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, davRaw, 207)
	if synced := readDAVMultistatus(t, davRaw); len(synced.Responses) != len(subscriptionEvents(t, f)) || synced.Token == "" {
		t.Fatalf("subscription sync did not list its events: %s", davRaw)
	}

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
	if current := listConnections(t, f, f.AliceCookie)[0]; current.State != "error" || !strings.Contains(current.Detail, "valid iCalendar") {
		t.Fatalf("malformed feed failure was hidden: %+v", current)
	}
	setResponse(feedStart+feedEnd, `"empty"`, false)
	doneFeedJob(t, f, syncFeedNow(t, f, connection.ID), "succeeded")
	if current := listConnections(t, f, f.AliceCookie)[0]; current.State != "empty_guard" || len(subscriptionEvents(t, f)) != 2 {
		t.Fatalf("unexpected empty feed was not guarded: %+v", current)
	}

	// Many providers stamp DTSTAMP with the fetch time. That alone is not a change.
	restamped := strings.ReplaceAll(garden+recurring, "DTSTAMP:20260101T000000Z", "DTSTAMP:20261128T101500Z")
	setResponse(feedStart+restamped+feedEnd, `"restamped"`, false)
	doneFeedJob(t, f, syncFeedNow(t, f, connection.ID), "succeeded")
	for _, before := range []httpapi.CalendarEventResource{first, removed} {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+before.ID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, raw, 200, "")
		if got := apiclient.Decode[httpapi.CalendarEventDocument](t, raw); got.ETag != before.ETag {
			t.Fatalf("a DTSTAMP-only refresh rewrote %s: %s -> %s", before.Summary, before.ETag, got.ETag)
		}
	}

	changed := strings.Replace(garden, "Garden day", "Changed garden", 1)
	setResponse(feedStart+changed+feedEnd, `"fixture-two"`, false)
	f.TI.Clock.Advance(60 * time.Minute)
	eventuallyCalendar(t, "automatic subscription poll", func() bool {
		for _, updated := range listConnections(t, f, f.AliceCookie) {
			if updated.JobID != "" && updated.JobStatus == "succeeded" && updated.State == "ready" {
				return subscriptionEvents(t, f)["Changed garden"].ID == first.ID
			}
		}
		return false
	})
	events = subscriptionEvents(t, f)
	if events["Changed garden"].ETag == first.ETag || events["Remove me"].ID != "" {
		t.Fatalf("poll did not reconcile changed and removed events: %+v", events)
	}
	feedDisconnect(t, f, connection.ID, 2, false, 409)
	feedDisconnect(t, f, connection.ID, 1, false, 204)
	if len(listConnections(t, f, f.AliceCookie)) != 0 || len(subscriptionEvents(t, f)) != 1 {
		t.Fatal("default disconnect did not remove exactly the synced copies")
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=calendar&limit=200", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	deltas := apiclient.Decode[httpapi.SyncChangesResponseBody](t, raw)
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
	f := newCalendarFixture(t, opt)
	defer close(release)
	source := feedAddress(server, "published.example.test") + "/feed"
	doneFeedJob(t, f, submitSubscription(t, f, source, ""), "succeeded")
	connection := listConnections(t, f, f.AliceCookie)[0]
	initial := subscriptionEvents(t, f)["Garden day"]
	job := syncFeedNow(t, f, connection.ID)
	waitTimer := time.NewTimer(calendarWaitLimit)
	defer waitTimer.Stop()
	select {
	case <-entered:
	case <-t.Context().Done():
		t.Fatalf("context cancelled waiting for refresh to reach provider: %v", t.Context().Err())
	case <-waitTimer.C:
		t.Fatal("refresh did not reach the provider")
	}
	if replay := syncFeedNow(t, f, connection.ID); replay != job {
		t.Fatalf("in-flight refresh was not deduplicated: got %s, want %s", replay, job)
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, connectionsPath+"/"+connection.ID+"/disconnect", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[struct{ Events int }](t, body).Events; got != 1 {
		t.Fatalf("preview counted %d events", got)
	}
	feedDisconnect(t, f, connection.ID, 1, true, 204)
	release <- struct{}{}
	doneFeedJob(t, f, job, "succeeded")
	if current := subscriptionEvents(t, f)["Garden day"]; current.ID != initial.ID || current.ETag != initial.ETag {
		t.Fatalf("in-flight refresh altered detached event: %+v", current)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath+"/"+connection.CalendarID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	detached := apiclient.Decode[httpapi.CalendarResource](t, body)
	if detached.ReadOnly || detached.SyncConnectionID != "" {
		t.Fatalf("detached Calendar is still connected: %+v", detached)
	}
	// Sync clients learn about the detach through the shared change feed.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=calendar&limit=200", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	var sawEvent, sawCalendar, sawConnection bool
	for _, delta := range apiclient.Decode[httpapi.SyncChangesResponseBody](t, body).Items {
		sawEvent = sawEvent || delta.ResourceID == initial.ID && delta.Op == "upsert" && delta.ETag != nil && *delta.ETag == initial.ETag
		sawCalendar = sawCalendar || delta.ResourceID == detached.ID && delta.Op == "upsert" && delta.ETag != nil && *delta.ETag == detached.ETag
		sawConnection = sawConnection || delta.ResourceID == connection.ID && delta.Op == "delete"
	}
	if !sawEvent || !sawCalendar || !sawConnection {
		t.Fatalf("detach changes missing: event=%t calendar=%t connection=%t", sawEvent, sawCalendar, sawConnection)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = initial.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+initial.ID, map[string]string{"summary": "Local edit"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/"+connection.ID+"/refresh", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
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
		case "/fragment":
			http.Redirect(w, req, "/feed#calendar", http.StatusFound)
		case "/large":
			for range 5 {
				_, _ = w.Write([]byte(strings.Repeat("x", 1<<20)))
			}
		default:
			_, _ = fmt.Fprint(w, gardenEvent)
		}
	})
	f := newCalendarFixture(t, opt)
	testURL := func(url string, status int) {
		t.Helper()
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/calendar-feed/test",
			map[string]string{"url": url}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, status, "")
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
	testURL(host+"/fragment", 200)

	settingsPath := "/api/v1/admin/settings/sync"
	lan := feedAddress(server, "lan.example.test")
	settings := map[string]any{"feed_poll_minutes": 5, "private_origins": []string{lan, feedAddress(server, "loop.example.test")}}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, settingsPath, settings, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, 403, "admin_required")
	apiclient.StepUp(t, f.TI, f.AdminCookie, testPassword)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, settingsPath, nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	configHeaders := apiclient.SameOriginHeaders(f.TI)
	configHeaders["If-Match"] = resp.Header.Get("ETag")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, settingsPath, settings, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, 428, "precondition_required")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, settingsPath, settings, f.AdminCookie, configHeaders)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, settingsPath, settings, f.AdminCookie, configHeaders)
	apiclient.AssertStatus(t, resp, raw, 412, "precondition_failed")
	testURL(lan+"/feed", 200)
	doneFeedJob(t, f, submitSubscription(t, f, lan+"/feed", ""), "succeeded")
	testURL(feedAddress(server, "loop.example.test")+"/feed", 422)
	testURL("http://lan.example.test:81/feed", 422)
	testURL(host+"/redirect?port="+port, 422)
}

// TestCalendarSubscriptionUpgradeHTTP upgrades a populated database from the
// schema before subscriptions and checks that existing Calendars stay local,
// writable and visible to DAV clients.
func TestCalendarSubscriptionUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "calendar_subscriptions")
	oldVersion := strconv.FormatInt(testutil.MigrationVersionBefore(t, "calendar_subscriptions"), 10)

	dir := t.TempDir()
	old := newCalendarFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	credential, _ := createAppPassword(t, old, old.AliceCookie, "Existing app password", "")
	dbPath := old.TI.DB.DBPath()
	if err := old.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	// This binary's queries already name the new columns, so seed the old
	// schema directly and read the migrated rows only through HTTP.
	const calendarID = "cal_01ab7736-a7a2-7000-8000-000000000012"
	const eventID = "evt_01ab7736-a7a2-7000-8000-000000000011"
	legacyDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = legacyDB.ExecContext(t.Context(), `
		INSERT INTO calendars (id, workspace_id, slug, name) VALUES (?, ?, 'personal', 'Personal')`,
		calendarID, old.Alice.WorkspaceID)
	if err == nil {
		_, err = legacyDB.ExecContext(t.Context(), `
			INSERT INTO calendar_events
			  (id, workspace_id, calendar_id, uid, ical, summary, starts_at, unresolved_start_zone, editable_start, recurring)
			VALUES (?, ?, ?, 'fixture@example.test', ?, 'Garden day', '2027-03-14', '', 1, 0)`,
			eventID, old.Alice.WorkspaceID, calendarID, gardenEvent)
	}
	closeErr := legacyDB.Close()
	if err != nil || closeErr != nil {
		t.Fatalf("could not seed the legacy Calendar: %v (%v)", err, closeErr)
	}

	f := old
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	backups, err := filepath.Glob(filepath.Join(f.TI.DB.PreMigrationBackupDir(), "outpost-pre-migration-v"+oldVersion+"-*.db"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected a version %s backup, got %v (%v)", oldVersion, backups, err)
	}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath+"/"+calendarID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	if cal := apiclient.Decode[httpapi.CalendarResource](t, raw); cal.ReadOnly || !cal.DAVExposed || cal.SyncConnectionID != "" {
		t.Fatalf("upgrade changed an existing local Calendar: %+v", cal)
	}
	if connections := listConnections(t, f, f.AliceCookie); len(connections) != 0 {
		t.Fatalf("upgrade invented Sync Connections: %+v", connections)
	}

	dav := readDAVSetup(t, f.TI, f.AliceCookie)
	href := "/dav/" + dav.Username + "/calendars/personal/" + eventID + ".ics"
	davResp, davRaw := davRequest(t, f.TI, http.MethodGet, href, "", dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, davRaw, 200)
	if davRaw != gardenEvent {
		t.Fatal("migration changed an existing iCalendar payload")
	}
	event := subscriptionEvents(t, f)["Garden day"]
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = event.ETag
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+eventID,
		map[string]string{"summary": "Garden day moved"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, 200, "")

	apiclient.StepUp(t, f.TI, f.AdminCookie, testPassword)
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/admin/settings/sync", nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	settings := apiclient.Decode[httpapi.SyncProviderSettings](t, raw)
	if settings.FeedPollMinutes != 60 || settings.ActivePollMinutes != 3 || settings.IdlePollMinutes != 20 || len(settings.PrivateOrigins) != 0 {
		t.Fatalf("unexpected default sync settings: %+v", settings)
	}
}

// TestCalendarSubscriptionMasterKeyRecoveryHTTP checks that losing the Master
// Key keeps synced events, stops polling the unreadable URL, and tells the
// User to add the subscription again.
func TestCalendarSubscriptionMasterKeyRecoveryHTTP(t *testing.T) {
	t.Parallel()
	keys := make([]string, 2)
	for i := range keys {
		raw := make([]byte, 32)
		_, _ = rand.Read(raw)
		keys[i] = fmt.Sprintf("k%d:%s", i+1, base64.StdEncoding.EncodeToString(raw))
	}
	var oldCalls, freshCalls atomic.Int32
	server, _, network := testFeed(t, func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/fresh" {
			freshCalls.Add(1)
			_, _ = fmt.Fprint(w, strings.ReplaceAll(gardenEvent, "fixture@example.test", "fresh@example.test"))
			return
		}
		oldCalls.Add(1)
		_, _ = fmt.Fprint(w, gardenEvent)
	})
	f := newCalendarFixture(t, network, testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": keys[0]}))
	doneFeedJob(t, f, submitSubscription(t, f, feedAddress(server, "published.example.test")+"/feed?token=secret", ""), "succeeded")
	connection := listConnections(t, f, f.AliceCookie)[0]
	if !connection.Refreshable {
		t.Fatalf("a readable subscription is not refreshable: %+v", connection)
	}

	dataDir := f.TI.DataDir
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	ring, err := crypto.ParseKeyRing(keys[1])
	if err != nil {
		t.Fatal(err)
	}
	_, err = crypto.ResetUnreadableOffline(t.Context(), store, ring)
	ring.Zeroize()
	_ = store.Close()
	if err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}

	f.TI = testutil.NewTestInstance(t, network, testutil.WithDataDir(dataDir),
		testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": keys[1]}))
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", testPassword)
	recovered := listConnections(t, f, f.AliceCookie)
	if len(recovered) != 1 || recovered[0].State != "error" || recovered[0].Refreshable ||
		!strings.Contains(recovered[0].Detail, "add the subscription again") {
		t.Fatalf("recovery did not flag the subscription: %+v", recovered)
	}
	if _, found := subscriptionEvents(t, f)["Garden day"]; !found {
		t.Fatal("recovery removed synced events")
	}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/"+connection.ID+"/refresh", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, 409, "feed_url_unavailable")
	// A subscription added after recovery uses the new key and keeps polling;
	// the unreadable one is skipped.
	before := oldCalls.Load()
	doneFeedJob(t, f, submitSubscription(t, f, feedAddress(server, "published.example.test")+"/fresh", ""), "succeeded")
	f.TI.Clock.Advance(2 * time.Hour)
	eventuallyCalendar(t, "poll of the fresh subscription", func() bool { return freshCalls.Load() >= 2 })
	if oldCalls.Load() != before {
		t.Fatal("polling fetched a subscription whose URL is unreadable")
	}
	feedDisconnect(t, f, connection.ID, 1, false, 204)
	if remaining := listConnections(t, f, f.AliceCookie); len(remaining) != 1 || remaining[0].ID == connection.ID {
		t.Fatalf("disconnect after recovery removed the wrong connection: %+v", remaining)
	}
	if _, found := subscriptionEvents(t, f)["Garden day"]; !found || len(subscriptionEvents(t, f)) != 1 {
		t.Fatal("disconnect after recovery did not remove exactly the old synced copy")
	}
}

// TestCalendarSubscriptionFeedValidationHTTP tests feeds that are well-formed
// HTTP but not acceptable iCalendar, plus timezone sharing and limits.
func TestCalendarSubscriptionFeedValidationHTTP(t *testing.T) {
	t.Parallel()
	const head = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n"
	const tail = "END:VCALENDAR\r\n"
	event := func(uid, extra string) string {
		return "BEGIN:VEVENT\r\nUID:" + uid + "\r\nDTSTAMP:20260101T000000Z\r\n" +
			"DTSTART;TZID=Europe/Berlin:20270314T090000\r\nSUMMARY:" + uid + "\r\n" + extra + "END:VEVENT\r\n"
	}
	const zone = "BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\n" +
		"TZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n"
	var many strings.Builder
	for i := range 5001 {
		many.WriteString(event(fmt.Sprintf("bulk-%d", i), ""))
	}
	feeds := map[string]string{
		"/zones":    head + zone + event("first", "") + event("second", "") + tail,
		"/trailing": head + event("first", "") + tail + "BEGIN:VCALENDAR\r\n",
		"/version":  "BEGIN:VCALENDAR\r\nPRODID:-//Test//EN\r\n" + event("first", "") + tail,
		"/no-uid":   head + "BEGIN:VEVENT\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270314\r\nEND:VEVENT\r\n" + tail,
		"/nested":   head + "BEGIN:VEVENT\r\nUID:deep\r\nBEGIN:VALARM\r\nBEGIN:X-A\r\nBEGIN:X-B\r\nEND:X-B\r\nEND:X-A\r\nEND:VALARM\r\nEND:VEVENT\r\n" + tail,
		"/binary":   head + event("first", "DESCRIPTION:\xff\r\n") + tail,
		"/many":     head + many.String() + tail,
	}
	slowEntered, slowRelease := make(chan struct{}), make(chan struct{})
	server, _, opt := testFeed(t, func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/slow" {
			close(slowEntered)
			select {
			case <-slowRelease:
			case <-req.Context().Done():
				return
			}
		}
		_, _ = fmt.Fprint(w, feeds[req.URL.Path])
	})
	f := newCalendarFixture(t, opt)
	base := feedAddress(server, "published.example.test")
	check := func(path string, status int, want string) {
		t.Helper()
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/calendar-feed/test",
			map[string]string{"url": base + path}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, status, "")
		if !strings.Contains(string(body), want) {
			t.Fatalf("%s: response %s does not mention %q", path, body, want)
		}
	}
	check("/zones", 200, `"events":2`)
	for _, path := range []string{"/trailing", "/version", "/no-uid", "/nested", "/binary"} {
		check(path, 422, "valid iCalendar feed")
	}
	check("/many", 422, "limit of 5000 event components")

	// One feed test at a time per User keeps the endpoint from becoming a prober.
	slowDone := make(chan struct{})
	go func() {
		defer close(slowDone)
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/calendar-feed/test",
			map[string]string{"url": base + "/slow"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		if resp.StatusCode != 422 {
			t.Errorf("slow test: %d %s", resp.StatusCode, body)
		}
	}()
	<-slowEntered
	released := false
	defer func() {
		if !released {
			close(slowRelease)
		}
	}()
	check("/zones", 429, "feed_test_busy")
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/calendar-feed/test",
		map[string]string{"url": base + "/zones"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, 200, "")
	released = true
	close(slowRelease)
	<-slowDone
	check("/zones", 200, `"events":2`)

	doneFeedJob(t, f, submitSubscription(t, f, base+"/zones", ""), "succeeded")
	stored := subscriptionEvents(t, f)["second"]
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+stored.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, 200, "")
	document := apiclient.Decode[httpapi.CalendarEventDocument](t, raw)
	if !strings.Contains(document.ICalendar, "TZID:Europe/Berlin") || strings.Contains(document.ICalendar, "UID:first") {
		t.Fatalf("split event did not keep exactly its own components and the shared timezone: %q", document.ICalendar)
	}
}
