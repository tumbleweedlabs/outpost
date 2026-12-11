package syncconn_test

import (
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"net/http"
	"slices"
	"strings"
	"testing"
)

// exposeGoogle turns DAV exposure on or off for a followed Google collection.
func (f googleContactsWriteFixture) exposeGoogle(t *testing.T, name string, on bool) {
	t.Helper()
	resp, body := f.post(t, syncCollectionsPath+"/"+f.collection(t, name).ID+"/dav-exposure", map[string]bool{"dav_exposed": on})
	apiclient.AssertStatus(t, resp, body, 204, "")
}

// nativeEvent is a minimal event a native CalDAV client writes.
func nativeEvent(uid, summary, start string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Apple Inc.//macOS 15.0//EN\r\nBEGIN:VEVENT\r\nUID:" + uid +
		"\r\nDTSTAMP:20270101T000000Z\r\nDTSTART:" + start + "\r\nDURATION:PT1H\r\nSUMMARY:" + summary +
		"\r\nX-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
}

// syncedETag returns the ETag a sync-collection report gives a changed
// member, or "" when the report lists it as removed or not at all.
func syncedETag(got davFixtureMultistatus, href string) string {
	for _, response := range got.Responses {
		for _, stat := range response.PropStats {
			if response.Href == href && stat.Status == "HTTP/1.1 200 OK" {
				return stat.Prop.ETag
			}
		}
	}
	return ""
}

