package syncconn_test

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func addSimpleGooglePrimaryCalendar(g *googleProvider) {
	g.addCalendar(map[string]any{
		"kind": "calendar#calendarListEntry", "id": googlePrimary, "summary": "Personal",
		"backgroundColor": "#9FE1E7", "accessRole": "owner", "primary": true,
		"defaultReminders": []map[string]any{{"method": "popup", "minutes": 10}},
	})
}

func (f googleFixture) countMirroredEvents(t *testing.T, calendarID string) int {
	t.Helper()
	var n int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM calendar_events WHERE calendar_id = ?`, calendarID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func (f googleFixture) collectionSyncToken(t *testing.T, collectionID string) string {
	t.Helper()
	var token string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT sync_token FROM dav_collections WHERE id = ?`, collectionID).Scan(&token); err != nil {
		t.Fatal(err)
	}
	return token
}

// TestGoogleCalendarStreamingFullSyncOverFiveThousand verifies AC #1:
// a connected Google Calendar with >5,000 events across multiple API pages
// completes a full streaming sync cleanly without hitting MaxCollectionMembers.
func TestGoogleCalendarStreamingFullSyncOverFiveThousand(t *testing.T) {
	t.Parallel()
	const totalEvents = 5100
	google := newGoogleProvider()
	google.setBearer("goog-access-1")
	addSimpleGooglePrimaryCalendar(google)
	google.setEventsPageSize(2000)

	base := time.Date(2027, 1, 1, 9, 0, 0, 0, time.UTC)
	for i := range totalEvents {
		start := base.Add(time.Duration(i) * time.Hour)
		end := start.Add(30 * time.Minute)
		id := fmt.Sprintf("ev-%05d", i)
		google.put(googlePrimary, map[string]any{
			"kind":    "calendar#event",
			"id":      id,
			"status":  "confirmed",
			"iCalUID": id + "@google.com",
			"summary": fmt.Sprintf("Event %05d", i),
			"updated": "2027-01-02T00:00:00Z",
			"start":   map[string]any{"dateTime": start.Format(time.RFC3339)},
			"end":     map[string]any{"dateTime": end.Format(time.RFC3339)},
		})
	}

	oauthSrv := newFakeGoogleServer(time.Now, googlePrimary)
	env := newTestEnv(t, map[string]http.Handler{
		testGoogleHost: google,
		testOAuthHost:  oauthSrv.oauthHandler(),
	})

	_, grantID := completeGoogleOAuth(t, env, providersync.GoogleCalendarScope)
	found, err := env.svc.DiscoverGoogle(env.ctx, env.principal, grantID)
	if err != nil {
		t.Fatalf("DiscoverGoogle: %v", err)
	}
	connID, _ := connectGoogle(t, env, grantID, found.Calendars, nil)

	conns, err := env.svc.ListConnections(env.ctx, env.workspaceID, "", 10)
	if err != nil || len(conns.Items) != 1 {
		t.Fatalf("ListConnections: %+v err=%v", conns.Items, err)
	}
	conn := conns.Items[0]
	if conn.ID != connID || conn.State != "ready" || conn.Detail != "" {
		t.Fatalf("expected clean ready state after >5,000-event sync, got %+v", conn)
	}
	if len(conn.Collections) != 1 || conn.Collections[0].State != "" || conn.Collections[0].Detail != "" {
		t.Fatalf("expected clean collection state, got %+v", conn.Collections)
	}
	col := conn.Collections[0]
	var storedItems, mirroredEvents int
	if err := env.store.Reader().QueryRowContext(env.ctx,
		`SELECT count(*) FROM google_calendar_items WHERE collection_id = ?`, col.ID).Scan(&storedItems); err != nil {
		t.Fatal(err)
	}
	if storedItems != totalEvents {
		t.Fatalf("stored google_calendar_items = %d, want %d", storedItems, totalEvents)
	}
	if err := env.store.Reader().QueryRowContext(env.ctx,
		`SELECT count(*) FROM calendar_events WHERE calendar_id = ?`, col.CalendarID).Scan(&mirroredEvents); err != nil {
		t.Fatal(err)
	}
	if mirroredEvents != totalEvents {
		t.Fatalf("mirrored calendar_events = %d, want %d", mirroredEvents, totalEvents)
	}
	var syncToken string
	if err := env.store.Reader().QueryRowContext(env.ctx,
		`SELECT sync_token FROM dav_collections WHERE id = ?`, col.ID).Scan(&syncToken); err != nil {
		t.Fatal(err)
	}
	if syncToken == "" {
		t.Fatal("expected sync_token to be persisted after full sync")
	}
	eventsPath := googleAPIPath + "calendars/" + url.PathEscape(googlePrimary) + "/events"
	var listReqs int
	for _, r := range google.seen() {
		if r.Path == eventsPath {
			listReqs++
		}
	}
	if listReqs != 3 {
		t.Fatalf("expected 3 paginated events.list requests for %d events (page size 2000), got %d", totalEvents, listReqs)
	}
}

