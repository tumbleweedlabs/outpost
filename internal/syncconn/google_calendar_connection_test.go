package syncconn_test

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	googlePrimary = "alice@example.test"
	// A calendar id with characters that must be escaped in the API path.
	googleTeam = "team#work@group.calendar.google.com"
)

type googleFixture struct {
	davConnectFixture
	google  *googleProvider
	oauth   *oauthFixture
	app     httpapi.SyncOAuthApplication
	network testutil.Option
}

func newGoogleFixture(t *testing.T, opts ...testutil.Option) googleFixture {
	t.Helper()
	google := newGoogleProvider()
	server, _, network := testFeed(t, google.ServeHTTP)
	f := googleFixture{
		davConnectFixture: davConnectFixture{syncFixture: newSyncFixture(t, append([]testutil.Option{network}, opts...)...), server: server},
		google:            google,
		oauth:             &oauthFixture{},
		network:           network,
	}
	google.setOAuth(f.oauth.tokenHandler("/oauth/token", google.setBearer))
	f.app = f.createApp(t)
	return f
}

func (f googleFixture) apiURL() string { return feedAddress(f.server, davProviderHost) + googleAPIPath }

func (f googleFixture) appRequest() map[string]any {
	return map[string]any{
		"provider": "google", "name": "Google", "authorization_url": "https://login.example.test/authorize",
		"token_url": feedAddress(f.server, davProviderHost) + "/oauth/token", "client_id": "outpost-client",
		"client_secret": "client secret", "scopes": providersync.GoogleCalendarScope, "server_url": f.apiURL(),
	}
}

func (f googleFixture) createApp(t *testing.T) httpapi.SyncOAuthApplication {
	t.Helper()
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/admin/sync/oauth-applications", f.appRequest(), f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	return apiclient.Decode[httpapi.SyncOAuthApplication](t, body)
}

// seed gives Alice a primary calendar with a recurring series and its
// exceptions, an all-day event, an invitation to one meeting of a series she
// cannot see, and a shared team calendar.
func (f googleFixture) seed() {
	g := f.google
	g.addCalendar(map[string]any{
		"kind": "calendar#calendarListEntry", "id": googlePrimary, "summary": googlePrimary, "summaryOverride": "Personal",
		"backgroundColor": "#9FE1E7", "accessRole": "owner", "primary": true,
		"defaultReminders": []map[string]any{{"method": "popup", "minutes": 10}},
	})
	g.addCalendar(map[string]any{
		"kind": "calendar#calendarListEntry", "id": googleTeam, "summary": "Team", "backgroundColor": "#16a765", "accessRole": "reader",
	})
	g.addCalendar(map[string]any{"kind": "calendar#calendarListEntry", "id": "old@group.calendar.google.com", "summary": "Old", "deleted": true})

	g.put(googlePrimary, googleEvent("standup", "Standup", "2027-03-01T09:00:00-05:00", map[string]any{
		"recurrence":  []string{"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"},
		"organizer":   map[string]any{"email": googlePrimary, "displayName": "Alice"},
		"attendees":   []map[string]any{{"email": googlePrimary, "responseStatus": "accepted"}, {"email": "bob@example.test", "displayName": "Bob", "responseStatus": "tentative", "optional": true}},
		"hangoutLink": "https://meet.google.com/abc-defg-hij",
	}))
	g.put(googlePrimary, googleEvent("standup_20270308T140000Z", "Standup (moved)", "2027-03-08T11:00:00-05:00", map[string]any{
		"iCalUID": "standup@google.com", "recurringEventId": "standup",
		"originalStartTime": map[string]any{"dateTime": "2027-03-08T09:00:00-05:00", "timeZone": "America/New_York"},
	}))
	g.put(googlePrimary, map[string]any{
		"kind": "calendar#event", "id": "standup_20270315T130000Z", "status": "cancelled", "recurringEventId": "standup",
		"originalStartTime": map[string]any{"dateTime": "2027-03-15T09:00:00-04:00", "timeZone": "America/New_York"},
	})
	g.put(googlePrimary, map[string]any{
		"kind": "calendar#event", "id": "garden", "status": "confirmed", "iCalUID": "garden@google.com", "summary": "Garden day",
		"description": "Bring gloves", "location": "Community garden", "updated": "2027-01-03T10:00:00.000Z",
		"start": map[string]any{"date": "2027-03-14"}, "end": map[string]any{"date": "2027-03-15"}, "transparency": "transparent",
		"reminders": map[string]any{"useDefault": false, "overrides": []map[string]any{{"method": "email", "minutes": 1440}}},
	})
	g.put(googlePrimary, googleEvent("party_20270320T230000Z", "Neighbour party", "2027-03-20T18:00:00-04:00", map[string]any{
		"iCalUID": "party@other.example.test", "recurringEventId": "party",
		"originalStartTime": map[string]any{"dateTime": "2027-03-20T18:00:00-04:00"},
		"organizer":         map[string]any{"email": "carol@other.example.test"},
	}))
	g.put(googleTeam, googleEvent("review", "Design review", "2027-03-16T14:00:00-04:00"))
	g.put(googleTeam, googleEvent("retro", "Sprint retro", "2027-03-17T14:00:00-04:00"))
}

