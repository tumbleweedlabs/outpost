package app_test

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"runtime"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const syncConflictsPath = "/api/v1/sync/conflicts"

// twoWayFixture is a writable provider Calendar mirrored into Outpost.
type twoWayFixture struct {
	davConnectFixture
	connectionID string
	cal          httpapi.CalendarResource
}

func providerMeeting(uid, summary, date string) string {
	return strings.Replace(providerEvent(uid, summary, date), "X-PROVIDER-NOTE:keep me\r\n",
		"X-PROVIDER-NOTE:keep me\r\nATTENDEE;PARTSTAT=ACCEPTED;CN=Carol:mailto:carol@example.test\r\n", 1)
}

func newTwoWayFixture(t *testing.T) twoWayFixture {
	t.Helper()
	return connectTwoWay(t, newDAVConnectFixture(t))
}

func connectTwoWay(t *testing.T, f davConnectFixture) twoWayFixture {
	t.Helper()
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.put("home", "garden.ics", providerMeeting("garden@provider", "Garden day", "20270314"))
	f.provider.put("home", "dentist.ics", providerEvent("dentist@provider", "Dentist visit", "20270320"))
	awaitSyncJob(t, f.isolationFixture, f.connect(t, f.account(davProviderPassword), f.discover(t, f.account(davProviderPassword))), "succeeded")
	home := f.collection(t, "Home")
	cal := f.calendar(t, home.CalendarID)
	if cal.ReadOnly || !home.Writable || home.ReadOnly || !home.RemoteWritable || cal.DAVExposed {
		t.Fatalf("a writable provider Calendar should be editable and still hidden from DAV clients: %+v %+v", home, cal)
	}
	return twoWayFixture{davConnectFixture: f, connectionID: f.connection(t).ID, cal: cal}
}

// awaitIdle waits until the connection has no sync job running and no local
// change due for upload. The ceiling only bounds a hang.
func (f twoWayFixture) awaitIdle(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(time.Minute)
	var status sql.NullString
	var due int
	for time.Now().Before(deadline) {
		now := f.ti.Clock.Now().UTC().Format("2006-01-02T15:04:05.000000Z")
		err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT j.status,
			(SELECT count(*) FROM dav_pushes p WHERE p.connection_id = c.id AND p.next_attempt_at <= ?)
			FROM sync_connections c LEFT JOIN jobs j ON j.id = c.job_id WHERE c.id = ?`, now, f.connectionID).Scan(&status, &due)
		if err != nil {
			t.Fatal(err)
		}
		if due == 0 && (!status.Valid || status.String == "succeeded" || status.String == "failed" || status.String == "cancelled") {
			return
		}
		runtime.Gosched()
	}
	var jobError sql.NullString
	_ = f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT j.last_error FROM sync_connections c
		JOIN jobs j ON j.id = c.job_id WHERE c.id = ?`, f.connectionID).Scan(&jobError)
	var pushes []string
	rows, err := f.ti.DB.Reader().QueryContext(t.Context(), `SELECT href, op, attempts, error, next_attempt_at FROM dav_pushes WHERE connection_id = ?`, f.connectionID)
	if err == nil {
		for rows.Next() {
			var href, op, pushErr, next string
			var attempts int
			if rows.Scan(&href, &op, &attempts, &pushErr, &next) == nil {
				pushes = append(pushes, fmt.Sprintf("%s %s attempts=%d next=%s error=%q", op, href, attempts, next, pushErr))
			}
		}
		_ = rows.Close()
	}
	t.Fatalf("the connection never settled: job %v (%s), %d changes due: %v", status, jobError.String, due, pushes)
}

