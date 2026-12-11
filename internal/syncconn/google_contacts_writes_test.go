package syncconn_test

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

// googleContactsWriteFixture is a Google account signed in with full Contacts
// access, its contacts mirrored into an editable Address Book.
type googleContactsWriteFixture struct {
	googleFixture
	twoWay twoWayFixture
	bookID string
}

func newGoogleContactsWriteFixture(t *testing.T) googleContactsWriteFixture {
	t.Helper()
	f := newGoogleFixture(t)
	f.seed()
	f.seedContacts()
	// Ada carries data Outpost does not map: a photo, a phonetic name, an
	// email display name and the memberships of her groups.
	ada := googlePerson("c1001", "Ada", "Lovelace", "ada@example.test", "myContacts", "starred", "5a1b")
	ada["photos"] = []map[string]any{{"url": "https://lh3.googleusercontent.example.test/ada"}}
	ada["names"].([]map[string]any)[0]["phoneticGivenName"] = "AY-da"
	ada["emailAddresses"].([]map[string]any)[0]["displayName"] = "Countess"
	ada["memberships"] = append(ada["memberships"].([]map[string]any),
		map[string]any{"domainMembership": map[string]any{"inViewerDomain": true}})
	f.google.putPerson(ada)
	f.google.grantContacts(true)
	f.askForContacts(t)
	grant := f.signIn(t, "").Get("oauth_grant")
	found := f.discoverGoogleAll(t, grant)
	resp, body := f.post(t, connectionsPath+"/google", map[string]any{"oauth_grant_id": grant, "calendars": found.Calendars, "address_books": found.AddressBooks})
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	connection := f.connection(t)
	book := f.collection(t, googleContactsBook)
	if !book.Writable || !book.RemoteWritable || connection.ReadOnly {
		t.Fatalf("full Contacts access should make Google Contacts writable: %+v", book)
	}
	return googleContactsWriteFixture{
		googleFixture: f, bookID: book.AddressBookID,
		twoWay: twoWayFixture{davConnectFixture: f.davConnectFixture, connectionID: connection.ID},
	}
}

func (f googleContactsWriteFixture) contacts(t *testing.T) map[string]bookContact {
	t.Helper()
	return contactsByName(t, f.davConnectFixture, f.bookID)
}

func (f googleContactsWriteFixture) edit(t *testing.T, contact bookContact, fields any) bookContact {
	t.Helper()
	return apiclient.Decode[bookContact](t, f.twoWay.change(t, http.MethodPatch, contactsPath+"/"+contact.ID, contact.ETag, fields, 200, ""))
}

// peopleWrites lists what Outpost sent to the People API.
func (f googleContactsWriteFixture) peopleWrites(suffix string) []googleRequest {
	return slices.DeleteFunc(f.peopleRequests(""), func(r googleRequest) bool {
		return r.Method == http.MethodGet || !strings.HasSuffix(r.Path, suffix)
	})
}

func (f googleContactsWriteFixture) lastPeopleWrite(t *testing.T, suffix string) googleRequest {
	t.Helper()
	writes := f.peopleWrites(suffix)
	if len(writes) == 0 {
		t.Fatalf("Outpost sent no People API write ending in %s: %+v", suffix, f.peopleRequests(""))
	}
	return writes[len(writes)-1]
}

// assertMask checks that an update replaced exactly fields, against etag.
func assertMask(t *testing.T, got googleRequest, etag string, fields ...string) {
	t.Helper()
	query, _ := url.ParseQuery(got.Query)
	if mask := query.Get("updatePersonFields"); mask != strings.Join(fields, ",") {
		t.Fatalf("updatePersonFields = %q, want %q", mask, strings.Join(fields, ","))
	}
	if got.Body["etag"] != etag || got.Body["metadata"] == nil {
		t.Fatalf("the update is not conditional on etag %q: %+v", etag, got.Body)
	}
	for key := range got.Body {
		if key != "etag" && key != "metadata" && !slices.Contains(fields, key) {
			t.Fatalf("the update sent %s, which it did not change: %+v", key, got.Body)
		}
	}
}

func jsonOf(v any) string {
	data, _ := json.Marshal(v)
	return string(data)
}