// signIn completes Google sign-in for Alice and returns the grant.
func (f googleFixture) signIn(t *testing.T, connectionID string) url.Values {
	t.Helper()
	return f.authorize(t, f.oauth, f.app.ID, connectionID)
}

func (f googleFixture) discoverGoogle(t *testing.T, grant string) []httpapi.DiscoveredCalendar {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/google/discover", map[string]string{"oauth_grant_id": grant})
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[struct{ Calendars []httpapi.DiscoveredCalendar }](t, body).Calendars
}

func (f googleFixture) connectGoogle(t *testing.T, calendars []httpapi.DiscoveredCalendar) {
	t.Helper()
	grant := f.signIn(t, "").Get("oauth_grant")
	if calendars == nil {
		calendars = f.discoverGoogle(t, grant)
	}
	resp, body := f.post(t, connectionsPath+"/google", map[string]any{"oauth_grant_id": grant, "calendars": calendars})
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
}

func (f googleFixture) connection(t *testing.T) httpapi.SyncConnectionResource {
	t.Helper()
	for _, connection := range listConnections(t, f.syncFixture, f.AliceCookie) {
		if connection.Kind == "google" {
			return connection
		}
	}
	t.Fatal("no Google connection listed")
	return httpapi.SyncConnectionResource{}
}

func (f googleFixture) collection(t *testing.T, name string) httpapi.SyncCollectionResource {
	t.Helper()
	for _, collection := range f.connection(t).Collections {
		if collection.Name == name {
			return collection
		}
	}
	t.Fatalf("collection %q not listed: %+v", name, f.connection(t).Collections)
	return httpapi.SyncCollectionResource{}
}

func (f googleFixture) syncNow(t *testing.T, status string) {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/"+f.connection(t).ID+"/refresh", nil)
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), status)
}

func (f googleFixture) refreshes(t *testing.T) int {
	t.Helper()
	var n int
	f.oauth.set(func(o *oauthFixture) { n = o.refreshes })
	return n
}

// eventsRequests returns the events.list requests for one calendar.
func (f googleFixture) eventsRequests(calendarID string) []googleRequest {
	path := googleAPIPath + "calendars/" + url.PathEscape(calendarID) + "/events"
	return slices.DeleteFunc(f.google.seen(), func(r googleRequest) bool { return r.Path != path })
}

// assertReadOnlyGoogle proves Outpost only read from Google, with a bearer
// token, and never sent it anywhere else. Opening and stopping notification
// channels are the only other requests, and they change no Calendar data.
func (f googleFixture) assertReadOnlyGoogle(t *testing.T) {
	t.Helper()
	for _, req := range f.google.seen() {
		push := req.Method == http.MethodPost && (strings.HasSuffix(req.Path, "/events/watch") || req.Path == googleAPIPath+"channels/stop")
		if (req.Method != http.MethodGet && !push) || !strings.HasPrefix(req.Authorization, "Bearer ") || !strings.HasPrefix(req.Host, davProviderHost) {
			t.Fatalf("unexpected request to the Calendar API: %+v", req)
		}
	}
}

