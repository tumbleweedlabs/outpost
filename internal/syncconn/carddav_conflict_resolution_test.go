package syncconn_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

// raceCardEdit edits a Contact while the provider changes the same card, and
// returns the conflict it leaves.
func (f cardTwoWayFixture) raceCardEdit(t *testing.T, contact bookContact, slug, member, remote string, fields any) httpapi.SyncConflictDocument {
	t.Helper()
	before := f.conflicts(t)
	f.raceProvider(member, func() { f.provider.put(slug, member, remote) })
	f.editContact(t, contact, fields)
	f.awaitIdle(t)
	return f.newConflict(t, before)
}

// TestCardDAVConflictResolutionHTTP settles Contact and Contact Group
// conflicts with the shared resolutions: overwrite against the provider copy
// the User compared, a separate copy of a Contact, and the connection's
// conflict policy.
func TestCardDAVConflictResolutionHTTP(t *testing.T) {
	t.Parallel()
	f := newCardTwoWayFixture(t)
	listed := f.contacts(t, f.people)
	ada, bob, carol := listed["Ada"], listed["Bob"], listed["Carol"]

	// The conflict document names the Address Book and lists the card fields
	// that differ.
	raced := f.raceCardEdit(t, ada, "people", "ada.vcf",
		appleCard(adaUID, "Ada by phone", "X-PROVIDER-NOTE:keep me\r\n"),
		map[string]string{"first_name": "Ada", "last_name": "Local", "organization": "Engines"})
	if raced.Kind != "contact" || raced.AddressBookID != f.people || raced.CalendarID != "" || !raced.Writable || raced.ETag == "" {
		t.Fatalf("unexpected Contact conflict document: %+v", raced)
	}
	if name, _ := findChange(raced.Changes, "name"); name.Remote != "Ada by phone" || name.Local != "Ada Local" {
		t.Fatalf("name change: %+v", raced.Changes)
	}
	if org, _ := findChange(raced.Changes, "organization"); org.Remote != "" || org.Local != "Engines" {
		t.Fatalf("organization change: %+v", raced.Changes)
	}
	if _, ok := findChange(raced.Changes, "emails"); ok || len(raced.Changes) != 2 {
		t.Fatalf("only differing fields should be listed: %+v", raced.Changes)
	}

	// Overwrite needs the ETag of the provider copy the User compared.
	path := syncConflictsPath + "/" + raced.ID + "/overwrite"
	writes := len(f.provider.written())
	f.change(t, http.MethodPost, path, "", nil, 428, "precondition_required")
	f.provider.put("people", "ada.vcf", appleCard(adaUID, "Ada by tablet", "X-PROVIDER-NOTE:keep me\r\n"))
	f.syncNow(t, "succeeded")
	fresh := f.conflict(t, raced.ID)
	if fresh.ETag == raced.ETag || !strings.Contains(fresh.RemoteICalendar, "FN:Ada by tablet") || len(f.conflicts(t)) != 1 {
		t.Fatalf("the conflict does not show the newer provider copy: %+v", fresh)
	}
	if name, _ := findChange(fresh.Changes, "name"); name.Remote != "Ada by tablet" {
		t.Fatalf("name change after the refresh: %+v", fresh.Changes)
	}
	f.change(t, http.MethodPost, path, raced.ETag, nil, 412, "precondition_failed")

	// Outpost may not change the provider Address Book.
	people := f.collection(t, "People")
	f.change(t, http.MethodPost, syncCollectionsPath+"/"+people.ID+"/read-only", "", map[string]bool{"read_only": true}, 204, "")
	if doc := f.conflict(t, raced.ID); doc.Writable {
		t.Fatal("a read-only Address Book's conflict is shown as writable")
	}
	f.change(t, http.MethodPost, path, fresh.ETag, nil, 403, "read_only_address_book")
	f.change(t, http.MethodPost, syncCollectionsPath+"/"+people.ID+"/read-only", "", map[string]bool{"read_only": false}, 204, "")
	if len(f.provider.written()) != writes {
		t.Fatal("a refused overwrite reached the provider")
	}

	tabletTag := f.bookETag(t, "people", "ada.vcf")
	f.change(t, http.MethodPost, path, fresh.ETag, nil, 204, "")
	f.awaitIdle(t)
	write := f.lastWrite(t, "ada.vcf")
	assertCardWrite(t, write, http.MethodPut, tabletTag, "", 204)
	assertContains(t, write.Body, "FN:Ada Local", "X-PROVIDER-NOTE:keep me", "VERSION:3.0")
	live := f.contacts(t, f.people)
	if live["Ada Local"].ID != ada.ID || live["Ada by tablet"].ID != "" || len(f.conflicts(t)) != 0 {
		t.Fatalf("the overwrite did not make the edit live: %+v", live)
	}
	if ids := searchIDs(t, f.davConnectFixture, "engines"); len(ids) != 1 || ids[0] != ada.ID {
		t.Fatalf("search does not show the overwritten Contact: %v", ids)
	}
	f.syncNow(t, "succeeded")
	if after := f.contacts(t, f.people); after["Ada Local"].ETag != live["Ada Local"].ETag || len(f.conflicts(t)) != 0 {
		t.Fatalf("the next sync changed the overwritten Contact: %+v", after)
	}

	// A Contact's edit is kept as a separate Contact in another writable
	// Address Book; the provider copy stays.
	copied := f.raceCardEdit(t, bob, "people", "bob.vcf", appleCard(bobUID, "Bob by phone"),
		map[string]string{"first_name": "Bob", "last_name": "Local"})
	f.change(t, http.MethodPost, syncConflictsPath+"/"+copied.ID+"/duplicate", "",
		map[string]string{"target_id": f.people}, 409, "wrong_conflict_kind")
	body := f.change(t, http.MethodPost, syncConflictsPath+"/"+copied.ID+"/duplicate-contact", "",
		map[string]string{"target_id": f.work}, 201, "")
	duplicate := apiclient.Decode[bookContact](t, body)
	f.awaitIdle(t)
	if duplicate.ID == bob.ID || f.contacts(t, f.work)["Bob Local"].ID != duplicate.ID ||
		f.contacts(t, f.people)["Bob by phone"].ID != bob.ID || len(f.conflicts(t)) != 0 {
		t.Fatalf("the copy should be a new Contact beside the provider copy: %+v", duplicate)
	}
	upload := f.lastWrite(t, duplicate.ID+".vcf")
	assertCardWrite(t, upload, http.MethodPut, "", "*", 201)
	assertContains(t, upload.Body, "FN:Bob Local", "VERSION:4.0", "UID:"+strings.TrimPrefix(duplicate.ID, "cnt_"))
	if strings.Contains(upload.Body, bobUID) || strings.Contains(upload.Body, "UID:urn:uuid:") {
		t.Fatalf("the copy kept the original UID or emitted urn:uuid::\n%s", upload.Body)
	}

	// A Contact Group conflict cannot be copied, but it can overwrite.
	friends := f.group(t, f.people, "Friends")
	before := f.conflicts(t)
	f.raceProvider("friends.vcf", func() { f.provider.put("people", "friends.vcf", appleGroup(friendsUID, "Friends by phone", adaUID)) })
	f.change(t, http.MethodPatch, contactGroupsPath+"/"+friends.ID, friends.ETag, map[string]string{"name": "Pals"}, 200, "")
	f.awaitIdle(t)
	group := f.newConflict(t, before)
	if group.Kind != "group" || group.AddressBookID != f.people {
		t.Fatalf("unexpected group conflict: %+v", group)
	}
	if name, _ := findChange(group.Changes, "name"); name.Remote != "Friends by phone" || name.Local != "Pals" || len(group.Changes) != 1 {
		t.Fatalf("group changes: %+v", group.Changes)
	}
	f.change(t, http.MethodPost, syncConflictsPath+"/"+group.ID+"/duplicate-contact", "", nil, 409, "nothing_to_duplicate")
	groupTag := f.bookETag(t, "people", "friends.vcf")
	f.change(t, http.MethodPost, syncConflictsPath+"/"+group.ID+"/overwrite", group.ETag, nil, 204, "")
	f.awaitIdle(t)
	assertCardWrite(t, f.lastWrite(t, "friends.vcf"), http.MethodPut, groupTag, "", 204)
	assertContains(t, f.lastWrite(t, "friends.vcf").Body, "FN:Pals", "X-ADDRESSBOOKSERVER-KIND:group")
	if got := f.group(t, f.people, "Pals"); got.ID != friends.ID || len(f.conflicts(t)) != 0 {
		t.Fatalf("the group overwrite did not make the edit live: %+v", got)
	}

	// Remote wins drops the edit without a conflict.
	f.setConflictPolicy(t, "remote_wins")
	f.raceProvider("carol.vcf", func() {
		f.provider.put("people", "carol.vcf", appleCard(carolUID, "Carol by phone", "EMAIL:carol@example.test\r\n"))
	})
	f.editContact(t, carol, map[string]string{"first_name": "Carol", "last_name": "Mine"})
	f.awaitIdle(t)
	if live := f.contacts(t, f.people); live["Carol by phone"].ID != carol.ID || len(f.conflicts(t)) != 0 {
		t.Fatalf("remote wins should keep the provider copy silently: %+v %+v", live, f.conflicts(t))
	}

	// Local wins sends the edit again over the newer provider copy.
	f.setConflictPolicy(t, "local_wins")
	carolWrites := len(f.writesTo("carol.vcf"))
	var tabletCarol string
	f.raceProvider("carol.vcf", func() {
		f.provider.put("people", "carol.vcf", appleCard(carolUID, "Carol by tablet", "EMAIL:carol@example.test\r\n"))
		tabletCarol = f.bookETag(t, "people", "carol.vcf")
	})
	f.editContact(t, f.contacts(t, f.people)["Carol by phone"], map[string]string{"first_name": "Carol", "last_name": "Mine"})
	f.awaitIdle(t)
	sent := f.writesTo("carol.vcf")[carolWrites:]
	if len(sent) != 2 || sent[0].Status != 412 {
		t.Fatalf("local wins should resend once: %+v", sent)
	}
	assertCardWrite(t, sent[1], http.MethodPut, tabletCarol, "", 204)
	if got, _ := f.provider.object("people", "carol.vcf"); !strings.Contains(got.data, "FN:Carol Mine\r\n") || len(f.conflicts(t)) != 0 {
		t.Fatalf("local wins did not overwrite the provider: %s", got.data)
	}
	if live := f.contacts(t, f.people); live["Carol Mine"].ID != carol.ID {
		t.Fatalf("the local edit should stay live: %+v", live)
	}
}
