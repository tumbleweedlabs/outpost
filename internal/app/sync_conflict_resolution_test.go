package app_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

// raceProvider changes a provider member the next time Outpost writes to it,
// between Outpost reading the member and its upload landing.
func (f twoWayFixture) raceProvider(target string, change func()) {
	f.provider.onWrite(func(member, _ string) {
		if member == target {
			f.provider.onWrite(nil)
			change()
		}
	})
}

// raceEdit makes a local edit that collides with a provider change and
// returns the conflict it leaves.
func (f twoWayFixture) raceEdit(t *testing.T, event httpapi.CalendarEventResource, member, local, remote, date string) httpapi.SyncConflictDocument {
	t.Helper()
	before := f.conflicts(t)
	f.raceProvider(member, func() {
		f.provider.put("home", member, providerEvent(strings.TrimSuffix(member, ".ics")+"@provider", remote, date))
	})
	f.edit(t, event, map[string]string{"summary": local})
	f.awaitIdle(t)
	return f.newConflict(t, before)
}

// newConflict returns the one conflict that is not in before.
func (f twoWayFixture) newConflict(t *testing.T, before []httpapi.SyncConflictResource) httpapi.SyncConflictDocument {
	t.Helper()
	var added []httpapi.SyncConflictResource
	for _, item := range f.conflicts(t) {
		if !slices.ContainsFunc(before, func(old httpapi.SyncConflictResource) bool { return old.ID == item.ID }) {
			added = append(added, item)
		}
	}
	if len(added) != 1 {
		t.Fatalf("expected one new conflict, got %+v", added)
	}
	return f.conflict(t, added[0].ID)
}

func (f twoWayFixture) setConflictPolicy(t *testing.T, policy string) {
	t.Helper()
	f.change(t, http.MethodPost, connectionsPath+"/"+f.connectionID+"/conflict-policy", "", map[string]string{"conflict_policy": policy}, 204, "")
	if got := f.connection(t).ConflictPolicy; got != policy {
		t.Fatalf("conflict policy = %q, want %q", got, policy)
	}
}

func findChange(changes []calendar.FieldChange, field string) (calendar.FieldChange, bool) {
	for _, change := range changes {
		if change.Field == field {
			return change, true
		}
	}
	return calendar.FieldChange{}, false
}

