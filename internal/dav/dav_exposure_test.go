package dav_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	zoeUID = "6f1f4a32-0000-4000-8000-0000000000e1"
	halUID = "6f1f4a32-0000-4000-8000-0000000000e2"
	ianUID = "6f1f4a32-0000-4000-8000-0000000000e3"
)

const davPrivilegeProps = `<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-privilege-set/></D:prop></D:propfind>`

func (f cardTwoWayFixture) setDAVExposure(t *testing.T, cookie *http.Cookie, collectionID string, on bool, status int) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, syncCollectionsPath+"/"+collectionID+"/dav-exposure",
		map[string]bool{"dav_exposed": on}, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, status, "")
}

func (f cardTwoWayFixture) setReadOnly(t *testing.T, path string, on bool) {
	t.Helper()
	resp, body := f.post(t, path+"/read-only", map[string]bool{"read_only": on})
	apiclient.AssertStatus(t, resp, body, 204, "")
}

type nativeCard struct {
	Href string
	cardFixtureProperties
}

// nativeCards reads a collection's cards as a native client syncs them,
// keyed by UID. Cards pulled from a provider get Outpost's member names.
func nativeCards(t *testing.T, c cardDAVClient, collection string) map[string]nativeCard {
	t.Helper()
	_, raw := c.call(t, "REPORT", collection, cardSyncReport("", cardDataProps, ""), nil, 207)
	cards := map[string]nativeCard{}
	for _, response := range readCardMultistatus(t, raw).Responses {
		props := response.props(t)
		uid := ""
		// XML parsing turns the card's CRLF line ends into LF.
		props.Card = strings.ReplaceAll(strings.ReplaceAll(props.Card, "\r\n", "\n"), "\n", "\r\n")
		for line := range strings.SplitSeq(props.Card, "\r\n") {
			if value, ok := strings.CutPrefix(line, "UID:"); ok {
				uid = strings.ToLower(value)
			}
		}
		cards[uid] = nativeCard{Href: response.Href, cardFixtureProperties: props}
	}
	return cards
}

// calendarEventMember is the native member URL of an event Outpost pulled.
func calendarEventMember(t *testing.T, f davFixture, calendarID, summary string) string {
	t.Helper()
	event := subscriptionEvents(t, f)[summary]
	if event.ID == "" || event.CalendarID != calendarID {
		t.Fatalf("no %q event in Calendar %s: %+v", summary, calendarID, event)
	}
	return event.ID + ".ics"
}

