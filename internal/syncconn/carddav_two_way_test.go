package syncconn_test

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

// friendsUID is the Apple-style group card in the People book.
const friendsUID = "6f1f4a32-0000-4000-8000-0000000000dd"

// appleCard is a person card in the vCard 3.0 form iCloud stores.
func appleCard(uid, name string, extra ...string) string {
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + name + "\r\nN:" + name + ";;;;\r\n" +
		strings.Join(extra, "") + "END:VCARD\r\n"
}

// cardTwoWayFixture mirrors two writable provider Address Books: People
// holds vCard 3.0 cards and an Apple group, Work holds vCard 4.0 cards and a
// KIND:group card.
type cardTwoWayFixture struct {
	twoWayFixture
	people, work string // local Address Book IDs
}

func newCardTwoWayFixture(t *testing.T) cardTwoWayFixture {
	t.Helper()
	return connectCardTwoWay(t, newDAVConnectFixture(t))
}

func connectCardTwoWay(t *testing.T, f davConnectFixture) cardTwoWayFixture {
	t.Helper()
	f.provider.addCollection("home", "Home", "#AA3300")
	f.provider.addBook("people", "People")
	f.provider.addBook("work", "Work")
	f.provider.put("people", "ada.vcf", appleCard(adaUID, "Ada", "X-PROVIDER-NOTE:keep me\r\n"))
	f.provider.put("people", "bob.vcf", appleCard(bobUID, "Bob"))
	f.provider.put("people", "carol.vcf", appleCard(carolUID, "Carol", "EMAIL:carol@example.test\r\n"))
	f.provider.put("people", "friends.vcf", appleGroup(friendsUID, "Friends", adaUID))
	f.provider.put("work", "dave.vcf", providerCard(daveUID, "Dave"))
	f.provider.put("work", "team.vcf", providerGroup(hikersUID, "Team", daveUID))
	awaitSyncJob(t, f.syncFixture, f.connectAll(t, f.account(davProviderPassword), f.discoverAll(t, f.account(davProviderPassword))), "succeeded")
	books := listAddressBooks(t, f)
	for _, name := range []string{"People", "Work"} {
		collection := f.collection(t, name)
		if !collection.Writable || !collection.RemoteWritable || collection.ReadOnly || !books[collection.AddressBookID].Writable {
			t.Fatalf("a writable provider Address Book should be editable: %+v %+v", collection, books[collection.AddressBookID])
		}
	}
	return cardTwoWayFixture{
		twoWayFixture: twoWayFixture{davConnectFixture: f, connectionID: f.connection(t).ID},
		people:        f.collection(t, "People").AddressBookID, work: f.collection(t, "Work").AddressBookID,
	}
}

func (f cardTwoWayFixture) bookETag(t *testing.T, slug, member string) string {
	t.Helper()
	object, ok := f.provider.object(slug, member)
	if !ok {
		t.Fatalf("the provider has no %s/%s", slug, member)
	}
	return object.etag
}

func (f cardTwoWayFixture) contacts(t *testing.T, bookID string) map[string]bookContact {
	t.Helper()
	return contactsByName(t, f.davConnectFixture, bookID)
}

func (f cardTwoWayFixture) group(t *testing.T, bookID, name string) groupDocument {
	t.Helper()
	for _, group := range bookGroups(t, f.syncFixture, bookID) {
		if group.Name == name {
			return group
		}
	}
	t.Fatalf("no Contact Group %q", name)
	return groupDocument{}
}

func (f cardTwoWayFixture) create(t *testing.T, bookID, name string) bookContact {
	t.Helper()
	resp, body := f.post(t, addressBooksPath+"/"+bookID+"/contacts", map[string]string{"first_name": name})
	apiclient.AssertStatus(t, resp, body, 201, "")
	return apiclient.Decode[bookContact](t, body)
}

func (f cardTwoWayFixture) editContact(t *testing.T, contact bookContact, fields any) bookContact {
	t.Helper()
	return apiclient.Decode[bookContact](t, f.change(t, http.MethodPatch, contactsPath+"/"+contact.ID, contact.ETag, fields, 200, ""))
}

func (f cardTwoWayFixture) createGroup(t *testing.T, bookID, name string) groupDocument {
	t.Helper()
	resp, body := f.post(t, addressBooksPath+"/"+bookID+"/groups", map[string]string{"name": name})
	apiclient.AssertStatus(t, resp, body, 201, "")
	return apiclient.Decode[groupDocument](t, body)
}

func (f cardTwoWayFixture) cardOf(t *testing.T, contactID string) string {
	t.Helper()
	card, _ := rawContactVCard(t, f.syncFixture, contactID)
	return card
}

func sorted(items ...string) []string {
	slices.Sort(items)
	return items
}

func bookMembers(f cardTwoWayFixture, slug string) []string {
	return sorted(f.provider.members(slug)...)
}

func assertCardWrite(t *testing.T, got davProviderWrite, method, ifMatch, ifNoneMatch string, status int) {
	t.Helper()
	if got.Method != method || got.IfMatch != ifMatch || got.IfNoneMatch != ifNoneMatch || got.Status != status {
		t.Fatalf("provider received %s %s If-Match=%q If-None-Match=%q (%d), want %s If-Match=%q If-None-Match=%q (%d)",
			got.Method, got.Member, got.IfMatch, got.IfNoneMatch, got.Status, method, ifMatch, ifNoneMatch, status)
	}
	if method == http.MethodPut && !strings.HasPrefix(got.ContentType, "text/vcard") {
		t.Fatalf("card upload sent as %q", got.ContentType)
	}
}

