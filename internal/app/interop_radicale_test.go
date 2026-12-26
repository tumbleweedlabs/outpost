//go:build interop

package app_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/davinterop"
)

const (
	radicaleHost     = "radicale.example.test"
	radicalePassword = "alice-radicale-secret"
)

// radicaleFixture connects Alice's Outpost account to her account on a real
// Radicale server. It reuses the two-way helpers without the fake provider.
type radicaleFixture struct {
	twoWayFixture
	radicale *davinterop.Radicale
}

func newRadicaleFixture(t *testing.T) (radicaleFixture, *davinterop.Radicale) {
	t.Helper()
	server := davinterop.StartRadicale(t, map[string]string{"alice": radicalePassword})
	f := newIsolationFixture(t, testutil.WithProviderNetwork(server.Network(radicaleHost)))
	return radicaleFixture{twoWayFixture: twoWayFixture{davConnectFixture: davConnectFixture{isolationFixture: f}}, radicale: server}, server
}

func (f radicaleFixture) account() map[string]any {
	return map[string]any{"provider": "generic", "server_url": f.radicale.PublicURL(radicaleHost) + "/", "username": "alice", "password": radicalePassword}
}

func (f radicaleFixture) members(t *testing.T, collection string) []string {
	t.Helper()
	members := f.radicale.Members(t, "alice", collection)
	slices.Sort(members)
	return members
}

func (f radicaleFixture) settled(t *testing.T) {
	t.Helper()
	f.awaitIdle(t)
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Detail != "" {
		t.Fatalf("uploads to Radicale did not finish: %+v", connection)
	}
}