// TestGoogleContactsWritesHTTP sends Contact edits to Google Contacts. Each
// update names only the fields it changed, conditional on Google's version,
// and Google keeps the fields and memberships Outpost does not show.
func TestGoogleContactsWritesHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	listed := f.contacts(t)
	ada := listed["Ada Lovelace"]

	// A name change replaces the names only.
	f.edit(t, ada, map[string]string{"first_name": "Augusta", "last_name": "King"})
	w.awaitIdle(t)
	assertMask(t, f.lastPeopleWrite(t, "people/c1001:updateContact"), "%c1001", "names")
	stored := f.google.person("people/c1001")
	names := jsonOf(stored["names"])
	if !strings.Contains(names, `"givenName":"Augusta"`) || !strings.Contains(names, `"familyName":"King"`) || !strings.Contains(names, `"phoneticGivenName":"AY-da"`) {
		t.Fatalf("the name change lost what Google stored beside it: %s", names)
	}
	if photos, emails, groups := jsonOf(stored["photos"]), jsonOf(stored["emailAddresses"]), jsonOf(stored["memberships"]); !strings.Contains(photos, "googleusercontent") ||
		!strings.Contains(emails, `"displayName":"Countess"`) || !strings.Contains(groups, "contactGroups/5a1b") ||
		!strings.Contains(groups, "contactGroups/starred") || !strings.Contains(groups, "domainMembership") {
		t.Fatalf("Google lost what the edit did not touch: %+v", stored)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("the edit did not settle: %+v", connection)
	}
	card, _ := rawContactVCard(t, f.syncFixture, ada.ID)
	assertCardLines(t, "Augusta", card, "FN:Augusta King", "X-GOOGLE-RESOURCE:people/c1001", "X-GOOGLE-GROUP:contactGroups/5a1b")
	if ids := searchIDs(t, f.davConnectFixture, "augusta"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search does not find the edit: %v", ids)
	}
	if ids := searchIDs(t, f.davConnectFixture, "lovelace"); len(ids) != 0 {
		t.Fatalf("search still finds the old name: %v", ids)
	}
	// A sync reads Google's copy back without changing the Contact.
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	augusta := f.contacts(t)["Augusta King"]
	if augusta.ID != ada.ID || len(f.contacts(t)) != 3 {
		t.Fatalf("the sync did not keep the edited Contact: %+v", f.contacts(t))
	}

	// The next edit uses the version Google gave the last one, and adding
	// an email keeps the existing one exactly as Google stored it.
	next := stored["etag"].(string)
	f.edit(t, augusta, map[string]any{"details": []contacts.Detail{{Line: -1, Kind: "EMAIL", Label: "Home", Value: "augusta@example.test"}}})
	w.awaitIdle(t)
	update := f.lastPeopleWrite(t, "people/c1001:updateContact")
	assertMask(t, update, next, "emailAddresses")
	if sent := jsonOf(update.Body["emailAddresses"]); !strings.Contains(sent, `"displayName":"Countess"`) || !strings.Contains(sent, "augusta@example.test") {
		t.Fatalf("the email update did not send the stored entry back as stored: %s", sent)
	}

	// Google changed the contact since Outpost read it: the edit is refused,
	// Google's copy stays live and the edit is kept for review.
	bob := listed["Bob Byron"]
	f.google.editPerson("people/c1002", map[string]any{
		"phoneNumbers": []map[string]any{{"value": "555 010 0200", "type": "mobile"}},
	})
	f.edit(t, bob, map[string]string{"first_name": "Robert"})
	w.awaitIdle(t)
	refused := f.lastPeopleWrite(t, "people/c1002:updateContact")
	assertMask(t, refused, "%c1002", "names")
	conflicts := w.conflicts(t)
	if len(conflicts) != 1 || conflicts[0].ItemID != bob.ID || conflicts[0].Reason != "changed_remotely" || conflicts[0].Kind != "contact" {
		t.Fatalf("expected one changed_remotely conflict for Bob: %+v", conflicts)
	}
	raced := w.conflict(t, conflicts[0].ID)
	assertContains(t, raced.LocalICalendar, "FN:Robert Byron")
	if !strings.Contains(raced.RemoteICalendar, "555 010 0200") {
		t.Fatalf("the conflict does not show Google's copy:\n%s", raced.RemoteICalendar)
	}
	if live := f.contacts(t); live["Bob Byron"].ID != bob.ID || live["Robert Byron"].ID != "" {
		t.Fatalf("Google's copy should be live: %+v", live)
	}
	if name := jsonOf(f.google.person("people/c1002")["names"]); !strings.Contains(name, `"givenName":"Bob"`) {
		t.Fatalf("the refused edit reached Google: %s", name)
	}

	// Google moved its version without changing anything Outpost shows: the
	// edit is sent once more against the new version.
	f.google.editPerson("people/c1001", map[string]any{"photos": []map[string]any{{"url": "https://lh3.googleusercontent.example.test/ada2"}}})
	before := len(f.peopleWrites("people/c1001:updateContact"))
	augusta = f.contacts(t)["Augusta King"]
	f.edit(t, augusta, map[string]string{"organization": "Analytical Engines"})
	w.awaitIdle(t)
	if sent := f.peopleWrites("people/c1001:updateContact")[before:]; len(sent) != 2 || sent[1].Body["etag"] == sent[0].Body["etag"] {
		t.Fatalf("expected a refused update and one resend against the new version: %+v", sent)
	}
	if orgs := jsonOf(f.google.person("people/c1001")["organizations"]); !strings.Contains(orgs, "Analytical Engines") {
		t.Fatalf("the resent edit did not land: %s", orgs)
	}
	if got := w.conflicts(t); len(got) != 1 {
		t.Fatalf("an unseen Google change made a conflict: %+v", got)
	}

	// Google is busy: the edit waits and Sync now sends it.
	f.google.failPeople(googleFailure{http.StatusTooManyRequests, "RESOURCE_EXHAUSTED", "Quota exceeded for quota metric 'Critical write requests'."})
	bakery := listed["Corner Bakery"]
	f.edit(t, bakery, map[string]string{"department": "Pastry"})
	w.awaitIdle(t)
	if connection := f.connection(t); connection.PendingChanges != 1 || connection.FailedChanges != 1 {
		t.Fatalf("the edit Google was too busy for is not waiting: %+v", connection)
	}
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if orgs := jsonOf(f.google.person("people/c1003")["organizations"]); !strings.Contains(orgs, `"department":"Pastry"`) || !strings.Contains(orgs, "Corner Bakery") {
		t.Fatalf("Sync now did not resend the edit: %s\n%+v\n%+v", orgs, f.peopleRequests("people/c1003"), f.connection(t))
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 {
		t.Fatalf("the resent edit is still counted: %+v", connection)
	}

	// Google refuses the change outright: Google's copy stays and the edit is
	// kept for review with Google's reason.
	f.google.failPeople(googleFailure{http.StatusBadRequest, "INVALID_ARGUMENT", "Invalid phone number."})
	bakery = f.contacts(t)["Corner Bakery"]
	f.edit(t, bakery, map[string]any{"details": []contacts.Detail{{Line: -1, Kind: "TEL", Value: "not a phone"}}})
	w.awaitIdle(t)
	conflicts = w.conflicts(t)
	if len(conflicts) != 2 || !slices.ContainsFunc(conflicts, func(c httpapi.SyncConflictResource) bool {
		return c.ItemID == bakery.ID && c.Reason == "rejected" && strings.Contains(c.Detail, "Invalid phone number")
	}) {
		t.Fatalf("expected a rejected conflict for the bakery: %+v", conflicts)
	}

	// Another User sees none of it.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, contactsPath+"/"+ada.ID, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
}