// TestCardDAVTwoWayPushHTTP checks that Contact and Contact Group creates,
// edits, membership changes and deletes reach the provider as conditional
// writes in the book's own format, and that the next sync changes nothing.
func TestCardDAVTwoWayPushHTTP(t *testing.T) {
	t.Parallel()
	f := newCardTwoWayFixture(t)
	listed := f.contacts(t, f.people)
	ada, bob := listed["Ada"], listed["Bob"]
	dave := f.contacts(t, f.work)["Dave"]

	// A new Contact takes the book's vCard 3.0 and a fresh member URL.
	erin := f.create(t, f.people, "Erin")
	f.awaitIdle(t)
	member := erin.ID + ".vcf"
	write := f.lastWrite(t, member)
	assertCardWrite(t, write, http.MethodPut, "", "*", 201)
	if card := f.cardOf(t, erin.ID); write.Body != card {
		t.Fatalf("the provider did not receive the saved card:\n%s\nwant:\n%s", write.Body, card)
	}
	assertContains(t, write.Body, "VERSION:3.0", "FN:Erin", "UID:"+strings.TrimPrefix(erin.ID, "cnt_"))
	if strings.Contains(write.Body, "UID:urn:uuid:") {
		t.Fatalf("new Contact should push bare UID without urn:uuid::\n%s", write.Body)
	}
	// A new Contact in the vCard 4.0 book stays 4.0 and carries bare UID.
	fay := f.create(t, f.work, "Fay")
	f.awaitIdle(t)
	assertCardWrite(t, f.lastWrite(t, fay.ID+".vcf"), http.MethodPut, "", "*", 201)
	assertContains(t, f.lastWrite(t, fay.ID+".vcf").Body, "VERSION:4.0", "FN:Fay", "UID:"+strings.TrimPrefix(fay.ID, "cnt_"))
	if strings.Contains(f.lastWrite(t, fay.ID+".vcf").Body, "UID:urn:uuid:") {
		t.Fatalf("new vCard 4.0 Contact should push bare UID without urn:uuid::\n%s", f.lastWrite(t, fay.ID+".vcf").Body)
	}

	// An edit is conditional on the version Outpost read and keeps the
	// provider's own fields.
	adaTag := f.bookETag(t, "people", "ada.vcf")
	ada = f.editContact(t, ada, map[string]string{"first_name": "Ada", "last_name": "Byron"})
	f.awaitIdle(t)
	write = f.lastWrite(t, "ada.vcf")
	assertCardWrite(t, write, http.MethodPut, adaTag, "", 204)
	assertContains(t, write.Body, "VERSION:3.0", "FN:Ada Byron", "X-PROVIDER-NOTE:keep me")

	// Named groups take each book's group style.
	hikers := f.createGroup(t, f.people, "Hikers")
	builders := f.createGroup(t, f.work, "Builders")
	f.awaitIdle(t)
	write = f.lastWrite(t, hikers.ID+".vcf")
	assertCardWrite(t, write, http.MethodPut, "", "*", 201)
	assertContains(t, write.Body, "VERSION:3.0", "X-ADDRESSBOOKSERVER-KIND:group", "FN:Hikers")
	write = f.lastWrite(t, builders.ID+".vcf")
	assertCardWrite(t, write, http.MethodPut, "", "*", 201)
	assertContains(t, write.Body, "VERSION:4.0", "KIND:group", "FN:Builders")
	if strings.Contains(write.Body, "X-ADDRESSBOOKSERVER") {
		t.Fatalf("a KIND:group book received an Apple group:\n%s", write.Body)
	}

	// Membership changes rewrite the group card in its own style.
	friends := f.group(t, f.people, "Friends")
	friendsTag, buildersTag := f.bookETag(t, "people", "friends.vcf"), f.bookETag(t, "work", builders.ID+".vcf")
	f.change(t, http.MethodPatch, contactGroupsPath+"/"+friends.ID, friends.ETag, map[string][]string{"add_contact_ids": {bob.ID}}, 200, "")
	f.change(t, http.MethodPatch, contactGroupsPath+"/"+builders.ID, builders.ETag, map[string][]string{"add_contact_ids": {dave.ID}}, 200, "")
	f.awaitIdle(t)
	write = f.lastWrite(t, "friends.vcf")
	assertCardWrite(t, write, http.MethodPut, friendsTag, "", 204)
	assertContains(t, write.Body, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+adaUID, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+bobUID)
	write = f.lastWrite(t, builders.ID+".vcf")
	assertCardWrite(t, write, http.MethodPut, buildersTag, "", 204)
	if !strings.Contains(write.Body, "\r\nMEMBER:urn:uuid:"+daveUID+"\r\n") || strings.Contains(write.Body, "X-ADDRESSBOOKSERVER") {
		t.Fatalf("a KIND:group membership change was not written as MEMBER:\n%s", write.Body)
	}
	if got := memberships(t, f.davConnectFixture, bob.ID); len(got.Items) != 1 || got.Items[0].ID != friends.ID {
		t.Fatalf("Bob should be a Friend: %+v", got)
	}

	// Deleting a Contact removes it from its groups and from the provider.
	bob = f.contacts(t, f.people)["Bob"]
	friendsTag, bobTag := f.bookETag(t, "people", "friends.vcf"), f.bookETag(t, "people", "bob.vcf")
	f.change(t, http.MethodDelete, contactsPath+"/"+bob.ID, bob.ETag, nil, 204, "")
	f.awaitIdle(t)
	assertCardWrite(t, f.lastWrite(t, "bob.vcf"), http.MethodDelete, bobTag, "", 204)
	write = f.lastWrite(t, "friends.vcf")
	assertCardWrite(t, write, http.MethodPut, friendsTag, "", 204)
	if strings.Contains(write.Body, bobUID) || !strings.Contains(write.Body, adaUID) {
		t.Fatalf("the group card still lists the deleted Contact:\n%s", write.Body)
	}
	hikers = f.group(t, f.people, "Hikers")
	hikersTag := f.bookETag(t, "people", hikers.ID+".vcf")
	f.change(t, http.MethodDelete, contactGroupsPath+"/"+hikers.ID, hikers.ETag, nil, 204, "")
	f.awaitIdle(t)
	assertCardWrite(t, f.lastWrite(t, hikers.ID+".vcf"), http.MethodDelete, hikersTag, "", 204)
	if got := bookMembers(f, "people"); !slices.Equal(got, sorted("ada.vcf", "carol.vcf", member, "friends.vcf")) {
		t.Fatalf("provider members after the changes: %v", got)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 0 || connection.Detail != "" {
		t.Fatalf("finished uploads still counted: %+v", connection)
	}

	// Pulling again finds Outpost's own versions and changes nothing.
	writes := len(f.provider.written())
	before, groups := f.contacts(t, f.people), bookGroups(t, f.syncFixture, f.people)
	f.syncNow(t, "succeeded")
	after := f.contacts(t, f.people)
	if len(after) != 3 || len(f.provider.written()) != writes || !slices.Equal(bookGroups(t, f.syncFixture, f.people), groups) {
		t.Fatalf("the sync after uploading changed or duplicated cards: %+v", after)
	}
	for name, contact := range before {
		if after[name] != contact {
			t.Fatalf("the sync changed %s: %+v -> %+v", name, contact, after[name])
		}
	}
	if ids := searchIDs(t, f.davConnectFixture, "byron"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search lost the edited Contact: %v", ids)
	}
	if ids := searchIDs(t, f.davConnectFixture, "erin"); !slices.Equal(ids, []string{erin.ID}) {
		t.Fatalf("search lost the new Contact: %v", ids)
	}
	if ids := searchIDs(t, f.davConnectFixture, "bob"); len(ids) != 0 {
		t.Fatalf("a deleted Contact is still searchable: %v", ids)
	}

	deltas := contactDelta(t, f.syncFixture, 0)
	for _, item := range []struct{ id, op string }{
		{erin.ID, "upsert"}, {ada.ID, "upsert"}, {bob.ID, "delete"}, {friends.ID, "upsert"}, {hikers.ID, "delete"}, {builders.ID, "upsert"},
	} {
		if !slices.ContainsFunc(deltas.Items, func(d httpapi.SyncChangeItem) bool { return d.ResourceID == item.id && d.Op == item.op }) {
			t.Errorf("missing shared Contacts change %s %s", item.op, item.id)
		}
	}

	// A synced mirror holding a kept-back colliding row (contacts.uid =
	// "urn:uuid:imp-sync-clash" alongside bare "imp-sync-clash") updates its
	// own row in place on remote edits without deleting itself or overwriting
	// the bare-UID sibling.
	const clashBare = "imp-sync-clash"
	const clashURN = "urn:uuid:" + clashBare
	f.provider.put("people", "clash-bare.vcf", appleCard(clashBare, "Clash Bare"))
	f.syncNow(t, "succeeded")
	bareRow := f.contacts(t, f.people)["Clash Bare"]
	if bareRow.ID == "" {
		t.Fatal("Clash Bare did not sync")
	}
	// Seed the second remote href + kept-back local row that survived collision-safe migration.
	urnCardV1 := appleCard(clashURN, "Clash URN")
	f.provider.put("people", "clash-urn.vcf", urnCardV1)
	urnTagV1 := f.bookETag(t, "people", "clash-urn.vcf")
	urnID := id.MustNew(id.PrefixContact)
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, 'Clash URN', '', '', ?, ?)`,
		urnID, f.Alice.WorkspaceID, f.people, urnCardV1, clashURN); err != nil {
		t.Fatal(err)
	}
	peopleCollID := f.collection(t, "People").ID
	var bareHref string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT href FROM dav_cards WHERE collection_id = ? AND contact_id = ?`, peopleCollID, bareRow.ID).Scan(&bareHref); err != nil {
		t.Fatal(err)
	}
	urnHref := strings.Replace(bareHref, "clash-bare.vcf", "clash-urn.vcf", 1)
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO dav_cards (collection_id, href, etag, kind, contact_id) VALUES (?, ?, ?, 'contact', ?)`,
		peopleCollID, urnHref, urnTagV1, urnID); err != nil {
		t.Fatal(err)
	}
	// Update the remote urn:uuid: card; both contacts must survive intact.
	f.provider.put("people", "clash-urn.vcf", appleCard(clashURN, "Clash URN Updated"))
	f.syncNow(t, "succeeded")
	afterClash := f.contacts(t, f.people)
	if afterClash["Clash Bare"].ID != bareRow.ID || afterClash["Clash URN Updated"].ID != urnID {
		t.Fatalf("remote update on kept-back colliding contact lost or overwrote a sibling: %+v (want bare=%s, urn=%s)", afterClash, bareRow.ID, urnID)
	}
}

// TestCardDAVTwoWayMoveMergeImportHTTP checks what the provider receives when
// Contacts move in and out of a synced book, merge, or are updated by an
// import, including a partial failure and both retry paths.
func TestCardDAVTwoWayMoveMergeImportHTTP(t *testing.T) {
	t.Parallel()
	f := newCardTwoWayFixture(t)
	mine := createAddressBookFor(t, f.syncFixture, f.AliceCookie, "Mine")
	listed := f.contacts(t, f.people)
	ada, bob, carol := listed["Ada"], listed["Bob"], listed["Carol"]

	// Moving out deletes the card from the provider and drops it from the
	// provider's group card.
	adaTag, friendsTag := f.bookETag(t, "people", "ada.vcf"), f.bookETag(t, "people", "friends.vcf")
	f.change(t, http.MethodPost, addressBooksPath+"/"+f.people+"/contacts/bulk", "", contactBatch{
		Action: "move", DestinationBookID: mine.ID, Contacts: []selectedContact{{ada.ID, ada.ETag}},
	}, 200, "")
	f.awaitIdle(t)
	assertCardWrite(t, f.lastWrite(t, "ada.vcf"), http.MethodDelete, adaTag, "", 204)
	write := f.lastWrite(t, "friends.vcf")
	assertCardWrite(t, write, http.MethodPut, friendsTag, "", 204)
	if strings.Contains(write.Body, adaUID) {
		t.Fatalf("the group card still lists the moved Contact:\n%s", write.Body)
	}
	moved := f.contacts(t, mine.ID)["Ada"]
	if moved.ID != ada.ID || !strings.Contains(f.cardOf(t, ada.ID), "X-PROVIDER-NOTE:keep me") {
		t.Fatalf("the moved Contact lost its identity or fields: %+v", moved)
	}
	// Edits in the local book stay local.
	writes := len(f.provider.written())
	f.editContact(t, moved, map[string]string{"first_name": "Ada", "last_name": "Local"})
	f.awaitIdle(t)
	if len(f.provider.written()) != writes {
		t.Fatal("an edit in a local Address Book reached the provider")
	}

	// Moving in uploads the card in the destination's vCard 3.0.
	zed := selectContact(t, f.syncFixture, addressBooksPath+"/"+mine.ID, "Zed")
	if card := f.cardOf(t, zed.ID); !strings.Contains(card, "VERSION:4.0\r\n") {
		t.Fatalf("a local Contact should start as vCard 4.0:\n%s", card)
	}
	f.change(t, http.MethodPost, addressBooksPath+"/"+mine.ID+"/contacts/bulk", "", contactBatch{
		Action: "move", DestinationBookID: f.people, Contacts: []selectedContact{zed},
	}, 200, "")
	f.awaitIdle(t)
	write = f.lastWrite(t, zed.ID+".vcf")
	assertCardWrite(t, write, http.MethodPut, "", "*", 201)
	assertContains(t, write.Body, "VERSION:3.0", "FN:Zed")
	if card := f.cardOf(t, zed.ID); card != write.Body {
		t.Fatalf("the moved card differs from the upload:\n%s\nwant:\n%s", card, write.Body)
	}

	// A merge uploads the survivor and deletes the others.
	bobTag, carolTag := f.bookETag(t, "people", "bob.vcf"), f.bookETag(t, "people", "carol.vcf")
	f.change(t, http.MethodPost, addressBooksPath+"/"+f.people+contactMergeSuffix, "", mergeRequest{
		SurvivorID: bob.ID, Confirmed: true, Contacts: []mergeSelection{{bob.ID, bob.ETag}, {carol.ID, carol.ETag}},
	}, 200, "")
	f.awaitIdle(t)
	assertCardWrite(t, f.lastWrite(t, "carol.vcf"), http.MethodDelete, carolTag, "", 204)
	write = f.lastWrite(t, "bob.vcf")
	assertCardWrite(t, write, http.MethodPut, bobTag, "", 204)
	if !strings.Contains(write.Body, "carol@example.test") || !strings.Contains(write.Body, "VERSION:3.0\r\n") {
		t.Fatalf("the survivor upload lacks the merged details:\n%s", write.Body)
	}

	// Update existing rewrites the imported vCard 4.0 card in the book's 3.0.
	bobTag = f.bookETag(t, "people", "bob.vcf")
	resp, body := f.post(t, contactsPath+"/import", map[string]string{
		"address_book_id": f.people, "duplicate_policy": "update",
		"vcard": providerCard(bobUID, "Bob", "EMAIL:bob@example.test\r\n", "BDAY:19900102\r\n"),
	})
	apiclient.AssertStatus(t, resp, body, 202, "")
	f.awaitJobRow(t, apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body).JobID)
	f.awaitIdle(t)
	write = f.lastWrite(t, "bob.vcf")
	assertCardWrite(t, write, http.MethodPut, bobTag, "", 204)
	assertContains(t, write.Body, "VERSION:3.0", "BDAY:1990-01-02")
	if !strings.Contains(write.Body, "bob@example.test") || f.contacts(t, f.people)["Bob"].ID != bob.ID {
		t.Fatalf("the import did not update Bob in place:\n%s", write.Body)
	}
	if ids := searchIDs(t, f.davConnectFixture, "bob@example.test"); !slices.Equal(ids, []string{bob.ID}) {
		t.Fatalf("search does not see the imported details: %v", ids)
	}
	if got := bookMembers(f, "people"); !slices.Equal(got, sorted("bob.vcf", "friends.vcf", zed.ID+".vcf")) {
		t.Fatalf("provider members after moves and the merge: %v", got)
	}

	// One change fails for now while the other goes through.
	listed = f.contacts(t, f.people)
	bob, zedContact := listed["Bob"], listed["Zed"]
	bobTag = f.bookETag(t, "people", "bob.vcf")
	f.provider.failNext("bob.vcf", http.StatusServiceUnavailable)
	f.editContact(t, bob, map[string]string{"first_name": "Robert", "last_name": "Roe"})
	f.editContact(t, zedContact, map[string]string{"first_name": "Zed", "last_name": "Zebra"})
	f.awaitIdle(t)
	if write := f.lastWrite(t, zed.ID+".vcf"); write.Status != 204 || !strings.Contains(write.Body, "FN:Zed Zebra\r\n") {
		t.Fatalf("the other change did not go through: %+v", write)
	}
	connection := f.connection(t)
	if connection.PendingChanges != 1 || connection.FailedChanges != 1 || !strings.Contains(connection.Detail, "1 change could not be sent") {
		t.Fatalf("the failed upload is not visible: %+v", connection)
	}
	if f.contacts(t, f.people)["Robert Roe"].ID != bob.ID {
		t.Fatal("the failed upload changed the local Contact")
	}

	// Background polling retries it after the backoff.
	job := f.connectionJob(t, f.connectionID)
	f.pollAfter(t, 31*time.Second)
	f.waitJobChange(t, f.connectionID, job)
	f.awaitIdle(t)
	bobWrites := f.writesTo("bob.vcf")
	if last := bobWrites[len(bobWrites)-1]; bobWrites[len(bobWrites)-2].Status != 503 || !strings.Contains(last.Body, "FN:Robert Roe\r\n") {
		t.Fatalf("unexpected provider writes for the retried change: %+v", bobWrites)
	} else {
		assertCardWrite(t, last, http.MethodPut, bobTag, "", 204)
	}
	if connection = f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Detail != "" {
		t.Fatalf("the retried change is still counted: %+v", connection)
	}

	// Sync now skips the remaining backoff.
	f.provider.failNext("bob.vcf", http.StatusServiceUnavailable)
	f.editContact(t, f.contacts(t, f.people)["Robert Roe"], map[string]string{"first_name": "Bobby", "last_name": "Roe"})
	f.awaitIdle(t)
	if f.connection(t).FailedChanges != 1 {
		t.Fatal("the second failure was not recorded")
	}
	f.syncNow(t, "succeeded")
	if write := f.lastWrite(t, "bob.vcf"); write.Status != 204 || !strings.Contains(write.Body, "FN:Bobby Roe\r\n") {
		t.Fatalf("Sync now did not retry the change: %+v", write)
	}
	if connection = f.connection(t); connection.PendingChanges != 0 || len(f.conflicts(t)) != 0 {
		t.Fatalf("Sync now left the change waiting: %+v", connection)
	}
}

// TestCardDAVTwoWayConflictsHTTP races Contact and Contact Group changes
// against provider changes. The provider copy stays live, the local version
// is kept, and Keep remote clears it.
func TestCardDAVTwoWayConflictsHTTP(t *testing.T) {
	t.Parallel()
	f := newCardTwoWayFixture(t)
	f.provider.put("people", "erin.vcf", appleCard("erin@provider", "Erin"))
	f.syncNow(t, "succeeded")
	listed := f.contacts(t, f.people)
	ada, bob, carol, erin := listed["Ada"], listed["Bob"], listed["Carol"], listed["Erin"]
	dave := f.contacts(t, f.work)["Dave"]
	people := f.collection(t, "People")

	race := func(target string, change func()) {
		f.provider.onWrite(func(member, _ string) {
			if member == target {
				f.provider.onWrite(nil)
				change()
			}
		})
	}

	// The provider copy changes between Outpost reading it and uploading.
	race("ada.vcf", func() {
		f.provider.put("people", "ada.vcf", appleCard(adaUID, "Ada by phone", "X-PROVIDER-NOTE:keep me\r\n"))
	})
	f.editContact(t, ada, map[string]string{"first_name": "Ada", "last_name": "Local"})
	f.awaitIdle(t)
	if write := f.lastWrite(t, "ada.vcf"); write.Status != 412 {
		t.Fatalf("a raced upload was not refused: %+v", write)
	}
	if live := f.contacts(t, f.people); live["Ada by phone"].ID != ada.ID || live["Ada Local"].ID != "" {
		t.Fatalf("the provider copy should be live: %+v", live)
	}
	listedConflicts := f.conflicts(t)
	if len(listedConflicts) != 1 || listedConflicts[0].Kind != "contact" || listedConflicts[0].ItemID != ada.ID || listedConflicts[0].EventID != "" ||
		listedConflicts[0].Reason != "changed_remotely" || listedConflicts[0].LocalOp != "put" || listedConflicts[0].Summary != "Ada by phone" ||
		listedConflicts[0].CollectionID != people.ID {
		t.Fatalf("unexpected conflict listing: %+v", listedConflicts)
	}
	raced := f.conflict(t, listedConflicts[0].ID)
	assertContains(t, raced.LocalICalendar, "FN:Ada Local", "X-PROVIDER-NOTE:keep me")
	// The provider copy is kept as the provider sent it.
	if !strings.Contains(raced.RemoteICalendar, "FN:Ada by phone\r\n") {
		t.Fatalf("the provider copy was not kept:\n%s", raced.RemoteICalendar)
	}
	if ids := searchIDs(t, f.davConnectFixture, "phone"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search does not show the provider copy: %v", ids)
	}
	if ids := searchIDs(t, f.davConnectFixture, "local"); len(ids) != 0 {
		t.Fatalf("search shows the refused edit: %v", ids)
	}
	f.syncNow(t, "succeeded")
	if got := f.conflicts(t); len(got) != 1 || got[0].ID != raced.ID {
		t.Fatalf("a later sync changed the conflicts: %+v", got)
	}
	for _, probe := range []string{syncConflictsPath + "/" + raced.ID, connectionsPath + "/" + f.connectionID + "/conflicts"} {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, probe, nil, f.BobCookie, nil)
		apiclient.AssertStatus(t, resp, body, 404, "not_found")
	}

	// The provider deleted the Contact the User edited.
	race("bob.vcf", func() { f.provider.remove("people", "bob.vcf") })
	f.editContact(t, bob, map[string]string{"first_name": "Bob", "last_name": "Local"})
	f.awaitIdle(t)
	// The provider changed the Contact the User deleted: it comes back.
	race("carol.vcf", func() {
		f.provider.put("people", "carol.vcf", appleCard(carolUID, "Carol moved", "EMAIL:carol@example.test\r\n"))
	})
	f.change(t, http.MethodDelete, contactsPath+"/"+carol.ID, carol.ETag, nil, 204, "")
	f.awaitIdle(t)
	// Both sides deleted the same Contact: nothing to resolve.
	race("erin.vcf", func() { f.provider.remove("people", "erin.vcf") })
	f.change(t, http.MethodDelete, contactsPath+"/"+erin.ID, erin.ETag, nil, 204, "")
	f.awaitIdle(t)
	// The provider renamed the group the User renamed.
	friends := f.group(t, f.people, "Friends")
	race("friends.vcf", func() { f.provider.put("people", "friends.vcf", appleGroup(friendsUID, "Friends by phone", adaUID)) })
	f.change(t, http.MethodPatch, contactGroupsPath+"/"+friends.ID, friends.ETag, map[string]string{"name": "Pals"}, 200, "")
	f.awaitIdle(t)

	live := f.contacts(t, f.people)
	back := live["Carol moved"]
	// The Contact the User deleted returns under its old ID, as an Event does.
	if live["Bob Local"].ID != "" || live["Bob"].ID != "" || back.ID != carol.ID || live["Erin"].ID != "" || len(live) != 2 {
		t.Fatalf("conflicts did not keep the provider state: %+v", live)
	}
	if got := f.group(t, f.people, "Friends by phone"); got.ID != friends.ID {
		t.Fatalf("the provider's group copy is not live: %+v", got)
	}
	if ids := searchIDs(t, f.davConnectFixture, "bob"); len(ids) != 0 {
		t.Fatalf("a Contact the provider deleted is still searchable: %v", ids)
	}
	byItem := map[string]httpapi.SyncConflictResource{}
	for _, item := range f.conflicts(t) {
		byItem[item.ItemID] = item
	}
	if len(byItem) != 4 || byItem[""].Reason != "deleted_remotely" || byItem[""].Summary != "Bob Local" || byItem[""].Kind != "contact" ||
		byItem[back.ID].Reason != "changed_remotely" || byItem[back.ID].LocalOp != "delete" || byItem[back.ID].Kind != "contact" ||
		byItem[friends.ID].Kind != "group" || byItem[friends.ID].Summary != "Friends by phone" || byItem[friends.ID].EventID != "" {
		t.Fatalf("unexpected conflicts: %+v", byItem)
	}
	if gone := f.conflict(t, byItem[""].ID); gone.RemoteICalendar != "" || !strings.Contains(gone.LocalICalendar, "FN:Bob Local\r\n") {
		t.Fatalf("the deleted-remotely conflict lost a version: %+v", gone)
	}
	if doc := f.conflict(t, byItem[back.ID].ID); !strings.Contains(doc.LocalICalendar, "FN:Carol\r\n") ||
		!strings.Contains(doc.RemoteICalendar, "FN:Carol moved\r\n") {
		t.Fatalf("the delete conflict lost a version: %+v", doc)
	}
	if doc := f.conflict(t, byItem[friends.ID].ID); !strings.Contains(doc.LocalICalendar, "FN:Pals\r\n") ||
		!strings.Contains(doc.RemoteICalendar, "FN:Friends by phone\r\n") {
		t.Fatalf("the group conflict lost a version: %+v", doc)
	}

	// The provider refuses a change outright.
	f.provider.failNext("dave.vcf", http.StatusForbidden)
	f.editContact(t, dave, map[string]string{"first_name": "Refused", "last_name": "Dave"})
	f.awaitIdle(t)
	var refused httpapi.SyncConflictResource
	for _, item := range f.conflicts(t) {
		if item.Reason == "rejected" {
			refused = item
		}
	}
	if refused.ItemID != dave.ID || refused.Kind != "contact" || !strings.Contains(refused.Detail, "does not allow") ||
		f.contacts(t, f.work)["Dave"].ID != dave.ID {
		t.Fatalf("a refused change should keep the provider copy: %+v", refused)
	}
	if doc := f.conflict(t, refused.ID); !strings.Contains(doc.LocalICalendar, "FN:Refused Dave\r\n") {
		t.Fatalf("the refused edit was not kept: %s", doc.LocalICalendar)
	}
	if connection := f.connection(t); connection.Conflicts != 5 || connection.PendingChanges != 0 {
		t.Fatalf("expected five conflicts and nothing pending: %+v", connection)
	}

	// Keep remote discards the saved versions without touching the provider.
	writes := len(f.provider.written())
	for _, item := range f.conflicts(t) {
		f.change(t, http.MethodPost, syncConflictsPath+"/"+item.ID+"/keep-remote", "", nil, 204, "")
	}
	if got := f.conflicts(t); len(got) != 0 || f.connection(t).Conflicts != 0 || len(f.provider.written()) != writes {
		t.Fatalf("Keep remote left conflicts or wrote to the provider: %+v", got)
	}
}

// TestCardDAVTwoWayReadOnlyHTTP covers the account and Address Book switches
// and a provider that stops granting write access.
func TestCardDAVTwoWayReadOnlyHTTP(t *testing.T) {
	t.Parallel()
	f := newCardTwoWayFixture(t)
	people := f.collection(t, "People")
	readOnly := func(path string, on bool) {
		t.Helper()
		f.change(t, http.MethodPost, path, "", map[string]bool{"read_only": on}, 204, "")
	}
	refused := func() {
		t.Helper()
		ada := f.contacts(t, f.people)["Ada"]
		f.change(t, http.MethodPatch, contactsPath+"/"+ada.ID, ada.ETag, map[string]string{"first_name": "Nope"}, 403, "read_only_address_book")
		f.change(t, http.MethodDelete, contactsPath+"/"+ada.ID, ada.ETag, nil, 403, "read_only_address_book")
		friends := f.group(t, f.people, "Friends")
		f.change(t, http.MethodPatch, contactGroupsPath+"/"+friends.ID, friends.ETag, map[string]string{"name": "Nope"}, 403, "read_only_address_book")
		resp, body := f.post(t, addressBooksPath+"/"+f.people+"/contacts", map[string]string{"first_name": "New"})
		apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
		resp, body = f.post(t, addressBooksPath+"/"+f.people+"/groups", map[string]string{"name": "Locals"})
		apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
		if listAddressBooks(t, f.davConnectFixture)[f.people].Writable || f.collection(t, "People").Writable {
			t.Fatal("the Address Book should be read-only")
		}
	}
	allowed := func() {
		t.Helper()
		if !listAddressBooks(t, f.davConnectFixture)[f.people].Writable || !f.collection(t, "People").Writable {
			t.Fatal("the Address Book should be writable again")
		}
	}

	readOnly(connectionsPath+"/"+f.connectionID+"/read-only", true)
	if !f.connection(t).ReadOnly || listAddressBooks(t, f.davConnectFixture)[f.work].Writable {
		t.Fatal("the account switch should stop every Address Book")
	}
	refused()
	readOnly(connectionsPath+"/"+f.connectionID+"/read-only", false)
	allowed()

	readOnly(syncCollectionsPath+"/"+people.ID+"/read-only", true)
	if got := f.collection(t, "People"); !got.ReadOnly || f.connection(t).ReadOnly || !f.collection(t, "Work").Writable {
		t.Fatalf("the Address Book switch is not shown: %+v", got)
	}
	refused()
	// Turning the account switch off keeps the Address Book's own switch.
	readOnly(connectionsPath+"/"+f.connectionID+"/read-only", true)
	readOnly(connectionsPath+"/"+f.connectionID+"/read-only", false)
	refused()
	readOnly(syncCollectionsPath+"/"+people.ID+"/read-only", false)
	allowed()
	if len(f.provider.written()) != 0 {
		t.Fatal("refused changes reached the provider")
	}

	// The provider takes away write access.
	f.provider.setReadOnly("people")
	f.syncNow(t, "succeeded")
	if got := f.collection(t, "People"); got.RemoteWritable || got.ReadOnly || !f.collection(t, "Work").Writable {
		t.Fatalf("the provider restriction is not shown: %+v", got)
	}
	refused()
	if len(f.provider.written()) != 0 {
		t.Fatal("a change reached a read-only provider Address Book")
	}
}

// TestCardDAVTwoWayDisconnectHTTP removes or keeps a synced Address Book that
// still has a waiting change, a Sync Conflict, or an upload in flight.
func TestCardDAVTwoWayDisconnectHTTP(t *testing.T) {
	t.Parallel()
	preview := func(t *testing.T, f cardTwoWayFixture, path string) (events, people int) {
		t.Helper()
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		got := apiclient.Decode[struct{ Events, Contacts int }](t, body)
		return got.Events, got.Contacts
	}
	// waiting leaves one failed change and one conflict on the People book.
	waiting := func(t *testing.T, f cardTwoWayFixture) {
		t.Helper()
		listed := f.contacts(t, f.people)
		f.provider.failNext("ada.vcf", http.StatusServiceUnavailable)
		f.editContact(t, listed["Ada"], map[string]string{"first_name": "Ada", "last_name": "Waiting"})
		f.provider.failNext("bob.vcf", http.StatusForbidden)
		f.editContact(t, listed["Bob"], map[string]string{"first_name": "Refused", "last_name": "Roe"})
		f.awaitIdle(t)
		if connection := f.connection(t); connection.PendingChanges != 1 || connection.Conflicts != 1 {
			t.Fatalf("expected a waiting change and a conflict: %+v", connection)
		}
	}
	assertGone := func(t *testing.T, f cardTwoWayFixture, collectionID string) {
		t.Helper()
		for _, table := range []string{"dav_pushes", "sync_conflicts"} {
			if n := f.count(t, "SELECT count(*) FROM "+table+" WHERE collection_id = ?", collectionID); n != 0 {
				t.Fatalf("%d %s rows survived", n, table)
			}
		}
		if n := f.count(t, "SELECT count(*) FROM dav_cards WHERE collection_id = ?", collectionID); n != 0 {
			t.Fatalf("%d dav_cards rows survived", n)
		}
	}

	t.Run("keep copies", func(t *testing.T) {
		t.Parallel()
		f := newCardTwoWayFixture(t)
		waiting(t, f)
		people := f.collection(t, "People")
		events, contacts := preview(t, f, connectionsPath+"/"+f.connectionID+"/disconnect")
		f.disconnectAll(t, f.connectionID, events, contacts, true)
		assertGone(t, f, people.ID)
		book := listAddressBooks(t, f.davConnectFixture)[f.people]
		if !book.Writable || book.SyncConnectionID != "" {
			t.Fatalf("the kept Address Book still looks synced: %+v", book)
		}
		// The unsent edit stays in the local copy, and later edits stay local.
		kept := f.contacts(t, f.people)["Ada Waiting"]
		if kept.ID == "" || !slices.Equal(searchIDs(t, f.davConnectFixture, "waiting"), []string{kept.ID}) {
			t.Fatalf("the kept copy lost the unsent edit: %+v", f.contacts(t, f.people))
		}
		writes := len(f.provider.written())
		f.editContact(t, kept, map[string]string{"first_name": "Ada", "last_name": "Kept"})
		f.createGroup(t, f.people, "Locals")
		if n := f.count(t, "SELECT count(*) FROM dav_pushes WHERE workspace_id = ?", f.Alice.WorkspaceID); n != 0 || len(f.provider.written()) != writes {
			t.Fatalf("an edit after the disconnect was queued for the provider: %d", n)
		}
	})

	t.Run("unfollow keeps copy", func(t *testing.T) {
		t.Parallel()
		f := newCardTwoWayFixture(t)
		waiting(t, f)
		people := f.collection(t, "People")
		_, contacts := preview(t, f, syncCollectionsPath+"/"+people.ID+"/unfollow")
		f.change(t, http.MethodPost, syncCollectionsPath+"/"+people.ID+"/unfollow", "",
			map[string]any{"expected_events": 0, "expected_contacts": contacts, "keep_copies": true}, 204, "")
		assertGone(t, f, people.ID)
		if connection := f.connection(t); connection.PendingChanges != 0 || connection.Conflicts != 0 {
			t.Fatalf("the unfollowed book's changes are still counted: %+v", connection)
		}
		if book := listAddressBooks(t, f.davConnectFixture)[f.people]; !book.Writable || book.SyncConnectionID != "" {
			t.Fatalf("the kept Address Book still looks synced: %+v", book)
		}
		// The Work book still syncs both ways.
		dave := f.contacts(t, f.work)["Dave"]
		f.editContact(t, dave, map[string]string{"first_name": "David", "last_name": "Dee"})
		f.awaitIdle(t)
		if write := f.lastWrite(t, "dave.vcf"); write.Status != 204 || !strings.Contains(write.Body, "FN:David Dee\r\n") {
			t.Fatalf("the followed book stopped uploading: %+v", write)
		}
	})

	t.Run("remove during upload", func(t *testing.T) {
		t.Parallel()
		f := newCardTwoWayFixture(t)
		people := f.collection(t, "People")
		entered, release := make(chan struct{}), make(chan struct{})
		f.provider.onWrite(func(member, _ string) {
			if member == "ada.vcf" {
				f.provider.onWrite(nil)
				close(entered)
				<-release
			}
		})
		f.editContact(t, f.contacts(t, f.people)["Ada"], map[string]string{"first_name": "Ada", "last_name": "In flight"})
		select {
		case <-entered:
		case <-time.After(time.Minute):
			t.Fatal("the upload never reached the provider")
		}
		job := f.connectionJob(t, f.connectionID)
		events, contacts := preview(t, f, connectionsPath+"/"+f.connectionID+"/disconnect")
		f.disconnectAll(t, f.connectionID, events, contacts, false)
		close(release)
		f.awaitJobRow(t, job)
		if _, ok := listAddressBooks(t, f.davConnectFixture)[f.people]; ok {
			t.Fatal("the removed Address Book came back")
		}
		if ids := searchIDs(t, f.davConnectFixture, "ada"); len(ids) != 0 {
			t.Fatalf("a removed Contact is still searchable: %v", ids)
		}
		assertGone(t, f, people.ID)
		if n := f.count(t, "SELECT count(*) FROM dav_collections WHERE connection_id = ?", f.connectionID); n != 0 {
			t.Fatalf("%d collections survived the disconnect", n)
		}
	})
}

// TestCardDAVTwoWayForwardUpgradeHTTP checks that the upgrade makes mirrors
// of writable provider Address Books editable and keeps the others read-only.
func TestCardDAVTwoWayForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "carddav_two_way_sync")
	dir := t.TempDir()
	f := newSyncFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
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
	// Each book: whether the provider allows writes, whether the User turned
	// them off, and whether the upgrade makes it writable.
	books := []struct {
		remote, off, writable bool
	}{{true, false, true}, {false, false, false}, {true, true, false}}
	for i, book := range books {
		bookID := fmt.Sprintf("abk_00000000-0000-7000-8000-00000000000%d", i)
		slug := fmt.Sprintf("mirror-%d", i)
		exec(`INSERT INTO address_books (id, workspace_id, name, slug, sync_connection_id, read_only) VALUES (?, ?, ?, ?, ?, 1)`,
			bookID, ws, slug, slug, connection)
		exec(`INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_writable, read_only, address_book_id)
			VALUES (?, ?, ?, 'contacts', ?, ?, ?, ?, ?)`,
			fmt.Sprintf("dco_00000000-0000-7000-8000-00000000000%d", i), connection, ws, "https://dav.example.test/"+slug+"/", slug, book.remote, book.off, bookID)
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	listed := listAddressBooks(t, davConnectFixture{syncFixture: f})
	for i, book := range books {
		got := listed[fmt.Sprintf("abk_00000000-0000-7000-8000-00000000000%d", i)]
		if got.ID == "" || got.Writable != book.writable || got.SyncConnectionID != connection {
			t.Fatalf("upgraded mirror %+v: %+v", book, got)
		}
	}
}