// TestDAVExposureConnectedCollectionsHTTP checks the opt-in that serves
// provider Calendars and Address Books to native DAV clients: hidden by
// default, served byte for byte once on, writes that reach the provider
// through the shared upload queue, read-only rules for every source, sync
// tokens that follow provider pulls, and Workspace isolation.
func TestDAVExposureConnectedCollectionsHTTP(t *testing.T) {
	t.Parallel()
	base := newDAVConnectFixture(t)
	base.provider.addBook("archive", "Archive")
	base.provider.setReadOnly("archive")
	f := connectCardTwoWay(t, base)
	f.provider.put("home", "garden.ics", providerEvent("garden@provider", "Garden", "20270314"))
	f.syncNow(t, "succeeded")
	cal := f.calendar(t, f.collection(t, "Home").CalendarID)
	books := listAddressBooks(t, f.davConnectFixture)
	archive := f.collection(t, "Archive")
	if archive.RemoteWritable || archive.Writable || !books[archive.AddressBookID].ReadOnlyMirror() {
		t.Fatalf("the provider's read-only Archive should stay read-only: %+v", archive)
	}
	cards := newCardDAVClient(t, f.davFixture, f.AliceCookie, "")
	native := cards.davFixtureClient
	calPath := native.home + cal.Slug + "/"
	peoplePath, workPath := cards.contacts+books[f.people].Slug+"/", cards.contacts+books[f.work].Slug+"/"
	archivePath := cards.contacts + books[archive.AddressBookID].Slug + "/"

	// Off by default: every followed collection is hidden from native clients.
	for _, collection := range f.connection(t).Collections {
		if collection.DAVExposed {
			t.Fatalf("a provider collection is exposed before the User turned it on: %+v", collection)
		}
	}
	for _, id := range []string{f.people, f.work, archive.AddressBookID} {
		if books[id].DAVExposed {
			t.Fatalf("a mirrored Address Book is exposed by default: %+v", books[id])
		}
	}
	if cal.DAVExposed {
		t.Fatalf("a mirrored Calendar is exposed by default: %+v", cal)
	}
	gardenMember := calendarEventMember(t, f.davFixture, cal.ID, "Garden")
	adaMember := f.contacts(t, f.people)["Ada"].ID + ".vcf"
	assertDAVHidden(t, native, native.home, calPath, gardenMember, providerEvent("probe@native", "Probe", "20270401"))
	assertDAVHidden(t, native, cards.contacts, peoplePath, adaMember, appleCard(zoeUID, "Zoe"))

	// Bob can neither see nor switch Alice's collections.
	f.setDAVExposure(t, f.BobCookie, f.collection(t, "People").ID, true, 404)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath+"/"+f.people+"/dav-exposure", map[string]bool{"dav_exposed": true}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 404, "")

	for _, name := range []string{"Home", "People", "Work", "Archive"} {
		f.setDAVExposure(t, f.AliceCookie, f.collection(t, name).ID, true, 204)
		if collection := f.collection(t, name); !collection.DAVExposed {
			t.Fatalf("%s should be exposed: %+v", name, collection)
		}
	}
	if !f.calendar(t, cal.ID).DAVExposed || !listAddressBooks(t, f.davConnectFixture)[f.people].DAVExposed {
		t.Fatal("the Calendar and Address Book resources should report the exposure")
	}
	if got := davChildren(t, native, cards.contacts); !slices.Contains(got, peoplePath) || !slices.Contains(got, workPath) || !slices.Contains(got, archivePath) {
		t.Fatalf("exposed Address Books missing from discovery: %v", got)
	}
	if got := davChildren(t, native, native.home); !slices.Contains(got, calPath) || !slices.Contains(got, native.home+"_birthdays/") || !slices.Contains(got, native.home+"_tasks/") {
		t.Fatalf("the exposed Calendar or virtual Birthdays/Tasks is missing from discovery: %v", got)
	}

	// Cards and groups are served as the provider stored them.
	people := nativeCards(t, cards, peoplePath)
	for uid, want := range map[string]string{
		adaUID:     appleCard(adaUID, "Ada", "X-PROVIDER-NOTE:keep me\r\n"),
		friendsUID: appleGroup(friendsUID, "Friends", adaUID),
	} {
		if people[uid].Card != want {
			t.Fatalf("%s was not served as stored:\n%q\nwant:\n%q", uid, people[uid].Card, want)
		}
	}
	if len(people) != 4 || people[adaUID].Href != peoplePath+adaMember {
		t.Fatalf("People should serve its three Contacts and one group: %+v", people)
	}
	work := nativeCards(t, cards, workPath)
	if work[hikersUID].Card != providerGroup(hikersUID, "Team", daveUID) || work[daveUID].Card != providerCard(daveUID, "Dave") {
		t.Fatalf("the KIND:group book was not served as stored: %+v", work)
	}

	// Bob's client sees none of it, even with the collections exposed.
	bob := newCardDAVClient(t, f.davFixture, f.BobCookie, "")
	for _, path := range []string{calPath, calPath + gardenMember, peoplePath, people[adaUID].Href} {
		bob.call(t, "PROPFIND", path, "", map[string]string{"Depth": "0"}, 404)
		bob.call(t, http.MethodGet, path, "", nil, 404)
	}
	bob.put(t, peoplePath+"bob-probe.vcf", appleCard(zoeUID, "Probe"), map[string]string{"If-None-Match": "*"}, 404)
	bob.call(t, http.MethodDelete, people[adaUID].Href, "", map[string]string{"If-Match": "*"}, 404)
	bob.call(t, "REPORT", peoplePath, cardSyncReport("", cardSyncProps, ""), nil, 404)
	// His home holds the Address Book his own Workspace started with, and no other.
	if got := davChildren(t, bob.davFixtureClient, bob.contacts); !slices.Equal(got, []string{bob.contacts + "contacts/"}) {
		t.Fatalf("Bob's home lists another Workspace's Address Book: %v", got)
	}

	// A native create keeps the client's bytes, shows in the web app and
	// uploads through the same queue as a browser edit.
	zoe := appleCard(zoeUID, "Zoe", "EMAIL:zoe@example.test\r\n")
	if tag := cards.put(t, peoplePath+"zoe.vcf", zoe, map[string]string{"If-None-Match": "*"}, 201).Header.Get("ETag"); tag == "" {
		t.Fatal("a card stored as sent should return its ETag")
	}
	f.awaitIdle(t)
	write := f.lastWrite(t, "zoe.vcf")
	assertCardWrite(t, write, http.MethodPut, "", "*", 201)
	if write.Body != zoe {
		t.Fatalf("the provider did not receive the client's card:\n%q\nwant:\n%q", write.Body, zoe)
	}
	if f.contacts(t, f.people)["Zoe"].ID == "" {
		t.Fatal("the native Contact is missing from the web app")
	}

	// A native edit is conditional on the provider version Outpost read.
	adaTag := f.bookETag(t, "people", "ada.vcf")
	ada := appleCard(adaUID, "Ada King", "X-PROVIDER-NOTE:keep me\r\n")
	cards.put(t, people[adaUID].Href, ada, map[string]string{"If-Match": people[adaUID].ETag}, 204)
	// A native group edit adds Bob to Friends in Apple's group style.
	friendsTag := f.bookETag(t, "people", "friends.vcf")
	friends := appleGroup(friendsUID, "Friends", adaUID, bobUID)
	cards.put(t, people[friendsUID].Href, friends, map[string]string{"If-Match": people[friendsUID].ETag}, 204)
	carolTag := f.bookETag(t, "people", "carol.vcf")
	native.call(t, http.MethodDelete, people[carolUID].Href, "", map[string]string{"If-Match": people[carolUID].ETag}, 204)
	f.awaitIdle(t)
	write = f.lastWrite(t, "ada.vcf")
	assertCardWrite(t, write, http.MethodPut, adaTag, "", 204)
	if write.Body != ada {
		t.Fatalf("the provider did not receive the edited card:\n%q", write.Body)
	}
	write = f.lastWrite(t, "friends.vcf")
	assertCardWrite(t, write, http.MethodPut, friendsTag, "", 204)
	assertContains(t, write.Body, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+adaUID, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+bobUID)
	assertCardWrite(t, f.lastWrite(t, "carol.vcf"), http.MethodDelete, carolTag, "", 204)
	listed := f.contacts(t, f.people)
	if listed["Ada King"].ID == "" || listed["Carol"].ID != "" {
		t.Fatalf("the web app does not show the native edits: %+v", listed)
	}
	if got := memberships(t, f.davConnectFixture, listed["Bob"].ID); len(got.Items) != 1 || got.Items[0].Name != "Friends" {
		t.Fatalf("Bob should be a Friend after the native group edit: %+v", got)
	}

	// A DAVx5 vCard 4.0 card in the 4.0 book is kept as sent. In the 3.0
	// book it takes the provider's version, so the client gets no ETag and
	// reads the stored card back.
	if tag := cards.put(t, workPath+"grace.vcf", davx5Grace, map[string]string{"If-None-Match": "*"}, 201).Header.Get("ETag"); tag == "" {
		t.Fatal("a card stored as sent should return its ETag")
	}
	hal := strings.ReplaceAll(providerCard(halUID, "Hal"), "\r\n", "\n")
	if tag := cards.put(t, peoplePath+"hal.vcf", hal, map[string]string{"If-None-Match": "*"}, 201).Header.Get("ETag"); tag != "" {
		t.Fatalf("a card rewritten on save returned ETag %s", tag)
	}
	f.awaitIdle(t)
	assertContains(t, f.lastWrite(t, "grace.vcf").Body, "VERSION:4.0", "FN:Grace Hopper", "X-PHONETIC-LAST-NAME:HOP-er")
	served := nativeCards(t, cards, peoplePath)
	stored := served[halUID].Card
	if stored == "" {
		t.Fatalf("the native card is missing: %+v", served)
	}
	assertContains(t, stored, "VERSION:3.0", "FN:Hal")
	if write := f.lastWrite(t, "hal.vcf"); write.Body != stored {
		t.Fatalf("the provider did not receive the stored card:\n%q\nwant:\n%q", write.Body, stored)
	}

	// A native event reaches the provider and the web app.
	picnic := providerEvent("picnic@native", "Picnic", "20270401")
	native.call(t, http.MethodPut, calPath+"picnic.ics", picnic, map[string]string{"If-None-Match": "*"}, 201)
	f.awaitIdle(t)
	write = f.lastWrite(t, "picnic.ics")
	if write.Method != http.MethodPut || write.IfNoneMatch != "*" || write.Status != 201 {
		t.Fatalf("the native event was not uploaded: %+v", write)
	}
	assertContains(t, write.Body, "UID:picnic@native", "SUMMARY:Picnic")
	if event := subscriptionEvents(t, f.davFixture)["Picnic"]; event.CalendarID != cal.ID {
		t.Fatalf("the native event is missing from the web app: %+v", event)
	}
	// A native rename is kept as the User's name; the provider color is
	// still followed.
	native.call(t, "PROPPATCH", calPath, `<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>Picnics</D:displayname></D:prop></D:set></D:propertyupdate>`, nil, 207)

	// Native sync tokens and CTags move when Outpost pulls provider changes.
	cardToken, calToken := cards.sync(t, peoplePath, "", "").Token, native.sync(t, calPath, "", "").Token
	cardCTag := cards.collection(t, peoplePath).CTag
	f.provider.put("people", "ian.vcf", appleCard(ianUID, "Ian"))
	f.provider.rename("home", "Household", "#118833")
	f.provider.put("home", "fair.ics", providerEvent("fair@provider", "Fair", "20270402"))
	f.syncNow(t, "succeeded")
	ian := nativeCards(t, cards, peoplePath)[ianUID]
	if got := cards.sync(t, peoplePath, cardToken, ""); ian.Href == "" || !slices.Equal(responseHrefs(got), []string{ian.Href}) {
		t.Fatalf("the native sync after a provider pull should report only the new card %q: %v", ian.Href, responseHrefs(got))
	}
	if cards.collection(t, peoplePath).CTag == cardCTag {
		t.Fatal("the Address Book CTag did not move with the provider pull")
	}
	if got := native.sync(t, calPath, calToken, ""); len(got.Responses) != 1 || got.Responses[0].Href != calPath+calendarEventMember(t, f.davFixture, cal.ID, "Fair") {
		t.Fatalf("the native sync after a provider pull should report only the new event: %+v", got)
	}
	if got := f.calendar(t, cal.ID); got.Name != "Picnics" || got.Color != "#118833" {
		t.Fatalf("the native rename was not kept as a preference: %+v", got)
	}

	// Read-only rules hold for native clients: the User's switch on one
	// collection, the account switch, the provider, and the credential.
	assertNoNativeWrites := func(t *testing.T, path, member, card, why string) {
		t.Helper()
		resp, _ := native.call(t, http.MethodOptions, path+member, "", nil, 204)
		if strings.Contains(resp.Header.Get("Allow"), "PUT") {
			t.Fatalf("%s: OPTIONS still offers writes: %s", why, resp.Header.Get("Allow"))
		}
		if _, raw := native.call(t, "PROPFIND", path, davPrivilegeProps, map[string]string{"Depth": "0"}, 207); strings.Contains(raw, "write-content") {
			t.Fatalf("%s: the privileges still allow writes: %s", why, raw)
		}
		contentType := "text/vcard"
		if strings.HasPrefix(card, "BEGIN:VCALENDAR") {
			contentType = "text/calendar"
		}
		native.call(t, http.MethodPut, path+"blocked-"+member, card, map[string]string{"Content-Type": contentType, "If-None-Match": "*"}, 403)
		native.call(t, http.MethodDelete, path+member, "", map[string]string{"If-Match": "*"}, 403)
	}
	people = nativeCards(t, cards, peoplePath)
	adaMember = strings.TrimPrefix(people[adaUID].Href, peoplePath)
	daveMember := strings.TrimPrefix(work[daveUID].Href, workPath)
	f.setReadOnly(t, syncCollectionsPath+"/"+f.collection(t, "People").ID, true)
	assertNoNativeWrites(t, peoplePath, adaMember, appleCard(zoeUID, "Blocked"), "a collection switched to read-only")
	cards.put(t, people[adaUID].Href, ada, map[string]string{"If-Match": people[adaUID].ETag}, 403)
	f.setReadOnly(t, syncCollectionsPath+"/"+f.collection(t, "People").ID, false)
	f.setReadOnly(t, connectionsPath+"/"+f.connectionID, true)
	assertNoNativeWrites(t, workPath, daveMember, appleCard(zoeUID, "Blocked"), "an account switched to read-only")
	assertNoNativeWrites(t, calPath, "picnic.ics", providerEvent("blocked@native", "Blocked", "20270403"), "a Calendar of a read-only account")
	f.setReadOnly(t, connectionsPath+"/"+f.connectionID, false)
	assertNoNativeWrites(t, archivePath, "nothing.vcf", appleCard(zoeUID, "Blocked"), "a provider read-only Address Book")
	readOnly := newCardDAVClient(t, f.davFixture, f.AliceCookie, "read_only")
	readOnly.call(t, http.MethodGet, workPath+daveMember, "", nil, 200)
	readOnly.put(t, workPath+"blocked.vcf", appleCard(zoeUID, "Blocked"), map[string]string{"If-None-Match": "*"}, 403)
	f.awaitIdle(t)
	if n := f.count(t, `SELECT count(*) FROM dav_pushes WHERE connection_id = ?`, f.connectionID); n != 0 {
		t.Fatalf("%d uploads queued by refused native writes", n)
	}
	for _, write := range f.provider.written() {
		if strings.HasPrefix(write.Member, "blocked") {
			t.Fatalf("a refused native write reached the provider: %+v", write)
		}
	}

	// Adding an uppercase-UID provider contact to an exposed Apple-style group
	// preserves exact uppercase casing over both CardDAV GET and outbound push.
	const upperUID = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	f.provider.put("people", "upper.vcf", appleCard(upperUID, "Upper Case"))
	f.syncNow(t, "succeeded")
	upper := f.contacts(t, f.people)["Upper Case"]
	if upper.ID == "" {
		t.Fatal("uppercase-UID provider contact did not sync")
	}
	var friendsGroup groupDocument
	for _, g := range bookGroups(t, f.davFixture, f.people) {
		if g.Name == "Friends" {
			friendsGroup = g
		}
	}
	if friendsGroup.ID == "" {
		t.Fatal("Friends group missing from People book")
	}
	patchHeaders := apiclient.SameOriginHeaders(f.TI)
	patchHeaders["If-Match"] = friendsGroup.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactGroupsPath+"/"+friendsGroup.ID,
		map[string][]string{"add_contact_ids": {upper.ID}}, f.AliceCookie, patchHeaders)
	apiclient.AssertStatus(t, resp, body, 200, "")
	f.awaitIdle(t)
	assertContains(t, f.lastWrite(t, "friends.vcf").Body, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+upperUID)
	servedPeople := nativeCards(t, cards, peoplePath)
	assertContains(t, servedPeople[friendsUID].Card, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+upperUID)

	// Turning exposure off hides the collection again but keeps it synced.
	f.setDAVExposure(t, f.AliceCookie, f.collection(t, "People").ID, false, 204)
	resp, body = f.post(t, addressBooksPath+"/"+f.work+"/dav-exposure", map[string]bool{"dav_exposed": false})
	apiclient.AssertStatus(t, resp, body, 200, "")
	if book := apiclient.Decode[listedAddressBook](t, body); book.DAVExposed || book.ID != f.work {
		t.Fatalf("the sidebar switch should return the hidden book: %s", body)
	}
	f.setDAVExposure(t, f.AliceCookie, f.collection(t, "Household").ID, false, 204)
	assertDAVHidden(t, native, cards.contacts, peoplePath, adaMember, appleCard(zoeUID, "Probe"))
	assertDAVHidden(t, native, cards.contacts, workPath, daveMember, appleCard(zoeUID, "Probe"))
	assertDAVHidden(t, native, native.home, calPath, "picnic.ics", providerEvent("probe@native", "Probe", "20270401"))
	// A multiget through a still-exposed book cannot reach a hidden card.
	_, raw := native.call(t, "REPORT", archivePath, `<C:addressbook-multiget`+cardFixtureNS+`>`+cardDataProps+
		`<D:href>`+people[adaUID].Href+`</D:href></C:addressbook-multiget>`, map[string]string{"Depth": "1"}, 207)
	if got := readCardMultistatus(t, raw); len(got.Responses) != 1 || got.Responses[0].Status != "HTTP/1.1 404 Not Found" || strings.Contains(raw, "BEGIN:VCARD") {
		t.Fatalf("a multiget reached a hidden Address Book: %s", raw)
	}
	for _, collection := range f.connection(t).Collections {
		if collection.DAVExposed != (collection.Name == "Archive") {
			t.Fatalf("only Archive should still be exposed: %+v", collection)
		}
	}
	f.provider.put("people", "jo.vcf", appleCard("6f1f4a32-0000-4000-8000-0000000000e4", "Jo"))
	f.syncNow(t, "succeeded")
	if f.contacts(t, f.people)["Jo"].ID == "" {
		t.Fatal("a hidden Address Book stopped syncing")
	}
}