// TestInteropRadicaleCalendarTwoWay connects a real Radicale account and
// checks discovery, import, local changes reaching Radicale, Radicale changes
// reaching Outpost, and a conflict when both sides change the same event.
func TestInteropRadicaleCalendarTwoWay(t *testing.T) {
	t.Parallel()
	f, server := newRadicaleFixture(t)
	server.MkCalendar(t, "alice", "/alice/home/", "Home", "#AA3300", "VEVENT")
	server.MkCalendar(t, "alice", "/alice/tasks/", "Chores", "#00AA00", "VTODO")
	server.Put(t, "alice", "/alice/home/garden.ics", providerMeeting("garden@radicale", "Garden day", "20270314"))
	server.Put(t, "alice", "/alice/home/dentist.ics", providerEvent("dentist@radicale", "Dentist visit", "20270320"))

	found := f.discover(t, f.account())
	if len(found) != 1 || found[0].Name != "Home" || found[0].Color != "#aa3300" || !found[0].Writable ||
		found[0].Href != server.PublicURL(radicaleHost)+"/alice/home/" {
		t.Fatalf("discovery should offer only the writable event calendar: %+v", found)
	}
	awaitSyncJob(t, f.isolationFixture, f.connect(t, f.account(), found), "succeeded")
	home := f.collection(t, "Home")
	if !home.Writable || !home.RemoteWritable || home.ReadOnly {
		t.Fatalf("the Radicale calendar should be editable: %+v", home)
	}
	f.connectionID = f.connection(t).ID
	f.cal = f.calendar(t, home.CalendarID)

	events := subscriptionEvents(t, f.isolationFixture)
	garden, dentist := events["Garden day"], events["Dentist visit"]
	if len(events) != 2 || garden.ID == "" || dentist.ID == "" {
		t.Fatalf("expected both Radicale events: %+v", events)
	}
	// Radicale may reorder parameters, which iCalendar allows.
	imported := f.event(t, garden.ID).ICalendar
	assertContains(t, imported, "X-PROVIDER-NOTE:keep me")
	if !strings.Contains(imported, "CN=Carol") || !strings.Contains(imported, "PARTSTAT=ACCEPTED") || !strings.Contains(imported, ":mailto:carol@example.test\r\n") {
		t.Fatalf("the attendee did not survive the import:\n%s", imported)
	}

	// Local changes reach Radicale.
	created := createCalendarEventHTTP(t, f.isolationFixture, map[string]string{"calendar_id": f.cal.ID, "icalendar": scopedCalendarFixture(
		"UID:picnic@outpost", "DTSTART;VALUE=DATE:20270401", "SUMMARY:Picnic lunch",
	)}, "")
	garden = f.edit(t, garden, map[string]any{"summary": "Garden party", "attendees": []string{"carol@example.test", "bob@example.test"}}).CalendarEventResource
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+dentist.ID, dentist.ETag, nil, 204, "")
	f.settled(t)
	picnic := created.ID + ".ics"
	if got := f.members(t, "/alice/home/"); !slices.Equal(got, sorted("garden.ics", picnic)) {
		t.Fatalf("Radicale members after the local changes: %v", got)
	}
	data, _ := server.MustGet(t, "alice", "/alice/home/"+picnic)
	assertContains(t, data, "UID:picnic@outpost", "SUMMARY:Picnic lunch")
	data, _ = server.MustGet(t, "alice", "/alice/home/garden.ics")
	assertContains(t, data, "SUMMARY:Garden party", "X-PROVIDER-NOTE:keep me", "ATTENDEE:mailto:bob@example.test")

	// Pulling again finds Outpost's own versions and changes nothing.
	f.syncNow(t, "succeeded")
	after := subscriptionEvents(t, f.isolationFixture)
	if len(after) != 2 || after["Garden party"].ID != garden.ID || after["Garden party"].ETag != garden.ETag ||
		after["Picnic lunch"].ID != created.ID || after["Picnic lunch"].ETag != created.ETag {
		t.Fatalf("the sync after uploading changed or duplicated events: %+v", after)
	}

	// Changes made directly on Radicale reach Outpost.
	server.Put(t, "alice", "/alice/home/garden.ics", providerMeeting("garden@radicale", "Garden moved by phone", "20270315"))
	server.Put(t, "alice", "/alice/home/trip.ics", providerEvent("trip@radicale", "Weekend trip", "20270410"))
	server.Delete(t, "alice", "/alice/home/"+picnic)
	f.syncNow(t, "succeeded")
	after = subscriptionEvents(t, f.isolationFixture)
	trip := after["Weekend trip"]
	if len(after) != 2 || after["Garden moved by phone"].ID != garden.ID || trip.ID == "" {
		t.Fatalf("the sync did not follow Radicale: %+v", after)
	}

	// Radicale and Outpost both change the trip before the next sync. The
	// upload fails its precondition, Radicale's copy stays live and the
	// local edit waits as a Sync Conflict.
	server.Put(t, "alice", "/alice/home/trip.ics", providerEvent("trip@radicale", "Trip moved by phone", "20270411"))
	f.edit(t, trip, map[string]string{"summary": "Local trip"})
	f.awaitIdle(t)
	conflicts := f.conflicts(t)
	if len(conflicts) != 1 || conflicts[0].Reason != "changed_remotely" || conflicts[0].EventID != trip.ID || conflicts[0].LocalOp != "put" {
		t.Fatalf("expected one changed_remotely conflict for the trip: %+v", conflicts)
	}
	raced := f.conflict(t, conflicts[0].ID)
	assertContains(t, raced.LocalICalendar, "SUMMARY:Local trip")
	assertContains(t, raced.RemoteICalendar, "SUMMARY:Trip moved by phone")
	if live := subscriptionEvents(t, f.isolationFixture); live["Trip moved by phone"].ID != trip.ID || live["Local trip"].ID != "" {
		t.Fatalf("Radicale's copy should be live: %+v", live)
	}
	if data, _ := server.MustGet(t, "alice", "/alice/home/trip.ics"); !strings.Contains(data, "SUMMARY:Trip moved by phone\r\n") {
		t.Fatalf("the refused upload changed Radicale:\n%s", data)
	}

	// Keeping the local edit as a copy uploads it as a new event.
	resp, body := f.post(t, syncConflictsPath+"/"+raced.ID+"/duplicate", nil)
	assertAccountStatus(t, resp, body, 201, "")
	copied := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	f.settled(t)
	if got := f.members(t, "/alice/home/"); !slices.Equal(got, sorted("garden.ics", "trip.ics", copied.ID+".ics")) {
		t.Fatalf("Radicale members after keeping the copy: %v", got)
	}
	data, _ = server.MustGet(t, "alice", "/alice/home/"+copied.ID+".ics")
	assertContains(t, data, "SUMMARY:Local trip")
	if strings.Contains(data, "UID:trip@radicale") {
		t.Fatalf("the copy kept the original UID:\n%s", data)
	}
	if got := f.conflicts(t); len(got) != 0 {
		t.Fatalf("the conflict was not resolved: %+v", got)
	}

	// Another conflict, resolved by keeping Radicale's copy.
	trip = subscriptionEvents(t, f.isolationFixture)["Trip moved by phone"]
	server.Put(t, "alice", "/alice/home/trip.ics", providerEvent("trip@radicale", "Trip moved again", "20270412"))
	f.edit(t, trip, map[string]string{"summary": "Local trip again"})
	f.awaitIdle(t)
	conflicts = f.conflicts(t)
	if len(conflicts) != 1 {
		t.Fatalf("expected a second conflict: %+v", conflicts)
	}
	f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/keep-remote", "", nil, 204, "")
	f.settled(t)
	if live := subscriptionEvents(t, f.isolationFixture); live["Trip moved again"].ID != trip.ID || len(live) != 3 {
		t.Fatalf("Keep remote should leave Radicale's copy live: %+v", live)
	}
	if data, _ := server.MustGet(t, "alice", "/alice/home/trip.ics"); !strings.Contains(data, "SUMMARY:Trip moved again\r\n") {
		t.Fatalf("Keep remote changed Radicale:\n%s", data)
	}
	if connection := f.connection(t); connection.Conflicts != 0 {
		t.Fatalf("conflicts still counted: %+v", connection)
	}
}