// TestGoogleCalendarStreamingCommitsBoundedBatchesBeforeFinalPageHTTP verifies
// AC #2: full sync streams pages and commits in bounded SQLite write batches
// while subsequent pages are still in flight, keeping SQLite responsive for
// concurrent writes from other Apps, and does not advance sync_token or prune
// until the final page returns nextSyncToken.
func TestGoogleCalendarStreamingCommitsBoundedBatchesBeforeFinalPageHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	addSimpleGooglePrimaryCalendar(f.google)
	f.google.setEventsPageSize(250)

	base := time.Date(2027, 2, 1, 9, 0, 0, 0, time.UTC)
	for i := range 500 {
		start := base.Add(time.Duration(i) * time.Hour)
		id := fmt.Sprintf("batch-%04d", i)
		f.google.put(googlePrimary, googleEvent(id, fmt.Sprintf("Batch %04d", i), start.Format(time.RFC3339)))
	}

	grant := f.signIn(t, "").Get("oauth_grant")
	discovered := f.discoverGoogle(t, grant)

	// Hold page 2 (pageToken="250") so we can observe SQLite state after page 1
	// has been streamed and committed in bounded batches.
	page2Arrived, releasePage2 := f.google.holdEventsPage("250")
	defer releasePage2()

	resp, body := f.post(t, connectionsPath+"/google", map[string]any{"oauth_grant_id": grant, "calendars": discovered})
	job := jobOf(t, resp, body)

	select {
	case <-page2Arrived:
	case <-t.Context().Done():
		t.Fatal("full sync never reached page 2")
	}

	personal := f.collection(t, "Personal")
	if got := f.googleItems(t, personal.ID); got != 250 {
		t.Fatalf("expected page 1 (250 items) committed before page 2 completes, got %d", got)
	}
	if got := f.countMirroredEvents(t, personal.CalendarID); got != 250 {
		t.Fatalf("expected page 1 (250 calendar events) committed before page 2 completes, got %d", got)
	}
	if tok := f.collectionSyncToken(t, personal.ID); tok != "" {
		t.Fatalf("sync_token must not be saved before final page completes, got %q", tok)
	}

	// Prove another App's SQLite write succeeds cleanly while page 2 is blocked.
	createResp, createBody := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/calendars",
		map[string]string{"name": "Concurrent Local", "color": "#2f6f9f"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, createResp, createBody, 201, "")

	releasePage2()
	awaitSyncJob(t, f.syncFixture, job, "succeeded")

	if got := f.googleItems(t, personal.ID); got != 500 {
		t.Fatalf("after completion, google_calendar_items = %d, want 500", got)
	}
	if got := f.countMirroredEvents(t, personal.CalendarID); got != 500 {
		t.Fatalf("after completion, calendar_events = %d, want 500", got)
	}
	if tok := f.collectionSyncToken(t, personal.ID); tok == "" {
		t.Fatal("expected sync_token after final page")
	}
}

