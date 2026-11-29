package app_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const davProviderHost = "published.example.test"
const syncCollectionsPath = "/api/v1/sync/collections"
const davProviderPassword = "provider app password"

type davConnectFixture struct {
	isolationFixture
	provider *davProvider
	server   *httptest.Server
}

func newDAVConnectFixture(t *testing.T, opts ...testutil.Option) davConnectFixture {
	t.Helper()
	provider := newDAVProvider("alice@provider.test", davProviderPassword)
	server, _, network := testFeed(t, provider.ServeHTTP)
	f := newIsolationFixture(t, append([]testutil.Option{network}, opts...)...)
	return davConnectFixture{isolationFixture: f, provider: provider, server: server}
}

func (f davConnectFixture) serverURL() string { return feedAddress(f.server, davProviderHost) + "/" }

func (f davConnectFixture) account(password string) map[string]any {
	return map[string]any{"provider": "generic", "server_url": f.serverURL(), "username": "alice@provider.test", "password": password}
}

func (f davConnectFixture) href(slug string) string {
	return feedAddress(f.server, davProviderHost) + davProviderHome + slug + "/"
}

// awaitSyncJob waits for a job to finish. The ceiling only bounds a hung run.
func awaitSyncJob(t *testing.T, f isolationFixture, jobID, status string) {
	t.Helper()
	awaitSyncJobAs(t, f, f.aliceCookie, jobID, status)
}

func awaitSyncJobAs(t *testing.T, f isolationFixture, cookie *http.Cookie, jobID, status string) {
	t.Helper()
	deadline := time.Now().Add(time.Minute)
	for time.Now().Before(deadline) {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/jobs/"+jobID, nil, cookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		got := decodeIsolation[httpapi.JobResponseBody](t, body)
		switch got.Status {
		case "succeeded", "failed", "cancelled":
			if got.Status != status {
				t.Fatalf("job status %s, want %s: %s", got.Status, status, body)
			}
			return
		}
		runtime.Gosched()
	}
	t.Fatalf("job %s did not finish", jobID)
}

func jobOf(t *testing.T, resp *http.Response, body []byte) string {
	t.Helper()
	assertAccountStatus(t, resp, body, 202, "")
	job := decodeIsolation[struct {
		JobID string `json:"job_id"`
	}](t, body).JobID
	if job == "" || resp.Header.Get("Location") != "/api/v1/jobs/"+job {
		t.Fatalf("invalid job acceptance: %s %#v", body, resp.Header)
	}
	return job
}

func (f davConnectFixture) post(t *testing.T, path string, body any) (*http.Response, []byte) {
	t.Helper()
	return doJSONReq(t, f.ti, http.MethodPost, path, body, f.aliceCookie, sameOriginHeaders(f.ti))
}

func (f davConnectFixture) discover(t *testing.T, account map[string]any) []httpapi.DiscoveredCalendar {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/caldav/discover", account)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[struct{ Calendars []httpapi.DiscoveredCalendar }](t, body).Calendars
}

func (f davConnectFixture) connect(t *testing.T, account map[string]any, calendars []httpapi.DiscoveredCalendar) string {
	t.Helper()
	request := map[string]any{"calendars": calendars}
	for key, value := range account {
		request[key] = value
	}
	resp, body := f.post(t, connectionsPath+"/caldav", request)
	return jobOf(t, resp, body)
}

func (f davConnectFixture) connection(t *testing.T) httpapi.SyncConnectionResource {
	t.Helper()
	for _, connection := range listConnections(t, f.isolationFixture, f.aliceCookie) {
		if connection.Kind == "caldav" {
			return connection
		}
	}
	t.Fatal("no CalDAV connection listed")
	return httpapi.SyncConnectionResource{}
}

func (f davConnectFixture) collection(t *testing.T, name string) httpapi.SyncCollectionResource {
	t.Helper()
	for _, collection := range f.connection(t).Collections {
		if collection.Name == name {
			return collection
		}
	}
	t.Fatalf("collection %q not listed: %+v", name, f.connection(t).Collections)
	return httpapi.SyncCollectionResource{}
}

func (f davConnectFixture) syncNow(t *testing.T, status string) {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/"+f.connection(t).ID+"/refresh", nil)
	awaitSyncJob(t, f.isolationFixture, jobOf(t, resp, body), status)
}

func (f davConnectFixture) calendar(t *testing.T, id string) httpapi.CalendarResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarsPath+"/"+id, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.CalendarResource](t, body)
}

func (f davConnectFixture) event(t *testing.T, id string) httpapi.CalendarEventDocument {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+id, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.CalendarEventDocument](t, body)
}