// TestGoogleContactsCreateDeleteHTTP creates and deletes Google contacts. A
// new Contact keeps its UID on Google, so a create whose answer was lost is
// found again instead of made twice, and a deletion never removes a contact
// Google changed since Outpost read it.
func TestGoogleContactsCreateDeleteHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay

	// A new Contact becomes a Google contact carrying its UID.
	resp, body := f.post(t, addressBooksPath+"/"+f.bookID+"/contacts", map[string]any{
		"first_name": "Grace", "last_name": "Hopper",
		"details": []contacts.Detail{{Line: -1, Kind: "EMAIL", Label: "Work", Value: "grace@example.test"}},
	})
	apiclient.AssertStatus(t, resp, body, 201, "")
	grace := apiclient.Decode[bookContact](t, body)
	before, _ := rawContactVCard(t, f.syncFixture, grace.ID)
	uid := cardUID(t, before)
	wantUID := contacts.NormalizeUID(uid)
	w.awaitIdle(t)
	create := f.lastPeopleWrite(t, "people:createContact")
	if data := jsonOf(create.Body["clientData"]); !strings.Contains(data, `"key":"outpost-uid"`) || !strings.Contains(data, `"value":"`+wantUID+`"`) {
		t.Fatalf("the create does not carry the Contact's bare UID: %+v", create.Body)
	}
	if _, ok := create.Body["memberships"]; ok || !strings.Contains(jsonOf(create.Body["names"]), "Hopper") ||
		!strings.Contains(jsonOf(create.Body["emailAddresses"]), "grace@example.test") {
		t.Fatalf("unexpected create: %+v", create.Body)
	}
	created := f.google.livePeople()
	if !slices.Contains(created, "people/c9001") {
		t.Fatalf("Google did not get the contact: %v", created)
	}
	after, _ := rawContactVCard(t, f.syncFixture, grace.ID)
	if gotUID := cardUID(t, after); contacts.NormalizeUID(gotUID) != wantUID || strings.HasPrefix(strings.ToLower(gotUID), "urn:uuid:") ||
		!strings.Contains(after, "X-GOOGLE-RESOURCE:people/c9001") {
		t.Fatalf("the Contact should keep its bare UID and show Google's copy:\n%s", after)
	}
	f.syncNow(t, "succeeded")
	if live := f.contacts(t); live["Grace Hopper"].ID != grace.ID || len(live) != 4 {
		t.Fatalf("the sync should keep one Grace: %+v", live)
	}
	if n := w.count(t, "SELECT count(*) FROM dav_cards WHERE contact_id = ? AND href LIKE '%/people/c9001'", grace.ID); n != 1 {
		t.Fatalf("the Contact is not linked to its Google contact")
	}
	// Editing it now updates that contact.
	grace = f.contacts(t)["Grace Hopper"]
	f.edit(t, grace, map[string]string{"organization": "Navy"})
	w.awaitIdle(t)
	assertMask(t, f.lastPeopleWrite(t, "people/c9001:updateContact"), f.lastPeopleWrite(t, "people/c9001:updateContact").Body["etag"].(string), "organizations")

	// Google takes a create but its answer is lost: the retry finds the
	// contact by UID instead of creating a second one.
	f.google.loseNextAnswers(1)
	resp, body = f.post(t, addressBooksPath+"/"+f.bookID+"/contacts", map[string]string{"first_name": "Hedy", "last_name": "Lamarr"})
	apiclient.AssertStatus(t, resp, body, 201, "")
	hedy := apiclient.Decode[bookContact](t, body)
	w.awaitIdle(t)
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if creates := f.peopleWrites("people:createContact"); len(creates) != 2 {
		t.Fatalf("expected one create each for Grace and Hedy: %+v", creates)
	}
	if people := f.google.livePeople(); len(people) != 5 {
		t.Fatalf("Google should hold Hedy once: %v", people)
	}
	if live := f.contacts(t); live["Hedy Lamarr"].ID != hedy.ID || len(live) != 5 {
		t.Fatalf("Outpost should hold Hedy once, under her ID: %+v", live)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("the found create did not settle: %+v", connection)
	}

	// A deletion removes the contact on Google.
	listed := f.contacts(t)
	bob := listed["Bob Byron"]
	w.change(t, http.MethodDelete, contactsPath+"/"+bob.ID, bob.ETag, nil, 204, "")
	w.awaitIdle(t)
	f.lastPeopleWrite(t, "people/c1002:deleteContact")
	if f.google.person("people/c1002") != nil {
		t.Fatal("Google still has the deleted contact")
	}
	if ids := searchIDs(t, f.davConnectFixture, "byron"); len(ids) != 0 {
		t.Fatalf("search still finds the deleted Contact: %v", ids)
	}

	// Google changed the contact the User deleted: it comes back, and the
	// deletion is kept for review.
	bakery := listed["Corner Bakery"]
	f.google.editPerson("people/c1003", map[string]any{"urls": []map[string]any{{"value": "https://bakery.example.test"}}})
	w.change(t, http.MethodDelete, contactsPath+"/"+bakery.ID, bakery.ETag, nil, 204, "")
	w.awaitIdle(t)
	if len(f.peopleWrites("people/c1003:deleteContact")) != 0 || f.google.person("people/c1003") == nil {
		t.Fatal("Outpost deleted a contact Google changed")
	}
	if back := f.contacts(t)["Corner Bakery"]; back.ID != bakery.ID {
		t.Fatalf("the changed contact should come back under its ID: %+v", f.contacts(t))
	}
	if conflicts := w.conflicts(t); len(conflicts) != 1 || conflicts[0].LocalOp != "delete" || conflicts[0].Reason != "changed_remotely" {
		t.Fatalf("expected the deletion kept for review: %+v", conflicts)
	}
	if ids := searchIDs(t, f.davConnectFixture, "bakery"); !slices.Equal(ids, []string{bakery.ID}) {
		t.Fatalf("search does not show the returned contact: %v", ids)
	}
}

