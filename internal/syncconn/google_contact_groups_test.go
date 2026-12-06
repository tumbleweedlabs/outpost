package syncconn_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

// groupNamed returns the Contact Group with the name in an Address Book,
// with its card and version.
func (f googleContactsWriteFixture) groupNamed(t *testing.T, name string) groupDocument {
	t.Helper()
	for _, group := range bookGroups(t, f.syncFixture, f.bookID) {
		if group.Name == name {
			resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactGroupsPath+"/"+group.ID, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			group = apiclient.Decode[groupDocument](t, body)
			group.ETag = resp.Header.Get("ETag")
			return group
		}
	}
	t.Fatalf("no Contact Group %q: %+v", name, bookGroups(t, f.syncFixture, f.bookID))
	return groupDocument{}
}

// settled checks that every queued change reached Google without a Sync
// Conflict.
func (f googleContactsWriteFixture) settled(t *testing.T, step string) {
	t.Helper()
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("%s did not settle: %+v %+v", step, connection, f.twoWay.conflicts(t))
	}
}

// TestGoogleContactGroupsHTTP sends Contact Group changes in a Google Address
// Book to Google: a new group keeps its UID, members, a rename and a delete
// reach Google's own groups, and the member contacts stay.
func TestGoogleContactGroupsHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	if book := listAddressBooks(t, f.davConnectFixture)[f.bookID]; !book.Writable {
		t.Fatalf("Google Contacts groups should be writable: %+v", book)
	}

	// A new, empty group becomes a Google group carrying its UID.
	resp, body := f.post(t, addressBooksPath+"/"+f.bookID+"/groups", map[string]any{"name": "Locals"})
	apiclient.AssertStatus(t, resp, body, 201, "")
	locals := apiclient.Decode[groupDocument](t, body)
	uid := cardUID(t, locals.VCard)
	w.awaitIdle(t)
	create := f.lastPeopleWrite(t, "contactGroups")
	if fields, _ := create.Body["contactGroup"].(map[string]any); fields["name"] != "Locals" ||
		!strings.Contains(jsonOf(fields["clientData"]), `"value":"`+uid+`"`) {
		t.Fatalf("the create does not carry the group's name and UID: %+v", create.Body)
	}
	google := f.google.groupByName("Locals")
	if google == nil {
		t.Fatal("Google did not get the group")
	}
	f.settled(t, "the new group")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if again := f.groupNamed(t, "Locals"); again.ID != locals.ID || cardUID(t, again.VCard) != uid ||
		!strings.Contains(again.VCard, "X-GOOGLE-RESOURCE:"+google["resourceName"].(string)) {
		t.Fatalf("the sync should keep the group under its ID and UID: %+v", again)
	}
	if groups := bookGroups(t, f.syncFixture, f.bookID); len(groups) != 2 {
		t.Fatalf("expected Book club and Locals once each: %+v", groups)
	}
	f.settled(t, "the sync after the new group")
	resource := google["resourceName"].(string)

	// Members reach Google's memberships, and change no other field.
	people := f.contacts(t)
	ada, bob := people["Ada Lovelace"], people["Bob Byron"]
	locals = f.groupNamed(t, "Locals")
	// Google's listing lags, so only the change itself tells Outpost the
	// members' new versions.
	f.google.lagSync(true)
	w.change(t, http.MethodPatch, contactGroupsPath+"/"+locals.ID, locals.ETag,
		map[string]any{"add_contact_ids": []string{ada.ID, bob.ID}}, 200, "")
	w.awaitIdle(t)
	modify := f.lastPeopleWrite(t, resource+"/members:modify")
	if added := jsonOf(modify.Body["resourceNamesToAdd"]); !strings.Contains(added, "people/c1001") || !strings.Contains(added, "people/c1002") ||
		modify.Body["resourceNamesToRemove"] != nil {
		t.Fatalf("the members should be added on Google: %+v", modify.Body)
	}
	if got := f.google.groupMembersOf(resource); !slices.Equal(got, []string{"people/c1001", "people/c1002"}) {
		t.Fatalf("Google should list Ada and Bob in Locals: %v", got)
	}
	f.settled(t, "the new members")
	// An edit of a member before the next sync is not mistaken for a change
	// on Google, though the membership gave Bob a new version there.
	writes := len(f.peopleWrites(":updateContact"))
	f.edit(t, f.contacts(t)["Bob Byron"], map[string]string{"first_name": "Robert"})
	w.awaitIdle(t)
	if len(f.peopleWrites(":updateContact")) != writes+1 {
		t.Fatal("Bob's edit should reach Google")
	}
	f.settled(t, "a member's edit")
	f.google.lagSync(false)
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	f.settled(t, "the sync after the new members")
	if card := f.groupNamed(t, "Locals").VCard; strings.Count(card, "X-ADDRESSBOOKSERVER-MEMBER:") != 2 {
		t.Fatalf("Locals should keep both members:\n%s", card)
	}

	// A rename goes out against the group's version, and a removed member
	// leaves Google's group too.
	club := f.groupNamed(t, "Book club")
	before := f.google.liveGroup("contactGroups/5a1b")["etag"]
	w.change(t, http.MethodPatch, contactGroupsPath+"/"+club.ID, club.ETag, map[string]any{"name": "Readers"}, 200, "")
	w.awaitIdle(t)
	rename := f.lastPeopleWrite(t, "contactGroups/5a1b")
	if fields, _ := rename.Body["contactGroup"].(map[string]any); rename.Method != http.MethodPut || fields["name"] != "Readers" ||
		fields["etag"] != before || rename.Body["updateGroupFields"] != "name" {
		t.Fatalf("the rename should carry the group's version: %+v", rename)
	}
	if got := f.google.liveGroup("contactGroups/5a1b")["name"]; got != "Readers" {
		t.Fatalf("Google should have the new name: %v", got)
	}
	locals = f.groupNamed(t, "Locals")
	w.change(t, http.MethodPatch, contactGroupsPath+"/"+locals.ID, locals.ETag, map[string]any{"remove_contact_ids": []string{bob.ID}}, 200, "")
	w.awaitIdle(t)
	if got := f.google.groupMembersOf(resource); !slices.Equal(got, []string{"people/c1001"}) {
		t.Fatalf("Bob should have left Locals on Google: %v", got)
	}
	f.settled(t, "the rename and the removed member")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	f.settled(t, "the sync after the rename")
	if again := f.groupNamed(t, "Readers"); again.ID != club.ID {
		t.Fatalf("the renamed group should keep its ID: %+v", again)
	}

	// A rename on Google that crosses a local one becomes a Sync Conflict,
	// and nothing is overwritten on Google.
	club = f.groupNamed(t, "Readers")
	f.google.renameGroup("contactGroups/5a1b", "Book circle")
	renames := len(f.peopleWrites("contactGroups/5a1b"))
	w.change(t, http.MethodPatch, contactGroupsPath+"/"+club.ID, club.ETag, map[string]any{"name": "Bookworms"}, 200, "")
	w.awaitIdle(t)
	if len(f.peopleWrites("contactGroups/5a1b")) != renames || f.google.liveGroup("contactGroups/5a1b")["name"] != "Book circle" {
		t.Fatal("the crossing rename should not reach Google")
	}
	raced := w.conflicts(t)
	if len(raced) != 1 || raced[0].Kind != "group" || raced[0].Reason != "changed_remotely" {
		t.Fatalf("expected one changed_remotely Contact Group conflict: %+v", raced)
	}
	if again := f.groupNamed(t, "Book circle"); again.ID != club.ID {
		t.Fatalf("the group should show Google's name: %+v", again)
	}
	w.change(t, http.MethodPost, syncConflictsPath+"/"+raced[0].ID+"/keep-remote", "", nil, 204, "")
	f.settled(t, "keep remote")
}