func (f googleFixture) googleItems(t *testing.T, collectionID string) int {
	t.Helper()
	var n int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM google_calendar_items WHERE collection_id = ?`, collectionID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// disconnect checks the Safe Disconnect preview count, then disconnects.
func (f googleFixture) disconnect(t *testing.T, connectionID string, events int) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, connectionsPath+"/"+connectionID+"/disconnect", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[struct{ Events int }](t, body).Events; got != events {
		t.Fatalf("disconnect preview counted %d events, want %d", got, events)
	}
	feedDisconnect(t, f.syncFixture, connectionID, events, true, 204)
}

func assertICal(t *testing.T, name, ical string, lines ...string) {
	t.Helper()
	unfolded := strings.ReplaceAll(ical, "\r\n ", "")
	for _, line := range lines {
		if !strings.Contains(unfolded, line+"\r\n") {
			t.Errorf("%s is missing %q:\n%s", name, line, unfolded)
		}
	}
}

func TestGoogleCalendarConnectionLifecycleHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	f.seed()
	// Alice lets Outpost read her calendars but not change them, as Google's
	// consent screen allows. Writes are covered by TestGoogleCalendarWritesHTTP.
	f.oauth.set(func(o *oauthFixture) { o.scope = providersync.GoogleReadOnlyScope })

	grant := f.signIn(t, "").Get("oauth_grant")
	discovered := f.discoverGoogle(t, grant)
	if len(discovered) != 2 || discovered[0].Name != "Personal" || discovered[0].Color != "#9fe1e7" || !discovered[0].Writable ||
		discovered[0].Href != f.apiURL()+"calendars/"+url.PathEscape(googlePrimary) ||
		discovered[1].Name != "Team" || discovered[1].Writable || !strings.HasSuffix(discovered[1].Href, "/calendars/team%23work@group.calendar.google.com") {
		t.Fatalf("discovery should list the two live calendars: %+v", discovered)
	}
	resp, body := f.post(t, connectionsPath+"/google", map[string]any{"oauth_grant_id": grant, "calendars": discovered})
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")

	connection := f.connection(t)
	if connection.State != "ready" || connection.Provider != "google" || connection.AuthKind != "oauth" ||
		connection.AccountLabel != googlePrimary || !connection.Refreshable || len(connection.Collections) != 2 || !connection.NeedsWriteAccess {
		t.Fatalf("unexpected connection: %+v", connection)
	}
	personal, team := f.collection(t, "Personal"), f.collection(t, "Team")
	if !personal.Followed || !personal.RemoteWritable || !team.Followed || team.RemoteWritable {
		t.Fatalf("both calendars should be followed: %+v", connection.Collections)
	}
	cal := f.calendar(t, personal.CalendarID)
	if !cal.ReadOnly || cal.DAVExposed || cal.SyncConnectionID != connection.ID || cal.Color != "#9fe1e7" || cal.Name != "Personal" {
		t.Fatalf("mirror Calendar should be read-only and linked: %+v", cal)
	}

	events := subscriptionEvents(t, f.syncFixture)
	standup, garden, party := events["Standup"], events["Garden day"], events["Neighbour party"]
	if len(events) != 5 || standup.CalendarID != cal.ID || garden.ID == "" || party.ID == "" ||
		events["Sprint retro"].CalendarID != team.CalendarID || events["Design review"].ID == "" {
		t.Fatalf("expected one series, two single events and two team events: %+v", events)
	}
	assertICal(t, "the series", f.event(t, standup.ID).ICalendar,
		"UID:standup@google.com",
		"BEGIN:VTIMEZONE", "TZID:America/New_York",
		"DTSTART;TZID=America/New_York:20270301T090000",
		"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10",
		"EXDATE;TZID=America/New_York:20270315T090000",
		"RECURRENCE-ID;TZID=America/New_York:20270308T090000",
		"SUMMARY:Standup (moved)",
		"DTSTART;TZID=America/New_York:20270308T110000",
		`ORGANIZER;CN="Alice":mailto:`+googlePrimary,
		`ATTENDEE;CN="Bob";ROLE=OPT-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:bob@example.test`,
		"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:"+googlePrimary,
		"URL:https://meet.google.com/abc-defg-hij",
		"TRIGGER:-PT10M",
	)
	assertICal(t, "the all-day event", f.event(t, garden.ID).ICalendar,
		"DTSTART;VALUE=DATE:20270314", "DTEND;VALUE=DATE:20270315", "DESCRIPTION:Bring gloves", "LOCATION:Community garden",
		"TRANSP:TRANSPARENT", "ACTION:EMAIL", "ATTENDEE:mailto:"+googlePrimary, "TRIGGER:-PT1440M")
	// One meeting of a series Alice cannot see stands alone.
	partyDoc := f.event(t, party.ID).ICalendar
	assertICal(t, "the lone invitation", partyDoc, "UID:party_20270320T230000Z", "DTSTART;TZID=America/New_York:20270320T180000")
	if strings.Contains(partyDoc, "RECURRENCE-ID") {
		t.Fatalf("a lone instance should not reference a missing series: %s", partyDoc)
	}
	if hit := calendarSearchHits(t, f.syncFixture, "gloves", 1)[0]; hit.ID != garden.ID {
		t.Fatalf("search did not find the imported event: %+v", hit)
	}
	calendarSearchHits(t, f.syncFixture, "review", 1)
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = garden.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+garden.ID, map[string]string{"summary": "Local edit"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 403, "read_only_calendar")
	// A read-only sign-in keeps every Calendar read-only: the account cannot
	// be switched to writable, a Calendar switch leaves it read-only, and no
	// outbound change is queued.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+"/"+connection.ID+"/read-only", map[string]bool{"read_only": false}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 409, "read_only_provider")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, syncCollectionsPath+"/"+personal.ID+"/read-only", map[string]bool{"read_only": false}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 204, "")
	if connection := f.connection(t); !connection.ReadOnly || connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("a read-only Google sign-in should allow no outbound changes: %+v", connection)
	}
	if personal := f.collection(t, "Personal"); personal.Writable || !f.calendar(t, personal.CalendarID).ReadOnly {
		t.Fatalf("a Google Calendar should not be writable without write access: %+v", personal)
	}
	var pushes int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM dav_pushes WHERE connection_id = ?`, connection.ID).Scan(&pushes); err != nil {
		t.Fatal(err)
	}
	if pushes != 0 {
		t.Fatalf("a read-only Google Calendar queued %d outbound changes", pushes)
	}

	// Incremental sync: a change, an addition, a deletion, and a newly
	// cancelled occurrence, read with the saved sync token.
	before := len(f.eventsRequests(googlePrimary))
	f.google.put(googlePrimary, map[string]any{
		"kind": "calendar#event", "id": "garden", "status": "confirmed", "iCalUID": "garden@google.com", "summary": "Garden party",
		"updated": "2027-01-04T10:00:00.000Z", "start": map[string]any{"date": "2027-03-14"}, "end": map[string]any{"date": "2027-03-15"},
	})
	f.google.put(googlePrimary, googleEvent("trip", "Weekend trip", "2027-04-01T09:00:00-04:00"))
	f.google.remove(googleTeam, "review")
	f.google.put(googlePrimary, map[string]any{
		"kind": "calendar#event", "id": "standup_20270322T130000Z", "status": "cancelled", "recurringEventId": "standup",
		"originalStartTime": map[string]any{"dateTime": "2027-03-22T09:00:00-04:00", "timeZone": "America/New_York"},
	})
	f.syncNow(t, "succeeded")
	events = subscriptionEvents(t, f.syncFixture)
	if events["Garden party"].ID != garden.ID || events["Weekend trip"].ID == "" || events["Design review"].ID != "" ||
		events["Standup"].ID != standup.ID || events["Standup"].ETag == standup.ETag || len(events) != 5 {
		t.Fatalf("incremental sync did not mirror the changes: %+v", events)
	}
	assertICal(t, "the series", f.event(t, standup.ID).ICalendar,
		"EXDATE;TZID=America/New_York:20270315T090000", "EXDATE;TZID=America/New_York:20270322T090000")
	for _, req := range f.eventsRequests(googlePrimary)[before:] {
		if query, _ := url.ParseQuery(req.Query); query.Get("syncToken") == "" || query.Get("singleEvents") != "false" {
			t.Fatalf("incremental sync did not use the sync token: %+v", req)
		}
	}
	calendarSearchHits(t, f.syncFixture, "review", 0)
	calendarSearchHits(t, f.syncFixture, "trip", 1)

	// Deleting a series removes it with its exceptions; a cancelled lone
	// invitation removes that event.
	f.google.remove(googlePrimary, "standup")
	f.google.put(googlePrimary, map[string]any{
		"kind": "calendar#event", "id": "party_20270320T230000Z", "status": "cancelled", "recurringEventId": "party",
		"originalStartTime": map[string]any{"dateTime": "2027-03-20T18:00:00-04:00"},
	})
	f.syncNow(t, "succeeded")
	events = subscriptionEvents(t, f.syncFixture)
	if _, found := events["Standup"]; found || len(events) != 3 || events["Neighbour party"].ID != "" {
		t.Fatalf("deleted series or invitation still mirrored: %+v", events)
	}
	if n := f.googleItems(t, personal.ID); n != 2 {
		t.Fatalf("expected the two remaining Google events to be stored, got %d", n)
	}

	// New default reminders reach the events that use them.
	trip := events["Weekend trip"]
	f.google.updateCalendar(googlePrimary, map[string]any{"defaultReminders": []map[string]any{{"method": "popup", "minutes": 30}}})
	f.syncNow(t, "succeeded")
	if got := subscriptionEvents(t, f.syncFixture)["Weekend trip"]; got.ID != trip.ID || got.ETag == trip.ETag {
		t.Fatalf("default reminder change was not applied: %+v", got)
	}
	assertICal(t, "the trip", f.event(t, trip.ID).ICalendar, "TRIGGER:-PT30M")

	// An expired sync token falls back to a full listing that keeps
	// identities and versions.
	before = len(f.eventsRequests(googlePrimary))
	prior := subscriptionEvents(t, f.syncFixture)
	f.google.expireTokens()
	f.syncNow(t, "succeeded")
	after := subscriptionEvents(t, f.syncFixture)
	for name, event := range prior {
		if after[name].ID != event.ID || after[name].ETag != event.ETag {
			t.Fatalf("cursor expiry changed %s: %+v -> %+v", name, event, after[name])
		}
	}
	relisted := false
	for _, req := range f.eventsRequests(googlePrimary)[before:] {
		query, _ := url.ParseQuery(req.Query)
		relisted = relisted || query.Get("syncToken") == "" && query.Get("pageToken") == ""
	}
	if !relisted {
		t.Fatal("an expired sync token did not trigger a full listing")
	}

	// An unexpectedly empty Calendar keeps its events until confirmed.
	retro := after["Sprint retro"]
	f.google.remove(googleTeam, "retro")
	f.syncNow(t, "succeeded")
	if guarded := f.collection(t, "Team"); guarded.State != "empty_guard" || subscriptionEvents(t, f.syncFixture)["Sprint retro"].ID != retro.ID {
		t.Fatalf("an empty response removed events: %+v", guarded)
	}
	resp, body = f.post(t, syncCollectionsPath+"/"+team.ID+"/allow-empty", nil)
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	if state := f.collection(t, "Team").State; state != "" || subscriptionEvents(t, f.syncFixture)["Sprint retro"].ID != "" {
		t.Fatalf("confirmed empty Calendar kept its events: %q", state)
	}

	// Unfollowing drops the stored Google events with the mirror.
	f.google.put(googleTeam, googleEvent("planning", "Quarter planning", "2027-04-05T14:00:00-04:00"))
	f.syncNow(t, "succeeded")
	if f.googleItems(t, team.ID) != 1 {
		t.Fatal("the team event was not stored")
	}
	resp, body = f.post(t, syncCollectionsPath+"/"+team.ID+"/unfollow", map[string]any{"expected_events": 1})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if f.googleItems(t, team.ID) != 0 || subscriptionEvents(t, f.syncFixture)["Quarter planning"].ID != "" {
		t.Fatal("unfollowing kept the Google events")
	}
	calendarSearchHits(t, f.syncFixture, "planning", 0)
	resp, body = f.post(t, syncCollectionsPath+"/"+team.ID+"/follow", nil)
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	if subscriptionEvents(t, f.syncFixture)["Quarter planning"].ID == "" {
		t.Fatal("following again did not list the calendar")
	}

	// Disconnect can keep local copies, which stay searchable.
	connection = f.connection(t)
	f.disconnect(t, connection.ID, 3)
	kept := subscriptionEvents(t, f.syncFixture)["Garden party"]
	if kept.ID != garden.ID {
		t.Fatal("keeping copies lost the event identity")
	}
	if hit := calendarSearchHits(t, f.syncFixture, "garden", 1)[0]; hit.ID != garden.ID {
		t.Fatalf("the detached event is not searchable: %+v", hit)
	}
	if cal := f.calendar(t, kept.CalendarID); cal.ReadOnly || cal.SyncConnectionID != "" {
		t.Fatalf("detached Calendar still looks synced: %+v", cal)
	}
	var stored int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM google_calendar_items`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != 0 {
		t.Fatalf("disconnect kept %d Google events", stored)
	}

	// Every mirrored change went through the shared Workspace change log.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=calendar&limit=200", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	deltas := apiclient.Decode[httpapi.SyncChangesResponseBody](t, body)
	for _, item := range []struct{ id, op string }{
		{garden.ID, "upsert"}, {standup.ID, "delete"}, {party.ID, "delete"}, {retro.ID, "delete"}, {events["Design review"].ID, ""},
		{cal.ID, "upsert"}, {connection.ID, "delete"},
	} {
		if item.op != "" && !slices.ContainsFunc(deltas.Items, func(d httpapi.SyncChangeItem) bool { return d.ResourceID == item.id && d.Op == item.op }) {
			t.Errorf("missing shared Calendar change %s %s", item.op, item.id)
		}
	}
	f.assertReadOnlyGoogle(t)
}

func TestGoogleCalendarOAuthHTTP(t *testing.T) {
	t.Parallel()
	// The test clock starts days away from the wall clock, so a token expiry
	// timed on the wall clock instead of the Instance clock fails at once.
	f := newGoogleFixture(t)
	f.seed()

	// The Admin's application secret is sealed and never returned.
	if !f.app.ClientSecretSet || f.app.Provider != "google" || f.app.ServerURL != f.apiURL() {
		t.Fatalf("unexpected Google application: %+v", f.app)
	}
	if strings.Contains(string(mustJSON(t, f.app)), "client secret") {
		t.Fatal("the application listing exposed the client secret")
	}
	var sealed string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT client_secret_cipher FROM sync_oauth_applications`).Scan(&sealed); err != nil {
		t.Fatal(err)
	}
	if sealed == "" || strings.Contains(sealed, "client secret") {
		t.Fatal("the client secret is not sealed")
	}
	// The Calendar API address must be a plain base URL.
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	bad := f.appRequest()
	bad["server_url"] = f.apiURL() + "?alt=json"
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/admin/sync/oauth-applications", bad, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 422, "invalid_server_url")

	// Google returns a refresh token only for offline access with consent.
	resp, body = f.post(t, "/api/v1/sync/oauth/authorizations", map[string]string{"application_id": f.app.ID})
	apiclient.AssertStatus(t, resp, body, 201, "")
	authorization, err := url.Parse(apiclient.Decode[struct {
		AuthorizationURL string `json:"authorization_url"`
	}](t, body).AuthorizationURL)
	if err != nil {
		t.Fatal(err)
	}
	if query := authorization.Query(); query.Get("prompt") != "consent" || query.Get("access_type") != "offline" || query.Get("scope") != providersync.GoogleCalendarScope {
		t.Fatalf("unexpected Google authorization URL: %s", authorization)
	}

	grant := f.signIn(t, "").Get("oauth_grant")
	// The grant belongs to Alice's Workspace; Bob cannot use it. (The shared
	// isolation suite cannot finish an OAuth sign-in, so this case lives here.)
	for path, request := range map[string]map[string]any{
		"/google/discover": {"oauth_grant_id": grant},
		"/google":          {"oauth_grant_id": grant, "calendars": []map[string]string{}},
	} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, connectionsPath+path, request, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, resp, body, 422, "invalid_oauth_grant")
	}
	// A password account cannot reach Google, and a selection outside the
	// Calendar API is refused.
	resp, body = f.post(t, connectionsPath+"/caldav/discover", map[string]any{"provider": "google", "username": "alice", "password": "guess"})
	if resp.StatusCode != 422 {
		t.Fatalf("a Google password account was accepted: %d %s", resp.StatusCode, body)
	}
	resp, body = f.post(t, connectionsPath+"/google", map[string]any{
		"oauth_grant_id": grant, "calendars": []map[string]string{{"href": "https://elsewhere.example.test/calendars/x", "name": "X"}},
	})
	apiclient.AssertStatus(t, resp, body, 422, "invalid_calendar_selection")
	discovered := f.discoverGoogle(t, grant)
	resp, body = f.post(t, connectionsPath+"/google", map[string]any{"oauth_grant_id": grant, "calendars": discovered[:1]})
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	resp, body = f.post(t, connectionsPath+"/google/discover", map[string]string{"oauth_grant_id": grant})
	apiclient.AssertStatus(t, resp, body, 422, "invalid_oauth_grant")

	connection := f.connection(t)
	listing := string(mustJSON(t, listConnections(t, f.syncFixture, f.AliceCookie)))
	var credential string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT credential_cipher FROM dav_connections WHERE connection_id = ?`, connection.ID).Scan(&credential); err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"refresh-token", "access-1-0"} {
		if strings.Contains(listing, secret) || strings.Contains(credential, secret) || strings.Contains(f.TI.Logs.String(), secret) {
			t.Fatalf("the Google token %q leaked", secret)
		}
	}
	garden := subscriptionEvents(t, f.syncFixture)["Garden day"]

	// Google revokes the access token early: Outpost renews it once.
	f.google.setBearer("rotated elsewhere")
	f.syncNow(t, "succeeded")
	if got := f.refreshes(t); got != 1 {
		t.Fatalf("expected one refresh, got %d", got)
	}
	// The access token reaches its expiry: Outpost renews it before use.
	f.TI.Clock.Advance(2 * time.Hour)
	f.syncNow(t, "succeeded")
	if got := f.refreshes(t); got != 2 {
		t.Fatalf("an expired access token was not renewed first, refreshes %d", got)
	}
	for _, req := range f.google.seen()[len(f.google.seen())-1:] {
		if req.Authorization != "Bearer access-1-2" {
			t.Fatalf("the renewed token was not used: %+v", req)
		}
	}

	// The User removes Outpost's access: they must sign in again.
	f.google.setBearer("revoked")
	f.oauth.set(func(o *oauthFixture) { o.refuse = true })
	f.syncNow(t, "failed")
	if connection = f.connection(t); connection.State != "reauthorization_required" || !strings.Contains(connection.Detail, "Reauthorize") {
		t.Fatalf("revoked Google access not surfaced: %+v", connection)
	}
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/refresh", nil)
	apiclient.AssertStatus(t, resp, body, 409, "reauthorization_required")
	if subscriptionEvents(t, f.syncFixture)["Garden day"].ID != garden.ID {
		t.Fatal("losing access removed cached events")
	}
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/reauthorize", map[string]string{"username": "alice", "password": "guess"})
	apiclient.AssertStatus(t, resp, body, 409, "reauthorize_with_oauth")
	f.oauth.set(func(o *oauthFixture) { o.refuse = false })
	// Signing in to another Google account is refused and changes nothing.
	f.google.updateCalendar(googlePrimary, map[string]any{"primary": false})
	f.google.addCalendar(map[string]any{"id": "mallory@example.test", "summary": "Mallory", "accessRole": "owner", "primary": true})
	if got := f.signIn(t, connection.ID).Get("oauth_error"); got != "account" {
		t.Fatalf("signing in to another account returned oauth_error %q", got)
	}
	if connection = f.connection(t); connection.State != "reauthorization_required" || connection.AccountLabel != googlePrimary {
		t.Fatalf("signing in to another account changed the connection: %+v", connection)
	}
	f.google.removeCalendar("mallory@example.test")
	f.google.updateCalendar(googlePrimary, map[string]any{"primary": true})
	if got := f.signIn(t, connection.ID).Get("reauthorized"); got != connection.ID {
		t.Fatalf("reauthorization redirect named %q", got)
	}
	awaitSyncJob(t, f.syncFixture, f.connectionJob(t, connection.ID), "succeeded")
	if connection = f.connection(t); connection.State != "ready" || connection.AccountLabel != googlePrimary ||
		subscriptionEvents(t, f.syncFixture)["Garden day"].ID != garden.ID {
		t.Fatalf("reauthorization did not resume sync: %+v", connection)
	}
	f.assertReadOnlyGoogle(t)
}

// TestGoogleCalendarDisconnectFencesHTTP disconnects while a sync waits on
// Google, and checks the late response writes nothing.
func TestGoogleCalendarDisconnectFencesHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	f.seed()
	f.connectGoogle(t, nil)
	connection := f.connection(t)
	garden := subscriptionEvents(t, f.syncFixture)["Garden day"]

	arrived, release := f.google.holdEvents()
	defer release()
	resp, body := f.post(t, connectionsPath+"/"+connection.ID+"/refresh", nil)
	job := jobOf(t, resp, body)
	select {
	case <-arrived:
	case <-t.Context().Done():
		t.Fatal("refresh did not reach Google")
	}
	f.google.put(googlePrimary, map[string]any{
		"kind": "calendar#event", "id": "garden", "status": "confirmed", "iCalUID": "garden@google.com", "summary": "Late change",
		"start": map[string]any{"date": "2027-03-14"}, "end": map[string]any{"date": "2027-03-15"},
	})
	f.disconnect(t, connection.ID, 5)
	release()
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	if current := subscriptionEvents(t, f.syncFixture)["Garden day"]; current.ID != garden.ID || current.ETag != garden.ETag {
		t.Fatalf("a late Google response altered a detached event: %+v", current)
	}
	var stored int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM google_calendar_items`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != 0 {
		t.Fatalf("a late Google response stored %d events", stored)
	}
}