// assertReadOnlyProvider proves Outpost never wrote to the provider.
func (f davConnectFixture) assertReadOnlyProvider(t *testing.T) {
	t.Helper()
	for _, req := range f.provider.seen() {
		if req.Method != "PROPFIND" && req.Method != "REPORT" {
			t.Fatalf("Outpost sent %s %s to a read-only mirror", req.Method, req.Path)
		}
	}
}

func TestCalDAVConnectionLifecycleHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.addCollection("work", "Work", "#0055AA")
	f.provider.addCollection("tasks", "Tasks", "#777777", "VTODO")
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))
	f.provider.put("home", "dentist.ics", providerEvent("dentist@provider", "Dentist visit", "20270320"))
	f.provider.put("home", "chores.ics", providerTask("chores@provider", "Mow the lawn"))
	f.provider.put("work", "standup.ics", providerEvent("standup@provider", "Standup", "20270315"))

	resp, body := f.post(t, connectionsPath+"/caldav/discover", f.account("wrong password"))
	assertAccountStatus(t, resp, body, 422, "caldav_discovery_failed")
	if !strings.Contains(string(body), "Reauthorize") && !strings.Contains(string(body), "rejected") {
		t.Fatalf("credential failure is not explained: %s", body)
	}
	discovered := f.discover(t, f.account(davProviderPassword))
	if len(discovered) != 2 || discovered[0].Name != "Home" || discovered[1].Name != "Work" ||
		discovered[0].Color != "#aa3300" || !discovered[0].Writable || discovered[0].Href != f.href("home") {
		t.Fatalf("discovery should list the two event Calendars and skip the task list: %+v", discovered)
	}
	awaitSyncJob(t, f.isolationFixture, f.connect(t, f.account(davProviderPassword), discovered[:1]), "succeeded")

	connection := f.connection(t)
	if connection.State != "ready" || connection.Provider != "generic" || connection.AuthKind != "basic" ||
		connection.AccountLabel != "alice@provider.test" || !connection.Refreshable || len(connection.Collections) != 2 {
		t.Fatalf("unexpected connection: %+v", connection)
	}
	if strings.Contains(string(mustJSON(t, connection)), davProviderPassword) {
		t.Fatal("the connection listing exposed the provider password")
	}
	home := f.collection(t, "Home")
	if !home.Followed || !home.Available || !home.RemoteWritable || f.collection(t, "Work").Followed {
		t.Fatalf("only the selected Calendar should be followed: %+v", connection.Collections)
	}
	cal := f.calendar(t, home.CalendarID)
	if cal.ReadOnly || cal.DAVExposed || cal.SyncConnectionID != connection.ID || cal.Color != "#aa3300" || cal.Name != "Home" {
		t.Fatalf("mirror of a writable Calendar should be editable, hidden from DAV, and linked: %+v", cal)
	}
	events := subscriptionEvents(t, f.isolationFixture)
	garden, dentist := events["Garden day"], events["Dentist visit"]
	if len(events) != 2 || garden.CalendarID != cal.ID || dentist.ID == "" {
		t.Fatalf("expected the two Home events and no task: %+v", events)
	}
	if doc := f.event(t, garden.ID); !strings.Contains(doc.ICalendar, "X-PROVIDER-NOTE:keep me\r\n") {
		t.Fatalf("mirrored payload lost provider fields: %q", doc.ICalendar)
	}
	if hit := calendarSearchHits(t, f.isolationFixture, "garden", 1)[0]; hit.ID != garden.ID {
		t.Fatalf("search did not find the imported event: %+v", hit)
	}
	// With the account switched to read-only, local edits are refused.
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/read-only", map[string]bool{"read_only": true})
	assertAccountStatus(t, resp, body, 204, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = garden.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarEventsPath+"/"+garden.ID, map[string]string{"summary": "Local edit"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 403, "read_only_calendar")

	// Incremental sync: change, add, remove, and a new task.
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden party", "20270314"))
	f.provider.put("home", "trip.ics", providerEvent("trip@provider", "Weekend trip", "20270401"))
	f.provider.remove("home", "dentist.ics")
	f.provider.put("home", "groceries.ics", providerTask("groceries@provider", "Buy milk"))
	f.syncNow(t, "succeeded")
	events = subscriptionEvents(t, f.isolationFixture)
	if events["Garden party"].ID != garden.ID || events["Weekend trip"].ID == "" || events["Dentist visit"].ID != "" || len(events) != 2 {
		t.Fatalf("incremental sync did not mirror the changes: %+v", events)
	}
	calendarSearchHits(t, f.isolationFixture, "dentist", 0)
	calendarSearchHits(t, f.isolationFixture, "party", 1)

	// Cursor expiry reconciles by UID and keeps identities and versions.
	before := subscriptionEvents(t, f.isolationFixture)
	f.provider.expireTokens()
	f.syncNow(t, "succeeded")
	after := subscriptionEvents(t, f.isolationFixture)
	for name, event := range before {
		if after[name].ID != event.ID || after[name].ETag != event.ETag {
			t.Fatalf("cursor expiry changed %s: %+v -> %+v", name, event, after[name])
		}
	}

	// A local name is a preference; the remote color is still followed.
	headers["If-Match"] = f.calendar(t, cal.ID).ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, calendarsPath+"/"+cal.ID, map[string]string{"name": "My home"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	f.provider.rename("home", "Household", "#118833")
	f.syncNow(t, "succeeded")
	if cal = f.calendar(t, cal.ID); cal.Name != "My home" || cal.Color != "#118833" || f.collection(t, "Household").CalendarID != cal.ID {
		t.Fatalf("display preferences were not kept: %+v", cal)
	}

	// Discovery refresh offers a new Calendar and keeps a vanished one cached.
	f.provider.addCollection("travel", "Travel", "#335577")
	f.provider.put("travel", "flight.ics", providerEvent("flight@provider", "Flight home", "20270502"))
	f.provider.removeCollection("work")
	f.syncNow(t, "succeeded")
	travel := f.collection(t, "Travel")
	if travel.Followed || !travel.Available || len(f.connection(t).Collections) != 2 {
		t.Fatalf("expected Travel available and Work forgotten: %+v", f.connection(t).Collections)
	}
	resp, body = f.post(t, syncCollectionsPath+"/"+travel.ID+"/follow", nil)
	awaitSyncJob(t, f.isolationFixture, jobOf(t, resp, body), "succeeded")
	flight := subscriptionEvents(t, f.isolationFixture)["Flight home"]
	if flight.ID == "" || flight.CalendarID != f.collection(t, "Travel").CalendarID {
		t.Fatalf("following Travel did not mirror its events")
	}
	f.provider.removeCollection("travel")
	f.syncNow(t, "succeeded")
	travel = f.collection(t, "Travel")
	if travel.Available || !travel.Followed || subscriptionEvents(t, f.isolationFixture)["Flight home"].ID != flight.ID {
		t.Fatalf("an unavailable Calendar must keep its cached events: %+v", travel)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, syncCollectionsPath+"/"+travel.ID+"/unfollow", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if got := decodeIsolation[struct{ Events int }](t, body).Events; got != 1 {
		t.Fatalf("cleanup preview counted %d events", got)
	}
	resp, body = f.post(t, syncCollectionsPath+"/"+travel.ID+"/unfollow", map[string]any{"expected_events": 1})
	assertAccountStatus(t, resp, body, 204, "")
	if _, found := subscriptionEvents(t, f.isolationFixture)["Flight home"]; found || len(f.connection(t).Collections) != 1 {
		t.Fatal("cleanup did not remove the unavailable Calendar")
	}
	calendarSearchHits(t, f.isolationFixture, "flight", 0)

	// An unexpectedly empty Calendar keeps its events until confirmed.
	f.provider.remove("home", "garden.ics")
	f.provider.remove("home", "trip.ics")
	f.syncNow(t, "succeeded")
	guarded := f.collection(t, "Household")
	if guarded.State != "empty_guard" || len(subscriptionEvents(t, f.isolationFixture)) != 2 {
		t.Fatalf("empty response removed events: %+v", guarded)
	}
	f.provider.put("home", "trip.ics", providerEvent("trip@provider", "Weekend trip", "20270401"))
	f.syncNow(t, "succeeded")
	if state := f.collection(t, "Household").State; state != "" || len(subscriptionEvents(t, f.isolationFixture)) != 1 {
		t.Fatalf("guard did not clear once the Calendar had events again: %q %+v", state, subscriptionEvents(t, f.isolationFixture))
	}
	f.provider.remove("home", "trip.ics")
	f.syncNow(t, "succeeded")
	resp, body = f.post(t, syncCollectionsPath+"/"+guarded.ID+"/allow-empty", nil)
	awaitSyncJob(t, f.isolationFixture, jobOf(t, resp, body), "succeeded")
	if state := f.collection(t, "Household").State; state != "" || len(subscriptionEvents(t, f.isolationFixture)) != 0 {
		t.Fatalf("confirmed empty Calendar kept its events: %q", state)
	}
	calendarSearchHits(t, f.isolationFixture, "trip", 0)

	// Every mirrored change went through the shared Workspace change log.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?pillars=calendar&limit=200", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	deltas := decodeIsolation[httpapi.SyncChangesResponseBody](t, body)
	for _, item := range []struct{ id, op string }{
		{garden.ID, "upsert"}, {garden.ID, "delete"}, {dentist.ID, "delete"}, {flight.ID, "delete"}, {cal.ID, "upsert"}, {connection.ID, "upsert"},
	} {
		if !slices.ContainsFunc(deltas.Items, func(d httpapi.SyncChangeItem) bool { return d.ResourceID == item.id && d.Op == item.op }) {
			t.Errorf("missing shared Calendar change %s %s", item.op, item.id)
		}
	}
	f.assertReadOnlyProvider(t)
}

func TestCalDAVConnectionCredentialRecoveryHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden day", "20270314"))
	awaitSyncJob(t, f.isolationFixture, f.connect(t, f.account(davProviderPassword), f.discover(t, f.account(davProviderPassword))), "succeeded")
	garden := subscriptionEvents(t, f.isolationFixture)["Garden day"]

	f.provider.setPassword("rotated password")
	f.syncNow(t, "failed")
	connection := f.connection(t)
	if connection.State != "reauthorization_required" || !strings.Contains(connection.Detail, "Reauthorize") {
		t.Fatalf("credential failure not surfaced: %+v", connection)
	}
	resp, body := f.post(t, connectionsPath+"/"+connection.ID+"/refresh", nil)
	assertAccountStatus(t, resp, body, 409, "reauthorization_required")
	if subscriptionEvents(t, f.isolationFixture)["Garden day"].ID != garden.ID {
		t.Fatal("a credential failure removed cached events")
	}
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/reauthorize", map[string]string{"username": "alice@provider.test", "password": "rotated password"})
	awaitSyncJob(t, f.isolationFixture, jobOf(t, resp, body), "succeeded")
	if connection = f.connection(t); connection.State != "ready" || connection.Detail != "" {
		t.Fatalf("reauthorization did not resume sync: %+v", connection)
	}
	if subscriptionEvents(t, f.isolationFixture)["Garden day"].ID != garden.ID {
		t.Fatal("reauthorization replaced cached events")
	}

	// Safe Disconnect counts affected events and can keep a local copy.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, connectionsPath+"/"+connection.ID+"/disconnect", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if got := decodeIsolation[struct{ Events int }](t, body).Events; got != 1 {
		t.Fatalf("disconnect preview counted %d events", got)
	}
	feedDisconnect(t, f.isolationFixture, connection.ID, 1, true, 204)
	kept := subscriptionEvents(t, f.isolationFixture)["Garden day"]
	if kept.ID != garden.ID {
		t.Fatal("keeping copies lost the event identity")
	}
	if hit := calendarSearchHits(t, f.isolationFixture, "garden", 1)[0]; hit.ID != garden.ID || hit.CalendarID != kept.CalendarID {
		t.Fatalf("the detached event is not searchable: %+v", hit)
	}
	if cal := f.calendar(t, kept.CalendarID); cal.ReadOnly || cal.SyncConnectionID != "" {
		t.Fatalf("detached Calendar still looks synced: %+v", cal)
	}
	if slices.ContainsFunc(listConnections(t, f.isolationFixture, f.aliceCookie), func(c httpapi.SyncConnectionResource) bool { return c.ID == connection.ID }) {
		t.Fatal("disconnected connection still listed")
	}
	f.assertReadOnlyProvider(t)
}

func TestCalDAVConnectionScopeHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVConnectFixture(t)
	f.provider.addCollection("home", "Home", "#AA3300")
	account := f.account(davProviderPassword)
	for _, href := range []string{"https://elsewhere.example.test/calendars/home/", "/calendars/home/", "not a url"} {
		resp, body := f.post(t, connectionsPath+"/caldav", map[string]any{
			"provider": "generic", "server_url": account["server_url"], "username": account["username"], "password": davProviderPassword,
			"calendars": []map[string]string{{"href": href, "name": "Home"}},
		})
		assertAccountStatus(t, resp, body, 422, "invalid_calendar_selection")
	}
	for _, server := range []string{"http://127.0.0.1/", "http://lan.example.test/", "ftp://published.example.test/"} {
		resp, body := f.post(t, connectionsPath+"/caldav/discover", map[string]any{
			"provider": "generic", "server_url": server, "username": "u", "password": "p",
		})
		if resp.StatusCode != 422 {
			t.Fatalf("discovery of %s: %d %s", server, resp.StatusCode, body)
		}
	}
	// The provider itself cannot steer credentials to another origin, through
	// a calendar-home-set or a redirect.
	foreign := feedAddress(f.server, "alternate.example.test")
	for _, steer := range []struct{ home, redirect string }{
		{home: foreign + davProviderHome},
		{redirect: foreign + "/dav/"},
	} {
		f.provider.setForeignDiscovery(steer.home, steer.redirect)
		resp, body := f.post(t, connectionsPath+"/caldav/discover", account)
		assertAccountStatus(t, resp, body, 422, "caldav_discovery_failed")
	}
	for _, req := range f.provider.seen() {
		if !strings.HasPrefix(req.Host, davProviderHost) {
			t.Fatalf("a request with credentials went to %s", req.Host)
		}
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