// A deletion with no stored Google copy to compare, such as after the
// sync-token reset and before the next full sync stores it again, still
// reaches Google when Google's copy is the card the User deleted, and is kept
// for review when Google changed it.
func TestGoogleContactsDeleteWithoutStoredCopyHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	forget := func(resource string) {
		t.Helper()
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `DELETE FROM google_contacts WHERE resource_name = ?`, resource); err != nil {
			t.Fatal(err)
		}
	}
	listed := f.contacts(t)

	bob := listed["Bob Byron"]
	forget("people/c1002")
	w.change(t, http.MethodDelete, contactsPath+"/"+bob.ID, bob.ETag, nil, 204, "")
	w.awaitIdle(t)
	f.lastPeopleWrite(t, "people/c1002:deleteContact")
	if f.google.person("people/c1002") != nil {
		t.Fatal("Google still has the deleted contact")
	}
	if conflicts := w.conflicts(t); len(conflicts) != 0 {
		t.Fatalf("an unchanged contact's deletion became a conflict: %+v", conflicts)
	}

	bakery := listed["Corner Bakery"]
	forget("people/c1003")
	f.google.editPerson("people/c1003", map[string]any{"urls": []map[string]any{{"value": "https://bakery.example.test"}}})
	w.change(t, http.MethodDelete, contactsPath+"/"+bakery.ID, bakery.ETag, nil, 204, "")
	w.awaitIdle(t)
	if len(f.peopleWrites("people/c1003:deleteContact")) != 0 || f.google.person("people/c1003") == nil {
		t.Fatal("Outpost deleted a contact Google changed")
	}
	if conflicts := w.conflicts(t); len(conflicts) != 1 || conflicts[0].LocalOp != "delete" {
		t.Fatalf("expected the deletion kept for review: %+v", conflicts)
	}
}