// TestGoogleCalendarCrossPageRecurringSeriesAssemblyHTTP verifies AC #3:
// recurring series whose master and modified/cancelled instances span
// different API pages (in both master-first and instances-first orders)
// assemble into the exact same valid iCalendar (including EXDATE and
// RECURRENCE-ID), and a subsequent 410 full resync keeps identical IDs/ETags.
func TestGoogleCalendarCrossPageRecurringSeriesAssemblyHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	addSimpleGooglePrimaryCalendar(f.google)
	// Page size 2 forces each piece onto a different page.
	f.google.setEventsPageSize(2)

	// Series A: master on page 1, modified instance on page 2, cancelled
	// instance (without iCalUID, as Google sends) on page 3.
	seriesAMaster := googleEvent("seriesA", "Series A", "2027-03-01T09:00:00-05:00", map[string]any{
		"recurrence": []string{"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=8"},
	})
	seriesAMod := googleEvent("seriesA_20270308T140000Z", "Series A (moved)", "2027-03-08T11:00:00-05:00", map[string]any{
		"iCalUID":           "seriesA@google.com",
		"recurringEventId":  "seriesA",
		"originalStartTime": map[string]any{"dateTime": "2027-03-08T09:00:00-05:00", "timeZone": "America/New_York"},
	})
	seriesACancel := map[string]any{
		"kind":              "calendar#event",
		"id":                "seriesA_20270315T130000Z",
		"status":            "cancelled",
		"recurringEventId":  "seriesA",
		"originalStartTime": map[string]any{"dateTime": "2027-03-15T09:00:00-04:00", "timeZone": "America/New_York"},
	}

	// Series B: cancelled instance (no iCalUID) on page 1, modified instance on
	// page 2, master on page 3 (reverse order!).
	seriesBMaster := googleEvent("seriesB", "Series B", "2027-03-02T10:00:00-05:00", map[string]any{
		"recurrence": []string{"RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=8"},
	})
	seriesBMod := googleEvent("seriesB_20270309T150000Z", "Series B (moved)", "2027-03-09T13:00:00-05:00", map[string]any{
		"iCalUID":           "seriesB@google.com",
		"recurringEventId":  "seriesB",
		"originalStartTime": map[string]any{"dateTime": "2027-03-09T10:00:00-05:00", "timeZone": "America/New_York"},
	})
	seriesBCancel := map[string]any{
		"kind":              "calendar#event",
		"id":                "seriesB_20270316T140000Z",
		"status":            "cancelled",
		"recurringEventId":  "seriesB",
		"originalStartTime": map[string]any{"dateTime": "2027-03-16T10:00:00-04:00", "timeZone": "America/New_York"},
	}

	// Lone invitation (no visible master) + cancelled orphan instance (must be dropped).
	loneInvite := googleEvent("lone_20270320T200000Z", "Lone Invite", "2027-03-20T16:00:00-04:00", map[string]any{
		"iCalUID":           "lone@other.example.test",
		"recurringEventId":  "lone",
		"originalStartTime": map[string]any{"dateTime": "2027-03-20T16:00:00-04:00", "timeZone": "America/New_York"},
	})
	orphanCancel := map[string]any{
		"kind":              "calendar#event",
		"id":                "ghost_20270321T200000Z",
		"status":            "cancelled",
		"recurringEventId":  "ghost",
		"originalStartTime": map[string]any{"dateTime": "2027-03-21T16:00:00-04:00", "timeZone": "America/New_York"},
	}

	for _, ev := range []map[string]any{
		seriesAMaster, seriesAMod, seriesACancel,
		seriesBMaster, seriesBMod, seriesBCancel,
		loneInvite, orphanCancel,
	} {
		f.google.put(googlePrimary, ev)
	}
	// Page 1: [seriesA (master), seriesB_cancel]
	// Page 2: [seriesA_mod, seriesB_mod]
	// Page 3: [seriesA_cancel, seriesB (master)]
	// Page 4: [loneInvite, orphanCancel]
	f.google.setEventOrder(googlePrimary, []string{
		"seriesA", "seriesB_20270316T140000Z",
		"seriesA_20270308T140000Z", "seriesB_20270309T150000Z",
		"seriesA_20270315T130000Z", "seriesB",
		"lone_20270320T200000Z", "ghost_20270321T200000Z",
	})

	f.connectGoogle(t, nil)

	events := subscriptionEvents(t, f.syncFixture)
	if len(events) != 3 {
		t.Fatalf("expected 3 mirrored events (Series A, Series B, Lone Invite), got %d: %+v", len(events), events)
	}

	seriesADoc := f.event(t, events["Series A"].ID).ICalendar
	assertICal(t, "Series A", seriesADoc,
		"UID:seriesA@google.com",
		"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=8",
		"EXDATE;TZID=America/New_York:20270315T090000",
		"RECURRENCE-ID;TZID=America/New_York:20270308T090000",
		"SUMMARY:Series A (moved)",
		"DTSTART;TZID=America/New_York:20270308T110000",
	)
	seriesBDoc := f.event(t, events["Series B"].ID).ICalendar
	assertICal(t, "Series B", seriesBDoc,
		"UID:seriesB@google.com",
		"RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=8",
		"EXDATE;TZID=America/New_York:20270316T100000",
		"RECURRENCE-ID;TZID=America/New_York:20270309T100000",
		"SUMMARY:Series B (moved)",
		"DTSTART;TZID=America/New_York:20270309T130000",
	)

	// Compare Series B's assembled iCalendar byte-for-byte against a direct
	// single-slice GoogleObjects assembly.
	defaults := []providersync.GoogleReminder{{Method: "popup", Minutes: 10}}
	wantB := providersync.GoogleObjects([]providersync.GoogleEvent{
		{
			ID: "seriesB", Status: "confirmed", ICalUID: "seriesB@google.com", Summary: "Series B",
			Created: "2027-01-02T10:00:00.000Z", Updated: "2027-01-03T10:00:00.000Z",
			Start:      &providersync.GoogleTime{DateTime: "2027-03-02T10:00:00-05:00", TimeZone: "America/New_York"},
			End:        &providersync.GoogleTime{DateTime: "2027-03-02T11:00:00-05:00", TimeZone: "America/New_York"},
			Recurrence: []string{"RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=8"},
		},
		{
			ID: "seriesB_20270309T150000Z", Status: "confirmed", ICalUID: "seriesB@google.com", Summary: "Series B (moved)",
			Created: "2027-01-02T10:00:00.000Z", Updated: "2027-01-03T10:00:00.000Z",
			RecurringEventID:  "seriesB",
			OriginalStartTime: &providersync.GoogleTime{DateTime: "2027-03-09T10:00:00-05:00", TimeZone: "America/New_York"},
			Start:             &providersync.GoogleTime{DateTime: "2027-03-09T13:00:00-05:00", TimeZone: "America/New_York"},
			End:               &providersync.GoogleTime{DateTime: "2027-03-09T14:00:00-05:00", TimeZone: "America/New_York"},
		},
		{
			ID: "seriesB_20270316T140000Z", Status: "cancelled", ICalUID: "seriesB@google.com",
			RecurringEventID:  "seriesB",
			OriginalStartTime: &providersync.GoogleTime{DateTime: "2027-03-16T10:00:00-04:00", TimeZone: "America/New_York"},
		},
	}, defaults, googlePrimary)
	if len(wantB) != 1 || seriesBDoc != wantB[0].Data {
		t.Fatalf("cross-page Series B iCalendar mismatch:\ngot:\n%s\nwant:\n%s", seriesBDoc, wantB[0].Data)
	}

	// Orphan cancelled instance must not remain stored.
	personal := f.collection(t, "Personal")
	if got := f.googleItems(t, personal.ID); got != 7 {
		t.Fatalf("google_calendar_items = %d, want 7 (3 + 3 + 1 lone, orphan dropped)", got)
	}

	// 410 full resync across pages keeps identical event IDs and ETags.
	f.google.expireTokens()
	f.syncNow(t, "succeeded")
	after := subscriptionEvents(t, f.syncFixture)
	for name, before := range events {
		if after[name].ID != before.ID || after[name].ETag != before.ETag {
			t.Fatalf("410 cross-page resync altered %s: %+v -> %+v", name, before, after[name])
		}
	}
}