// awaitJobRow waits for a job to stop, reading the database so it also works
// while the owner is suspended or the connection is gone.
func (f twoWayFixture) awaitJobRow(t *testing.T, jobID string) {
	t.Helper()
	deadline := time.Now().Add(time.Minute)
	for time.Now().Before(deadline) {
		var status string
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT status FROM jobs WHERE id = ?`, jobID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if status == "succeeded" || status == "failed" || status == "cancelled" {
			return
		}
		runtime.Gosched()
	}
	t.Fatalf("job %s did not finish", jobID)
}

func (f twoWayFixture) count(t *testing.T, query string, args ...any) int {
	t.Helper()
	var n int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func (f twoWayFixture) change(t *testing.T, method, path, etag string, body any, status int, code string) []byte {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	if etag != "" {
		headers["If-Match"] = etag
	}
	resp, raw := doJSONReq(t, f.ti, method, path, body, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, status, code)
	return raw
}

func (f twoWayFixture) edit(t *testing.T, event httpapi.CalendarEventResource, fields any) httpapi.CalendarEventDocument {
	t.Helper()
	return decodeIsolation[httpapi.CalendarEventDocument](t, f.change(t, http.MethodPatch, calendarEventsPath+"/"+event.ID, event.ETag, fields, 200, ""))
}

// writesTo lists what the provider received for one member, oldest first.
func (f twoWayFixture) writesTo(member string) []davProviderWrite {
	var writes []davProviderWrite
	for _, write := range f.provider.written() {
		if write.Member == member {
			writes = append(writes, write)
		}
	}
	return writes
}

func (f twoWayFixture) lastWrite(t *testing.T, member string) davProviderWrite {
	t.Helper()
	writes := f.writesTo(member)
	if len(writes) == 0 {
		t.Fatalf("the provider received nothing for %s", member)
	}
	return writes[len(writes)-1]
}

func (f twoWayFixture) providerETag(t *testing.T, member string) string {
	t.Helper()
	object, ok := f.provider.object("home", member)
	if !ok {
		t.Fatalf("the provider has no %s", member)
	}
	return object.etag
}

func (f twoWayFixture) conflicts(t *testing.T) []httpapi.SyncConflictResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, connectionsPath+"/"+f.connectionID+"/conflicts", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[struct {
		Items []httpapi.SyncConflictResource
	}](t, body).Items
}

func (f twoWayFixture) conflict(t *testing.T, conflictID string) httpapi.SyncConflictDocument {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, syncConflictsPath+"/"+conflictID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.SyncConflictDocument](t, body)
}

func assertWrite(t *testing.T, got davProviderWrite, method, ifMatch, ifNoneMatch string, status int) {
	t.Helper()
	if got.Method != method || got.IfMatch != ifMatch || got.IfNoneMatch != ifNoneMatch || got.Status != status {
		t.Fatalf("provider received %s If-Match=%q If-None-Match=%q (%d), want %s If-Match=%q If-None-Match=%q (%d)",
			got.Method, got.IfMatch, got.IfNoneMatch, got.Status, method, ifMatch, ifNoneMatch, status)
	}
	if method == http.MethodPut && !strings.HasPrefix(got.ContentType, "text/calendar") {
		t.Fatalf("upload sent as %q", got.ContentType)
	}
}

func assertContains(t *testing.T, raw string, want ...string) {
	t.Helper()
	for _, line := range want {
		if !strings.Contains(raw, line+"\r\n") {
			t.Fatalf("missing %q in:\n%s", line, raw)
		}
	}
}

// TestCalDAVTwoWayPushHTTP checks that local creates, edits, attendee changes
// and deletes reach the provider as conditional writes through the shared
// mutation path, and that the next sync brings back no duplicates.
func TestCalDAVTwoWayPushHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	events := subscriptionEvents(t, f.isolationFixture)
	garden, dentist := events["Garden day"], events["Dentist visit"]

	created := createCalendarEventHTTP(t, f.isolationFixture, map[string]string{"calendar_id": f.cal.ID, "icalendar": scopedCalendarFixture(
		"UID:picnic@outpost", "DTSTART;VALUE=DATE:20270401", "SUMMARY:Picnic lunch",
	)}, "")
	f.awaitIdle(t)
	member := created.ID + ".ics"
	write := f.lastWrite(t, member)
	assertWrite(t, write, http.MethodPut, "", "*", 201)
	if write.Body != created.ICalendar {
		t.Fatalf("the provider did not receive the saved event:\n%s", write.Body)
	}

	gardenTag := f.providerETag(t, "garden.ics")
	edited := f.edit(t, garden, map[string]any{"summary": "Garden party", "attendees": []string{"carol@example.test", "bob@example.test"}})
	f.awaitIdle(t)
	write = f.lastWrite(t, "garden.ics")
	assertWrite(t, write, http.MethodPut, gardenTag, "", 204)
	if write.Body != edited.ICalendar {
		t.Fatalf("the upload differs from the saved event:\n%s", write.Body)
	}
	assertContains(t, write.Body, "SUMMARY:Garden party", "X-PROVIDER-NOTE:keep me",
		"ATTENDEE;PARTSTAT=ACCEPTED;CN=Carol:mailto:carol@example.test", "ATTENDEE:mailto:bob@example.test")

	// The next edit is made against the version the last upload produced.
	gardenTag = f.providerETag(t, "garden.ics")
	edited = f.edit(t, edited.CalendarEventResource, map[string]any{"attendees": []string{"bob@example.test"}})
	f.awaitIdle(t)
	write = f.lastWrite(t, "garden.ics")
	assertWrite(t, write, http.MethodPut, gardenTag, "", 204)
	if strings.Contains(write.Body, "carol@example.test") || !strings.Contains(write.Body, "ATTENDEE:mailto:bob@example.test\r\n") {
		t.Fatalf("removing an attendee did not reach the provider:\n%s", write.Body)
	}

	dentistTag := f.providerETag(t, "dentist.ics")
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+dentist.ID, dentist.ETag, nil, 204, "")
	f.awaitIdle(t)
	assertWrite(t, f.lastWrite(t, "dentist.ics"), http.MethodDelete, dentistTag, "", 204)
	if got := f.provider.members("home"); !slices.Equal(got, []string{member, "garden.ics"}) {
		t.Fatalf("provider members after the changes: %v", got)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 0 || connection.Detail != "" {
		t.Fatalf("finished uploads still counted: %+v", connection)
	}

	// Pulling again finds Outpost's own versions and changes nothing.
	writes := len(f.provider.written())
	f.syncNow(t, "succeeded")
	after := subscriptionEvents(t, f.isolationFixture)
	if len(after) != 2 || after["Garden party"].ID != garden.ID || after["Garden party"].ETag != edited.ETag ||
		after["Picnic lunch"].ID != created.ID || after["Picnic lunch"].ETag != created.ETag || len(f.provider.written()) != writes {
		t.Fatalf("the sync after uploading changed or duplicated events: %+v", after)
	}
	if doc := f.event(t, garden.ID); doc.SyncState != "" {
		t.Fatalf("an uploaded event still shows %q", doc.SyncState)
	}
	calendarSearchHits(t, f.isolationFixture, "picnic", 1)
	calendarSearchHits(t, f.isolationFixture, "dentist", 0)
	if hit := calendarSearchHits(t, f.isolationFixture, "party", 1)[0]; hit.ID != garden.ID {
		t.Fatalf("search lost the edited event: %+v", hit)
	}

	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?pillars=calendar&limit=200", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	deltas := decodeIsolation[httpapi.SyncChangesResponseBody](t, body)
	for _, item := range []struct{ id, op string }{
		{created.ID, "upsert"}, {garden.ID, "upsert"}, {dentist.ID, "delete"}, {f.connectionID, "upsert"},
	} {
		if !slices.ContainsFunc(deltas.Items, func(d httpapi.SyncChangeItem) bool { return d.ResourceID == item.id && d.Op == item.op }) {
			t.Errorf("missing shared Calendar change %s %s", item.op, item.id)
		}
	}
}

// TestCalDAVTwoWayConflictsHTTP races local changes against provider changes.
// The provider copy stays live, the local edit is kept, and Keep remote
// clears it.
func TestCalDAVTwoWayConflictsHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	f.provider.put("home", "trip.ics", providerEvent("trip@provider", "Weekend trip", "20270401"))
	f.provider.put("home", "book.ics", providerEvent("book@provider", "Book club", "20270402"))
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.isolationFixture)
	garden, dentist, trip, book := events["Garden day"], events["Dentist visit"], events["Weekend trip"], events["Book club"]

	// The provider copy changes between Outpost reading it and uploading.
	race := func(target string, change func()) {
		f.provider.onWrite(func(member, _ string) {
			if member == target {
				f.provider.onWrite(nil)
				change()
			}
		})
	}
	race("garden.ics", func() {
		f.provider.put("home", "garden.ics", providerMeeting("garden@provider", "Garden moved by phone", "20270315"))
	})
	f.edit(t, garden, map[string]string{"summary": "Local garden"})
	f.awaitIdle(t)
	if write := f.lastWrite(t, "garden.ics"); write.Status != 412 {
		t.Fatalf("a raced upload was not refused: %+v", write)
	}
	live := subscriptionEvents(t, f.isolationFixture)
	if live["Garden moved by phone"].ID != garden.ID || live["Local garden"].ID != "" {
		t.Fatalf("the provider copy should be live: %+v", live)
	}
	if connection := f.connection(t); connection.Conflicts != 1 || connection.PendingChanges != 0 {
		t.Fatalf("expected one conflict and nothing pending: %+v", connection)
	}
	listed := f.conflicts(t)
	if len(listed) != 1 || listed[0].Reason != "changed_remotely" || listed[0].EventID != garden.ID || listed[0].LocalOp != "put" ||
		listed[0].Summary != "Garden moved by phone" || listed[0].ConnectionID != f.connectionID || listed[0].CollectionID != f.collection(t, "Home").ID {
		t.Fatalf("unexpected conflict listing: %+v", listed)
	}
	raced := f.conflict(t, listed[0].ID)
	assertContains(t, raced.LocalICalendar, "SUMMARY:Local garden", "X-PROVIDER-NOTE:keep me")
	assertContains(t, raced.RemoteICalendar, "SUMMARY:Garden moved by phone")
	calendarSearchHits(t, f.isolationFixture, "local", 0)
	if hit := calendarSearchHits(t, f.isolationFixture, "phone", 1)[0]; hit.ID != garden.ID {
		t.Fatalf("search does not show the provider copy: %+v", hit)
	}

	// Another sync neither repeats nor loses the conflict.
	f.syncNow(t, "succeeded")
	if got := f.conflicts(t); len(got) != 1 || got[0].ID != raced.ID {
		t.Fatalf("a later sync changed the conflicts: %+v", got)
	}

	// Another User sees none of it.
	for _, probe := range []struct{ method, path string }{
		{http.MethodGet, syncConflictsPath + "/" + raced.ID},
		{http.MethodPost, syncConflictsPath + "/" + raced.ID + "/keep-remote"},
		{http.MethodGet, connectionsPath + "/" + f.connectionID + "/conflicts"},
		{http.MethodPost, connectionsPath + "/" + f.connectionID + "/read-only"},
		{http.MethodPost, syncCollectionsPath + "/" + listed[0].CollectionID + "/read-only"},
	} {
		resp, body := doJSONReq(t, f.ti, probe.method, probe.path, map[string]bool{"read_only": true}, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, 404, "not_found")
	}

	// The provider deleted the event the User edited.
	race("dentist.ics", func() { f.provider.remove("home", "dentist.ics") })
	f.edit(t, dentist, map[string]string{"summary": "Dentist moved"})
	f.awaitIdle(t)
	// The provider changed the event the User deleted: it comes back.
	race("book.ics", func() {
		f.provider.put("home", "book.ics", providerEvent("book@provider", "Book club moved", "20270403"))
	})
	f.awaitIdle(t)
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+book.ID, book.ETag, nil, 204, "")
	f.awaitIdle(t)
	// Both sides deleted the same event: nothing to resolve.
	race("trip.ics", func() { f.provider.remove("home", "trip.ics") })
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+trip.ID, trip.ETag, nil, 204, "")
	f.awaitIdle(t)

	live = subscriptionEvents(t, f.isolationFixture)
	if live["Dentist moved"].ID != "" || live["Dentist visit"].ID != "" || live["Book club moved"].ID != book.ID || live["Weekend trip"].ID != "" {
		t.Fatalf("conflicts did not keep the provider state: %+v", live)
	}
	calendarSearchHits(t, f.isolationFixture, "dentist", 0)
	// A conflict points at the live event, so the one the provider deleted
	// has none.
	byEvent := map[string]httpapi.SyncConflictResource{}
	for _, item := range f.conflicts(t) {
		byEvent[item.EventID] = item
	}
	if len(byEvent) != 3 || byEvent[""].Reason != "deleted_remotely" || byEvent[""].Summary != "Dentist moved" ||
		byEvent[book.ID].Reason != "changed_remotely" || byEvent[book.ID].LocalOp != "delete" || byEvent[trip.ID].ID != "" {
		t.Fatalf("unexpected conflicts: %+v", byEvent)
	}
	gone := f.conflict(t, byEvent[""].ID)
	if gone.RemoteICalendar != "" || !strings.Contains(gone.LocalICalendar, "SUMMARY:Dentist moved\r\n") {
		t.Fatalf("the deleted-remotely conflict lost a version: %+v", gone)
	}

	// The provider refuses a change outright.
	live = subscriptionEvents(t, f.isolationFixture)
	f.provider.failNext("garden.ics", http.StatusForbidden)
	f.edit(t, live["Garden moved by phone"], map[string]string{"summary": "Refused edit"})
	f.awaitIdle(t)
	var refused httpapi.SyncConflictResource
	for _, item := range f.conflicts(t) {
		if item.Reason == "rejected" {
			refused = item
		}
	}
	if refused.EventID != garden.ID || !strings.Contains(refused.Detail, "does not allow") ||
		subscriptionEvents(t, f.isolationFixture)["Garden moved by phone"].ID != garden.ID {
		t.Fatalf("a refused change should keep the provider copy: %+v", refused)
	}
	if doc := f.conflict(t, refused.ID); !strings.Contains(doc.LocalICalendar, "SUMMARY:Refused edit\r\n") {
		t.Fatalf("the refused edit was not kept: %s", doc.LocalICalendar)
	}

	// Keep remote discards the saved edits without touching the provider.
	writes := len(f.provider.written())
	for _, item := range f.conflicts(t) {
		f.change(t, http.MethodPost, syncConflictsPath+"/"+item.ID+"/keep-remote", "", nil, 204, "")
	}
	if got := f.conflicts(t); len(got) != 0 || f.connection(t).Conflicts != 0 || len(f.provider.written()) != writes {
		t.Fatalf("Keep remote left conflicts or wrote to the provider: %+v", got)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, syncConflictsPath+"/"+raced.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 404, "not_found")
	if subscriptionEvents(t, f.isolationFixture)["Garden moved by phone"].ID != garden.ID {
		t.Fatal("Keep remote changed the live event")
	}
}

func newMasterKey(t *testing.T) string {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	return "k1:" + base64.StdEncoding.EncodeToString(raw)
}

// TestCalDAVTwoWayRetryHTTP covers a partial upstream failure, a lost reply,
// a restart with changes still waiting, and the retry after backoff.
func TestCalDAVTwoWayRetryHTTP(t *testing.T) {
	t.Parallel()
	key := newMasterKey(t)
	provider := newDAVProvider("alice@provider.test", davProviderPassword)
	server, _, network := testFeed(t, provider.ServeHTTP)
	env := testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": key})
	f := connectTwoWay(t, davConnectFixture{isolationFixture: newIsolationFixture(t, network, env), provider: provider, server: server})
	events := subscriptionEvents(t, f.isolationFixture)
	garden, dentist := events["Garden day"], events["Dentist visit"]
	gardenTag, dentistTag := f.providerETag(t, "garden.ics"), f.providerETag(t, "dentist.ics")

	// One change fails for now while the other goes through. The second one
	// lands, but its reply is lost.
	f.provider.failNext("garden.ics", http.StatusServiceUnavailable)
	f.provider.loseReply("dentist.ics")
	f.edit(t, garden, map[string]string{"summary": "Garden party"})
	f.edit(t, dentist, map[string]string{"summary": "Dentist rescheduled"})
	f.awaitIdle(t)
	connection := f.connection(t)
	if connection.PendingChanges != 1 || connection.FailedChanges != 1 || !strings.Contains(connection.Detail, "1 change could not be sent") {
		t.Fatalf("the failed upload is not visible: %+v", connection)
	}
	if doc := f.event(t, garden.ID); doc.SyncState != "failed" || !strings.Contains(doc.SyncDetail, "try again") || doc.Summary != "Garden party" {
		t.Fatalf("the event does not show its failed upload: %+v", doc)
	}
	// The lost reply settles once the sync sees its own version on the
	// provider: no conflict and no second copy.
	if doc := f.event(t, dentist.ID); doc.SyncState != "" || doc.Summary != "Dentist rescheduled" || len(f.conflicts(t)) != 0 {
		t.Fatalf("a lost reply was not settled: %+v", doc)
	}
	dentistWrites := f.writesTo("dentist.ics")
	if len(dentistWrites) != 1 || dentistWrites[0].Status != 503 || dentistWrites[0].IfMatch != dentistTag || len(f.provider.members("home")) != 2 {
		t.Fatalf("unexpected provider writes for the lost reply: %+v", dentistWrites)
	}

	// The waiting change survives a restart.
	dataDir := f.ti.DataDir
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, network, testutil.WithDataDir(dataDir), env)
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	f.bobCookie = loginAccount(t, f.ti, "bob", isolationPassword)
	if connection = f.connection(t); connection.PendingChanges != 1 || connection.FailedChanges != 1 {
		t.Fatalf("the restart lost the waiting change: %+v", connection)
	}
	if doc := f.event(t, garden.ID); doc.SyncState != "failed" {
		t.Fatalf("the restart lost the event's upload state: %+v", doc)
	}

	// Background polling retries it after the backoff.
	job := f.connectionJob(t, f.connectionID)
	f.pollAfter(t, 31*time.Second)
	f.waitJobChange(t, f.connectionID, job)
	f.awaitIdle(t)
	gardenWrites := f.writesTo("garden.ics")
	if len(gardenWrites) != 2 || gardenWrites[0].Status != 503 {
		t.Fatalf("unexpected provider writes for the retried change: %+v", gardenWrites)
	}
	assertWrite(t, gardenWrites[1], http.MethodPut, gardenTag, "", 204)
	assertContains(t, gardenWrites[1].Body, "SUMMARY:Garden party")
	if connection = f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Detail != "" {
		t.Fatalf("the retried change is still counted: %+v", connection)
	}
	if doc := f.event(t, garden.ID); doc.SyncState != "" {
		t.Fatalf("the retried event still shows %q", doc.SyncState)
	}

	// Sync now skips the remaining backoff.
	f.provider.failNext("garden.ics", http.StatusServiceUnavailable)
	f.edit(t, subscriptionEvents(t, f.isolationFixture)["Garden party"], map[string]string{"summary": "Garden picnic"})
	f.awaitIdle(t)
	if f.connection(t).FailedChanges != 1 {
		t.Fatal("the second failure was not recorded")
	}
	f.syncNow(t, "succeeded")
	if write := f.lastWrite(t, "garden.ics"); write.Status != 204 || !strings.Contains(write.Body, "SUMMARY:Garden picnic\r\n") {
		t.Fatalf("Sync now did not retry the change: %+v", write)
	}
	if connection = f.connection(t); connection.PendingChanges != 0 || len(f.conflicts(t)) != 0 {
		t.Fatalf("Sync now left the change waiting: %+v", connection)
	}
}

// TestCalDAVTwoWayUnreachableBackoffHTTP sends a change while the provider
// redirects writes off its approved origin. The job never reaches the
// provider, so the change waits out a backoff instead of being retried on
// every poll.
func TestCalDAVTwoWayUnreachableBackoffHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	garden := subscriptionEvents(t, f.isolationFixture)["Garden day"]
	gardenTag := f.providerETag(t, "garden.ics")
	f.provider.redirectWrites(feedAddress(f.server, "alternate.example.test"))
	f.edit(t, garden, map[string]string{"summary": "Garden behind a redirect"})
	f.awaitIdle(t)
	connection := f.connection(t)
	if connection.State != "error" || connection.PendingChanges != 1 || connection.FailedChanges != 1 {
		t.Fatalf("the unreachable change is not waiting with an error: %+v", connection)
	}
	now := f.ti.Clock.Now().UTC().Format("2006-01-02T15:04:05.000000Z")
	if n := f.count(t, "SELECT count(*) FROM dav_pushes WHERE connection_id = ? AND attempts = 1 AND next_attempt_at > ?", f.connectionID, now); n != 1 {
		t.Fatal("the unreachable change was not backed off")
	}
	if doc := f.event(t, garden.ID); doc.SyncState != "failed" {
		t.Fatalf("the event does not show its failed upload: %+v", doc)
	}

	// Once the provider takes writes again, the poll after the backoff sends it.
	f.provider.redirectWrites("")
	job := f.connectionJob(t, f.connectionID)
	f.pollAfter(t, 31*time.Second)
	f.waitJobChange(t, f.connectionID, job)
	f.awaitIdle(t)
	assertWrite(t, f.lastWrite(t, "garden.ics"), http.MethodPut, gardenTag, "", 204)
	if connection = f.connection(t); connection.State != "ready" || connection.PendingChanges != 0 || connection.FailedChanges != 0 {
		t.Fatalf("the retried change did not settle: %+v", connection)
	}
}

// TestCalDAVTwoWaySeriesAndImportHTTP checks what the provider receives for a
// series split and for an import that updates existing events, including a
// partial failure, its retry, and a conflict during the import.
func TestCalDAVTwoWaySeriesAndImportHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	f.provider.put("home", "run.ics", "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Provider//EN\r\nBEGIN:VEVENT\r\nUID:run@provider\r\n"+
		"DTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270301\r\nRRULE:FREQ=DAILY;COUNT=6\r\nSUMMARY:Morning run\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")
	f.syncNow(t, "succeeded")
	series := subscriptionEvents(t, f.isolationFixture)["Morning run"]
	runTag := f.providerETag(t, "run.ics")

	// Splitting the series edits the provider object and creates a new one.
	// The edit of the past part fails at first.
	f.provider.failNext("run.ics", http.StatusBadGateway)
	raw := f.change(t, http.MethodPatch, scopedEventPath(series.ID, "following", "2027-03-04"), series.ETag, map[string]string{"summary": "Evening run"}, 200, "")
	future := decodeIsolation[httpapi.CalendarEventDocument](t, raw)
	f.awaitIdle(t)
	created := f.lastWrite(t, future.ID+".ics")
	assertWrite(t, created, http.MethodPut, "", "*", 201)
	assertContains(t, created.Body, "SUMMARY:Evening run", "DTSTART;VALUE=DATE:20270304", "RRULE:FREQ=DAILY;COUNT=3", "UID:"+future.ID)
	if object, _ := f.provider.object("home", "run.ics"); !strings.Contains(object.data, "COUNT=6") || f.connection(t).FailedChanges != 1 {
		t.Fatalf("the failed half of the split should still be waiting: %+v", f.connection(t))
	}
	f.syncNow(t, "succeeded")
	past := f.lastWrite(t, "run.ics")
	assertWrite(t, past, http.MethodPut, runTag, "", 204)
	assertContains(t, past.Body, "RRULE:FREQ=DAILY;UNTIL=20270303", "UID:run@provider", "SUMMARY:Morning run")
	if got := f.writesTo(future.ID + ".ics"); len(got) != 1 {
		t.Fatalf("the retry uploaded the new series again: %+v", got)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("the split did not settle: %+v", connection)
	}

	// An import that updates existing events edits them on the provider. One
	// of them changes on the provider meanwhile.
	file := scopedCalendarFixture(
		"UID:garden@provider", "DTSTART;VALUE=DATE:20270314", "SUMMARY:Imported garden",
		"ATTENDEE;PARTSTAT=TENTATIVE;CN=Carol:mailto:carol@example.test",
		"END:VEVENT", "BEGIN:VEVENT", "UID:dentist@provider", "DTSTAMP:20260101T000000Z",
		"DTSTART;VALUE=DATE:20270320", "SUMMARY:Imported dentist",
	)
	resp, body := f.post(t, calendarImportsPath+"/preview", map[string]any{"calendar_id": f.cal.ID, "icalendar": file})
	assertAccountStatus(t, resp, body, 200, "")
	expected := map[string]string{}
	for _, collision := range decodeIsolation[importPreview](t, body).Collisions {
		expected[collision.UID] = collision.ETag
	}
	if len(expected) != 2 {
		t.Fatalf("expected both events to match: %s", body)
	}
	gardenTag := f.providerETag(t, "garden.ics")
	f.provider.onWrite(func(member, _ string) {
		if member == "dentist.ics" {
			f.provider.onWrite(nil)
			f.provider.put("home", "dentist.ics", providerEvent("dentist@provider", "Dentist on the phone", "20270321"))
		}
	})
	resp, body = f.post(t, calendarImportsPath, map[string]any{
		"calendar_id": f.cal.ID, "icalendar": file, "duplicate_policy": "update", "expected_etags": expected,
	})
	assertAccountStatus(t, resp, body, 202, "")
	if got := awaitCalendarImport(t, f.isolationFixture, resp.Header.Get("Location")); got.Updated != 2 {
		t.Fatalf("import did not update both events: %+v", got)
	}
	f.awaitIdle(t)
	write := f.lastWrite(t, "garden.ics")
	assertWrite(t, write, http.MethodPut, gardenTag, "", 204)
	assertContains(t, write.Body, "SUMMARY:Imported garden", "ATTENDEE;PARTSTAT=TENTATIVE;CN=Carol:mailto:carol@example.test")
	live := subscriptionEvents(t, f.isolationFixture)
	conflicts := f.conflicts(t)
	if live["Imported garden"].ID == "" || live["Dentist on the phone"].ID == "" || live["Imported dentist"].ID != "" ||
		len(conflicts) != 1 || conflicts[0].Reason != "changed_remotely" {
		t.Fatalf("the import conflict did not keep the provider copy: %+v %+v", live, conflicts)
	}
	if doc := f.conflict(t, conflicts[0].ID); !strings.Contains(doc.LocalICalendar, "SUMMARY:Imported dentist\r\n") {
		t.Fatalf("the imported version was not kept: %s", doc.LocalICalendar)
	}
	calendarSearchHits(t, f.isolationFixture, "imported", 1)
}

// TestCalDAVTwoWayOccurrenceAndDetachHTTP sends an edit of one occurrence to
// the provider, then stops following the Calendar while a change waits and a
// conflict is open. The kept copies become local and stop syncing.
func TestCalDAVTwoWayOccurrenceAndDetachHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	f.provider.put("home", "run.ics", "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Provider//EN\r\nBEGIN:VEVENT\r\nUID:run@provider\r\n"+
		"DTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270301\r\nRRULE:FREQ=DAILY;COUNT=4\r\nSUMMARY:Morning run\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.isolationFixture)
	series, garden, dentist := events["Morning run"], events["Garden day"], events["Dentist visit"]
	runTag := f.providerETag(t, "run.ics")

	// An edit of one occurrence rewrites the provider object with an override.
	f.change(t, http.MethodPatch, scopedEventPath(series.ID, "occurrence", "2027-03-02"), series.ETag, map[string]string{"summary": "Run in the rain"}, 200, "")
	f.awaitIdle(t)
	write := f.lastWrite(t, "run.ics")
	assertWrite(t, write, http.MethodPut, runTag, "", 204)
	assertContains(t, write.Body, "UID:run@provider", "RRULE:FREQ=DAILY;COUNT=4", "SUMMARY:Morning run", "RECURRENCE-ID;VALUE=DATE:20270302", "SUMMARY:Run in the rain")
	if got := f.writesTo("run.ics"); len(got) != 1 {
		t.Fatalf("the occurrence edit was sent more than once: %+v", got)
	}
	calendarSearchHits(t, f.isolationFixture, "rain", 1)

	// One change waits after a failure and another becomes a conflict.
	f.provider.failNext("garden.ics", http.StatusServiceUnavailable)
	f.edit(t, garden, map[string]string{"summary": "Garden while detaching"})
	f.awaitIdle(t)
	if conflict := f.raceEdit(t, dentist, "dentist.ics", "Dentist edited here", "Dentist moved", "20270322"); conflict.Reason != "changed_remotely" {
		t.Fatalf("expected changed_remotely conflict: %+v", conflict)
	}
	if connection := f.connection(t); connection.PendingChanges != 1 || connection.Conflicts != 1 {
		t.Fatalf("expected one waiting change and one conflict: %+v", connection)
	}

	// Stop following and keep the copies.
	home := f.collection(t, "Home")
	resp, body := doJSONReq(t, f.ti, http.MethodGet, syncCollectionsPath+"/"+home.ID+"/unfollow", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	count := decodeIsolation[struct{ Events int }](t, body).Events
	resp, body = f.post(t, syncCollectionsPath+"/"+home.ID+"/unfollow", map[string]any{"expected_events": count, "keep_copies": true})
	assertAccountStatus(t, resp, body, 204, "")
	for _, query := range []string{
		"SELECT count(*) FROM dav_pushes WHERE connection_id = ?",
		"SELECT count(*) FROM sync_conflicts WHERE connection_id = ?",
		"SELECT count(*) FROM dav_objects WHERE collection_id IN (SELECT id FROM dav_collections WHERE connection_id = ?)",
	} {
		if n := f.count(t, query, f.connectionID); n != 0 {
			t.Fatalf("%d rows survived unfollowing: %s", n, query)
		}
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("unfollowing left counts behind: %+v", connection)
	}
	kept := subscriptionEvents(t, f.isolationFixture)
	if kept["Garden while detaching"].ID != garden.ID || kept["Dentist moved"].ID == "" || kept["Morning run"].ID != series.ID {
		t.Fatalf("the kept copies are not the live local versions: %+v", kept)
	}
	if cal := f.calendar(t, kept["Garden while detaching"].CalendarID); cal.ReadOnly || cal.SyncConnectionID != "" {
		t.Fatalf("the kept Calendar is not a local one: %+v", cal)
	}

	// A later edit of a kept copy stays local.
	f.edit(t, kept["Garden while detaching"], map[string]string{"summary": "Garden kept locally"})
	f.syncNow(t, "succeeded")
	if got := f.writesTo("garden.ics"); len(got) != 1 || got[0].Status != 503 {
		t.Fatalf("a detached copy reached the provider: %+v", got)
	}
	if object, _ := f.provider.object("home", "garden.ics"); !strings.Contains(object.data, "SUMMARY:Garden day\r\n") {
		t.Fatalf("the provider copy changed after unfollowing:\n%s", object.data)
	}
	calendarSearchHits(t, f.isolationFixture, "kept locally", 1)
	calendarSearchHits(t, f.isolationFixture, "detaching", 0)
}

// TestCalDAVTwoWayFencingHTTP disconnects or suspends while an upload is in
// flight. Nothing removed comes back, and a suspended User's change waits.
func TestCalDAVTwoWayFencingHTTP(t *testing.T) {
	t.Parallel()
	block := func(f twoWayFixture, target string) (entered, release chan struct{}) {
		entered, release = make(chan struct{}), make(chan struct{})
		f.provider.onWrite(func(member, _ string) {
			if member == target {
				f.provider.onWrite(nil)
				close(entered)
				<-release
			}
		})
		return entered, release
	}
	wait := func(t *testing.T, ch chan struct{}) {
		t.Helper()
		select {
		case <-ch:
		case <-time.After(time.Minute):
			t.Fatal("the upload never reached the provider")
		}
	}

	t.Run("disconnect", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		garden := subscriptionEvents(t, f.isolationFixture)["Garden day"]
		entered, release := block(f, "garden.ics")
		f.edit(t, garden, map[string]string{"summary": "Edited before disconnect"})
		wait(t, entered)
		job := f.connectionJob(t, f.connectionID)
		feedDisconnect(t, f.isolationFixture, f.connectionID, 2, false, 204)
		close(release)
		f.awaitJobRow(t, job)
		if events := subscriptionEvents(t, f.isolationFixture); len(events) != 0 {
			t.Fatalf("the in-flight upload brought events back: %+v", events)
		}
		calendarSearchHits(t, f.isolationFixture, "garden", 0)
		for _, table := range []string{"dav_pushes", "sync_conflicts", "dav_collections"} {
			if n := f.count(t, "SELECT count(*) FROM "+table+" WHERE connection_id = ?", f.connectionID); n != 0 {
				t.Fatalf("%d %s rows survived the disconnect", n, table)
			}
		}
	})

	t.Run("suspension", func(t *testing.T) {
		t.Parallel()
		f := newTwoWayFixture(t)
		garden := subscriptionEvents(t, f.isolationFixture)["Garden day"]
		gardenTag := f.providerETag(t, "garden.ics")
		entered, release := block(f, "garden.ics")
		f.edit(t, garden, map[string]string{"summary": "Edited before suspension"})
		wait(t, entered)
		job := f.connectionJob(t, f.connectionID)
		stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]string{"status": "suspended"}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, 200, "")
		close(release)
		f.awaitJobRow(t, job)
		// The provider took the change, but the suspended User's job may not
		// record it: it stays waiting against the old version.
		if n := f.count(t, "SELECT count(*) FROM dav_pushes WHERE connection_id = ? AND base_etag = ?", f.connectionID, gardenTag); n != 1 {
			t.Fatalf("the suspended User's change is not waiting: %d", n)
		}
		if n := f.count(t, "SELECT count(*) FROM dav_objects WHERE href LIKE '%/garden.ics' AND etag = ?", gardenTag); n != 1 {
			t.Fatal("a suspended User's job recorded the upload")
		}

		resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]string{"status": "active"}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, 200, "")
		f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
		f.syncNow(t, "succeeded")
		writes := f.writesTo("garden.ics")
		if len(writes) != 2 || writes[0].Status != 204 {
			t.Fatalf("unexpected provider writes: %+v", writes)
		}
		// The retry finds its own change already on the provider.
		assertWrite(t, writes[1], http.MethodPut, gardenTag, "", 412)
		if connection := f.connection(t); connection.PendingChanges != 0 || connection.Conflicts != 0 {
			t.Fatalf("the retried change did not settle: %+v", connection)
		}
		if doc := f.event(t, garden.ID); doc.Summary != "Edited before suspension" || doc.SyncState != "" {
			t.Fatalf("unexpected event after the retry: %+v", doc)
		}
	})
}

// TestCalDAVTwoWayChangeDuringFetchHTTP saves a change while a sync job is
// reading the provider. The job finishes cleanly and queues the next run,
// which uploads the change.
func TestCalDAVTwoWayChangeDuringFetchHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	garden := subscriptionEvents(t, f.isolationFixture)["Garden day"]
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	letGo := func() { once.Do(func() { close(release) }) }
	t.Cleanup(letGo) // A failed check must not leave the provider waiting.
	var hold sync.Once
	f.provider.onRead(func(method, _ string) {
		if method == "REPORT" {
			hold.Do(func() {
				f.provider.onRead(nil)
				close(entered)
				<-release
			})
		}
	})
	garden.ETag = f.edit(t, garden, map[string]string{"summary": "Garden first"}).ETag
	select {
	case <-entered:
	case <-time.After(time.Minute):
		t.Fatal("the job never read the provider")
	}
	job := f.connectionJob(t, f.connectionID)
	f.edit(t, garden, map[string]string{"summary": "Garden second"})
	letGo()
	f.awaitJobRow(t, job)
	var status string
	var lastError sql.NullString
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT status, last_error FROM jobs WHERE id = ?`, job).Scan(&status, &lastError); err != nil {
		t.Fatal(err)
	}
	if status != "succeeded" {
		t.Fatalf("the job that read the provider ended %s: %s", status, lastError.String)
	}
	f.awaitIdle(t)
	if object, _ := f.provider.object("home", "garden.ics"); !strings.Contains(object.data, "SUMMARY:Garden second\r\n") {
		t.Fatalf("the change saved during the read never reached the provider:\n%s", object.data)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("the change did not settle: %+v", connection)
	}
}