// TestGoogleCalendarMasterKeyRecoveryHTTP checks that losing the Master Key
// keeps the mirrored events, clears the Google tokens and application secret,
// and lets the User sign in to Google again once an Admin re-enters it.
func TestGoogleCalendarMasterKeyRecoveryHTTP(t *testing.T) {
	t.Parallel()
	keys := make([]string, 2)
	for i := range keys {
		raw := make([]byte, 32)
		_, _ = rand.Read(raw)
		keys[i] = fmt.Sprintf("k%d:%s", i+1, base64.StdEncoding.EncodeToString(raw))
	}
	f := newGoogleFixture(t, testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": keys[0]}))
	f.seed()
	f.connectGoogle(t, nil)
	garden := subscriptionEvents(t, f.syncFixture)["Garden day"]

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
	result, err := crypto.ResetUnreadableOffline(t.Context(), store, ring)
	ring.Zeroize()
	_ = store.Close()
	if err != nil || result.SyncOAuthClientSecrets != 1 {
		t.Fatalf("ResetUnreadableOffline: %+v %v", result, err)
	}
	f.TI = testutil.NewTestInstance(t, f.network, testutil.WithDataDir(dataDir), testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": keys[1]}))
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", isolationPassword)
	f.BobCookie = apiclient.Login(t, f.TI, "bob", isolationPassword)
	f.AdminCookie = apiclient.Login(t, f.TI, "admin", isolationPassword)

	connection := f.connection(t)
	if connection.State != "reauthorization_required" || connection.Refreshable {
		t.Fatalf("recovery did not ask for reauthorization: %+v", connection)
	}
	if subscriptionEvents(t, f.syncFixture)["Garden day"].ID != garden.ID {
		t.Fatal("recovery removed mirrored events")
	}
	resp, body := f.post(t, connectionsPath+"/"+connection.ID+"/refresh", nil)
	apiclient.AssertStatus(t, resp, body, 409, "reauthorization_required")

	// The Admin enters the application secret again; Alice signs in again.
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/admin/sync/oauth-applications", nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	apps := apiclient.Decode[struct {
		Items []httpapi.SyncOAuthApplication
	}](t, body).Items
	if len(apps) != 1 || apps[0].ClientSecretSet {
		t.Fatalf("recovery kept an unreadable client secret: %+v", apps)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = apps[0].ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, "/api/v1/admin/sync/oauth-applications/"+apps[0].ID, f.appRequest(), f.AdminCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := f.signIn(t, connection.ID).Get("reauthorized"); got != connection.ID {
		t.Fatalf("reauthorization redirect named %q", got)
	}
	awaitSyncJob(t, f.syncFixture, f.connectionJob(t, connection.ID), "succeeded")
	if connection = f.connection(t); connection.State != "ready" || subscriptionEvents(t, f.syncFixture)["Garden day"].ID != garden.ID {
		t.Fatalf("reauthorization after recovery did not resume: %+v", connection)
	}
}