// TestGoogleContactsBulkImportAndLimitsHTTP sends imports, moves, a merge and
// a bulk delete on a Google Address Book to Google, and refuses a photo,
// which Outpost cannot send to Google yet.
func TestGoogleContactsBulkImportAndLimitsHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	listed := f.contacts(t)
	ada, bob := listed["Ada Lovelace"], listed["Bob Byron"]

	// Photos stay as Google has them.
	photo := "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
	w.change(t, http.MethodPatch, contactsPath+"/"+ada.ID, ada.ETag, map[string]string{"photo": photo}, 403, "contact_photo_read_only")
	if writes := f.peopleWrites(""); len(writes) != 0 {
		t.Fatalf("a refused change reached Google: %+v", writes)
	}

	// An import of Contacts creates them on Google.
	file := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:import-katherine\r\nFN:Katherine Johnson\r\nN:Johnson;Katherine;;;\r\nTEL;TYPE=WORK:555 010 0300\r\nEND:VCARD\r\n" +
		"BEGIN:VCARD\r\nVERSION:4.0\r\nUID:import-dorothy\r\nFN:Dorothy Vaughan\r\nN:Vaughan;Dorothy;;;\r\nNOTE:Fortran\r\nEND:VCARD\r\n"
	resp, body := f.post(t, contactsPath+"/import", map[string]string{"address_book_id": f.bookID, "vcard": file})
	apiclient.AssertStatus(t, resp, body, 202, "")
	job := apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body)
	apiclient.Eventually(t, syncWaitLimit, "Contact import into Google Contacts", func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+job.JobID, nil, f.AliceCookie, nil)
		return res.StatusCode == 200 && apiclient.Decode[jobs.Job](t, raw).Status == jobs.StatusSucceeded
	})
	w.awaitIdle(t)
	creates := f.peopleWrites("people:createContact")
	if len(creates) != 2 || !strings.Contains(jsonOf(creates[0].Body)+jsonOf(creates[1].Body), "import-katherine") ||
		!strings.Contains(jsonOf(creates[0].Body)+jsonOf(creates[1].Body), "Fortran") {
		t.Fatalf("the import did not create both contacts on Google: %+v", creates)
	}
	if ids := searchIDs(t, f.davConnectFixture, "fortran"); len(ids) != 1 {
		t.Fatalf("search does not find the imported Contact: %v", ids)
	}

	// Moving Contacts out of Google Contacts removes them there; the copies
	// in a local Address Book stay local.
	mine := createAddressBookFor(t, f.syncFixture, f.AliceCookie, "Mine")
	resp, body = f.post(t, addressBooksPath+"/"+f.bookID+"/contacts/bulk", contactBatch{
		Action: "move", DestinationBookID: mine.ID, Contacts: []selectedContact{{ada.ID, ada.ETag}, {bob.ID, bob.ETag}},
	})
	apiclient.AssertStatus(t, resp, body, 200, "")
	w.awaitIdle(t)
	if f.google.person("people/c1001") != nil || f.google.person("people/c1002") != nil {
		t.Fatal("the moved contacts are still on Google")
	}
	moved := contactsByName(t, f.davConnectFixture, mine.ID)
	if moved["Ada Lovelace"].ID != ada.ID || moved["Bob Byron"].ID != bob.ID {
		t.Fatalf("the moved Contacts should keep their IDs in Mine: %+v", moved)
	}
	writes := len(f.peopleWrites(""))
	f.edit(t, moved["Ada Lovelace"], map[string]string{"first_name": "Local Ada"})
	f.syncNow(t, "succeeded")
	if got := f.peopleWrites(""); len(got) != writes {
		t.Fatalf("an edit in a local Address Book reached Google: %+v", got[writes:])
	}

	// A merge updates the survivor on Google with the combined details and
	// deletes the other contact there.
	listed = f.contacts(t)
	katherine, dorothy := listed["Katherine Johnson"], listed["Dorothy Vaughan"]
	w.change(t, http.MethodPost, addressBooksPath+"/"+f.bookID+contactMergeSuffix, "", mergeRequest{
		SurvivorID: katherine.ID, Confirmed: true, Contacts: []mergeSelection{{katherine.ID, katherine.ETag}, {dorothy.ID, dorothy.ETag}},
	}, 200, "")
	w.awaitIdle(t)
	survivor := ""
	for _, name := range f.google.livePeople() {
		if strings.Contains(jsonOf(f.google.person(name)["names"]), "Katherine") {
			survivor = name
		}
	}
	if survivor == "" || !strings.Contains(jsonOf(f.google.person(survivor)["biographies"]), "Fortran") ||
		len(f.peopleWrites(survivor+":updateContact")) != 1 || len(f.google.livePeople()) != 2 {
		t.Fatalf("the merge did not reach Google: %v %+v", f.google.livePeople(), f.peopleWrites(":updateContact"))
	}

	// A bulk delete removes the survivor from Google.
	katherine = f.contacts(t)["Katherine Johnson"]
	resp, body = f.post(t, addressBooksPath+"/"+f.bookID+"/contacts/bulk", contactBatch{
		Action: "delete", Contacts: []selectedContact{{katherine.ID, katherine.ETag}},
	})
	apiclient.AssertStatus(t, resp, body, 200, "")
	w.awaitIdle(t)
	if deletes := f.peopleWrites(":deleteContact"); len(deletes) != 4 {
		t.Fatalf("expected the moved, merged and deleted contacts removed on Google: %+v", deletes)
	}
	if people := f.google.livePeople(); !slices.Equal(people, []string{"people/c1003"}) {
		t.Fatalf("Google should keep only the bakery: %v", people)
	}
	if connection := f.connection(t); connection.PendingChanges != 0 || connection.FailedChanges != 0 || connection.Conflicts != 0 {
		t.Fatalf("the bulk actions did not settle: %+v", connection)
	}
}

func cardUID(t *testing.T, card string) string {
	t.Helper()
	for _, line := range strings.Split(card, "\r\n") {
		if uid, ok := strings.CutPrefix(line, "UID:"); ok {
			return uid
		}
	}
	t.Fatalf("card has no UID:\n%s", card)
	return ""
}