// TestGoogleContactGroupsRecoveryHTTP covers the other ways a Contact Group
// changes: a create whose answer was lost is not sent twice, an imported
// group reaches Google with its imported member, a deleted group keeps its
// member contacts on both sides, a group Google deletes leaves its members
// in place, a read-only Address Book refuses group changes, a group Google
// deleted comes back when the User keeps it, and unfollowing drops a waiting
// group change.
func TestGoogleContactGroupsRecoveryHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay

	// Google takes a create and its answer is lost: the sync finds the
	// group by its UID and the retry does not create it again.
	f.google.loseNextAnswers(1)
	resp, body := f.post(t, addressBooksPath+"/"+f.bookID+"/groups", map[string]any{"name": "Pantry"})
	apiclient.AssertStatus(t, resp, body, 201, "")
	pantry := apiclient.Decode[groupDocument](t, body)
	w.awaitIdle(t)
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if creates := f.peopleWrites("contactGroups"); len(creates) != 1 || f.google.groupByName("Pantry") == nil {
		t.Fatalf("a create whose answer was lost was sent twice: %+v", creates)
	}
	if again := f.groupNamed(t, "Pantry"); again.ID != pantry.ID || len(bookGroups(t, f.syncFixture, f.bookID)) != 2 {
		t.Fatalf("the found group should keep its ID once: %+v", bookGroups(t, f.syncFixture, f.bookID))
	}
	f.settled(t, "the lost create")

	// A membership change whose answer was lost is found done on the retry.
	ada := f.contacts(t)["Ada Lovelace"]
	pantryResource := f.google.groupByName("Pantry")["resourceName"].(string)
	pantry = f.groupNamed(t, "Pantry")
	f.google.loseNextAnswers(1)
	w.change(t, http.MethodPatch, contactGroupsPath+"/"+pantry.ID, pantry.ETag, map[string]any{"add_contact_ids": []string{ada.ID}}, 200, "")
	w.awaitIdle(t)
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if modifies := f.peopleWrites(pantryResource + "/members:modify"); len(modifies) != 1 ||
		!slices.Equal(f.google.groupMembersOf(pantryResource), []string{"people/c1001"}) {
		t.Fatalf("the lost membership change should land once: %+v", modifies)
	}
	f.settled(t, "the lost membership change")

	// An imported group reaches Google after its imported member does.
	file := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:5f0c2a9e-6d1b-4c3a-9e7f-2b8d4a6c1e30\r\nFN:Grace Hopper\r\nN:Hopper;Grace;;;\r\nNOTE:COBOL\r\nEND:VCARD\r\n" +
		"BEGIN:VCARD\r\nVERSION:3.0\r\nUID:import-navy\r\nFN:Navy\r\nN:Navy;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\n" +
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:5f0c2a9e-6d1b-4c3a-9e7f-2b8d4a6c1e30\r\nEND:VCARD\r\n"
	resp, body = f.post(t, contactsPath+"/import", map[string]string{"address_book_id": f.bookID, "vcard": file})
	apiclient.AssertStatus(t, resp, body, 202, "")
	job := apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body)
	apiclient.Eventually(t, syncWaitLimit, "group import into Google Contacts", func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+job.JobID, nil, f.AliceCookie, nil)
		return res.StatusCode == 200 && apiclient.Decode[jobs.Job](t, raw).Status == jobs.StatusSucceeded
	})
	w.awaitIdle(t)
	navy := f.google.groupByName("Navy")
	if navy == nil || !strings.Contains(jsonOf(navy["clientData"]), "import-navy") {
		t.Fatalf("the imported group did not reach Google with its UID: %v", navy)
	}
	navyResource := navy["resourceName"].(string)
	grace := f.contacts(t)["Grace Hopper"]
	if got := f.google.groupMembersOf(navyResource); len(got) != 1 || !strings.Contains(jsonOf(f.google.person(got[0])["names"]), "Grace") {
		t.Fatalf("Grace should be in Navy on Google: %v", got)
	}
	f.settled(t, "the import")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	f.settled(t, "the sync after the import")
	if card := f.groupNamed(t, "Navy").VCard; !strings.Contains(card, "X-ADDRESSBOOKSERVER-MEMBER:") || !strings.Contains(card, "5f0c2a9e-6d1b-4c3a-9e7f-2b8d4a6c1e30") {
		t.Fatalf("Navy should keep Grace:\n%s", card)
	}
	if ids := searchIDs(t, f.davConnectFixture, "cobol"); !slices.Equal(ids, []string{grace.ID}) {
		t.Fatalf("search does not find the imported member: %v", ids)
	}

	// Deleting a group keeps its members on Google and in Outpost.
	navyGroup := f.groupNamed(t, "Navy")
	w.change(t, http.MethodDelete, contactGroupsPath+"/"+navyGroup.ID, navyGroup.ETag, nil, 204, "")
	w.awaitIdle(t)
	remove := f.lastPeopleWrite(t, navyResource)
	if remove.Method != http.MethodDelete || !strings.Contains(remove.Query, "deleteContacts=false") || f.google.liveGroup(navyResource) != nil {
		t.Fatalf("the group should go from Google without its contacts: %+v", remove)
	}
	f.settled(t, "the deleted group")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	f.settled(t, "the sync after the delete")
	if live := f.contacts(t); live["Grace Hopper"].ID != grace.ID || len(f.google.livePeople()) != 4 {
		t.Fatalf("Grace should stay after her group went: %+v %v", live, f.google.livePeople())
	}
	if card, _ := rawContactVCard(t, f.syncFixture, grace.ID); strings.Contains(card, navyResource) {
		t.Fatalf("Grace's card still names the deleted group:\n%s", card)
	}

	// A group Google deletes goes from Outpost, and its members stay.
	ada = f.contacts(t)["Ada Lovelace"]
	f.google.removeGroup("contactGroups/5a1b")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	for _, group := range bookGroups(t, f.syncFixture, f.bookID) {
		if group.Name == "Book club" {
			t.Fatalf("the group Google deleted stayed: %+v", group)
		}
	}
	if f.contacts(t)["Ada Lovelace"].ID != ada.ID {
		t.Fatalf("Ada should stay after Google deleted her group: %+v", f.contacts(t))
	}
	if ids := searchIDs(t, f.davConnectFixture, "lovelace"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search does not find the member of the deleted group: %v", ids)
	}
	f.settled(t, "the group Google deleted")

	// Read-only for the Address Book or the whole account refuses group
	// changes and sends nothing.
	book := f.collection(t, googleContactsBook)
	writes := len(f.peopleWrites("contactGroups"))
	for _, path := range []string{syncCollectionsPath + "/" + book.ID + "/read-only", connectionsPath + "/" + w.connectionID + "/read-only"} {
		resp, body := f.post(t, path, map[string]bool{"read_only": true})
		apiclient.AssertStatus(t, resp, body, 204, "")
		pantry = f.groupNamed(t, "Pantry")
		resp, body = f.post(t, addressBooksPath+"/"+f.bookID+"/groups", map[string]any{"name": "Locked"})
		apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
		w.change(t, http.MethodPatch, contactGroupsPath+"/"+pantry.ID, pantry.ETag, map[string]any{"name": "Locked"}, 403, "read_only_address_book")
		w.change(t, http.MethodDelete, contactGroupsPath+"/"+pantry.ID, pantry.ETag, nil, 403, "read_only_address_book")
		resp, body = f.post(t, path, map[string]bool{"read_only": false})
		apiclient.AssertStatus(t, resp, body, 204, "")
	}
	if got := f.peopleWrites("contactGroups"); len(got) != writes {
		t.Fatalf("a read-only Address Book changed a group on Google: %+v", got[writes:])
	}

	// Google deletes a group the User renames: keeping the User's copy
	// creates it on Google again.
	pantry = f.groupNamed(t, "Pantry")
	f.google.removeGroup(pantryResource)
	w.change(t, http.MethodPatch, contactGroupsPath+"/"+pantry.ID, pantry.ETag, map[string]any{"name": "Larder"}, 200, "")
	w.awaitIdle(t)
	conflicts := w.conflicts(t)
	if len(conflicts) != 1 || conflicts[0].Kind != "group" || conflicts[0].Reason != "deleted_remotely" {
		t.Fatalf("expected the rename of the deleted group kept for review: %+v", conflicts)
	}
	w.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, 204, "")
	w.awaitIdle(t)
	larder := f.google.groupByName("Larder")
	if larder == nil || larder["resourceName"] == pantryResource {
		t.Fatalf("keeping the User's copy did not create the group again: %v", larder)
	}
	// Google's delete removed the local Contact Group, so the kept copy
	// returns as a new one with the same UID.
	uid := pantry.VCard[strings.Index(pantry.VCard, "\nUID:")+1:]
	uid = uid[:strings.Index(uid, "\n")]
	if again := f.groupNamed(t, "Larder"); !strings.Contains(again.VCard, uid) ||
		!strings.Contains(again.VCard, "X-GOOGLE-RESOURCE:"+larder["resourceName"].(string)) {
		t.Fatalf("the kept group should keep its %s and follow its new Google group %s: %+v", strings.TrimSpace(uid), larder["resourceName"], again)
	}
	f.settled(t, "keeping the deleted group")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	f.settled(t, "the sync after keeping the deleted group")

	// A group change waits after an outage; then Alice stops following and
	// keeps the copies, and the change never reaches Google.
	f.google.failPeople(googleFailure{http.StatusServiceUnavailable, "UNAVAILABLE", "The service is currently unavailable."})
	larderGroup := f.groupNamed(t, "Larder")
	w.change(t, http.MethodPatch, contactGroupsPath+"/"+larderGroup.ID, larderGroup.ETag, map[string]any{"name": "Shelf"}, 200, "")
	w.awaitIdle(t)
	if connection := f.connection(t); connection.PendingChanges != 1 {
		t.Fatalf("expected one waiting group change: %+v", connection)
	}
	resp, body = f.post(t, syncCollectionsPath+"/"+book.ID+"/unfollow", map[string]any{"expected_events": 0, "expected_contacts": len(f.contacts(t)), "keep_copies": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if n := w.count(t, "SELECT count(*) FROM dav_pushes WHERE connection_id = ?", w.connectionID); n != 0 {
		t.Fatalf("%d changes survived unfollowing", n)
	}
	writes = len(f.peopleWrites(""))
	f.syncNow(t, "succeeded")
	if got := f.peopleWrites(""); len(got) != writes || f.google.groupByName("Shelf") != nil {
		t.Fatalf("a detached group change reached Google: %+v", got[writes:])
	}
	if kept := f.groupNamed(t, "Shelf"); kept.ID != larderGroup.ID {
		t.Fatalf("the kept group should keep its ID: %+v", kept)
	}
}