// TestGoogleCalendarScopedIncrementalSyncHTTP verifies AC #4: incremental
// syncToken syncs only load and rebuild iCalUIDs touched by the delta, never
// scanning or rebuilding untouched stored events, while handling multi-page
// incremental deltas and cross-page new recurring series cleanly.
func TestGoogleCalendarScopedIncrementalSyncHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	addSimpleGooglePrimaryCalendar(f.google)
	f.google.setEventsPageSize(10)

	f.google.put(googlePrimary, googleEvent("untouched", "Untouched Original", "2027-04-01T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("changed", "Changed Before", "2027-04-02T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("todelete", "Delete Me", "2027-04-03T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("standup", "Weekly Standup", "2027-04-05T09:00:00-04:00", map[string]any{
		"recurrence": []string{"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6"},
	}))
	f.connectGoogle(t, nil)

	personal := f.collection(t, "Personal")
	before := subscriptionEvents(t, f.syncFixture)
	untouchedBefore := before["Untouched Original"]
	standupBefore := before["Weekly Standup"]

	// Canary: mutate the untouched event's stored JSON directly in
	// google_calendar_items while leaving calendar_events/dav_objects intact.
	// If incremental sync scanned all stored items and rebuilt untouched UIDs,
	// "Untouched Original" would be overwritten with "CANARY_REBUILT".
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`UPDATE google_calendar_items SET data = replace(data, 'Untouched Original', 'CANARY_REBUILT') WHERE collection_id = ? AND google_id = 'untouched'`,
		personal.ID); err != nil {
		t.Fatal(err)
	}

	// Now perform an incremental delta touching only "changed", "todelete", and
	// one cancelled occurrence of "standup" — plus a brand-new recurring series
	// whose cancelled instance and master land on different incremental pages.
	f.google.setEventsPageSize(2)
	f.google.put(googlePrimary, googleEvent("changed", "Changed After", "2027-04-02T10:00:00-04:00"))
	f.google.remove(googlePrimary, "todelete")
	f.google.put(googlePrimary, map[string]any{
		"kind":              "calendar#event",
		"id":                "standup_20270412T130000Z",
		"status":            "cancelled",
		"recurringEventId":  "standup",
		"originalStartTime": map[string]any{"dateTime": "2027-04-12T09:00:00-04:00", "timeZone": "America/New_York"},
	})
	f.google.put(googlePrimary, map[string]any{
		"kind":              "calendar#event",
		"id":                "newseries_20270420T140000Z",
		"status":            "cancelled",
		"recurringEventId":  "newseries",
		"originalStartTime": map[string]any{"dateTime": "2027-04-20T10:00:00-04:00", "timeZone": "America/New_York"},
	})
	f.google.put(googlePrimary, googleEvent("newseries", "New Series", "2027-04-13T10:00:00-04:00", map[string]any{
		"recurrence": []string{"RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4"},
	}))
	f.google.setEventOrder(googlePrimary, []string{
		"changed", "newseries_20270420T140000Z",
		"standup_20270412T130000Z", "todelete",
		"newseries",
	})

	reqBefore := len(f.eventsRequests(googlePrimary))
	f.syncNow(t, "succeeded")

	// Verify incremental requests used syncToken (not a full listing).
	incReqs := f.eventsRequests(googlePrimary)[reqBefore:]
	if len(incReqs) < 2 {
		t.Fatalf("expected multi-page incremental requests, got %d", len(incReqs))
	}
	for _, req := range incReqs {
		q, _ := url.ParseQuery(req.Query)
		if q.Get("syncToken") == "" {
			t.Fatalf("incremental sync dropped syncToken: %+v", req)
		}
	}

	after := subscriptionEvents(t, f.syncFixture)
	// Untouched canary MUST NOT have been rebuilt.
	if _, rebuilt := after["CANARY_REBUILT"]; rebuilt {
		t.Fatal("incremental sync scanned and rebuilt an untouched iCalUID")
	}
	if got := after["Untouched Original"]; got.ID != untouchedBefore.ID || got.ETag != untouchedBefore.ETag {
		t.Fatalf("untouched event changed during incremental sync: %+v -> %+v", untouchedBefore, got)
	}
	// Delta events MUST have been applied accurately.
	if after["Changed After"].ID != before["Changed Before"].ID {
		t.Fatalf("changed event was not updated in place: %+v", after)
	}
	if _, found := after["Delete Me"]; found {
		t.Fatal("deleted event was not removed")
	}
	if got := after["Weekly Standup"]; got.ID != standupBefore.ID || got.ETag == standupBefore.ETag {
		t.Fatalf("recurring series was not rebuilt with cancelled occurrence: %+v", got)
	}
	assertICal(t, "standup", f.event(t, standupBefore.ID).ICalendar,
		"EXDATE;TZID=America/New_York:20270412T090000")
	if newS := after["New Series"]; newS.ID == "" {
		t.Fatal("new cross-page recurring series was not mirrored")
	} else {
		assertICal(t, "newseries", f.event(t, newS.ID).ICalendar,
			"RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4",
			"EXDATE;TZID=America/New_York:20270420T100000")
	}
}