// TestGoogleContactsWritesUpgrade checks the forward upgrade: Google sign-in
// options that asked for read-only contacts ask for full access, other
// providers keep their scopes, and followed Google Address Books are listed
// again so each contact's Google version is stored.
func TestGoogleContactsWritesUpgrade(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	f := newSyncFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "google_contacts_writes")))
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	apps := map[string]string{
		"google": "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts.readonly",
		"other":  "https://www.googleapis.com/auth/contacts.readonly",
	}
	for provider, scopes := range apps {
		exec(`INSERT INTO sync_oauth_applications (id, provider, name, authorization_url, token_url, client_id, scopes)
			VALUES (?, ?, ?, 'https://auth.example.test/', 'https://token.example.test/', 'client', ?)`, provider+"-app", provider, provider, scopes)
	}
	tokens := map[string]string{}
	for _, c := range []struct{ kind, pillar string }{{"google", "contacts"}, {"google", "calendar"}, {"caldav", "contacts"}} {
		connection, collection := id.MustNew(id.PrefixSyncConnection), id.MustNew(id.PrefixSyncCollection)
		exec(`INSERT INTO sync_connections (id, workspace_id, kind) VALUES (?, ?, ?)`, connection, f.Alice.WorkspaceID, c.kind)
		exec(`INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, sync_token)
			VALUES (?, ?, ?, ?, 'https://dav.example.test/'||?, 'Book', 'token-1')`, collection, connection, f.Alice.WorkspaceID, c.pillar, collection)
		tokens[collection] = c.kind + "/" + c.pillar
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	read := func(query string, args ...any) string {
		t.Helper()
		var value string
		if err := upgraded.DB.Reader().QueryRowContext(t.Context(), query, args...).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	if got := read(`SELECT scopes FROM sync_oauth_applications WHERE id = 'google-app'`); got !=
		"https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts" {
		t.Fatalf("the Google sign-in option asks for %q", got)
	}
	if got := read(`SELECT scopes FROM sync_oauth_applications WHERE id = 'other-app'`); got != apps["other"] {
		t.Fatalf("another provider's scopes changed to %q", got)
	}
	for collection, what := range tokens {
		want := "token-1"
		if what == "google/contacts" {
			want = ""
		}
		if got := read(`SELECT sync_token FROM dav_collections WHERE id = ?`, collection); got != want {
			t.Fatalf("%s sync token = %q, want %q", what, got, want)
		}
	}
	if got := read(`SELECT count(*) FROM pragma_table_info('dav_pushes') WHERE name = 'create_sent'`); got != "1" {
		t.Fatal("the push queue cannot mark a sent create")
	}
}

// TestGoogleContactsReadOnlyAndDetachHTTP checks the shared switches on a
// Google Address Book: read-only refuses edits and sends nothing, and
// unfollowing with a change still waiting keeps local copies that never
// reach Google.
func TestGoogleContactsReadOnlyAndDetachHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	book := f.collection(t, googleContactsBook)
	ada := f.contacts(t)["Ada Lovelace"]

	// Read-only for the Address Book or the whole account refuses edits.
	for _, path := range []string{syncCollectionsPath + "/" + book.ID + "/read-only", connectionsPath + "/" + w.connectionID + "/read-only"} {
		resp, body := f.post(t, path, map[string]bool{"read_only": true})
		apiclient.AssertStatus(t, resp, body, 204, "")
		w.change(t, http.MethodPatch, contactsPath+"/"+ada.ID, ada.ETag, map[string]string{"first_name": "Locked"}, 403, "read_only_address_book")
		resp, body = f.post(t, path, map[string]bool{"read_only": false})
		apiclient.AssertStatus(t, resp, body, 204, "")
	}
	if writes := f.peopleWrites(""); len(writes) != 0 {
		t.Fatalf("a read-only Address Book wrote to Google: %+v", writes)
	}

	// A change waits after an outage; then Alice stops following and keeps
	// the copies.
	f.google.failPeople(googleFailure{http.StatusServiceUnavailable, "UNAVAILABLE", "The service is currently unavailable."})
	ada = f.contacts(t)["Ada Lovelace"]
	f.edit(t, ada, map[string]string{"first_name": "Detaching"})
	w.awaitIdle(t)
	if connection := f.connection(t); connection.PendingChanges != 1 {
		t.Fatalf("expected one waiting change: %+v", connection)
	}
	resp, body := f.post(t, syncCollectionsPath+"/"+book.ID+"/unfollow", map[string]any{"expected_events": 0, "expected_contacts": 3, "keep_copies": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if n := w.count(t, "SELECT count(*) FROM dav_pushes WHERE connection_id = ?", w.connectionID); n != 0 {
		t.Fatalf("%d changes survived unfollowing", n)
	}
	writes := len(f.peopleWrites(""))
	kept := contactsByName(t, f.davConnectFixture, book.AddressBookID)["Detaching Lovelace"]
	if kept.ID != ada.ID {
		t.Fatalf("the kept copy is missing: %+v", contactsByName(t, f.davConnectFixture, book.AddressBookID))
	}
	f.edit(t, kept, map[string]string{"first_name": "Kept"})
	f.syncNow(t, "succeeded")
	if got := f.peopleWrites(""); len(got) != writes {
		t.Fatalf("a detached copy reached Google: %+v", got[writes:])
	}
	if name := jsonOf(f.google.person("people/c1001")["names"]); !strings.Contains(name, `"givenName":"Ada"`) {
		t.Fatalf("Google got a change made before unfollowing: %s", name)
	}
	if ids := searchIDs(t, f.davConnectFixture, "kept"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search does not show the kept copy: %v", ids)
	}
}

// TestGoogleContactsRecoveryHTTP covers changes whose Google side is unclear
// or moved. It covers a create Google lists late, a Contact removed while its
// create's answer was lost, a contact Google renames, and one Google deleted
// that the User keeps. It also covers a delete after a change Outpost does
// not show, an import that names no groups and carries a property Google has
// no field for, and a Contact Group written over CardDAV.
func TestGoogleContactsRecoveryHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	settled := func(t *testing.T, step string) {
		t.Helper()
		if connection := f.connection(t); connection.PendingChanges != 0 || connection.Conflicts != 0 {
			t.Fatalf("%s did not settle: %+v %+v", step, connection, w.conflicts(t))
		}
	}
	links := func(t *testing.T, contactID string) []string {
		t.Helper()
		rows, err := f.TI.DB.Reader().QueryContext(t.Context(), "SELECT href FROM dav_cards WHERE contact_id = ?", contactID)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var hrefs []string
		for rows.Next() {
			var href string
			if err := rows.Scan(&href); err != nil {
				t.Fatal(err)
			}
			hrefs = append(hrefs, href[strings.LastIndex(href, "/people/")+1:])
		}
		return hrefs
	}

	// Google takes a create and its answer is lost, and its sync listing
	// does not show the new contact yet: the retry still finds it.
	f.google.lagSync(true)
	f.google.loseNextAnswers(1)
	resp, body := f.post(t, addressBooksPath+"/"+f.bookID+"/contacts", map[string]string{"first_name": "Hedy", "last_name": "Lamarr"})
	apiclient.AssertStatus(t, resp, body, 201, "")
	hedy := apiclient.Decode[bookContact](t, body)
	w.awaitIdle(t)
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if creates := f.peopleWrites("people:createContact"); len(creates) != 1 {
		t.Fatalf("a create Google listed late was sent twice: %+v", creates)
	}
	if got := links(t, hedy.ID); !slices.Equal(got, []string{"people/c9001"}) {
		t.Fatalf("the found create is not linked to its Google contact: %v", got)
	}
	settled(t, "the late create")

	// The User deletes a Contact whose create's answer was lost: the contact
	// Google made goes too.
	f.google.loseNextAnswers(1)
	resp, body = f.post(t, addressBooksPath+"/"+f.bookID+"/contacts", map[string]string{"first_name": "Ida", "last_name": "Rhodes"})
	apiclient.AssertStatus(t, resp, body, 201, "")
	ida := apiclient.Decode[bookContact](t, body)
	w.awaitIdle(t)
	w.change(t, http.MethodDelete, contactsPath+"/"+ida.ID, ida.ETag, nil, 204, "")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if f.google.person("people/c9002") != nil {
		t.Fatalf("the removed Contact stayed on Google: %v", f.google.livePeople())
	}
	f.google.lagSync(false)
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if _, back := f.contacts(t)["Ida Rhodes"]; back || len(f.peopleWrites("people:createContact")) != 2 {
		t.Fatalf("the removed Contact came back: %+v", f.contacts(t))
	}
	settled(t, "the removed create")

	// Google renames a contact when an edit links it to a profile: the
	// Contact follows it.
	f.google.renameOnUpdate("people/c1001", "people/c7001")
	ada := f.edit(t, f.contacts(t)["Ada Lovelace"], map[string]string{"organization": "Engines"})
	w.awaitIdle(t)
	if got := links(t, ada.ID); !slices.Equal(got, []string{"people/c7001"}) {
		t.Fatalf("the Contact did not follow its renamed Google contact: %v", got)
	}
	settled(t, "the rename")
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	if live := f.contacts(t); live["Ada Lovelace"].ID != ada.ID || len(live) != 4 {
		t.Fatalf("the sync should keep one Ada under her ID: %+v", live)
	}
	ada = f.edit(t, f.contacts(t)["Ada Lovelace"], map[string]string{"organization": "Analytical Engines"})
	w.awaitIdle(t)
	f.lastPeopleWrite(t, "people/c7001:updateContact")
	settled(t, "the edit after the rename")

	// Google deleted a contact the User edited; keeping the User's copy
	// creates it on Google again.
	bob := f.contacts(t)["Bob Byron"]
	f.google.removePerson("people/c1002")
	f.edit(t, bob, map[string]string{"organization": "Poets"})
	w.awaitIdle(t)
	conflicts := w.conflicts(t)
	if len(conflicts) != 1 || conflicts[0].Reason != "deleted_remotely" {
		t.Fatalf("expected the edit of the deleted contact kept for review: %+v", conflicts)
	}
	w.change(t, http.MethodPost, syncConflictsPath+"/"+conflicts[0].ID+"/overwrite", conflicts[0].ETag, nil, 204, "")
	w.awaitIdle(t)
	if created := f.peopleWrites("people:createContact"); len(created) != 3 || !strings.Contains(jsonOf(created[2].Body), "Poets") {
		t.Fatalf("keeping the User's copy did not create it again: %+v", created)
	}
	// Google's delete removed the local Contact, so the kept copy returns
	// as a new one.
	if got := links(t, f.contacts(t)["Bob Byron"].ID); !slices.Equal(got, []string{"people/c9003"}) {
		t.Fatalf("the kept Contact is not linked to its new Google contact: %v", got)
	}
	settled(t, "keeping the deleted contact")

	// Google changed a field Outpost does not show; deleting the Contact
	// keeps Google's copy for review instead of deleting it.
	bakery := f.contacts(t)["Corner Bakery"]
	f.google.editPerson("people/c1003", map[string]any{"occupations": []map[string]any{{"value": "Baker"}}})
	w.change(t, http.MethodDelete, contactsPath+"/"+bakery.ID, bakery.ETag, nil, 204, "")
	w.awaitIdle(t)
	if len(f.peopleWrites("people/c1003:deleteContact")) != 0 || f.google.person("people/c1003") == nil {
		t.Fatal("Outpost deleted a contact Google changed")
	}
	if conflicts := w.conflicts(t); len(conflicts) != 1 || conflicts[0].LocalOp != "delete" {
		t.Fatalf("expected the deletion kept for review: %+v", conflicts)
	}
	kept := w.conflicts(t)[0]
	w.change(t, http.MethodPost, syncConflictsPath+"/"+kept.ID+"/keep-remote", kept.ETag, nil, 204, "")
	w.awaitIdle(t)

	// An import that updates Ada names none of her groups and carries a
	// property Google has no field for: Google keeps her groups, and the
	// Contact keeps the property through later Google changes.
	card, _ := rawContactVCard(t, f.syncFixture, ada.ID)
	groups := jsonOf(f.google.person("people/c7001")["memberships"])
	file := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + cardUID(t, card) + "\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\n" +
		"NOTE:Imported note\r\nX-SHOE-SIZE:38\r\nEND:VCARD\r\n"
	resp, body = f.post(t, contactsPath+"/import", map[string]string{"address_book_id": f.bookID, "vcard": file, "duplicate_policy": "update"})
	apiclient.AssertStatus(t, resp, body, 202, "")
	job := apiclient.Decode[struct {
		JobID string `json:"job_id"`
	}](t, body)
	apiclient.Eventually(t, syncWaitLimit, "updating import into Google Contacts", func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+job.JobID, nil, f.AliceCookie, nil)
		return res.StatusCode == 200 && apiclient.Decode[jobs.Job](t, raw).Status == jobs.StatusSucceeded
	})
	w.awaitIdle(t)
	update := f.lastPeopleWrite(t, "people/c7001:updateContact")
	if query, _ := url.ParseQuery(update.Query); strings.Contains(query.Get("updatePersonFields"), "memberships") ||
		jsonOf(f.google.person("people/c7001")["memberships"]) != groups {
		t.Fatalf("an import naming no groups changed Ada's groups: %s", update.Query)
	}
	if !strings.Contains(jsonOf(f.google.person("people/c7001")["biographies"]), "Imported note") {
		t.Fatalf("the import did not reach Google: %+v", update.Body)
	}
	settled(t, "the import")
	f.google.editPerson("people/c7001", map[string]any{"nicknames": []map[string]any{{"value": "Countess"}}})
	f.syncNow(t, "succeeded")
	w.awaitIdle(t)
	card, _ = rawContactVCard(t, f.syncFixture, ada.ID)
	assertCardLines(t, "Ada", card, "NICKNAME:Countess", "NOTE:Imported note", "X-SHOE-SIZE:38")

	// A Contact Group written over CardDAV reaches Google too.
	resp, body = f.post(t, addressBooksPath+"/"+f.bookID+"/dav-exposure", map[string]bool{"dav_exposed": true})
	apiclient.AssertStatus(t, resp, body, 200, "")
	native := newCardDAVClient(t, f.syncFixture, f.AliceCookie, "")
	book := native.contacts + listAddressBooks(t, f.davConnectFixture)[f.bookID].Slug + "/"
	group := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:native-group\r\nFN:Locals\r\nN:Locals;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD\r\n"
	native.put(t, book+"native-group.vcf", group, map[string]string{"If-None-Match": "*"}, http.StatusCreated)
	w.awaitIdle(t)
	if writes := f.peopleWrites("contactGroups"); len(writes) != 1 || !strings.Contains(jsonOf(writes[0].Body), "native-group") ||
		f.google.groupByName("Locals") == nil || len(bookGroups(t, f.syncFixture, f.bookID)) != 2 {
		t.Fatalf("a CardDAV group write did not reach Google: %+v", writes)
	}
	settled(t, "the CardDAV group")
}