// TestSyncConflictOverwriteHTTP checks that Overwrite remote sends the local
// edit against the provider copy the User compared, refuses a stale or
// unwritable conflict without touching the provider, and keeps the edit in a
// new conflict when the provider changes the event again.
func TestSyncConflictOverwriteHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	garden := subscriptionEvents(t, f.isolationFixture)["Garden day"]
	raced := f.raceEdit(t, garden, "garden.ics", "Local garden", "Garden moved by phone", "20270315")

	// The drawer shows only the fields that differ.
	if raced.CalendarID != f.cal.ID || !raced.Writable || raced.ETag == "" {
		t.Fatalf("conflict document: %+v", raced)
	}
	if title, ok := findChange(raced.Changes, "summary"); !ok || title.Label != "Title" || title.Remote != "Garden moved by phone" || title.Local != "Local garden" {
		t.Fatalf("title change: %+v", raced.Changes)
	}
	if start, ok := findChange(raced.Changes, "start"); !ok || start.Remote != "2027-03-15" || start.Local != "2027-03-14" {
		t.Fatalf("start change: %+v", raced.Changes)
	}
	if _, ok := findChange(raced.Changes, "location"); ok {
		t.Fatalf("an unchanged field is listed: %+v", raced.Changes)
	}

	path := syncConflictsPath + "/" + raced.ID + "/overwrite"
	writes := len(f.provider.written())
	f.change(t, http.MethodPost, path, "", nil, 428, "precondition_required")

	// A newer provider copy arrives: the conflict shows it under a new ETag
	// and the old one is refused.
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden moved again", "20270316"))
	f.syncNow(t, "succeeded")
	fresh := f.conflict(t, raced.ID)
	if fresh.ETag == raced.ETag || !strings.Contains(fresh.RemoteICalendar, "SUMMARY:Garden moved again\r\n") || len(f.conflicts(t)) != 1 {
		t.Fatalf("the conflict does not show the newer provider copy: %+v", fresh)
	}
	if title, _ := findChange(fresh.Changes, "summary"); title.Remote != "Garden moved again" || title.Local != "Local garden" {
		t.Fatalf("title change after the refresh: %+v", fresh.Changes)
	}
	f.change(t, http.MethodPost, path, raced.ETag, nil, 412, "precondition_failed")

	// Outpost may not change the provider Calendar.
	home := f.collection(t, "Home")
	f.change(t, http.MethodPost, syncCollectionsPath+"/"+home.ID+"/read-only", "", map[string]bool{"read_only": true}, 204, "")
	if doc := f.conflict(t, raced.ID); doc.Writable {
		t.Fatal("a read-only Calendar's conflict is shown as writable")
	}
	f.change(t, http.MethodPost, path, fresh.ETag, nil, 403, "read_only_calendar")
	f.change(t, http.MethodPost, syncCollectionsPath+"/"+home.ID+"/read-only", "", map[string]bool{"read_only": false}, 204, "")
	if len(f.provider.written()) != writes {
		t.Fatal("a refused overwrite reached the provider")
	}

	providerTag := f.providerETag(t, "garden.ics")
	f.change(t, http.MethodPost, path, fresh.ETag, nil, 204, "")
	f.awaitIdle(t)
	write := f.lastWrite(t, "garden.ics")
	assertWrite(t, write, http.MethodPut, providerTag, "", 204)
	assertContains(t, write.Body, "SUMMARY:Local garden")
	if got, _ := f.provider.object("home", "garden.ics"); !strings.Contains(got.data, "SUMMARY:Local garden\r\n") {
		t.Fatalf("the provider does not have the local edit:\n%s", got.data)
	}
	live := subscriptionEvents(t, f.isolationFixture)
	if live["Local garden"].ID != garden.ID || len(f.conflicts(t)) != 0 {
		t.Fatalf("the overwrite did not make the edit live: %+v", live)
	}
	f.syncNow(t, "succeeded")
	if after := subscriptionEvents(t, f.isolationFixture); after["Local garden"].ETag != live["Local garden"].ETag || len(f.conflicts(t)) != 0 {
		t.Fatalf("the next sync changed the overwritten event: %+v", after)
	}

	// The provider changes the event again while the overwrite is on its
	// way: the edit is kept in a new conflict.
	again := f.raceEdit(t, live["Local garden"], "garden.ics", "Garden lunch", "Garden by phone", "20270317")
	f.raceProvider("garden.ics", func() {
		f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden by tablet", "20270318"))
	})
	f.change(t, http.MethodPost, syncConflictsPath+"/"+again.ID+"/overwrite", again.ETag, nil, 204, "")
	f.awaitIdle(t)
	if write := f.lastWrite(t, "garden.ics"); write.Status != 412 {
		t.Fatalf("the raced overwrite was not refused: %+v", write)
	}
	repeated := f.conflicts(t)
	if len(repeated) != 1 || repeated[0].ID == again.ID || repeated[0].Reason != "changed_remotely" || repeated[0].Summary != "Garden by tablet" {
		t.Fatalf("expected one new conflict: %+v", repeated)
	}
	assertContains(t, f.conflict(t, repeated[0].ID).LocalICalendar, "SUMMARY:Garden lunch")
	if subscriptionEvents(t, f.isolationFixture)["Garden by tablet"].ID != garden.ID {
		t.Fatal("the provider copy should be live after the repeated conflict")
	}

	// Another change to the event is still waiting to be sent.
	f.provider.failNext("garden.ics", http.StatusServiceUnavailable)
	f.edit(t, subscriptionEvents(t, f.isolationFixture)["Garden by tablet"], map[string]string{"summary": "Garden pending"})
	f.awaitIdle(t)
	if connection := f.connection(t); connection.FailedChanges != 1 {
		t.Fatalf("the failed upload is not waiting: %+v", connection)
	}
	pending := f.conflict(t, repeated[0].ID)
	f.change(t, http.MethodPost, syncConflictsPath+"/"+pending.ID+"/overwrite", pending.ETag, nil, 409, "sync_change_pending")

	// Another User reaches none of the new actions.
	for _, probe := range []struct {
		path string
		body any
	}{
		{syncConflictsPath + "/" + pending.ID + "/overwrite", nil},
		{syncConflictsPath + "/" + pending.ID + "/duplicate", nil},
		{connectionsPath + "/" + f.connectionID + "/conflicts/keep-remote", map[string]string{"through_id": pending.ID}},
		{connectionsPath + "/" + f.connectionID + "/conflict-policy", map[string]string{"conflict_policy": "remote_wins"}},
	} {
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = pending.ETag
		resp, body := doJSONReq(t, f.ti, http.MethodPost, probe.path, probe.body, f.bobCookie, headers)
		assertAccountStatus(t, resp, body, 404, "not_found")
	}
	if got := f.conflicts(t); len(got) != 1 || got[0].ID != pending.ID || f.connection(t).ConflictPolicy != "review" {
		t.Fatalf("another User changed the conflicts: %+v", got)
	}
}