// TestGoogleCalendarsOverDAVHTTP serves opted-in Google Calendars to native
// CalDAV clients. Discovery waits for the opt-in, native writes reach Google
// through the shared upload queue against Google's version, a calendar
// Google shares read-only refuses them, and the web app and search show
// what the native client changed.
func TestGoogleCalendarsOverDAVHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	personal, team := f.collection(t, "Personal"), f.collection(t, "Team")
	native := newDAVFixtureClient(t, f.syncFixture, "")
	personalPath := native.home + f.calendar(t, personal.CalendarID).Slug + "/"
	teamPath := native.home + f.calendar(t, team.CalendarID).Slug + "/"
	garden := calendarEventMember(t, f.syncFixture, personal.CalendarID, "Garden day")

	// Hidden until the User opts in.
	assertDAVHidden(t, native, native.home, personalPath, garden, nativeEvent("probe@native", "Probe", "20270401T120000Z"))
	f.exposeGoogle(t, "Personal", true)
	f.exposeGoogle(t, "Team", true)
	if got := davChildren(t, native, native.home); !slices.Contains(got, personalPath) || !slices.Contains(got, teamPath) {
		t.Fatalf("the exposed Google Calendars are missing from discovery: %v", got)
	}

	// A native create is inserted on Google with the client's UID.
	native.call(t, http.MethodPut, personalPath+"lunch.ics", nativeEvent("lunch@native", "Lunch with Ada", "20270402T120000Z"),
		map[string]string{"Content-Type": "text/calendar", "If-None-Match": "*"}, 201)
	w.awaitIdle(t)
	insert := f.lastWriteTo(t, googleEventPath(googlePrimary, ""))
	if insert.Method != http.MethodPost || insert.Body["iCalUID"] != "lunch@native" || insert.Body["summary"] != "Lunch with Ada" {
		t.Fatalf("the native event was not inserted on Google: %+v", insert)
	}
	if event := subscriptionEvents(t, f.syncFixture)["Lunch with Ada"]; event.CalendarID != personal.CalendarID {
		t.Fatalf("the native event is missing from the web app: %+v", event)
	}
	calendarSearchHits(t, f.syncFixture, "lunch", 1)

	// A native edit patches Google against the version Outpost read.
	tag := f.google.get(googlePrimary, "garden")["etag"].(string)
	resp, raw := native.call(t, http.MethodGet, personalPath+garden, "", nil, 200)
	edited := strings.Replace(raw, "SUMMARY:Garden day", "SUMMARY:Garden party", 1)
	native.call(t, http.MethodPut, personalPath+garden, edited,
		map[string]string{"Content-Type": "text/calendar", "If-Match": resp.Header.Get("ETag")}, 204)
	w.awaitIdle(t)
	assertGoogleWrite(t, f.lastWriteTo(t, googleEventPath(googlePrimary, "garden")), http.MethodPatch, tag, []string{"summary"}, []string{"description", "location"})
	if stored := f.google.get(googlePrimary, "garden"); stored["summary"] != "Garden party" || stored["description"] != "Bring gloves" {
		t.Fatalf("Google lost what the native edit did not touch: %+v", stored)
	}

	// A Google outage keeps the native edit waiting in the upload queue, and
	// Sync now sends it.
	resp, raw = native.call(t, http.MethodGet, personalPath+garden, "", nil, 200)
	f.google.fail(googleFailure{http.StatusServiceUnavailable, "backendError", "Backend Error"})
	native.call(t, http.MethodPut, personalPath+garden, strings.Replace(raw, "SUMMARY:Garden party", "SUMMARY:Garden picnic", 1),
		map[string]string{"Content-Type": "text/calendar", "If-Match": resp.Header.Get("ETag")}, 204)
	w.awaitIdle(t)
	if connection := f.connection(t); connection.PendingChanges != 1 || connection.FailedChanges != 1 {
		t.Fatalf("the failed native write is not waiting: %+v", connection)
	}
	if _, raw := native.call(t, http.MethodGet, personalPath+garden, "", nil, 200); !strings.Contains(raw, "SUMMARY:Garden picnic") {
		t.Fatalf("the native client lost its waiting edit:\n%s", raw)
	}
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if stored := f.google.get(googlePrimary, "garden"); stored["summary"] != "Garden picnic" {
		t.Fatalf("Sync now did not resend the native edit: %+v", stored)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 {
		t.Fatalf("the retried native write is still counted: %+v", connection)
	}

	// A native delete removes the event on Google.
	lunch := "lunch.ics" // The client keeps its own member name.
	resp, _ = native.call(t, http.MethodGet, personalPath+lunch, "", nil, 200)
	native.call(t, http.MethodDelete, personalPath+lunch, "", map[string]string{"If-Match": resp.Header.Get("ETag")}, 204)
	w.awaitIdle(t)
	if del := f.lastWriteTo(t, googleEventPath(googlePrimary, "created1")); del.Method != http.MethodDelete {
		t.Fatalf("the native delete did not reach Google: %+v", del)
	}
	calendarSearchHits(t, f.syncFixture, "lunch", 0)

	// Apple Calendar changes one occurrence and cancels another by
	// rewriting the series: each reaches its own Google occurrence.
	standup := calendarEventMember(t, f.syncFixture, personal.CalendarID, "Standup")
	resp, raw = native.call(t, http.MethodGet, personalPath+standup, "", nil, 200)
	series := strings.Replace(raw, "EXDATE;TZID=America/New_York:20270315T090000\r\n",
		"EXDATE;TZID=America/New_York:20270315T090000\r\nEXDATE;TZID=America/New_York:20270329T090000\r\n", 1)
	series = strings.Replace(series, "END:VCALENDAR\r\n", "BEGIN:VEVENT\r\nUID:standup@google.com\r\nDTSTAMP:20270103T100000Z\r\n"+
		"RECURRENCE-ID;TZID=America/New_York:20270322T090000\r\nDTSTART;TZID=America/New_York:20270322T090000\r\n"+
		"DTEND;TZID=America/New_York:20270322T100000\r\nSUMMARY:Standup in the park\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n", 1)
	native.call(t, http.MethodPut, personalPath+standup, series, map[string]string{"Content-Type": "text/calendar", "If-Match": resp.Header.Get("ETag")}, 204)
	w.awaitIdle(t)
	if stored := f.google.get(googlePrimary, "standup_20270322T130000Z"); stored["summary"] != "Standup in the park" || stored["recurringEventId"] != "standup" {
		t.Fatalf("Google did not store the native occurrence change: %+v", stored)
	}
	if stored := f.google.get(googlePrimary, "standup_20270329T130000Z"); stored["status"] != "cancelled" {
		t.Fatalf("Google did not cancel the native occurrence: %+v", stored)
	}
	if stored := f.google.get(googlePrimary, "standup"); stored["summary"] != "Standup" || stored["hangoutLink"] == nil {
		t.Fatalf("the occurrence changes touched the series on Google: %+v", stored)
	}
	f.settled(t, "the native occurrence changes")

	// Google refuses a native edit of an event someone else organizes: the
	// edit is kept for review and the native client reads Google's copy back.
	party := calendarEventMember(t, f.syncFixture, personal.CalendarID, "Neighbour party")
	token := native.sync(t, personalPath, "", "").Token
	resp, raw = native.call(t, http.MethodGet, personalPath+party, "", nil, 200)
	f.google.fail(googleFailure{http.StatusForbidden, "forbiddenForNonOrganizer", "Shared properties can only be changed by the organizer of the event."})
	native.call(t, http.MethodPut, personalPath+party, strings.Replace(raw, "SUMMARY:Neighbour party", "SUMMARY:My party now", 1),
		map[string]string{"Content-Type": "text/calendar", "If-Match": resp.Header.Get("ETag")}, 204)
	w.awaitIdle(t)
	if conflicts := w.conflicts(t); len(conflicts) != 1 || conflicts[0].Reason != "rejected" {
		t.Fatalf("Google's refusal was not kept for review: %+v", conflicts)
	}
	if _, raw := native.call(t, http.MethodGet, personalPath+party, "", nil, 200); !strings.Contains(raw, "SUMMARY:Neighbour party") {
		t.Fatalf("the native client does not read Google's copy back:\n%s", raw)
	}
	restored, _ := native.call(t, http.MethodGet, personalPath+party, "", nil, 200)
	if got := native.sync(t, personalPath, token, ""); syncedETag(got, personalPath+party) != restored.Header.Get("ETag") {
		t.Fatalf("the native sync did not report the restored event: %+v", got)
	}
	conflict := w.conflicts(t)[0]
	w.change(t, http.MethodPost, syncConflictsPath+"/"+conflict.ID+"/keep-remote", conflict.ETag, nil, 204, "")

	// Google's own changes reach the native sync and search: an edited event
	// arrives with its new version and a removed one goes.
	calendarSearchHits(t, f.syncFixture, "neighbour", 1)
	token = native.sync(t, personalPath, "", "").Token
	changed := f.google.get(googlePrimary, "garden")
	changed["summary"] = "Garden harvest"
	f.google.put(googlePrimary, changed)
	f.google.remove(googlePrimary, "party_20270320T230000Z")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	got := native.sync(t, personalPath, token, "")
	resp, raw = native.call(t, http.MethodGet, personalPath+garden, "", nil, 200)
	if !strings.Contains(raw, "SUMMARY:Garden harvest") || syncedETag(got, personalPath+garden) != resp.Header.Get("ETag") {
		t.Fatalf("the native sync did not bring Google's edit: %+v\n%s", got, raw)
	}
	gone := slices.IndexFunc(got.Responses, func(r davFixtureResponse) bool { return r.Href == personalPath+party })
	if gone < 0 || got.Responses[gone].Status != "HTTP/1.1 404 Not Found" {
		t.Fatalf("the native sync did not report Google's removal: %+v", got)
	}
	native.call(t, http.MethodGet, personalPath+party, "", nil, 404)
	calendarSearchHits(t, f.syncFixture, "harvest", 1)
	calendarSearchHits(t, f.syncFixture, "neighbour", 0)

	// Google shares Team read-only: native clients may read it, not write.
	review := calendarEventMember(t, f.syncFixture, team.CalendarID, "Design review")
	native.call(t, http.MethodGet, teamPath+review, "", nil, 200)
	if _, props := native.call(t, "PROPFIND", teamPath, davPrivilegeProps, map[string]string{"Depth": "0"}, 207); strings.Contains(props, "write-content") {
		t.Fatalf("a read-only Google Calendar offers writes: %s", props)
	}
	native.call(t, http.MethodPut, teamPath+"blocked.ics", nativeEvent("blocked@native", "Blocked", "20270403T120000Z"),
		map[string]string{"Content-Type": "text/calendar", "If-None-Match": "*"}, 403)
	native.call(t, http.MethodDelete, teamPath+review, "", map[string]string{"If-Match": "*"}, 403)
	f.settled(t, "the native Calendar writes")

	// Turning exposure off hides the Calendar again.
	f.exposeGoogle(t, "Personal", false)
	assertDAVHidden(t, native, native.home, personalPath, garden, nativeEvent("probe@native", "Probe", "20270401T120000Z"))
}