// TestGoogleCalendar410FallbackPruningAndEmptyGuardHTTP verifies AC #5:
//   - Expired syncToken (410) falls back to a full streaming resync, holding
//     pruning until the final page completes and then pruning deleted events.
//   - Mid-pagination 410 during an incremental sync cleanly falls back to a full
//     streaming resync.
//   - Expired syncToken (410) returning 0 events preserves local events under
//     StateEmptyGuard until confirmed via allow-empty.
func TestGoogleCalendar410FallbackPruningAndEmptyGuardHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	addSimpleGooglePrimaryCalendar(f.google)
	f.google.setEventsPageSize(2)

	f.google.put(googlePrimary, googleEvent("ev1", "Keep One", "2027-05-01T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("ev2", "Keep Two", "2027-05-02T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("ev3", "Drop Three", "2027-05-03T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("ev4", "Drop Four", "2027-05-04T09:00:00-04:00"))
	f.connectGoogle(t, nil)

	personal := f.collection(t, "Personal")
	oldToken := f.collectionSyncToken(t, personal.ID)

	// Delete ev3 and ev4, add ev5, and expire tokens so sync hits 410 and
	// falls back to a 2-page full streaming resync (3 live items, pageSize=2).
	f.google.remove(googlePrimary, "ev3")
	f.google.remove(googlePrimary, "ev4")
	f.google.put(googlePrimary, googleEvent("ev5", "Added Five", "2027-05-05T09:00:00-04:00"))
	f.google.expireTokens()

	page2Arrived, releasePage2 := f.google.holdEventsPage("2")
	defer releasePage2()

	resp, body := f.post(t, connectionsPath+"/"+f.connection(t).ID+"/refresh", nil)
	job := jobOf(t, resp, body)

	select {
	case <-page2Arrived:
	case <-t.Context().Done():
		t.Fatal("410 full resync did not reach page 2")
	}

	// While page 2 is still in flight, ev3 and ev4 MUST NOT be pruned yet and
	// sync_token must still be oldToken.
	mid := subscriptionEvents(t, f.syncFixture)
	if mid["Drop Three"].ID == "" || mid["Drop Four"].ID == "" {
		t.Fatalf("410 full resync pruned events before final page completed: %+v", mid)
	}
	if tok := f.collectionSyncToken(t, personal.ID); tok != oldToken {
		t.Fatalf("sync_token advanced before final page: got %q, want %q", tok, oldToken)
	}

	releasePage2()
	awaitSyncJob(t, f.syncFixture, job, "succeeded")

	after := subscriptionEvents(t, f.syncFixture)
	if len(after) != 3 || after["Keep One"].ID == "" || after["Keep Two"].ID == "" || after["Added Five"].ID == "" {
		t.Fatalf("expected [Keep One, Keep Two, Added Five] after 410 resync, got %+v", after)
	}
	if f.googleItems(t, personal.ID) != 3 {
		t.Fatalf("expected 3 google_calendar_items after pruning, got %d", f.googleItems(t, personal.ID))
	}
	if tok := f.collectionSyncToken(t, personal.ID); tok == "" || tok == oldToken {
		t.Fatalf("expected updated sync_token after 410 resync, got %q (old %q)", tok, oldToken)
	}

	// Mid-pagination 410 during a multi-page incremental sync falls back to a
	// full streaming resync and reconciles cleanly.
	f.google.put(googlePrimary, googleEvent("ev6", "Mid410 Six", "2027-05-06T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("ev7", "Mid410 Seven", "2027-05-07T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("ev8", "Mid410 Eight", "2027-05-08T09:00:00-04:00"))
	f.google.expireIncrementalOnPage("2")
	f.syncNow(t, "succeeded")

	afterMid410 := subscriptionEvents(t, f.syncFixture)
	if len(afterMid410) != 6 || afterMid410["Mid410 Eight"].ID == "" {
		t.Fatalf("mid-pagination 410 did not complete full resync: %+v", afterMid410)
	}

	// Expired syncToken (410) where Google returns 0 events triggers
	// StateEmptyGuard, preserves all local events and google_calendar_items,
	// and does not advance sync_token until allow-empty is confirmed.
	tokenBeforeEmpty := f.collectionSyncToken(t, personal.ID)
	for _, id := range []string{"ev1", "ev2", "ev5", "ev6", "ev7", "ev8"} {
		f.google.remove(googlePrimary, id)
	}
	f.google.expireTokens()
	f.syncNow(t, "succeeded")

	if guarded := f.collection(t, "Personal"); guarded.State != "empty_guard" {
		t.Fatalf("expected empty_guard after 410 empty listing, got %+v", guarded)
	}
	if got := f.countMirroredEvents(t, personal.CalendarID); got != 6 {
		t.Fatalf("empty_guard on 410 resync dropped events: %d remaining, want 6", got)
	}
	if got := f.googleItems(t, personal.ID); got != 6 {
		t.Fatalf("empty_guard on 410 resync dropped google_calendar_items: %d remaining, want 6", got)
	}
	if tok := f.collectionSyncToken(t, personal.ID); tok != tokenBeforeEmpty {
		t.Fatalf("empty_guard advanced sync_token from %q to %q", tokenBeforeEmpty, tok)
	}

	// Confirming allow-empty clears the events and state cleanly.
	resp, body = f.post(t, syncCollectionsPath+"/"+personal.ID+"/allow-empty", nil)
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	if cleared := f.collection(t, "Personal"); cleared.State != "" {
		t.Fatalf("expected cleared state after allow-empty, got %+v", cleared)
	}
	if got := f.countMirroredEvents(t, personal.CalendarID); got != 0 {
		t.Fatalf("expected 0 mirrored events after allow-empty, got %d", got)
	}
	if got := f.googleItems(t, personal.ID); got != 0 {
		t.Fatalf("expected 0 google_calendar_items after allow-empty, got %d", got)
	}
}

// TestGoogleCalendarMultiPageIncrementalDeleteAndAddDoesNotFalseGuardHTTP
// verifies that deleting the last existing event on incremental page 1 while
// adding a new event on incremental page 2 does not falsely trigger
// StateEmptyGuard.
func TestGoogleCalendarMultiPageIncrementalDeleteAndAddDoesNotFalseGuardHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	addSimpleGooglePrimaryCalendar(f.google)
	f.google.setEventsPageSize(1)

	f.google.put(googlePrimary, googleEvent("only1", "Only Event", "2027-06-01T09:00:00-04:00"))
	f.connectGoogle(t, nil)

	// Page 1 returns only1 cancelled; Page 2 returns only2 added.
	f.google.remove(googlePrimary, "only1")
	f.google.put(googlePrimary, googleEvent("only2", "Replacement Event", "2027-06-02T09:00:00-04:00"))
	f.google.setEventOrder(googlePrimary, []string{"only1", "only2"})

	f.syncNow(t, "succeeded")

	personal := f.collection(t, "Personal")
	if personal.State != "" {
		t.Fatalf("expected clean state, got %+v", personal)
	}
	events := subscriptionEvents(t, f.syncFixture)
	if len(events) != 1 || events["Replacement Event"].ID == "" || strings.Contains(personal.Detail, "empty") {
		t.Fatalf("expected Replacement Event after delete+add across incremental pages, got %+v", events)
	}
}

// TestGoogleCalendarRepeatApplySameHrefAcrossPagesAndBatchesHTTP verifies
// critic finding #1: re-applying the same series href across incremental pages
// or across the 200-event batch boundary on one page, and transferring shared
// iCalUID ownership to a smaller Google ID during full sync, all update in
// place instead of being misclassified as duplicates and dropped.
func TestGoogleCalendarRepeatApplySameHrefAcrossPagesAndBatchesHTTP(t *testing.T) {
	t.Parallel()

	t.Run("incremental two edited occurrences on different pages", func(t *testing.T) {
		t.Parallel()
		f := newGoogleFixture(t)
		addSimpleGooglePrimaryCalendar(f.google)
		f.google.setEventsPageSize(10)

		f.google.put(googlePrimary, googleEvent("standup", "Standup", "2027-07-05T09:00:00-04:00", map[string]any{
			"recurrence": []string{"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=8"},
		}))
		f.connectGoogle(t, nil)

		// Deliver two edited occurrences of the same series on separate pages.
		f.google.setEventsPageSize(1)
		f.google.put(googlePrimary, googleEvent("standup_20270712T130000Z", "Standup (moved 1)", "2027-07-12T10:00:00-04:00", map[string]any{
			"iCalUID":           "standup@google.com",
			"recurringEventId":  "standup",
			"originalStartTime": map[string]any{"dateTime": "2027-07-12T09:00:00-04:00", "timeZone": "America/New_York"},
		}))
		f.google.put(googlePrimary, googleEvent("standup_20270719T130000Z", "Standup (moved 2)", "2027-07-19T11:00:00-04:00", map[string]any{
			"iCalUID":           "standup@google.com",
			"recurringEventId":  "standup",
			"originalStartTime": map[string]any{"dateTime": "2027-07-19T09:00:00-04:00", "timeZone": "America/New_York"},
		}))
		f.syncNow(t, "succeeded")

		personal := f.collection(t, "Personal")
		if personal.State != "" || personal.Detail != "" {
			t.Fatalf("expected clean collection state, got %+v", personal)
		}
		standup := subscriptionEvents(t, f.syncFixture)["Standup"]
		if standup.ID == "" {
			t.Fatal("Standup series missing after multi-page occurrence edits")
		}
		assertICal(t, "standup across pages", f.event(t, standup.ID).ICalendar,
			"RECURRENCE-ID;TZID=America/New_York:20270712T090000",
			"SUMMARY:Standup (moved 1)",
			"RECURRENCE-ID;TZID=America/New_York:20270719T090000",
			"SUMMARY:Standup (moved 2)",
		)
	})

	t.Run("incremental two edited occurrences across 200-event batch boundary on same page", func(t *testing.T) {
		t.Parallel()
		f := newGoogleFixture(t)
		addSimpleGooglePrimaryCalendar(f.google)
		f.google.setEventsPageSize(500)

		f.google.put(googlePrimary, googleEvent("standup", "Standup", "2027-07-05T09:00:00-04:00", map[string]any{
			"recurrence": []string{"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=8"},
		}))
		f.connectGoogle(t, nil)

		// Put 205 delta items on ONE page with two occurrences of "standup"
		// placed before and after the 200-event batch boundary.
		order := make([]string, 0, 205)
		occ1ID := "standup_20270712T130000Z"
		occ2ID := "standup_20270719T130000Z"
		f.google.put(googlePrimary, googleEvent(occ1ID, "Standup (batch 1)", "2027-07-12T10:00:00-04:00", map[string]any{
			"iCalUID":           "standup@google.com",
			"recurringEventId":  "standup",
			"originalStartTime": map[string]any{"dateTime": "2027-07-12T09:00:00-04:00", "timeZone": "America/New_York"},
		}))
		order = append(order, occ1ID)
		base := time.Date(2027, 8, 1, 9, 0, 0, 0, time.UTC)
		for i := range 203 {
			id := fmt.Sprintf("pad-%03d", i)
			start := base.Add(time.Duration(i) * time.Hour)
			f.google.put(googlePrimary, map[string]any{
				"kind": "calendar#event", "id": id, "status": "confirmed",
				"iCalUID": id + "@google.com", "summary": fmt.Sprintf("Pad %03d", i),
				"updated": "2027-01-03T10:00:00Z",
				"start":   map[string]any{"dateTime": start.Format(time.RFC3339)},
				"end":     map[string]any{"dateTime": start.Add(30 * time.Minute).Format(time.RFC3339)},
			})
			order = append(order, id)
		}
		f.google.put(googlePrimary, googleEvent(occ2ID, "Standup (batch 2)", "2027-07-19T11:00:00-04:00", map[string]any{
			"iCalUID":           "standup@google.com",
			"recurringEventId":  "standup",
			"originalStartTime": map[string]any{"dateTime": "2027-07-19T09:00:00-04:00", "timeZone": "America/New_York"},
		}))
		order = append(order, occ2ID)
		f.google.setEventOrder(googlePrimary, order)

		f.syncNow(t, "succeeded")

		personal := f.collection(t, "Personal")
		if personal.State != "" || personal.Detail != "" {
			t.Fatalf("expected clean collection state, got %+v", personal)
		}
		var kind string
		if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
			`SELECT kind FROM dav_objects WHERE collection_id = ? AND href = 'standup@google.com'`, personal.ID).Scan(&kind); err != nil {
			t.Fatal(err)
		}
		if kind != "event" {
			t.Fatalf("dav_objects kind for standup@google.com = %q, want %q", kind, "event")
		}
		standup := subscriptionEvents(t, f.syncFixture)["Standup"]
		if standup.ID == "" {
			t.Fatal("Standup series missing after same-page cross-batch edits")
		}
		assertICal(t, "standup across batch boundary", f.event(t, standup.ID).ICalendar,
			"RECURRENCE-ID;TZID=America/New_York:20270712T090000",
			"SUMMARY:Standup (batch 1)",
			"RECURRENCE-ID;TZID=America/New_York:20270719T090000",
			"SUMMARY:Standup (batch 2)",
		)
	})

	t.Run("full sync shared iCalUID where later event has smaller Google ID", func(t *testing.T) {
		t.Parallel()
		f := newGoogleFixture(t)
		addSimpleGooglePrimaryCalendar(f.google)
		f.google.setEventsPageSize(1)

		// Deliver "ev-b" on page 1 and "ev-a" (smaller ID, same iCalUID) on page 2.
		f.google.put(googlePrimary, googleEvent("ev-b", "Later ID B", "2027-07-10T09:00:00-04:00", map[string]any{
			"iCalUID": "shared@google.com",
		}))
		f.google.put(googlePrimary, googleEvent("ev-a", "Smaller ID A", "2027-07-11T09:00:00-04:00", map[string]any{
			"iCalUID": "shared@google.com",
		}))
		f.google.setEventOrder(googlePrimary, []string{"ev-b", "ev-a"})

		f.connectGoogle(t, nil)

		personal := f.collection(t, "Personal")
		if personal.State != "" || personal.Detail != "" {
			t.Fatalf("expected clean collection state, got %+v", personal)
		}
		events := subscriptionEvents(t, f.syncFixture)
		if len(events) != 2 || events["Smaller ID A"].ID == "" || events["Later ID B"].ID == "" {
			t.Fatalf("expected both shared-UID events mirrored cleanly, got %+v", events)
		}
		assertICal(t, "master ev-a", f.event(t, events["Smaller ID A"].ID).ICalendar,
			"UID:shared@google.com", "SUMMARY:Smaller ID A")
		assertICal(t, "extra ev-b", f.event(t, events["Later ID B"].ID).ICalendar,
			"UID:ev-b", "SUMMARY:Later ID B")
	})
}

// TestGoogleCalendarInterruptedIncrementalSeriesSupersedesLoneOccurrenceHTTP
// verifies critic finding #2: if page 1 of an incremental sync delivers a
// series master replacing a previously stored lone invited occurrence and
// page 2 fails transiently, the retry completes cleanly with only the series
// mirrored (no permanent duplicate lone occurrence).
func TestGoogleCalendarInterruptedIncrementalSeriesSupersedesLoneOccurrenceHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	addSimpleGooglePrimaryCalendar(f.google)
	f.google.setEventsPageSize(1)

	f.google.put(googlePrimary, googleEvent("party_20270320T230000Z", "Lone", "2027-03-20T18:00:00-04:00", map[string]any{
		"iCalUID":           "party@other.example.test",
		"recurringEventId":  "party",
		"originalStartTime": map[string]any{"dateTime": "2027-03-20T18:00:00-04:00", "timeZone": "America/New_York"},
	}))
	f.connectGoogle(t, nil)

	if events := subscriptionEvents(t, f.syncFixture); len(events) != 1 || events["Lone"].ID == "" {
		t.Fatalf("expected initial lone occurrence, got %+v", events)
	}

	// Incremental sync: page 1 delivers the full series master "party", page 2
	// delivers an unrelated event "other" — fail page 2 once with 503.
	f.google.put(googlePrimary, googleEvent("party", "Series", "2027-03-13T18:00:00-04:00", map[string]any{
		"iCalUID":    "party@other.example.test",
		"recurrence": []string{"RRULE:FREQ=WEEKLY;BYDAY=SA;COUNT=5"},
	}))
	f.google.put(googlePrimary, googleEvent("other", "Other Event", "2027-03-25T10:00:00-04:00"))
	f.google.setEventOrder(googlePrimary, []string{"party", "other"})
	f.google.failEventsPageOnce("1", http.StatusServiceUnavailable)

	// First sync fails page 2 (collection records provider error, token not advanced).
	f.syncNow(t, "succeeded")
	if personal := f.collection(t, "Personal"); personal.State != "error" {
		t.Fatalf("expected collection error after page-2 503, got %+v", personal)
	}

	// Retry succeeds: only "Series" and "Other Event" exist, no duplicate "Lone".
	f.syncNow(t, "succeeded")
	if personal := f.collection(t, "Personal"); personal.State != "" {
		t.Fatalf("expected clean state after retry, got %+v", personal)
	}
	events := subscriptionEvents(t, f.syncFixture)
	if len(events) != 2 || events["Series"].ID == "" || events["Other Event"].ID == "" || events["Lone"].ID != "" {
		t.Fatalf("expected only Series and Other Event after retry (no duplicate Lone), got %+v", events)
	}
	assertICal(t, "Series", f.event(t, events["Series"].ID).ICalendar,
		"UID:party@other.example.test",
		"RRULE:FREQ=WEEKLY;BYDAY=SA;COUNT=5",
		"RECURRENCE-ID;TZID=America/New_York:20270320T180000",
		"SUMMARY:Lone",
	)
}