// TestSyncConflictDuplicateAndBulkHTTP checks Duplicate as a separate item,
// with its retry key and target Calendar, and bulk Keep remote, which leaves
// conflicts the User has not seen.
func TestSyncConflictDuplicateAndBulkHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	f.provider.put("home", "trip.ics", providerEvent("trip@provider", "Weekend trip", "20270401"))
	f.provider.put("home", "book.ics", providerEvent("book@provider", "Book club", "20270402"))
	f.syncNow(t, "succeeded")
	events := subscriptionEvents(t, f.isolationFixture)

	// The provider refuses an edit outright; the copy goes to the same
	// Calendar under a new UID and uploads like any new event.
	f.provider.failNext("garden.ics", http.StatusForbidden)
	f.edit(t, events["Garden day"], map[string]string{"summary": "Garden picnic"})
	f.awaitIdle(t)
	refused := f.conflicts(t)
	if len(refused) != 1 || refused[0].Reason != "rejected" {
		t.Fatalf("expected a rejected change: %+v", refused)
	}
	duplicate := func(conflictID, key string, body any, status int, code string) httpapi.CalendarEventDocument {
		t.Helper()
		headers := sameOriginHeaders(f.ti)
		if key != "" {
			headers["Idempotency-Key"] = key
		}
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, syncConflictsPath+"/"+conflictID+"/duplicate", body, f.aliceCookie, headers)
		assertAccountStatus(t, resp, raw, status, code)
		if status != 201 {
			return httpapi.CalendarEventDocument{}
		}
		return decodeIsolation[httpapi.CalendarEventDocument](t, raw)
	}
	const key = "0193b4c0-0196-7000-8000-000000000196"
	copied := duplicate(refused[0].ID, key, nil, 201, "")
	if copied.CalendarID != f.cal.ID || copied.Summary != "Garden picnic" || copied.ID == events["Garden day"].ID ||
		strings.Contains(copied.ICalendar, "UID:garden@provider\r\n") {
		t.Fatalf("unexpected copy: %+v", copied)
	}
	if replay := duplicate(refused[0].ID, key, nil, 201, ""); replay.ID != copied.ID {
		t.Fatalf("the retry made another copy: %s, want %s", replay.ID, copied.ID)
	}
	f.awaitIdle(t)
	assertWrite(t, f.lastWrite(t, copied.ID+".ics"), http.MethodPut, "", "*", 201)
	live := subscriptionEvents(t, f.isolationFixture)
	if live["Garden day"].ID != events["Garden day"].ID || live["Garden picnic"].ID != copied.ID || len(f.conflicts(t)) != 0 {
		t.Fatalf("the copy should sit next to the provider copy: %+v", live)
	}

	// A copy can go to a local Calendar instead.
	personal := createCalendarHTTP(t, f.isolationFixture)
	dentist := f.raceEdit(t, events["Dentist visit"], "dentist.ics", "Dentist moved", "Dentist by phone", "20270321")
	writes := len(f.provider.written())
	moved := duplicate(dentist.ID, "", map[string]string{"target_id": personal.ID}, 201, "")
	if moved.CalendarID != personal.ID || moved.Summary != "Dentist moved" {
		t.Fatalf("unexpected copy in the local Calendar: %+v", moved)
	}
	f.awaitIdle(t)
	if len(f.provider.written()) != writes {
		t.Fatal("a copy in a local Calendar reached the provider")
	}

	// A local delete has no edit to copy, and a read-only Calendar takes none.
	f.raceProvider("book.ics", func() {
		f.provider.put("home", "book.ics", providerEvent("book@provider", "Book club moved", "20270403"))
	})
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+events["Book club"].ID, events["Book club"].ETag, nil, 204, "")
	f.awaitIdle(t)
	deleted := f.conflicts(t)
	if len(deleted) != 1 || deleted[0].LocalOp != "delete" {
		t.Fatalf("expected a local delete conflict: %+v", deleted)
	}
	duplicate(deleted[0].ID, "", nil, 409, "nothing_to_duplicate")
	trip := f.raceEdit(t, events["Weekend trip"], "trip.ics", "Trip moved", "Trip by phone", "20270405")
	f.change(t, http.MethodPost, connectionsPath+"/"+f.connectionID+"/read-only", "", map[string]bool{"read_only": true}, 204, "")
	duplicate(trip.ID, "", nil, 403, "read_only_calendar")
	f.change(t, http.MethodPost, connectionsPath+"/"+f.connectionID+"/read-only", "", map[string]bool{"read_only": false}, 204, "")

	// Keep remote for all settles what the User saw and leaves a conflict
	// that arrived after.
	seen := f.conflicts(t)
	if len(seen) != 2 {
		t.Fatalf("expected two conflicts: %+v", seen)
	}
	later := f.raceEdit(t, live["Garden day"], "garden.ics", "Garden later", "Garden by tablet", "20270319")
	bulk := connectionsPath + "/" + f.connectionID + "/conflicts/keep-remote"
	f.change(t, http.MethodPost, bulk, "", map[string]string{"through_id": "nope"}, 422, "invalid_sync_conflict")
	writes = len(f.provider.written())
	resolved := decodeIsolation[struct {
		Resolved int `json:"resolved"`
	}](t, f.change(t, http.MethodPost, bulk, "", map[string]string{"through_id": seen[len(seen)-1].ID}, 200, ""))
	left := f.conflicts(t)
	if resolved.Resolved != 2 || len(left) != 1 || left[0].ID != later.ID || f.connection(t).Conflicts != 1 {
		t.Fatalf("bulk Keep remote resolved %d and left %+v", resolved.Resolved, left)
	}
	if len(f.provider.written()) != writes {
		t.Fatal("bulk Keep remote wrote to the provider")
	}
	if got := subscriptionEvents(t, f.isolationFixture); got["Book club moved"].ID != events["Book club"].ID || got["Trip by phone"].ID != events["Weekend trip"].ID {
		t.Fatalf("bulk Keep remote changed the live events: %+v", got)
	}
}