// TestCalDAVTwoWayReadOnlyHTTP covers the account and Calendar switches and a
// provider that stops granting write access.
func TestCalDAVTwoWayReadOnlyHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	home := f.collection(t, "Home")
	readOnly := func(path string, on bool) {
		t.Helper()
		f.change(t, http.MethodPost, path, "", map[string]bool{"read_only": on}, 204, "")
	}
	refused := func() {
		t.Helper()
		garden := subscriptionEvents(t, f.isolationFixture)["Garden day"]
		f.change(t, http.MethodPatch, calendarEventsPath+"/"+garden.ID, garden.ETag, map[string]string{"summary": "Nope"}, 403, "read_only_calendar")
		f.change(t, http.MethodDelete, calendarEventsPath+"/"+garden.ID, garden.ETag, nil, 403, "read_only_calendar")
		resp, body := f.post(t, calendarEventsPath, map[string]string{"calendar_id": f.cal.ID, "icalendar": scopedCalendarFixture(
			"UID:refused@outpost", "DTSTART;VALUE=DATE:20270401", "SUMMARY:Refused")})
		assertAccountStatus(t, resp, body, 403, "read_only_calendar")
		if !f.calendar(t, f.cal.ID).ReadOnly || f.collection(t, "Home").Writable {
			t.Fatal("the Calendar should be read-only")
		}
	}
	allowed := func() {
		t.Helper()
		if f.calendar(t, f.cal.ID).ReadOnly || !f.collection(t, "Home").Writable {
			t.Fatal("the Calendar should be writable again")
		}
	}

	readOnly(connectionsPath+"/"+f.connectionID+"/read-only", true)
	if connection := f.connection(t); !connection.ReadOnly {
		t.Fatalf("the account switch is not shown: %+v", connection)
	}
	refused()
	readOnly(connectionsPath+"/"+f.connectionID+"/read-only", false)
	allowed()

	readOnly(syncCollectionsPath+"/"+home.ID+"/read-only", true)
	if got := f.collection(t, "Home"); !got.ReadOnly || f.connection(t).ReadOnly {
		t.Fatalf("the Calendar switch is not shown: %+v", got)
	}
	refused()
	// Turning the account switch off keeps the Calendar's own switch.
	readOnly(connectionsPath+"/"+f.connectionID+"/read-only", true)
	readOnly(connectionsPath+"/"+f.connectionID+"/read-only", false)
	refused()
	readOnly(syncCollectionsPath+"/"+home.ID+"/read-only", false)
	allowed()
	if len(f.provider.written()) != 0 {
		t.Fatal("refused changes reached the provider")
	}

	// The provider takes away write access.
	f.provider.setReadOnly("home")
	f.syncNow(t, "succeeded")
	if got := f.collection(t, "Home"); got.RemoteWritable || got.ReadOnly {
		t.Fatalf("the provider restriction is not shown: %+v", got)
	}
	refused()
	if len(f.provider.written()) != 0 {
		t.Fatal("a change reached a read-only provider Calendar")
	}
}