// TestDAVExposureForwardUpgradeHTTP checks that the upgrade keeps local
// Address Books visible to native clients and hides existing mirrors.
func TestDAVExposureForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "dav_exposed_address_books")
	dir := t.TempDir()
	f := newDAVFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	ws := f.Alice.WorkspaceID
	const connection = "syc_00000000-0000-7000-8000-000000000001"
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'caldav', 'ready')`, connection, ws)
	exec(`INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher)
		VALUES (?, 'generic', 'alice', 'https://dav.example.test/', 'https://dav.example.test', 'basic', '')`, connection)
	const local, mirror = "abk_00000000-0000-7000-8000-000000000001", "abk_00000000-0000-7000-8000-000000000002"
	exec(`INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Local', 'local')`, local, ws)
	exec(`INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id, read_only) VALUES (?, ?, 'Mirror', 'mirror', ?, 0)`, mirror, ws, connection)
	exec(`INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_writable, read_only, address_book_id)
		VALUES ('dco_00000000-0000-7000-8000-000000000001', ?, ?, 'contacts', 'https://dav.example.test/mirror/', 'Mirror', 1, 0, ?)`, connection, ws, mirror)
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	books := listAddressBooks(t, davConnectFixture{davFixture: f})
	if !books[local].DAVExposed || books[mirror].DAVExposed || books[mirror].SyncConnectionID != connection {
		t.Fatalf("upgraded books: %+v", books)
	}
	cards := newCardDAVClient(t, f, f.AliceCookie, "")
	// The local books are the one the Workspace started with and "Local".
	if got := davChildren(t, cards.davFixtureClient, cards.contacts); !slices.Equal(got, []string{cards.contacts + "contacts/", cards.contacts + "local/"}) {
		t.Fatalf("native CardDAV after the upgrade should list only the local books: %v", got)
	}
	cards.call(t, "PROPFIND", cards.contacts+"mirror/", "", map[string]string{"Depth": "0"}, 404)
	listed := listConnections(t, f, f.AliceCookie)
	if len(listed) != 1 || len(listed[0].Collections) != 1 || listed[0].Collections[0].DAVExposed {
		t.Fatalf("the mirror's collection should report it hidden: %+v", listed)
	}
}