// TestSyncConflictPoliciesHTTP checks the per-account overrides: remote wins
// keeps the provider copy without a conflict, local wins sends the edit again
// against the new provider version, and both still ask the User about a
// refused change or a provider that keeps changing the event.
func TestSyncConflictPoliciesHTTP(t *testing.T) {
	t.Parallel()
	f := newTwoWayFixture(t)
	if got := f.connection(t).ConflictPolicy; got != "review" {
		t.Fatalf("default conflict policy = %q", got)
	}
	events := subscriptionEvents(t, f.isolationFixture)

	f.setConflictPolicy(t, "remote_wins")
	f.raceProvider("garden.ics", func() {
		f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden by phone", "20270315"))
	})
	f.edit(t, events["Garden day"], map[string]string{"summary": "Garden mine"})
	f.awaitIdle(t)
	if live := subscriptionEvents(t, f.isolationFixture); live["Garden by phone"].ID != events["Garden day"].ID || len(f.conflicts(t)) != 0 {
		t.Fatalf("remote wins should keep the provider copy silently: %+v %+v", live, f.conflicts(t))
	}

	f.setConflictPolicy(t, "local_wins")
	gardenWrites := len(f.writesTo("garden.ics"))
	var phoneTag string
	f.raceProvider("garden.ics", func() {
		f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden by tablet", "20270316"))
		object, _ := f.provider.object("home", "garden.ics")
		phoneTag = object.etag
	})
	f.edit(t, subscriptionEvents(t, f.isolationFixture)["Garden by phone"], map[string]string{"summary": "Garden mine"})
	f.awaitIdle(t)
	sent := f.writesTo("garden.ics")[gardenWrites:]
	if len(sent) != 2 || sent[0].Status != 412 {
		t.Fatalf("local wins should resend once: %+v", sent)
	}
	assertWrite(t, sent[1], http.MethodPut, phoneTag, "", 204)
	if got, _ := f.provider.object("home", "garden.ics"); !strings.Contains(got.data, "SUMMARY:Garden mine\r\n") || len(f.conflicts(t)) != 0 {
		t.Fatalf("local wins did not overwrite the provider: %s", got.data)
	}
	if live := subscriptionEvents(t, f.isolationFixture); live["Garden mine"].ID != events["Garden day"].ID {
		t.Fatalf("the local edit should stay live: %+v", live)
	}

	// A provider that keeps changing the event gets the edit three more times,
	// then the User decides.
	gardenWrites = len(f.writesTo("garden.ics"))
	f.provider.onWrite(func(member, _ string) {
		if member == "garden.ics" {
			f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden round", "20270317"))
		}
	})
	f.edit(t, subscriptionEvents(t, f.isolationFixture)["Garden mine"], map[string]string{"summary": "Garden final"})
	f.awaitIdle(t)
	f.provider.onWrite(nil)
	if sent := f.writesTo("garden.ics")[gardenWrites:]; len(sent) != 4 || slices.ContainsFunc(sent, func(w davProviderWrite) bool { return w.Status != 412 }) {
		t.Fatalf("expected four refused uploads: %+v", sent)
	}
	stuck := f.conflicts(t)
	if len(stuck) != 1 || stuck[0].Reason != "changed_remotely" {
		t.Fatalf("a provider that keeps changing should leave a conflict: %+v", stuck)
	}
	assertContains(t, f.conflict(t, stuck[0].ID).LocalICalendar, "SUMMARY:Garden final")

	// Local wins never overrides a provider that refused the change.
	f.provider.failNext("dentist.ics", http.StatusForbidden)
	f.edit(t, events["Dentist visit"], map[string]string{"summary": "Dentist mine"})
	f.awaitIdle(t)
	if got := f.conflicts(t); len(got) != 2 || !slices.ContainsFunc(got, func(c httpapi.SyncConflictResource) bool { return c.Reason == "rejected" }) {
		t.Fatalf("a refused change should be reviewed: %+v", got)
	}

	// Local wins does not resend to a Calendar made read only after the edit.
	// The waiting upload still goes out once, and its collision is reviewed.
	f.provider.put("home", "walk.ics", providerEvent("walk@provider", "Morning walk", "20270320"))
	f.syncNow(t, "succeeded")
	f.provider.failNext("walk.ics", http.StatusServiceUnavailable)
	f.edit(t, subscriptionEvents(t, f.isolationFixture)["Morning walk"], map[string]string{"summary": "Walk mine"})
	f.awaitIdle(t)
	home := f.collection(t, "Home")
	f.change(t, http.MethodPost, syncCollectionsPath+"/"+home.ID+"/read-only", "", map[string]bool{"read_only": true}, 204, "")
	f.provider.put("home", "walk.ics", providerEvent("walk@provider", "Walk by phone", "20270321"))
	f.syncNow(t, "succeeded")
	if sent := f.writesTo("walk.ics"); len(sent) != 2 || sent[0].Status != 503 || sent[1].Status != 412 {
		t.Fatalf("a read-only Calendar should get no resend: %+v", sent)
	}
	open := f.conflicts(t)
	walk := slices.IndexFunc(open, func(c httpapi.SyncConflictResource) bool { return c.Summary == "Walk by phone" })
	if walk < 0 || open[walk].Reason != "changed_remotely" {
		t.Fatalf("a read-only Calendar's collision should be reviewed: %+v", open)
	}
	assertContains(t, f.conflict(t, open[walk].ID).LocalICalendar, "SUMMARY:Walk mine")
	f.change(t, http.MethodPost, syncCollectionsPath+"/"+home.ID+"/read-only", "", map[string]bool{"read_only": false}, 204, "")

	// Switching back keeps the existing conflicts.
	f.setConflictPolicy(t, "review")
	if got := f.conflicts(t); len(got) != 3 {
		t.Fatalf("changing the policy dropped conflicts: %+v", got)
	}
	f.change(t, http.MethodPost, connectionsPath+"/"+f.connectionID+"/conflict-policy", "", map[string]string{"conflict_policy": "newest"}, 422, "")
}