// TestInteropRadicaleContactsTwoWay checks two-way Address Book sync with a
// real Radicale server: an Apple-style vCard 3.0 book with an Apple group and
// a vCard 4.0 book with a KIND:group card.
func TestInteropRadicaleContactsTwoWay(t *testing.T) {
	t.Parallel()
	f, server := newRadicaleFixture(t)
	server.MkAddressBook(t, "alice", "/alice/people/", "People")
	server.MkAddressBook(t, "alice", "/alice/work/", "Work")
	server.Put(t, "alice", "/alice/people/ada.vcf", appleCard(adaUID, "Ada", "X-PROVIDER-NOTE:keep me\r\n"))
	server.Put(t, "alice", "/alice/people/bob.vcf", appleCard(bobUID, "Bob"))
	server.Put(t, "alice", "/alice/people/friends.vcf", appleGroup(friendsUID, "Friends", adaUID))
	server.Put(t, "alice", "/alice/work/dave.vcf", providerCard(daveUID, "Dave"))
	server.Put(t, "alice", "/alice/work/team.vcf", providerGroup(hikersUID, "Team", daveUID))

	found := f.discoverAll(t, f.account())
	if len(found.Calendars) != 0 || len(found.AddressBooks) != 2 {
		t.Fatalf("discovery should offer both address books and no calendars: %+v", found)
	}
	awaitSyncJob(t, f.isolationFixture, f.connectAll(t, f.account(), found), "succeeded")
	f.connectionID = f.connection(t).ID
	books := listAddressBooks(t, f.davConnectFixture)
	people, work := f.collection(t, "People").AddressBookID, f.collection(t, "Work").AddressBookID
	for _, id := range []string{people, work} {
		if !books[id].Writable {
			t.Fatalf("a writable Radicale address book should be editable: %+v", books[id])
		}
	}
	card := cardTwoWayFixture{twoWayFixture: f.twoWayFixture, people: people, work: work}

	listed := card.contacts(t, people)
	ada, bob := listed["Ada"], listed["Bob"]
	if len(listed) != 2 || ada.ID == "" || bob.ID == "" {
		t.Fatalf("expected Ada and Bob: %+v", listed)
	}
	assertContains(t, card.cardOf(t, ada.ID), "X-PROVIDER-NOTE:keep me")
	friends := card.group(t, people, "Friends")
	team := card.group(t, work, "Team")
	if got := memberships(t, f.davConnectFixture, ada.ID); len(got.Items) != 1 || got.Items[0].ID != friends.ID {
		t.Fatalf("Ada should be a Friend: %+v", got)
	}
	dave := card.contacts(t, work)["Dave"]
	if got := memberships(t, f.davConnectFixture, dave.ID); len(got.Items) != 1 || got.Items[0].ID != team.ID {
		t.Fatalf("Dave should be on the Team: %+v", got)
	}

	// Local changes reach Radicale in each book's own format.
	erin := card.create(t, people, "Erin")
	fay := card.create(t, work, "Fay")
	card.editContact(t, ada, map[string]string{"first_name": "Ada", "last_name": "Byron"})
	hikers := card.createGroup(t, people, "Hikers")
	builders := card.createGroup(t, work, "Builders")
	f.change(t, http.MethodPatch, contactGroupsPath+"/"+friends.ID, friends.ETag, map[string][]string{"add_contact_ids": {bob.ID}}, 200, "")
	f.settled(t)
	builders = card.group(t, work, "Builders")
	f.change(t, http.MethodPatch, contactGroupsPath+"/"+builders.ID, builders.ETag, map[string][]string{"add_contact_ids": {dave.ID}}, 200, "")
	f.settled(t)

	data, _ := server.MustGet(t, "alice", "/alice/people/"+erin.ID+".vcf")
	assertContains(t, data, "VERSION:3.0", "FN:Erin", "UID:"+strings.TrimPrefix(erin.ID, "cnt_"))
	if strings.Contains(data, "UID:urn:uuid:") {
		t.Fatalf("Erin pushed to Radicale should carry bare UID without urn:uuid::\n%s", data)
	}
	data, _ = server.MustGet(t, "alice", "/alice/work/"+fay.ID+".vcf")
	assertContains(t, data, "VERSION:4.0", "FN:Fay", "UID:"+strings.TrimPrefix(fay.ID, "cnt_"))
	if strings.Contains(data, "UID:urn:uuid:") {
		t.Fatalf("Fay pushed to Radicale should carry bare UID without urn:uuid::\n%s", data)
	}
	data, _ = server.MustGet(t, "alice", "/alice/people/ada.vcf")
	assertContains(t, data, "VERSION:3.0", "FN:Ada Byron", "X-PROVIDER-NOTE:keep me")
	data, _ = server.MustGet(t, "alice", "/alice/people/"+hikers.ID+".vcf")
	assertContains(t, data, "X-ADDRESSBOOKSERVER-KIND:group", "FN:Hikers")
	data, _ = server.MustGet(t, "alice", "/alice/people/friends.vcf")
	assertContains(t, data, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+adaUID, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+bobUID)
	data, _ = server.MustGet(t, "alice", "/alice/work/"+builders.ID+".vcf")
	assertContains(t, data, "VERSION:4.0", "KIND:group", "MEMBER:urn:uuid:"+daveUID)
	if strings.Contains(data, "X-ADDRESSBOOKSERVER") {
		t.Fatalf("a KIND:group book received an Apple group:\n%s", data)
	}

	// Deleting a Contact removes it from Radicale and from its group card.
	bob = card.contacts(t, people)["Bob"]
	f.change(t, http.MethodDelete, contactsPath+"/"+bob.ID, bob.ETag, nil, 204, "")
	f.settled(t)
	if got := f.members(t, "/alice/people/"); !slices.Equal(got, sorted("ada.vcf", "friends.vcf", erin.ID+".vcf", hikers.ID+".vcf")) {
		t.Fatalf("Radicale members after the local changes: %v", got)
	}
	if data, _ := server.MustGet(t, "alice", "/alice/people/friends.vcf"); strings.Contains(data, bobUID) {
		t.Fatalf("the group card still lists the deleted Contact:\n%s", data)
	}

	// Pulling again finds Outpost's own versions and changes nothing.
	before := card.contacts(t, people)
	f.syncNow(t, "succeeded")
	for name, contact := range card.contacts(t, people) {
		if before[name] != contact {
			t.Fatalf("the sync after uploading changed %s: %+v -> %+v", name, before[name], contact)
		}
	}

	// Changes made directly on Radicale reach Outpost.
	server.Put(t, "alice", "/alice/people/ada.vcf", appleCard(adaUID, "Ada Lovelace", "X-PROVIDER-NOTE:keep me\r\n"))
	server.Put(t, "alice", "/alice/people/carol.vcf", appleCard(carolUID, "Carol", "BDAY:1990-05-15\r\n"))
	server.Put(t, "alice", "/alice/people/friends.vcf", appleGroup(friendsUID, "Friends", adaUID, carolUID))
	server.Delete(t, "alice", "/alice/people/"+erin.ID+".vcf")
	f.syncNow(t, "succeeded")
	listed = card.contacts(t, people)
	carol := listed["Carol"]
	if len(listed) != 2 || listed["Ada Lovelace"].ID != ada.ID || carol.ID == "" {
		t.Fatalf("the sync did not follow Radicale: %+v", listed)
	}
	if got := memberships(t, f.davConnectFixture, carol.ID); len(got.Items) != 1 || got.Items[0].ID != friends.ID {
		t.Fatalf("Carol should have joined Friends: %+v", got)
	}
	// A birthday pulled from Radicale is immediately exposed over Outpost's virtual _birthdays CalDAV collection.
	davClient := newDAVFixtureClientFor(t, f.isolationFixture, f.aliceCookie, "")
	birthdaysPath := davClient.home + "_birthdays/"
	carolBdayHref := birthdaysPath + carol.ID + ".ics"
	bdaySync := davClient.sync(t, birthdaysPath, "", "")
	if len(bdaySync.Responses) != 1 || bdaySync.Responses[0].Href != carolBdayHref {
		t.Fatalf("Radicale birthday missing from Outpost _birthdays sync: %+v", bdaySync)
	}
	_, carolBdayICS := davClient.call(t, http.MethodGet, carolBdayHref, "", nil, http.StatusOK)
	assertContains(t, carolBdayICS, "DTSTART;VALUE=DATE:19900515", "SUMMARY:Carol’s birthday")

	// Both sides change Carol before the next sync.
	server.Put(t, "alice", "/alice/people/carol.vcf", appleCard(carolUID, "Carol Phone", "EMAIL:carol@example.test\r\n"))
	card.editContact(t, carol, map[string]string{"first_name": "Carol", "last_name": "Local"})
	f.awaitIdle(t)
	conflicts := f.conflicts(t)
	if len(conflicts) != 1 || conflicts[0].Kind != "contact" || conflicts[0].Reason != "changed_remotely" || conflicts[0].ItemID != carol.ID {
		t.Fatalf("expected one changed_remotely Contact conflict: %+v", conflicts)
	}
	if live := card.contacts(t, people); live["Carol Phone"].ID != carol.ID {
		t.Fatalf("Radicale's card should be live: %+v", live)
	}
	f.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/keep-remote", "", nil, 204, "")
	f.settled(t)
	if data, _ := server.MustGet(t, "alice", "/alice/people/carol.vcf"); !strings.Contains(data, "FN:Carol Phone") {
		t.Fatalf("Keep remote changed Radicale:\n%s", data)
	}
	if got := f.conflicts(t); len(got) != 0 {
		t.Fatalf("the conflict was not resolved: %+v", got)
	}
	// Removing Carol's BDAY on Radicale produces a 404 tombstone in Outpost's _birthdays sync.
	bdayDelta := davClient.sync(t, birthdaysPath, bdaySync.Token, "")
	if len(bdayDelta.Responses) != 1 || bdayDelta.Responses[0].Href != carolBdayHref || bdayDelta.Responses[0].Status != "HTTP/1.1 404 Not Found" {
		t.Fatalf("expected 404 tombstone for %s in _birthdays delta sync: %+v", carolBdayHref, bdayDelta)
	}
}