// TestCardDAVStartupRepairSyncCollectionHTTP verifies that upgrading from
// before the one-time CardDAV UID repair marker runs the startup repair across
// both local and Google-mirrored Address Books, delivers updated bare-UID
// person cards and exact Apple group member references over incremental
// CardDAV sync-collection using the pre-repair sync-token, leaves DAV-PUT and
// opaque cards untouched, queues zero outbound pushes, and does not re-run on
// subsequent restarts.
func TestCardDAVStartupRepairSyncCollectionHTTP(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	previous := testutil.MigrationsBefore(t, "carddav_uid_repair_marker")
	dir := t.TempDir()
	f := newDAVFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	ws := f.Alice.WorkspaceID

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := f.TI.DB.Writer().ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}

	// Seed a local Address Book with pre-repair person cards (including an
	// imported contact whose contactID != uid, a legacy cnt_ card, a DAV-PUT
	// uppercase iOS card, and an opaque non-UUID card) and an Apple-style group.
	const localBookID = "abk_00000000-0000-7000-8000-000000000201"
	exec(`INSERT INTO address_books (id, workspace_id, name, slug, dav_exposed) VALUES (?, ?, 'Repair Local', 'repair-local', 1)`, localBookID, ws)

	const localImportedContactID = "cnt_019a0000-0000-7000-8000-000000000201"
	const localImportedUUID = "019a0000-0000-7000-8000-000000000299" // intentionally != substr(id, 5)
	const localLegacyCntUUID = "019a0000-0000-7000-8000-000000000202"
	const localLegacyCntID = "cnt_" + localLegacyCntUUID
	const localIOSUpperRaw = "D1E2F3A4-B5C6-4789-ABCD-0123456789AB"
	const localIOSUpperNorm = "d1e2f3a4-b5c6-4789-abcd-0123456789ab"
	const localIOSUpperID = "cnt_019a0000-0000-7000-8000-000000000203"
	const localOpaqueID = "cnt_019a0000-0000-7000-8000-000000000204"
	const localGroupID = "cgr_019a0000-0000-7000-8000-000000000210"

	localImportedCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:" + localImportedUUID + "\r\nFN:Ada Imported\r\nN:Imported;Ada;;;\r\nEND:VCARD\r\n"
	localLegacyCntCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:cnt_" + localLegacyCntUUID + "\r\nFN:Alan Legacy\r\nN:Legacy;Alan;;;\r\nEND:VCARD\r\n"
	localIOSUpperCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + localIOSUpperRaw + "\r\nFN:iOS Upper\r\nN:Upper;iOS;;;\r\nEND:VCARD\r\n"
	localOpaqueCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:imp-person-1\r\nFN:Opaque Local\r\nN:Local;Opaque;;;\r\nEND:VCARD\r\n"
	localGroupCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"UID:" + localGroupID,
		"FN:Local Crew",
		"N:Local Crew;;;;",
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:" + localImportedUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:cnt_" + localLegacyCntUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + localIOSUpperNorm,
		"X-ADDRESSBOOKSERVER-MEMBER:imp-person-1",
		"END:VCARD",
		"",
	}, "\r\n")

	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, 'Ada', 'Imported', '', ?, ?)`,
		localImportedContactID, ws, localBookID, localImportedCard, localImportedUUID)
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, 'Alan', 'Legacy', '', ?, ?)`,
		localLegacyCntID, ws, localBookID, localLegacyCntCard, localLegacyCntUUID)
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid, dav_name) VALUES (?, ?, ?, 'iOS', 'Upper', '', ?, ?, 'ios-upper.vcf')`,
		localIOSUpperID, ws, localBookID, localIOSUpperCard, localIOSUpperNorm)
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, 'Opaque', 'Local', '', ?, 'imp-person-1')`,
		localOpaqueID, ws, localBookID, localOpaqueCard)
	exec(`INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card) VALUES (?, ?, ?, ?, 'Local Crew', ?)`,
		localGroupID, ws, localBookID, localGroupID, localGroupCard)
	for _, memberUID := range []string{localImportedUUID, localLegacyCntUUID, localIOSUpperNorm, "imp-person-1"} {
		exec(`INSERT INTO contact_group_members (group_id, member_uid) VALUES (?, ?)`, localGroupID, memberUID)
	}

	// Seed an exposed Google-mirrored Address Book with pre-repair Google person + group cards.
	const googleConnID = "syc_00000000-0000-7000-8000-000000000202"
	const googleBookID = "abk_00000000-0000-7000-8000-000000000202"
	const googleColID = "dco_00000000-0000-7000-8000-000000000202"
	const googlePersonID = "cnt_019a0000-0000-7000-8000-000000000221"
	const googleUpperID = "cnt_019a0000-0000-7000-8000-000000000222"
	const googleGroupID = "cgr_019a0000-0000-7000-8000-000000000223"
	googlePersonBareUID := providersync.GoogleUID("people/c1")
	googleGroupBareUID := providersync.GoogleUID("contactGroups/g1")
	const googleUpperRawUID = "E1F2A3B4-C5D6-4789-ABCD-0123456789AB"
	const googleUpperNormUID = "e1f2a3b4-c5d6-4789-abcd-0123456789ab"

	googlePersonCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:" + googlePersonBareUID + "\r\nFN:Google Ada\r\nN:Ada;Google;;;\r\nX-GOOGLE-RESOURCE:people/c1\r\nEND:VCARD\r\n"
	googleUpperCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + googleUpperRawUID + "\r\nFN:Google Upper\r\nN:Upper;Google;;;\r\nX-GOOGLE-RESOURCE:people/c2\r\nEND:VCARD\r\n"
	googleGroupCard := strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"UID:urn:uuid:" + googleGroupBareUID,
		"FN:Google Team",
		"N:Google Team;;;;",
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + googlePersonBareUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + googleUpperNormUID,
		"X-GOOGLE-RESOURCE:contactGroups/g1",
		"END:VCARD",
		"",
	}, "\r\n")

	exec(`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'google', 'reauthorization_required')`, googleConnID, ws)
	exec(`INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, credential_cipher)
		VALUES (?, 'google', 'alice@gmail.test', 'https://google.example.test/calendar/v3/', 'https://google.example.test', 'oauth2', '')`, googleConnID)
	exec(`INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id, read_only, dav_exposed) VALUES (?, ?, 'Google Contacts', 'google-contacts', ?, 1, 1)`,
		googleBookID, ws, googleConnID)
	exec(`INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_writable, read_only, address_book_id)
		VALUES (?, ?, ?, 'contacts', 'https://google.example.test/people/v1/people/me/connections', 'Google Contacts', 1, 1, ?)`, googleColID, googleConnID, ws, googleBookID)
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, 'Google', 'Ada', '', ?, ?)`,
		googlePersonID, ws, googleBookID, googlePersonCard, googlePersonBareUID)
	exec(`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, 'Google', 'Upper', '', ?, ?)`,
		googleUpperID, ws, googleBookID, googleUpperCard, googleUpperNormUID)
	exec(`INSERT INTO contact_groups (id, workspace_id, address_book_id, uid, name, card) VALUES (?, ?, ?, ?, 'Google Team', ?)`,
		googleGroupID, ws, googleBookID, googleGroupBareUID, googleGroupCard)
	for _, memberUID := range []string{googlePersonBareUID, googleUpperNormUID} {
		exec(`INSERT INTO contact_group_members (group_id, member_uid) VALUES (?, ?)`, googleGroupID, memberUID)
	}

	// Capture pre-repair CardDAV sync-tokens for both Address Books.
	cards := newCardDAVClient(t, f, f.AliceCookie, "")
	localPath := cards.contacts + "repair-local/"
	googlePath := cards.contacts + "google-contacts/"
	localPreToken := cards.sync(t, localPath, "", "").Token
	googlePreToken := cards.sync(t, googlePath, "", "").Token
	if localPreToken == "" || googlePreToken == "" {
		t.Fatalf("expected non-empty pre-repair sync tokens: local=%q google=%q", localPreToken, googlePreToken)
	}

	// Close pre-migration Instance and restart with full MigrationsFS (runs
	// marker migration + one-time startup repair).
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	cards.ti = f.TI

	// Marker is now "done" and zero outbound pushes were queued.
	marker, err := f.TI.DB.Queries().GetSetting(ctx, contacts.CardDAVUIDRepairMarkerKey)
	if err != nil {
		t.Fatalf("read repair marker: %v", err)
	}
	if marker.Value != "done" {
		t.Fatalf("repair marker = %q, want done", marker.Value)
	}
	var pushCount int
	if err := f.TI.DB.Reader().QueryRowContext(ctx, `SELECT count(*) FROM dav_pushes`).Scan(&pushCount); err != nil {
		t.Fatal(err)
	}
	if pushCount != 0 {
		t.Fatalf("dav_pushes after startup repair = %d, want 0", pushCount)
	}

	// Incremental CardDAV sync-collection from pre-repair token delivers ONLY
	// the repaired cards in the local Address Book (leaving DAV-PUT & opaque cards out).
	_, localRaw := cards.call(t, "REPORT", localPath, cardSyncReport(localPreToken, cardDataProps, ""), nil, 207)
	localDelta := map[string]string{}
	for _, resp := range readCardMultistatus(t, localRaw).Responses {
		card := strings.ReplaceAll(strings.ReplaceAll(resp.props(t).Card, "\r\n", "\n"), "\n", "\r\n")
		localDelta[resp.Href] = card
	}
	wantLocalHrefs := []string{
		localPath + localImportedContactID + ".vcf",
		localPath + localLegacyCntID + ".vcf",
		localPath + localGroupID + ".vcf",
	}
	if len(localDelta) != len(wantLocalHrefs) {
		t.Fatalf("local incremental sync returned %d cards, want %d: %v", len(localDelta), len(wantLocalHrefs), localDelta)
	}
	if got := contacts.CardRawUID(localDelta[localPath+localImportedContactID+".vcf"]); got != localImportedUUID {
		t.Fatalf("local imported person UID = %q, want bare %q", got, localImportedUUID)
	}
	if got := contacts.CardRawUID(localDelta[localPath+localLegacyCntID+".vcf"]); got != localLegacyCntUUID {
		t.Fatalf("local legacy cnt_ person UID = %q, want bare %q", got, localLegacyCntUUID)
	}
	assertContains(t, localDelta[localPath+localGroupID+".vcf"],
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+localImportedUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+localLegacyCntUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+localIOSUpperRaw,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:imp-person-1",
	)

	// Incremental CardDAV sync-collection from pre-repair token delivers ONLY
	// the repaired Google person + group cards (leaving already-bare uppercase untouched).
	_, googleRaw := cards.call(t, "REPORT", googlePath, cardSyncReport(googlePreToken, cardDataProps, ""), nil, 207)
	googleDelta := map[string]string{}
	for _, resp := range readCardMultistatus(t, googleRaw).Responses {
		card := strings.ReplaceAll(strings.ReplaceAll(resp.props(t).Card, "\r\n", "\n"), "\n", "\r\n")
		googleDelta[resp.Href] = card
	}
	if len(googleDelta) != 2 {
		t.Fatalf("google incremental sync returned %d cards, want 2: %v", len(googleDelta), googleDelta)
	}
	if got := contacts.CardRawUID(googleDelta[googlePath+googlePersonID+".vcf"]); got != googlePersonBareUID {
		t.Fatalf("google person UID = %q, want bare %q", got, googlePersonBareUID)
	}
	assertContains(t, googleDelta[googlePath+googleGroupID+".vcf"],
		"UID:"+googleGroupBareUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+googlePersonBareUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+googleUpperRawUID,
		"X-GOOGLE-RESOURCE:contactGroups/g1",
	)

	// Restarting a third time does not bump dav_revision (one-time marker is done).
	var localRevBeforeRestart, googleRevBeforeRestart int64
	if err := f.TI.DB.Reader().QueryRowContext(ctx, `SELECT dav_revision FROM address_books WHERE id = ?`, localBookID).Scan(&localRevBeforeRestart); err != nil {
		t.Fatal(err)
	}
	if err := f.TI.DB.Reader().QueryRowContext(ctx, `SELECT dav_revision FROM address_books WHERE id = ?`, googleBookID).Scan(&googleRevBeforeRestart); err != nil {
		t.Fatal(err)
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	var localRevAfterRestart, googleRevAfterRestart int64
	if err := f.TI.DB.Reader().QueryRowContext(ctx, `SELECT dav_revision FROM address_books WHERE id = ?`, localBookID).Scan(&localRevAfterRestart); err != nil {
		t.Fatal(err)
	}
	if err := f.TI.DB.Reader().QueryRowContext(ctx, `SELECT dav_revision FROM address_books WHERE id = ?`, googleBookID).Scan(&googleRevAfterRestart); err != nil {
		t.Fatal(err)
	}
	if localRevAfterRestart != localRevBeforeRestart || googleRevAfterRestart != googleRevBeforeRestart {
		t.Fatalf("restart bumped dav_revision: local %d->%d google %d->%d",
			localRevBeforeRestart, localRevAfterRestart, googleRevBeforeRestart, googleRevAfterRestart)
	}
}