// TestCalDAVTwoWayForwardUpgradeHTTP checks that the upgrade makes mirrors of
// writable provider Calendars editable and keeps the others read-only.
func TestCalDAVTwoWayForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "caldav_two_way_sync")
	dir := t.TempDir()
	f := newIsolationFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	ws := f.alice.WorkspaceID
	const connection = "syc_00000000-0000-7000-8000-000000000001"
	ids := map[bool]string{true: "cal_00000000-0000-7000-8000-000000000001", false: "cal_00000000-0000-7000-8000-000000000002"}
	statements := []struct {
		query string
		args  []any
	}{
		{`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`, []any{connection, ws}},
		{`INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher)
			VALUES (?, 'generic', 'alice', 'https://dav.example.test/', 'https://dav.example.test', 'basic', '')`, []any{connection}},
	}
	for writable, calID := range ids {
		slug := fmt.Sprintf("mirror-%t", writable)
		statements = append(statements,
			struct {
				query string
				args  []any
			}{`INSERT INTO calendars (id, workspace_id, slug, name, sync_connection_id, read_only, dav_exposed) VALUES (?, ?, ?, ?, ?, 1, 0)`,
				[]any{calID, ws, slug, slug, connection}},
			struct {
				query string
				args  []any
			}{`INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_writable, calendar_id)
				VALUES (?, ?, ?, 'calendar', ?, ?, ?, ?)`,
				[]any{"dco_" + calID[4:], connection, ws, "https://dav.example.test/" + slug + "/", slug, writable, calID}})
	}
	for _, statement := range statements {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), statement.query, statement.args...); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	for writable, calID := range ids {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarsPath+"/"+calID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		if cal := decodeIsolation[httpapi.CalendarResource](t, body); cal.ReadOnly == writable || cal.DAVExposed {
			t.Fatalf("upgraded mirror (provider writable %t): %+v", writable, cal)
		}
	}
}

// syncConflictIsolationTarget stores a conflict on a connection Alice owns.
func syncConflictIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	connection := davCollectionIsolationTarget(t, f)
	conflictID, err := id.New(id.PrefixSyncConflict)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO sync_conflicts
		(id, workspace_id, connection_id, collection_id, href, event_id, summary, reason, local_op, local_ical, created_at)
		SELECT ?, workspace_id, connection_id, id, href || 'x.ics', 'evt_x', 'Conflict', 'rejected', 'put', ?, '2026-11-26T12:00:00.000000Z'
		FROM dav_collections WHERE id = ?`, conflictID, providerEvent("conflict@provider", "Conflict", "20270401"), connection.id); err != nil {
		t.Fatal(err)
	}
	return isolationTarget{id: conflictID}
}