// TestGoogleCalendarInternalDBErrorFailsJobNotCollectionDetailHTTP verifies
// critic finding #3: internal SQLite write errors fail the sync job rather
// than being persisted into user-visible collection detail with job success.
func TestGoogleCalendarInternalDBErrorFailsJobNotCollectionDetailHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	addSimpleGooglePrimaryCalendar(f.google)
	f.google.put(googlePrimary, googleEvent("ev1", "Initial", "2027-08-01T09:00:00-04:00"))
	f.connectGoogle(t, nil)

	// Inject an internal SQLite error on the next google_calendar_items write.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `
		CREATE TRIGGER test_fail_google_item_write
		BEFORE INSERT ON google_calendar_items
		BEGIN
			SELECT RAISE(ABORT, 'simulated internal sqlite failure');
		END;
	`); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_, _ = f.TI.DB.Writer().ExecContext(t.Context(), `DROP TRIGGER IF EXISTS test_fail_google_item_write`)
	}()

	f.google.put(googlePrimary, googleEvent("ev2", "Triggers DB Error", "2027-08-02T09:00:00-04:00"))
	f.syncNow(t, "failed")

	personal := f.collection(t, "Personal")
	if strings.Contains(personal.Detail, "simulated internal sqlite failure") || personal.State == "error" {
		t.Fatalf("internal DB error leaked into collection state/detail: %+v", personal)
	}
	conn := f.connection(t)
	if strings.Contains(conn.Detail, "simulated internal sqlite failure") {
		t.Fatalf("internal DB error leaked into connection detail: %+v", conn)
	}
}

// TestGoogleCalendarCancelledUnstoredMasterClearsLoneOccurrenceHTTP verifies
// critic finding #4: a cancelled series master that was never stored locally
// still clears any stored lone invited occurrences referencing it.
func TestGoogleCalendarCancelledUnstoredMasterClearsLoneOccurrenceHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	addSimpleGooglePrimaryCalendar(f.google)
	f.google.setEventsPageSize(10)

	f.google.put(googlePrimary, googleEvent("keep", "Keep Me", "2027-09-01T09:00:00-04:00"))
	f.google.put(googlePrimary, googleEvent("party_20270320T230000Z", "Neighbour party", "2027-03-20T18:00:00-04:00", map[string]any{
		"iCalUID":           "party@other.example.test",
		"recurringEventId":  "party",
		"originalStartTime": map[string]any{"dateTime": "2027-03-20T18:00:00-04:00", "timeZone": "America/New_York"},
	}))
	f.connectGoogle(t, nil)

	if events := subscriptionEvents(t, f.syncFixture); len(events) != 2 || events["Neighbour party"].ID == "" {
		t.Fatalf("expected initial lone occurrence, got %+v", events)
	}

	// Google sends a cancelled tombstone for the unstored master "party" alone
	// (without a separate cancellation for "party_20270320T230000Z").
	f.google.put(googlePrimary, map[string]any{
		"kind":   "calendar#event",
		"id":     "party",
		"status": "cancelled",
	})
	f.syncNow(t, "succeeded")

	events := subscriptionEvents(t, f.syncFixture)
	if len(events) != 1 || events["Keep Me"].ID == "" || events["Neighbour party"].ID != "" {
		t.Fatalf("cancelled unstored master did not clear lone occurrence: %+v", events)
	}
	personal := f.collection(t, "Personal")
	if got := f.googleItems(t, personal.ID); got != 1 {
		t.Fatalf("google_calendar_items = %d, want 1", got)
	}
}