// nativeCardsByName reads an Address Book as a native client syncs it,
// keyed by each card's FN.
func nativeCardsByName(t *testing.T, c cardDAVClient, book string) map[string]nativeCard {
	t.Helper()
	out := map[string]nativeCard{}
	for _, card := range nativeCards(t, c, book) {
		for line := range strings.SplitSeq(card.Card, "\r\n") {
			if name, ok := strings.CutPrefix(line, "FN:"); ok {
				out[name] = card
			}
		}
	}
	return out
}

// memberUIDs lists the X-ADDRESSBOOKSERVER-MEMBER UIDs of a group card.
func memberUIDs(card string) []string {
	var uids []string
	for line := range strings.SplitSeq(card, "\r\n") {
		if uid, ok := strings.CutPrefix(line, "X-ADDRESSBOOKSERVER-MEMBER:"); ok {
			uids = append(uids, uid)
		}
	}
	slices.Sort(uids)
	return uids
}

// withMembers rewrites a group card's members as Apple Contacts does
// (X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:<raw-uid>), keeping every other line.
func withMembers(card string, uids ...string) string {
	var lines []string
	for line := range strings.SplitSeq(strings.TrimSuffix(card, "\r\n"), "\r\n") {
		if strings.HasPrefix(line, "X-ADDRESSBOOKSERVER-MEMBER:") {
			continue
		}
		if line == "END:VCARD" {
			for _, uid := range uids {
				uid = strings.TrimPrefix(uid, "urn:uuid:")
				lines = append(lines, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+uid)
			}
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\r\n") + "\r\n"
}

// cardSyncedETag returns the ETag a sync-collection report gives a changed
// card, or "" when the report lists it as removed or not at all.
func cardSyncedETag(got cardFixtureMultistatus, href string) string {
	for _, response := range got.Responses {
		for _, stat := range response.PropStats {
			if response.Href == href && stat.Status == "HTTP/1.1 200 OK" {
				return stat.Prop.ETag
			}
		}
	}
	return ""
}

// cardRemoved lists the hrefs a sync-collection report gives as removed.
func cardRemoved(got cardFixtureMultistatus) []string {
	var removed []string
	for _, response := range got.Responses {
		if response.Status == "HTTP/1.1 404 Not Found" {
			removed = append(removed, response.Href)
		}
	}
	slices.Sort(removed)
	return removed
}

// moveMember puts a contact in or out of a group on Google, as another
// client would.
func (p *googleProvider) moveMember(resourceName, group string, in bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.setMembership(resourceName, p.people[resourceName], group, in)
}

// TestGoogleContactsOverDAVHTTP serves an opted-in Google Contacts Address
// Book to native CardDAV clients. Google's groups appear as member-UID group
// cards, and Contact and group changes travel both ways: native writes reach
// Google through the shared upload queue, Google's changes reach the native
// sync, deleting a group keeps its member cards, and an empty group stays.
func TestGoogleContactsOverDAVHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	cards := newCardDAVClient(t, f.syncFixture, f.AliceCookie, "")
	book := cards.contacts + listAddressBooks(t, f.davConnectFixture)[f.bookID].Slug + "/"
	ada := f.contacts(t)["Ada Lovelace"]
	assertDAVHidden(t, cards.davFixtureClient, cards.contacts, book, ada.ID+".vcf", appleCard(zoeUID, "Probe"))
	f.exposeGoogle(t, googleContactsBook, true)
	if got := davChildren(t, cards.davFixtureClient, cards.contacts); !slices.Contains(got, book) {
		t.Fatalf("the exposed Google Address Book is missing from discovery: %v", got)
	}

	// Google's own group is an Apple-style group card: person cards carry bare
	// UIDs (no urn:uuid: prefix) and X-ADDRESSBOOKSERVER-MEMBER carries
	// urn:uuid:<exact-raw-person-UID>, matching iOS 27.2.1 rules.
	served := nativeCardsByName(t, cards, book)
	adaUID, bobUID := cardUID(t, served["Ada Lovelace"].Card), cardUID(t, served["Bob Byron"].Card)
	if strings.HasPrefix(strings.ToLower(adaUID), "urn:uuid:") || strings.HasPrefix(strings.ToLower(bobUID), "urn:uuid:") {
		t.Fatalf("served Google contact cards must carry bare UIDs, got %q and %q", adaUID, bobUID)
	}
	bothMembers := []string{"urn:uuid:" + adaUID, "urn:uuid:" + bobUID}
	slices.Sort(bothMembers)
	club := served["Book club"]
	assertCardLines(t, "Book club", club.Card, "X-ADDRESSBOOKSERVER-KIND:group")
	if got := memberUIDs(club.Card); !slices.Equal(got, []string{"urn:uuid:" + adaUID}) || len(served) != 4 || served["Starred"].Href != "" {
		t.Fatalf("Book club should list Ada as urn:uuid:<raw-uid>, and system groups stay out: %v %+v", got, served)
	}
	if strings.TrimPrefix(memberUIDs(club.Card)[0], "urn:uuid:") != adaUID {
		t.Fatalf("stripping urn:uuid: from group member must match person card raw UID")
	}

	// A native member change reaches Google's memberships.
	cards.put(t, club.Href, withMembers(club.Card, adaUID, bobUID), map[string]string{"If-Match": club.ETag}, 204)
	w.awaitIdle(t)
	if got := f.google.groupMembersOf("contactGroups/5a1b"); !slices.Equal(got, []string{"people/c1001", "people/c1002"}) {
		t.Fatalf("Bob should be in Book club on Google: %v", got)
	}
	f.settled(t, "the native member change")

	// A native rename goes out against the group's version.
	club = nativeCardsByName(t, cards, book)["Book club"]
	renamed := strings.ReplaceAll(club.Card, "Book club", "Readers")
	cards.put(t, club.Href, renamed, map[string]string{"If-Match": club.ETag}, 204)
	w.awaitIdle(t)
	if got := f.google.liveGroup("contactGroups/5a1b")["name"]; got != "Readers" {
		t.Fatalf("Google should have the native rename: %v", got)
	}
	f.settled(t, "the native rename")

	// A native empty group is created on Google and stays empty and served
	// after the next sync.
	locals := appleGroup("6f1f4a32-0000-4000-8000-0000000000f1", "Locals")
	cards.put(t, book+"locals.vcf", locals, map[string]string{"If-None-Match": "*"}, 201)
	w.awaitIdle(t)
	if f.google.groupByName("Locals") == nil {
		t.Fatal("the native empty group did not reach Google")
	}
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	f.settled(t, "the native empty group")
	if got := nativeCardsByName(t, cards, book)["Locals"]; got.Href != book+"locals.vcf" || len(memberUIDs(got.Card)) != 0 {
		t.Fatalf("the empty group should stay served at its member URL: %+v", got)
	}

	// A native Contact create, edit and delete reach Google, and search
	// follows them.
	cards.put(t, book+"zoe.vcf", appleCard(zoeUID, "Zoe Quill", "EMAIL;TYPE=INTERNET:zoe@example.test\r\n"), map[string]string{"If-None-Match": "*"}, 201)
	w.awaitIdle(t)
	if creates := f.peopleWrites("people:createContact"); len(creates) != 1 || !strings.Contains(jsonOf(creates[0].Body), "zoe@example.test") {
		t.Fatalf("the native Contact did not reach Google: %+v", creates)
	}
	if ids := searchIDs(t, f.davConnectFixture, "quill"); len(ids) != 1 {
		t.Fatalf("search should find the native Contact: %v", ids)
	}
	bob := nativeCardsByName(t, cards, book)["Bob Byron"]
	cards.put(t, bob.Href, strings.Replace(bob.Card, "\r\nEND:VCARD", "\r\nNOTE:Poet\r\nEND:VCARD", 1), map[string]string{"If-Match": bob.ETag}, 204)
	w.awaitIdle(t)
	if !strings.Contains(jsonOf(f.google.person("people/c1002")["biographies"]), "Poet") {
		t.Fatalf("the native edit did not reach Google: %+v", f.google.person("people/c1002"))
	}
	if ids := searchIDs(t, f.davConnectFixture, "poet"); len(ids) != 1 {
		t.Fatalf("search should find the native edit: %v", ids)
	}
	if got := f.google.groupMembersOf("contactGroups/5a1b"); !slices.Contains(got, "people/c1002") {
		t.Fatalf("a native edit of Bob's card dropped his group on Google: %v", got)
	}

	// iOS saves a card without the lines it does not know: Ada keeps her
	// group on Google and in the group card.
	adaCard := nativeCardsByName(t, cards, book)["Ada Lovelace"]
	var stripped []string
	for line := range strings.SplitSeq(adaCard.Card, "\r\n") {
		if !strings.HasPrefix(line, "X-GOOGLE-") {
			stripped = append(stripped, line)
		}
	}
	cards.put(t, adaCard.Href, strings.Replace(strings.Join(stripped, "\r\n"), "\r\nEND:VCARD",
		"\r\nNOTE:Mathematician\r\nitem9.EMAIL;type=INTERNET:ada@studio.test\r\nitem9.X-ABLabel:Studio\r\nX-EXAMPLE-FIELD:opaque\r\nEND:VCARD", 1),
		map[string]string{"If-Match": adaCard.ETag}, 204)
	w.awaitIdle(t)
	if !strings.Contains(jsonOf(f.google.person("people/c1001")["biographies"]), "Mathematician") {
		t.Fatalf("the iOS edit did not reach Google: %+v", f.google.person("people/c1001"))
	}
	if got := f.google.groupMembersOf("contactGroups/5a1b"); !slices.Contains(got, "people/c1001") {
		t.Fatalf("an iOS edit of Ada's card dropped her group on Google: %v", got)
	}
	if got := memberUIDs(nativeCardsByName(t, cards, book)["Readers"].Card); !slices.Equal(got, bothMembers) {
		t.Fatalf("an iOS edit of Ada's card dropped her from the group card: %v", got)
	}
	f.settled(t, "the iOS edit")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if card := nativeCardsByName(t, cards, book)["Ada Lovelace"].Card; !strings.Contains(card, "X-EXAMPLE-FIELD:opaque") ||
		!strings.Contains(card, "ada@studio.test") || !strings.Contains(card, "Studio") {
		t.Fatalf("Google's copy dropped the iOS custom label or unknown field:\n%s", card)
	}

	// DAVx5 writes a vCard 4.0 KIND:group card: Google gets the group with
	// its member, and native clients read it back as an Apple-style group card
	// with X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:<raw-uid>.
	cards.put(t, book+"neighbours.vcf", "BEGIN:VCARD\r\nVERSION:4.0\r\nKIND:group\r\nUID:urn:uuid:6f1f4a32-0000-4000-8000-0000000000f3\r\n"+
		"FN:Neighbours\r\nMEMBER:urn:uuid:"+bobUID+"\r\nEND:VCARD\r\n", map[string]string{"If-None-Match": "*"}, 201)
	w.awaitIdle(t)
	neighbours := f.google.groupByName("Neighbours")
	if neighbours == nil || !slices.Equal(f.google.groupMembersOf(neighbours["resourceName"].(string)), []string{"people/c1002"}) {
		t.Fatalf("the DAVx5 group did not reach Google with Bob: %+v", neighbours)
	}
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	f.settled(t, "the DAVx5 group")
	if got := nativeCardsByName(t, cards, book)["Neighbours"]; got.Href != book+"neighbours.vcf" || !slices.Equal(memberUIDs(got.Card), []string{"urn:uuid:" + bobUID}) {
		t.Fatalf("the DAVx5 group should be served as a member-UID group card: %+v", got)
	}

	// iOS 27.2.1 writes a person card with a bare uppercase UUID and adds it
	// to a Google group: both the served person card and the served group
	// member reference preserve exact uppercase casing without doubling urn:uuid:.
	const iosUpperUID = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	cards.put(t, book+"ios-upper.vcf", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:"+iosUpperUID+"\r\nFN:Alice Upper\r\nN:Upper;Alice;;;\r\nEND:VCARD\r\n",
		map[string]string{"If-None-Match": "*"}, 201)
	w.awaitIdle(t)
	neighboursCard := nativeCardsByName(t, cards, book)["Neighbours"]
	cards.put(t, neighboursCard.Href, withMembers(neighboursCard.Card, bobUID, iosUpperUID), map[string]string{"If-Match": neighboursCard.ETag}, 204)
	w.awaitIdle(t)
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	f.settled(t, "the iOS uppercase UUID contact and group member")
	served = nativeCardsByName(t, cards, book)
	if gotUID := cardUID(t, served["Alice Upper"].Card); gotUID != iosUpperUID {
		t.Fatalf("iOS uppercase person UID = %q, want %q", gotUID, iosUpperUID)
	}
	wantNeighbours := []string{"urn:uuid:" + bobUID, "urn:uuid:" + iosUpperUID}
	slices.Sort(wantNeighbours)
	if got := memberUIDs(served["Neighbours"].Card); !slices.Equal(got, wantNeighbours) {
		t.Fatalf("Neighbours members = %v, want %v", got, wantNeighbours)
	}
	cards.call(t, http.MethodDelete, served["Alice Upper"].Href, "", map[string]string{"If-Match": served["Alice Upper"].ETag}, 204)
	w.awaitIdle(t)
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)

	bakery := nativeCardsByName(t, cards, book)["Corner Bakery"]
	cards.call(t, http.MethodDelete, bakery.Href, "", map[string]string{"If-Match": bakery.ETag}, 204)
	w.awaitIdle(t)
	if f.google.person("people/c1003") != nil {
		t.Fatal("the native delete did not reach Google")
	}
	if ids := searchIDs(t, f.davConnectFixture, "bakery"); len(ids) != 0 {
		t.Fatalf("search still finds the deleted Contact: %v", ids)
	}
	f.settled(t, "the native Contact writes")

	// Google's changes reach the native sync and search: a renamed group
	// that gains and loses members keeps its card, an edited and a new
	// Contact arrive, and a deleted group goes while its members stay.
	token := cards.sync(t, book, "", "").Token
	bobPerson := f.google.person("people/c1002")
	bobPerson["biographies"] = []any{map[string]any{"value": "Playwright", "contentType": "TEXT_PLAIN"}}
	f.google.putPerson(bobPerson)
	f.google.putPerson(googlePerson("c1004", "Grace", "Hopper", "grace@example.test", "myContacts", "5a1b"))
	f.google.moveMember("people/c1001", "contactGroups/5a1b", false)
	f.google.renameGroup("contactGroups/5a1b", "Book circle")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	served = nativeCardsByName(t, cards, book)
	circle, grace := served["Book circle"], served["Grace Hopper"]
	graceUID := cardUID(t, grace.Card)
	if strings.HasPrefix(strings.ToLower(graceUID), "urn:uuid:") {
		t.Fatalf("Grace's Google card must carry a bare UID, got %q", graceUID)
	}
	wantMembers := []string{"urn:uuid:" + bobUID, "urn:uuid:" + graceUID}
	slices.Sort(wantMembers)
	if circle.Href != club.Href || !slices.Equal(memberUIDs(circle.Card), wantMembers) {
		t.Fatalf("Google's group change should reach the same group card with Bob and Grace: %+v", served)
	}
	got := cards.sync(t, book, token, "")
	for _, card := range []nativeCard{circle, grace, served["Bob Byron"]} {
		if cardSyncedETag(got, card.Href) != card.ETag {
			t.Fatalf("the native sync did not report %s: %+v", card.Href, got.Responses)
		}
	}
	if ids := searchIDs(t, f.davConnectFixture, "playwright"); len(ids) != 1 {
		t.Fatalf("search should find Google's edit: %v", ids)
	}
	if ids := searchIDs(t, f.davConnectFixture, "hopper"); len(ids) != 1 {
		t.Fatalf("search should find Google's new Contact: %v", ids)
	}
	token = cards.sync(t, book, "", "").Token
	f.google.removeGroup("contactGroups/5a1b")
	f.google.removePerson("people/c1004")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	removed := []string{circle.Href, grace.Href}
	slices.Sort(removed)
	if got := cards.sync(t, book, token, ""); !slices.Equal(cardRemoved(got), removed) {
		t.Fatalf("the native sync should report only the deleted group and Contact removed: %+v", got.Responses)
	}
	served = nativeCardsByName(t, cards, book)
	if served["Ada Lovelace"].Href == "" || served["Bob Byron"].Href == "" || served["Book circle"].Href != "" {
		t.Fatalf("the members should stay after Google deleted their group: %+v", served)
	}
	if ids := searchIDs(t, f.davConnectFixture, "hopper"); len(ids) != 0 {
		t.Fatalf("search still finds the Contact Google removed: %v", ids)
	}

	// A native group delete keeps its members on Google and in Outpost.
	localsCard := served["Locals"]
	cards.put(t, localsCard.Href, withMembers(localsCard.Card, adaUID, bobUID), map[string]string{"If-Match": localsCard.ETag}, 204)
	w.awaitIdle(t)
	resource := f.google.groupByName("Locals")["resourceName"].(string)
	localsCard = nativeCardsByName(t, cards, book)["Locals"]
	cards.put(t, localsCard.Href, withMembers(localsCard.Card, adaUID), map[string]string{"If-Match": localsCard.ETag}, 204)
	w.awaitIdle(t)
	if got := f.google.groupMembersOf(resource); !slices.Equal(got, []string{"people/c1001"}) {
		t.Fatalf("the native member removal should leave only Ada in Locals on Google: %v", got)
	}
	localsCard = nativeCardsByName(t, cards, book)["Locals"]
	cards.call(t, http.MethodDelete, localsCard.Href, "", map[string]string{"If-Match": localsCard.ETag}, 204)
	w.awaitIdle(t)
	if f.google.liveGroup(resource) != nil || f.google.person("people/c1001") == nil {
		t.Fatalf("the native group delete should remove only the group on Google")
	}
	if served := nativeCardsByName(t, cards, book); served["Ada Lovelace"].Href == "" || served["Locals"].Href != "" {
		t.Fatalf("Ada's card should stay after her group went: %+v", served)
	}
	f.settled(t, "the native group delete")

	// A read-only account refuses native writes and sends nothing.
	resp, body := f.post(t, connectionsPath+"/"+w.connectionID+"/read-only", map[string]bool{"read_only": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	adaCard = nativeCardsByName(t, cards, book)["Ada Lovelace"]
	writes := len(f.peopleWrites(""))
	cards.put(t, adaCard.Href, adaCard.Card, map[string]string{"If-Match": adaCard.ETag}, 403)
	cards.put(t, book+"blocked.vcf", appleGroup("6f1f4a32-0000-4000-8000-0000000000f2", "Blocked"), map[string]string{"If-None-Match": "*"}, 403)
	cards.call(t, http.MethodDelete, adaCard.Href, "", map[string]string{"If-Match": adaCard.ETag}, 403)
	w.awaitIdle(t)
	if got := f.peopleWrites(""); len(got) != writes {
		t.Fatalf("a refused native write reached Google: %+v", got[writes:])
	}

	// Unfollowing with kept copies detaches the book: native clients keep
	// it, their writes stay in Outpost, and search follows them.
	resp, body = f.post(t, connectionsPath+"/"+w.connectionID+"/read-only", map[string]bool{"read_only": false})
	apiclient.AssertStatus(t, resp, body, 204, "")
	resp, body = f.post(t, syncCollectionsPath+"/"+f.collection(t, googleContactsBook).ID+"/unfollow",
		map[string]any{"expected_events": 0, "expected_contacts": 3, "keep_copies": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if got := davChildren(t, cards.davFixtureClient, cards.contacts); !slices.Contains(got, book) {
		t.Fatalf("the detached book left discovery: %v", got)
	}
	zoeCard := nativeCardsByName(t, cards, book)["Zoe Quill"]
	cards.put(t, zoeCard.Href, strings.Replace(zoeCard.Card, "\r\nEND:VCARD", "\r\nNOTE:Detached\r\nEND:VCARD", 1), map[string]string{"If-Match": zoeCard.ETag}, 204)
	w.awaitIdle(t)
	if got := f.peopleWrites(""); len(got) != writes {
		t.Fatalf("a write to the detached book reached Google: %+v", got[writes:])
	}
	if ids := searchIDs(t, f.davConnectFixture, "detached"); len(ids) != 1 {
		t.Fatalf("search should find the native edit of the detached copy: %v", ids)
	}
}