// TestInteropRadicaleTaskLinkSyncMove verifies Story 66 end-to-end through
// Outpost's real CalDAV sync engine against a real Radicale server: moving an
// event between two synced CalDAV calendars externally (PUT on Work + DELETE
// on Home keeping the same UID) and pulling via syncNow preserves the
// event<->task link, keeps GET /api/v1/tasks/linked working on the new evt_ ID,
// heals via POST /api/v1/tasks/{id}/resolve-link, and transitions to "deleted"
// with the saved title when later deleted on Radicale.
func TestInteropRadicaleTaskLinkSyncMove(t *testing.T) {
	t.Parallel()
	f, server := newRadicaleFixture(t)
	server.MkCalendar(t, "alice", "/alice/home/", "Home", "#AA3300", "VEVENT")
	server.MkCalendar(t, "alice", "/alice/work/", "Work", "#0055AA", "VEVENT")
	const eventUID = "sync-move-review@radicale"
	// Keep one unrelated event in each calendar so removing review.ics does not
	// trip Outpost's empty-collection wipe guard on a 1->0 remote drop.
	server.Put(t, "alice", "/alice/home/keep-home.ics", providerEvent("keep-home@radicale", "Home Anchor", "20270510"))
	server.Put(t, "alice", "/alice/home/review.ics", providerEvent(eventUID, "Design Review", "20270515"))
	server.Put(t, "alice", "/alice/work/keep-work.ics", providerEvent("keep-work@radicale", "Work Anchor", "20270511"))

	found := f.discover(t, f.account())
	if len(found) != 2 {
		t.Fatalf("expected Home and Work calendars from Radicale: %+v", found)
	}
	awaitSyncJob(t, f.isolationFixture, f.connect(t, f.account(), found), "succeeded")
	f.connectionID = f.connection(t).ID
	homeCol := f.collection(t, "Home")
	workCol := f.collection(t, "Work")

	events := subscriptionEvents(t, f.isolationFixture)
	origEvt := events["Design Review"]
	if origEvt.ID == "" || origEvt.CalendarID != homeCol.CalendarID {
		t.Fatalf("expected Design Review on Home (%s), got %+v", homeCol.CalendarID, origEvt)
	}

	// Link a Task to the synced Home event over HTTP.
	created := createTaskHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"title": "Prepare review slides",
		"links": []map[string]string{{"kind": "event", "target_id": origEvt.ID}},
	})
	if len(created.Links) != 1 || created.Links[0].Status != tasks.LinkStatusLive || created.Links[0].TargetID != origEvt.ID {
		t.Fatalf("initial task links = %+v", created.Links)
	}

	// Externally move the event from Home to Work on Radicale, keeping the same UID.
	server.Put(t, "alice", "/alice/work/review.ics", providerEvent(eventUID, "Design Review (Work)", "20270516"))
	server.Delete(t, "alice", "/alice/home/review.ics")

	// Run Outpost's real CalDAV sync pull job.
	f.syncNow(t, "succeeded")
	after := subscriptionEvents(t, f.isolationFixture)
	movedEvt := after["Design Review (Work)"]
	if movedEvt.ID == "" || movedEvt.ID == origEvt.ID || movedEvt.CalendarID != workCol.CalendarID {
		t.Fatalf("expected moved event with new evt_ ID on Work (%s), got %+v (all=%+v)", workCol.CalendarID, movedEvt, after)
	}

	// Task read resolves live to movedEvt on Work, reverse lookup finds the task, and resolve-link heals target_id.
	gotTask := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, created.ID)
	if len(gotTask.Links) != 1 || gotTask.Links[0].Status != tasks.LinkStatusLive ||
		gotTask.Links[0].TargetID != movedEvt.ID || gotTask.Links[0].Title != "Design Review (Work)" ||
		gotTask.Links[0].CalendarID == nil || *gotTask.Links[0].CalendarID != workCol.CalendarID {
		t.Fatalf("task link after real CalDAV sync move = %+v, want live -> %s on Work (%s)", gotTask.Links, movedEvt.ID, workCol.CalendarID)
	}
	if linked := listLinkedTasksHTTP(t, f.isolationFixture, f.aliceCookie, tasks.LinkKindEvent, movedEvt.ID); len(linked) != 1 || linked[0].ID != created.ID {
		t.Fatalf("reverse lookup on moved synced event = %+v, want [%s]", linked, created.ID)
	}
	healed := resolveTaskLinkHTTP(t, f.isolationFixture, f.aliceCookie, created.ID, tasks.LinkKindEvent, origEvt.ID)
	if !healed.Healed || healed.Link.Status != tasks.LinkStatusLive || healed.Link.TargetID != movedEvt.ID {
		t.Fatalf("resolve-link after real CalDAV sync move = %+v, want healed -> %s", healed, movedEvt.ID)
	}

	// Externally delete the event on Radicale and sync -> link transitions to "deleted" preserving last-known title.
	server.Delete(t, "alice", "/alice/work/review.ics")
	f.syncNow(t, "succeeded")
	gotTask = getTaskHTTP(t, f.isolationFixture, f.aliceCookie, created.ID)
	if len(gotTask.Links) != 1 || gotTask.Links[0].Status != tasks.LinkStatusDeleted || gotTask.Links[0].Title != "Design Review (Work)" {
		t.Fatalf("task link after real CalDAV sync delete = %+v, want deleted 'Design Review (Work)'", gotTask.Links)
	}
}