// TestGoogleContactsPhotoRefusedHTTP refuses a photo for Google Contacts on
// every path, since Outpost cannot send one to Google and would lose it when
// it shows Google's copy: a native CardDAV write and a move from another
// Address Book are refused before anything changes.
func TestGoogleContactsPhotoRefusedHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleContactsWriteFixture(t)
	w := f.twoWay
	ada := f.contacts(t)["Ada Lovelace"]
	photo := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

	resp, body := f.post(t, addressBooksPath+"/"+f.bookID+"/dav-exposure", map[string]bool{"dav_exposed": true})
	apiclient.AssertStatus(t, resp, body, 200, "")
	native := newCardDAVClient(t, f.syncFixture, f.AliceCookie, "")
	book := native.contacts + listAddressBooks(t, f.davConnectFixture)[f.bookID].Slug + "/"
	pictured := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:native-pictured\r\nFN:Pictured\r\nN:;Pictured;;;\r\nPHOTO;ENCODING=b;TYPE=PNG:" + photo + "\r\nEND:VCARD\r\n"
	native.put(t, book+"native-pictured.vcf", pictured, map[string]string{"If-None-Match": "*"}, http.StatusForbidden)
	card, _ := rawContactVCard(t, f.syncFixture, ada.ID)
	withPhoto := strings.Replace(card, "END:VCARD", "PHOTO;ENCODING=b;TYPE=PNG:"+photo+"\r\nEND:VCARD", 1)
	current, _ := native.call(t, http.MethodGet, book+ada.ID+".vcf", "", nil, http.StatusOK)
	native.put(t, book+ada.ID+".vcf", withPhoto, map[string]string{"If-Match": current.Header.Get("ETag")}, http.StatusForbidden)
	if after, _ := rawContactVCard(t, f.syncFixture, ada.ID); after != card {
		t.Fatalf("a refused CardDAV write changed Ada: %q", after)
	}

	// A Contact with a photo stays where it is.
	mine := createAddressBookFor(t, f.syncFixture, f.AliceCookie, "Mine")
	resp, body = f.post(t, addressBooksPath+"/"+mine.ID+"/contacts", map[string]string{"first_name": "Pictured", "photo": "data:image/png;base64," + photo})
	apiclient.AssertStatus(t, resp, body, 201, "")
	local := apiclient.Decode[bookContact](t, body)
	resp, body = f.post(t, addressBooksPath+"/"+mine.ID+"/contacts/bulk", contactBatch{
		Action: "move", DestinationBookID: f.bookID, Contacts: []selectedContact{{local.ID, local.ETag}},
	})
	apiclient.AssertStatus(t, resp, body, 403, "contact_photo_read_only")
	if kept, _ := rawContactVCard(t, f.syncFixture, local.ID); !strings.Contains(kept, "PHOTO") {
		t.Fatalf("a refused move lost the photo: %q", kept)
	}
	if moved := contactsByName(t, f.davConnectFixture, mine.ID); moved["Pictured"].ID != local.ID {
		t.Fatalf("a refused move took the Contact out of Mine: %+v", moved)
	}

	w.awaitIdle(t)
	if writes := f.peopleWrites(""); len(writes) != 0 {
		t.Fatalf("a refused photo reached Google: %+v", writes)
	}
	if _, ok := f.contacts(t)["Pictured"]; ok {
		t.Fatal("a refused photo added a Contact to Google Contacts")
	}
}