// TestInteropRadicaleTaskEventFollowing verifies Stories 68 & 72 end-to-end
// through Outpost's real CalDAV sync engine against a real Radicale server:
//   - External CalDAV event date move on Radicale updates a following task's
//     due_date and start_date automatically.
//   - External cross-calendar move on Radicale (PUT on Work + DELETE on Home
//     with the same UID) heals the follow target onto the new evt_ ID and
//     updates the task's due_date without setting follow_event_deleted.
//   - External CalDAV event delete on Radicale detaches the task, preserves
//     its last due_date, sets follow_event_deleted = true, and
//     POST /api/v1/tasks/{id}/keep-after-event-deleted clears the flag.
func TestInteropRadicaleTaskEventFollowing(t *testing.T) {
	t.Parallel()
	f, server := newRadicaleFixture(t)
	server.MkCalendar(t, "alice", "/alice/home/", "Home", "#AA3300", "VEVENT")
	server.MkCalendar(t, "alice", "/alice/work/", "Work", "#0055AA", "VEVENT")
	const eventUID = "follow-radicale-offsite@radicale"
	// Anchor events prevent Outpost's empty-collection wipe guard on a 1->0 drop.
	server.Put(t, "alice", "/alice/home/anchor-home.ics", providerEvent("anchor-home-follow@radicale", "Home Anchor", "20270601"))
	server.Put(t, "alice", "/alice/home/offsite.ics", providerEvent(eventUID, "Team Offsite", "20270615"))
	server.Put(t, "alice", "/alice/work/anchor-work.ics", providerEvent("anchor-work-follow@radicale", "Work Anchor", "20270602"))

	found := f.discover(t, f.account())
	if len(found) != 2 {
		t.Fatalf("expected Home and Work calendars from Radicale: %+v", found)
	}
	awaitSyncJob(t, f.isolationFixture, f.connect(t, f.account(), found), "succeeded")
	f.connectionID = f.connection(t).ID
	homeCol := f.collection(t, "Home")
	workCol := f.collection(t, "Work")

	events := subscriptionEvents(t, f.isolationFixture)
	origEvt := events["Team Offsite"]
	if origEvt.ID == "" || origEvt.CalendarID != homeCol.CalendarID {
		t.Fatalf("expected Team Offsite on Home (%s), got %+v", homeCol.CalendarID, origEvt)
	}

	// Create a Task following the Radicale event with 3-day lead time.
	created := createTaskHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"title": "Pack offsite gear",
		"follow": map[string]any{
			"kind":             "event",
			"event_id":         origEvt.ID,
			"show_days_before": 3,
		},
	})
	if strPtrVal(created.DueDate) != "2027-06-15" || strPtrVal(created.StartDate) != "2027-06-12" ||
		created.Follow == nil || created.Follow.Kind != "event" || created.FollowEventDeleted {
		t.Fatalf("initial Radicale following task = %+v", created)
	}
	// Outpost's virtual _tasks CalDAV collection exposes the following task immediately.
	davClient := newDAVFixtureClientFor(t, f.isolationFixture, f.aliceCookie, "")
	tasksPath := davClient.home + "_tasks/"
	taskHref := tasksPath + created.ID + ".ics"
	taskSync := davClient.sync(t, tasksPath, "", "")
	if len(taskSync.Responses) != 1 || taskSync.Responses[0].Href != taskHref {
		t.Fatalf("following task missing from Outpost _tasks sync: %+v", taskSync)
	}
	_, initialTaskICS := davClient.call(t, http.MethodGet, taskHref, "", nil, http.StatusOK)
	assertContains(t, initialTaskICS, "DTSTART;VALUE=DATE:20270615", "DTEND;VALUE=DATE:20270616", "SUMMARY:Pack offsite gear")

	// 1. External CalDAV date move on Radicale -> sync updates task due_date & start_date AND Outpost _tasks CalDAV.
	server.Put(t, "alice", "/alice/home/offsite.ics", providerEvent(eventUID, "Team Offsite", "20270622"))
	f.syncNow(t, "succeeded")
	afterMove := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, created.ID)
	if strPtrVal(afterMove.DueDate) != "2027-06-22" || strPtrVal(afterMove.StartDate) != "2027-06-19" ||
		afterMove.Follow == nil || afterMove.FollowEventDeleted {
		t.Fatalf("following task after Radicale date move = %+v, want due 2027-06-22 start 2027-06-19", afterMove)
	}
	taskDeltaMove := davClient.sync(t, tasksPath, taskSync.Token, "")
	if len(taskDeltaMove.Responses) != 1 || taskDeltaMove.Responses[0].Href != taskHref || taskDeltaMove.Responses[0].Status != "" {
		t.Fatalf("Radicale date move did not emit _tasks delta update: %+v", taskDeltaMove)
	}
	_, movedTaskICS := davClient.call(t, http.MethodGet, taskHref, "", nil, http.StatusOK)
	assertContains(t, movedTaskICS, "DTSTART;VALUE=DATE:20270622", "DTEND;VALUE=DATE:20270623")

	// 2. External cross-calendar move on Radicale (Home -> Work, same UID, new date) -> heals & updates due_date + _tasks.
	server.Put(t, "alice", "/alice/work/offsite.ics", providerEvent(eventUID, "Team Offsite (Work)", "20270629"))
	server.Delete(t, "alice", "/alice/home/offsite.ics")
	f.syncNow(t, "succeeded")
	afterCross := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, created.ID)
	movedEvt := subscriptionEvents(t, f.isolationFixture)["Team Offsite (Work)"]
	if movedEvt.ID == "" || movedEvt.CalendarID != workCol.CalendarID {
		t.Fatalf("expected moved event on Work (%s), got %+v", workCol.CalendarID, movedEvt)
	}
	if afterCross.FollowEventDeleted || afterCross.Follow == nil ||
		strPtrVal(afterCross.Follow.EventID) != movedEvt.ID ||
		strPtrVal(afterCross.DueDate) != "2027-06-29" || strPtrVal(afterCross.StartDate) != "2027-06-26" {
		t.Fatalf("following task after Radicale cross-calendar move = %+v, want healed -> %s due 2027-06-29", afterCross, movedEvt.ID)
	}
	taskDeltaCross := davClient.sync(t, tasksPath, taskDeltaMove.Token, "")
	if len(taskDeltaCross.Responses) != 1 || taskDeltaCross.Responses[0].Href != taskHref || taskDeltaCross.Responses[0].Status != "" {
		t.Fatalf("Radicale cross-calendar move did not emit _tasks delta update: %+v", taskDeltaCross)
	}
	_, crossTaskICS := davClient.call(t, http.MethodGet, taskHref, "", nil, http.StatusOK)
	assertContains(t, crossTaskICS, "DTSTART;VALUE=DATE:20270629", "DTEND;VALUE=DATE:20270630")

	// 3. External delete on Radicale -> detaches, keeps last due_date (2027-06-29), sets follow_event_deleted = true.
	server.Delete(t, "alice", "/alice/work/offsite.ics")
	f.syncNow(t, "succeeded")
	afterDel := getTaskHTTP(t, f.isolationFixture, f.aliceCookie, created.ID)
	if !afterDel.FollowEventDeleted || afterDel.Follow != nil || strPtrVal(afterDel.DueDate) != "2027-06-29" {
		t.Fatalf("following task after Radicale delete = %+v, want follow_event_deleted=true, follow=nil, due 2027-06-29", afterDel)
	}

	// 4. User clicks Keep (POST /keep-after-event-deleted) -> clears flag, keeps due_date.
	keepHeaders := sameOriginHeaders(f.ti)
	keepHeaders["If-Match"] = afterDel.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+created.ID+"/keep-after-event-deleted", nil, f.aliceCookie, keepHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	kept := decodeIsolation[tasks.TaskResource](t, body)
	if kept.FollowEventDeleted || kept.Follow != nil || strPtrVal(kept.DueDate) != "2027-06-29" {
		t.Fatalf("after keep-after-event-deleted = %+v", kept)
	}
}

// TestInteropRadicaleSyncedDeclineLifecycle verifies whole-event and
// single-occurrence synced decline-to-Trash, outbound override re-composition
// (never uploading local hide EXDATEs), restore without upstream writes, and
// post-purge suppression against a real Radicale CalDAV server.
func TestInteropRadicaleSyncedDeclineLifecycle(t *testing.T) {
	t.Parallel()
	const user = "alice@provider.test"
	server := davinterop.StartRadicale(t, map[string]string{user: radicalePassword})
	f := radicaleFixture{
		twoWayFixture: twoWayFixture{
			davConnectFixture: davConnectFixture{
				isolationFixture: newIsolationFixture(t, testutil.WithProviderNetwork(server.Network(radicaleHost))),
			},
		},
		radicale: server,
	}
	server.MkCalendar(t, user, "/"+user+"/home/", "Home", "#AA3300", "VEVENT")
	seriesRaw := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Radicale Interop//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:interop-weekly@other.test\r\nDTSTAMP:20260101T000000Z\r\n" +
		"DTSTART:20270405T140000Z\r\nDTEND:20270405T143000Z\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\n" +
		"SUMMARY:Interop Weekly\r\nORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
		"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:" + user + "\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	singleRaw := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Radicale Interop//EN\r\n" +
		"BEGIN:VEVENT\r\nUID:interop-single@other.test\r\nDTSTAMP:20260101T000000Z\r\n" +
		"DTSTART;VALUE=DATE:20270410\r\nSUMMARY:Interop Single Invite\r\n" +
		"ORGANIZER;CN=Boss:mailto:boss@other.test\r\n" +
		"ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:" + user + "\r\n" +
		"END:VEVENT\r\nEND:VCALENDAR\r\n"
	server.Put(t, user, "/"+user+"/home/weekly.ics", seriesRaw)
	server.Put(t, user, "/"+user+"/home/single.ics", singleRaw)

	acct := map[string]any{
		"provider":   "generic",
		"server_url": server.PublicURL(radicaleHost) + "/",
		"username":   user,
		"password":   radicalePassword,
	}
	found := f.discover(t, acct)
	awaitSyncJob(t, f.isolationFixture, f.connect(t, acct, found), "succeeded")
	home := f.collection(t, "Home")
	f.connectionID = f.connection(t).ID
	f.cal = f.calendar(t, home.CalendarID)

	events := subscriptionEvents(t, f.isolationFixture)
	weekly := events["Interop Weekly"]
	single := events["Interop Single Invite"]
	if weekly.ID == "" || single.ID == "" {
		t.Fatalf("expected both Radicale invites synced: %+v", events)
	}

	// 1. Decline single occurrence Apr 12 quietly with a note -> Radicale gets
	//    the declined RECURRENCE-ID override (NO EXDATE!) and retains the member.
	apr12 := "2027-04-12T14:00:00Z"
	f.change(t, http.MethodPost, calendarEventsPath+"/"+weekly.ID+"/response", weekly.ETag, map[string]any{
		"status":        "declined",
		"scope":         "occurrence",
		"recurrence_id": apr12,
		"notify":        false,
		"comment":       "Interop skip note",
	}, http.StatusOK, "")
	f.settled(t)

	weeklyData, weeklyTag := server.MustGet(t, user, "/"+user+"/home/weekly.ics")
	if strings.Contains(weeklyData, "EXDATE") {
		t.Fatalf("Radicale received local hide EXDATE:\n%s", weeklyData)
	}
	if !strings.Contains(weeklyData, "RECURRENCE-ID:20270412T140000Z") || !strings.Contains(weeklyData, "PARTSTAT=DECLINED") || !strings.Contains(weeklyData, "Interop skip note") {
		t.Fatalf("Radicale missing declined occurrence override or comment:\n%s", weeklyData)
	}

	// 2. Decline whole single event -> Radicale keeps single.ics with PARTSTAT=DECLINED (never deleted).
	f.change(t, http.MethodDelete, calendarEventsPath+"/"+single.ID, single.ETag, map[string]any{
		"notify":  true,
		"comment": "Cannot attend",
	}, http.StatusNoContent, "")
	f.settled(t)
	singleData, _ := server.MustGet(t, user, "/"+user+"/home/single.ics")
	if !strings.Contains(singleData, "PARTSTAT=DECLINED") || !strings.Contains(singleData, "Cannot attend") {
		t.Fatalf("Radicale whole-event decline missing PARTSTAT=DECLINED or comment:\n%s", singleData)
	}

	// 3. Permanently delete both from Calendar Trash -> subsequent sync against
	//    real Radicale keeps both suppressed!
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/calendar/trash", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	trashItems := decodeIsolation[struct {
		Items []httpapi.CalendarTrashItemResource `json:"items"`
	}](t, body).Items
	if len(trashItems) != 2 {
		t.Fatalf("expected 2 trashed declined items, got %+v", trashItems)
	}
	for _, item := range trashItems {
		dResp, dBody := doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/calendar/trash/"+item.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, dResp, dBody, http.StatusNoContent, "")
	}
	// Trigger an organizer edit on Radicale to ensure a real incremental pull runs.
	server.Put(t, user, "/"+user+"/home/single.ics", strings.Replace(singleData, "Interop Single Invite", "Interop Single Invite (Updated)", 1))
	f.syncNow(t, "succeeded")
	if _, live := subscriptionEvents(t, f.isolationFixture)["Interop Single Invite (Updated)"]; live {
		t.Fatal("suppressed Radicale whole event resurrected after organizer edit")
	}
	// Verify Radicale's weekly.ics ETag didn't change unexpectedly during suppression.
	_, weeklyTagAfter := server.MustGet(t, user, "/"+user+"/home/weekly.ics")
	if weeklyTagAfter != weeklyTag {
		t.Fatalf("Radicale weekly.ics changed unexpectedly during suppression pull: %q -> %q", weeklyTag, weeklyTagAfter)
	}
}
