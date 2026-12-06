package syncconn_test

import (
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const googleContactsBook = "Google Contacts"

type googleDiscovery struct {
	Calendars      []httpapi.DiscoveredCalendar
	AddressBooks   []httpapi.DiscoveredAddressBook `json:"address_books"`
	ContactsAccess string                          `json:"contacts_access"`
	ContactsDetail string                          `json:"contacts_detail"`
}

func (f googleFixture) discoverGoogleAll(t *testing.T, grant string) googleDiscovery {
	t.Helper()
	resp, body := f.post(t, connectionsPath+"/google/discover", map[string]string{"oauth_grant_id": grant})
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[googleDiscovery](t, body)
}

// askForContacts is the Admin adding the Contacts scope to the Google app.
func (f *googleFixture) askForContacts(t *testing.T) {
	t.Helper()
	f.askForContactsScope(t, providersync.GoogleContactsScope)
}

// askForContactsReadOnly is the Admin adding only the read-only Contacts
// scope, which keeps Google Contacts read-only.
func (f *googleFixture) askForContactsReadOnly(t *testing.T) {
	t.Helper()
	f.askForContactsScope(t, providersync.GoogleContactsReadOnlyScope)
}

func (f *googleFixture) askForContactsScope(t *testing.T, scope string) {
	t.Helper()
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	request := f.appRequest()
	request["scopes"] = providersync.GoogleCalendarScope + " " + scope
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = f.app.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPut, "/api/v1/admin/sync/oauth-applications/"+f.app.ID, request, f.AdminCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	f.app = apiclient.Decode[httpapi.SyncOAuthApplication](t, body)
}

// googlePerson is a person resource in the shape people.connections.list
// returns.
func googlePerson(id, given, family, email string, groups ...string) map[string]any {
	person := map[string]any{
		"resourceName": "people/" + id, "etag": "%" + id,
		"metadata": map[string]any{"sources": []map[string]any{{"type": "CONTACT", "id": id, "updateTime": "2027-02-01T08:30:00Z"}}},
		"names":    []map[string]any{{"metadata": map[string]any{"primary": true}, "displayName": given + " " + family, "givenName": given, "familyName": family}},
	}
	if email != "" {
		person["emailAddresses"] = []map[string]any{{"metadata": map[string]any{"primary": true}, "value": email, "type": "work"}}
	}
	var memberships []map[string]any
	for _, group := range groups {
		memberships = append(memberships, map[string]any{"contactGroupMembership": map[string]any{"contactGroupResourceName": "contactGroups/" + group}})
	}
	if memberships != nil {
		person["memberships"] = memberships
	}
	return person
}

// seedContacts gives Alice three contacts, one in a Book club group, and the
// system groups Google always lists.
func (f googleFixture) seedContacts() {
	g := f.google
	g.setGroups(
		map[string]any{"resourceName": "contactGroups/5a1b", "groupType": "USER_CONTACT_GROUP", "name": "Book club", "formattedName": "Book club"},
		map[string]any{"resourceName": "contactGroups/myContacts", "groupType": "SYSTEM_CONTACT_GROUP", "name": "myContacts", "formattedName": "My Contacts"},
		map[string]any{"resourceName": "contactGroups/starred", "groupType": "SYSTEM_CONTACT_GROUP", "name": "starred", "formattedName": "Starred"},
	)
	g.putPerson(googlePerson("c1001", "Ada", "Lovelace", "ada@example.test", "myContacts", "starred", "5a1b"))
	g.putPerson(googlePerson("c1002", "Bob", "Byron", "bob@example.test", "myContacts"))
	g.putPerson(map[string]any{
		"resourceName": "people/c1003", "etag": "%c1003",
		"organizations": []map[string]any{{"metadata": map[string]any{"primary": true}, "name": "Corner Bakery"}},
		"phoneNumbers":  []map[string]any{{"metadata": map[string]any{"primary": true}, "value": "555 010 0100", "type": "home"}},
		"memberships":   []map[string]any{{"contactGroupMembership": map[string]any{"contactGroupResourceName": "contactGroups/myContacts"}}},
	})
}

// peopleRequests returns the People API requests for one path below
// /people/v1/.
func (f googleFixture) peopleRequests(path string) []googleRequest {
	return slices.DeleteFunc(f.google.seen(), func(r googleRequest) bool { return !strings.HasPrefix(r.Path, googlePeoplePath+path) })
}

func (f googleFixture) storedGoogleContacts(t *testing.T) int {
	t.Helper()
	var n int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM google_contacts`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestGoogleContactsConnectionHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	f.seed()
	f.seedContacts()
	f.google.grantContacts(true)
	// Read-only access keeps this test on reading; google_contacts_writes_test
	// covers edits.
	f.askForContactsReadOnly(t)

	// One sign-in lists Calendars and the account's contacts as one Address
	// Book, and the wizard follows both.
	grant := f.signIn(t, "").Get("oauth_grant")
	found := f.discoverGoogleAll(t, grant)
	contactsHref := feedAddress(f.server, davProviderHost) + googlePeoplePath + "people/me/connections"
	if found.ContactsAccess != "available" || len(found.Calendars) != 2 || len(found.AddressBooks) != 1 ||
		found.AddressBooks[0].Name != googleContactsBook || found.AddressBooks[0].Href != contactsHref {
		t.Fatalf("discovery should list the contacts as one Address Book: %+v", found)
	}
	resp, body := f.post(t, connectionsPath+"/google", map[string]any{
		"oauth_grant_id": grant, "calendars": found.Calendars,
		"address_books": []map[string]string{{"href": "https://elsewhere.example.test/people/me/connections", "name": "X"}},
	})
	apiclient.AssertStatus(t, resp, body, 422, "invalid_address_book_selection")
	resp, body = f.post(t, connectionsPath+"/google", map[string]any{"oauth_grant_id": grant, "calendars": found.Calendars, "address_books": found.AddressBooks})
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")

	connection := f.connection(t)
	book := f.collection(t, googleContactsBook)
	if connection.State != "ready" || connection.ContactsAccess != "available" || len(connection.Collections) != 3 ||
		book.Pillar != "contacts" || !book.Followed || book.AddressBookID == "" || book.Writable {
		t.Fatalf("the contacts should be a followed read-only Address Book: %+v", connection)
	}
	bookID := book.AddressBookID
	if listed := listAddressBooks(t, f.davConnectFixture)[bookID]; listed.Name != googleContactsBook || listed.Writable || listed.SyncConnectionID != connection.ID {
		t.Fatalf("the mirror Address Book should be read-only and linked: %+v", listed)
	}
	if events := subscriptionEvents(t, f.syncFixture); len(events) != 5 {
		t.Fatalf("the Calendars should sync alongside the contacts: %+v", events)
	}

	// Contacts arrive as vCards that keep their Google groups, and Google's
	// own groups become Contact Groups.
	listed := contactsByName(t, f.davConnectFixture, bookID)
	ada, bob, bakery := listed["Ada Lovelace"], listed["Bob Byron"], listed["Corner Bakery"]
	if len(listed) != 3 || ada.ID == "" || bob.ID == "" || bakery.ID == "" {
		t.Fatalf("expected Ada, Bob and the bakery: %+v", listed)
	}
	card, _ := rawContactVCard(t, f.syncFixture, ada.ID)
	assertCardLines(t, "Ada", card, "FN:Ada Lovelace", "N:Lovelace;Ada;;;", "EMAIL;TYPE=work;PREF=1:ada@example.test",
		"X-GOOGLE-RESOURCE:people/c1001", "X-GOOGLE-GROUP:contactGroups/starred", "X-GOOGLE-GROUP:contactGroups/5a1b")
	groups := bookGroups(t, f.syncFixture, bookID)
	if len(groups) != 1 || groups[0].Name != "Book club" {
		t.Fatalf("only the Book club should become a Contact Group: %+v", groups)
	}
	club := groups[0].ID
	if got := memberships(t, f.davConnectFixture, ada.ID); len(got.Items) != 1 || got.Items[0].ID != club {
		t.Fatalf("Ada should be in the Book club: %+v", got)
	}
	if ids := searchIDs(t, f.davConnectFixture, "lovelace"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search did not find the imported Contact: %v", ids)
	}
	if ids := searchIDs(t, f.davConnectFixture, "bakery"); !slices.Equal(ids, []string{bakery.ID}) {
		t.Fatalf("search did not find the company-only Contact: %v", ids)
	}
	// Another User sees none of Alice's Google contacts.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, contactSearchPath+"?q=lovelace", nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if hits := apiclient.Decode[contactSearchPage](t, body).Items; len(hits) != 0 {
		t.Fatalf("another User found Alice's Google contact: %+v", hits)
	}
	for _, path := range []string{addressBooksPath + "/" + bookID + "/contacts", contactsPath + "/" + ada.ID, contactsPath + "/" + ada.ID + "/vcard"} {
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.BobCookie, nil)
		apiclient.AssertStatus(t, resp, body, 404, "not_found")
	}

	// The mirror is read-only; copying makes a writable Contact.
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = ada.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+ada.ID, map[string]string{"first_name": "Local"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	resp, body = f.post(t, addressBooksPath+"/"+bookID+"/contacts", map[string]string{"first_name": "New"})
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	resp, body = f.post(t, addressBooksPath+"/"+bookID+"/groups", map[string]any{"name": "Locals"})
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	mine := createAddressBookFor(t, f.syncFixture, f.AliceCookie, "Mine")
	resp, body = f.post(t, addressBooksPath+"/"+bookID+"/contacts/bulk", contactBatch{
		Action: "copy", DestinationBookID: mine.ID, Contacts: []selectedContact{{ada.ID, ada.ETag}},
	})
	apiclient.AssertStatus(t, resp, body, 200, "")
	copied := contactsByName(t, f.davConnectFixture, mine.ID)["Ada Lovelace"]
	if copied.ID == "" || copied.ID == ada.ID {
		t.Fatalf("copy did not create a new Contact: %+v", copied)
	}
	headers["If-Match"] = copied.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+copied.ID, map[string]string{"first_name": "Ada", "last_name": "Copy"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")

	// Incremental sync with the saved token: a change, an addition and a
	// deletion, and a new Book club member.
	before := len(f.peopleRequests("people/me/connections"))
	f.google.putPerson(googlePerson("c1001", "Ada", "King", "ada@example.test", "myContacts", "5a1b"))
	f.google.putPerson(googlePerson("c1004", "Grace", "Hopper", "grace@example.test", "myContacts", "5a1b"))
	f.google.removePerson("people/c1002")
	f.syncNow(t, "succeeded")
	listed = contactsByName(t, f.davConnectFixture, bookID)
	grace := listed["Grace Hopper"]
	if len(listed) != 3 || listed["Ada King"].ID != ada.ID || listed["Ada King"].ETag == ada.ETag || grace.ID == "" || listed["Bob Byron"].ID != "" {
		t.Fatalf("incremental sync did not mirror the changes: %+v", listed)
	}
	if got := memberships(t, f.davConnectFixture, grace.ID); len(got.Items) != 1 || got.Items[0].ID != club {
		t.Fatalf("Grace should have joined the Book club: %+v", got)
	}
	if ids := searchIDs(t, f.davConnectFixture, "byron"); len(ids) != 0 {
		t.Fatalf("a removed Contact is still searchable: %v", ids)
	}
	if ids := searchIDs(t, f.davConnectFixture, "king"); !slices.Equal(ids, []string{ada.ID}) {
		t.Fatalf("search did not follow the changed Contact: %v", ids)
	}
	for _, req := range f.peopleRequests("people/me/connections")[before:] {
		if query, _ := url.ParseQuery(req.Query); query.Get("syncToken") == "" {
			t.Fatalf("incremental sync did not use the People sync token: %+v", req)
		}
	}

	// An expired token relists and matches the Contacts Outpost already has.
	prior := contactsByName(t, f.davConnectFixture, bookID)
	before = len(f.peopleRequests("people/me/connections"))
	f.google.expireTokens()
	f.syncNow(t, "succeeded")
	if after := contactsByName(t, f.davConnectFixture, bookID); !maps.Equal(prior, after) {
		t.Fatalf("token expiry changed the Contacts: %+v -> %+v", prior, after)
	}
	relisted := false
	for _, req := range f.peopleRequests("people/me/connections")[before:] {
		query, _ := url.ParseQuery(req.Query)
		relisted = relisted || query.Get("syncToken") == "" && query.Get("pageToken") == ""
	}
	if !relisted {
		t.Fatal("an expired People sync token did not trigger a full listing")
	}

	// An account that suddenly lists nobody keeps its Contacts until the User
	// confirms.
	for _, name := range []string{"people/c1001", "people/c1003", "people/c1004"} {
		f.google.removePerson(name)
	}
	f.syncNow(t, "succeeded")
	if guarded := f.collection(t, googleContactsBook); guarded.State != "empty_guard" || len(contactsByName(t, f.davConnectFixture, bookID)) != 3 {
		t.Fatalf("an empty listing removed Contacts: %+v", guarded)
	}
	f.google.putPerson(map[string]any{
		"resourceName": "people/c1003", "etag": "%c1003b",
		"organizations": []map[string]any{{"metadata": map[string]any{"primary": true}, "name": "Corner Bakery"}},
	})
	f.syncNow(t, "succeeded")
	listed = contactsByName(t, f.davConnectFixture, bookID)
	if state := f.collection(t, googleContactsBook).State; state != "" || len(listed) != 1 || listed["Corner Bakery"].ID != bakery.ID {
		t.Fatalf("the guard did not clear once Google listed a contact again: %q %+v", state, listed)
	}

	// Stop following with keep: a writable local book, and no stored Google
	// contacts.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, syncCollectionsPath+"/"+book.ID+"/unfollow", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[struct{ Contacts int }](t, body).Contacts; got != 1 {
		t.Fatalf("stop-following preview counted %d contacts", got)
	}
	resp, body = f.post(t, syncCollectionsPath+"/"+book.ID+"/unfollow", map[string]any{"expected_events": 0, "expected_contacts": 1, "keep_copies": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if kept := listAddressBooks(t, f.davConnectFixture)[bookID]; !kept.Writable || kept.SyncConnectionID != "" ||
		contactsByName(t, f.davConnectFixture, bookID)["Corner Bakery"].ID != bakery.ID || f.storedGoogleContacts(t) != 0 {
		t.Fatalf("keeping the unfollowed contacts should leave a writable local book: %+v", kept)
	}
	resp, body = f.post(t, syncCollectionsPath+"/"+book.ID+"/follow", nil)
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	book = f.collection(t, googleContactsBook)
	refollowed := contactsByName(t, f.davConnectFixture, book.AddressBookID)["Corner Bakery"]
	if !book.Followed || book.AddressBookID == bookID || refollowed.ID == "" || refollowed.ID == bakery.ID {
		t.Fatalf("following again should mirror the contacts into a new book: %+v", book)
	}

	// Safe Disconnect counts the Contacts and removes them with the Calendars.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, connectionsPath+"/"+connection.ID+"/disconnect", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	counts := apiclient.Decode[struct{ Events, Contacts int }](t, body)
	if counts.Contacts != 1 {
		t.Fatalf("disconnect preview counted %+v", counts)
	}
	f.disconnectAll(t, connection.ID, counts.Events, 1, false)
	if _, ok := listAddressBooks(t, f.davConnectFixture)[book.AddressBookID]; ok || !slices.Equal(searchIDs(t, f.davConnectFixture, "bakery"), []string{bakery.ID}) {
		t.Fatal("disconnect left the mirror book, or lost the kept copy")
	}
	if n := f.storedGoogleContacts(t); n != 0 {
		t.Fatalf("disconnect kept %d Google contacts", n)
	}

	// Every mirrored change went through the shared Workspace change log.
	deltas := contactDelta(t, f.syncFixture, 0)
	for _, item := range []struct{ id, op string }{
		{ada.ID, "upsert"}, {ada.ID, "delete"}, {bob.ID, "delete"}, {grace.ID, "upsert"}, {club, "upsert"},
		{bookID, "upsert"}, {refollowed.ID, "delete"}, {book.AddressBookID, "delete"},
	} {
		if !slices.ContainsFunc(deltas.Items, func(d httpapi.SyncChangeItem) bool { return d.ResourceID == item.id && d.Op == item.op }) {
			t.Errorf("missing shared Contacts change %s %s", item.op, item.id)
		}
	}
	f.assertReadOnlyGoogle(t)
}

// TestGoogleContactsReadOnlyOnWritableAccountHTTP checks that a Google
// account whose Calendars accept edits but that granted only read access to
// contacts mirrors them read-only: no switch makes the Address Book
// writable, edits are refused, and nothing is queued for or sent to the
// People API. Once the Admin asks for full access and the User signs in
// again, the Address Book takes edits.
func TestGoogleContactsReadOnlyOnWritableAccountHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t)
	f.seed()
	f.seedContacts()
	f.google.grantContacts(true)
	f.askForContactsReadOnly(t)
	grant := f.signIn(t, "").Get("oauth_grant")
	found := f.discoverGoogleAll(t, grant)
	resp, body := f.post(t, connectionsPath+"/google", map[string]any{"oauth_grant_id": grant, "calendars": found.Calendars, "address_books": found.AddressBooks})
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")

	connection := f.connection(t)
	if connection.NeedsWriteAccess || connection.ReadOnly || connection.ContactsAccess != "available" {
		t.Fatalf("the account should be writable with contacts available: %+v", connection)
	}
	if !slices.ContainsFunc(connection.Collections, func(c httpapi.SyncCollectionResource) bool { return c.Pillar == "calendar" && c.Writable }) {
		t.Fatalf("the account's Calendars should accept edits: %+v", connection.Collections)
	}
	book := f.collection(t, googleContactsBook)
	if book.Writable || book.RemoteWritable {
		t.Fatalf("Google Contacts should be read-only on the provider: %+v", book)
	}

	// Turning every read-only switch off leaves the contacts read-only.
	resp, body = f.post(t, connectionsPath+"/"+connection.ID+"/read-only", map[string]bool{"read_only": false})
	apiclient.AssertStatus(t, resp, body, 204, "")
	resp, body = f.post(t, syncCollectionsPath+"/"+book.ID+"/read-only", map[string]bool{"read_only": false})
	apiclient.AssertStatus(t, resp, body, 204, "")
	if book = f.collection(t, googleContactsBook); book.Writable {
		t.Fatalf("a switch made Google Contacts writable: %+v", book)
	}
	if listed := listAddressBooks(t, f.davConnectFixture)[book.AddressBookID]; listed.Writable {
		t.Fatalf("the mirror Address Book became writable: %+v", listed)
	}

	ada := contactsByName(t, f.davConnectFixture, book.AddressBookID)["Ada Lovelace"]
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = ada.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+ada.ID, map[string]string{"first_name": "Local"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, contactsPath+"/"+ada.ID, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	resp, body = f.post(t, addressBooksPath+"/"+book.AddressBookID+"/contacts", map[string]string{"first_name": "New"})
	apiclient.AssertStatus(t, resp, body, 403, "read_only_address_book")
	f.syncNow(t, "succeeded")

	var queued int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM dav_pushes WHERE collection_id = ?`, book.ID).Scan(&queued); err != nil {
		t.Fatal(err)
	}
	if queued != 0 {
		t.Fatalf("%d Google Contacts changes were queued for Google", queued)
	}
	for _, req := range f.peopleRequests("") {
		if req.Method != http.MethodGet {
			t.Fatalf("Outpost wrote to the People API: %+v", req)
		}
	}

	// The Admin asks for full access and the User signs in again.
	f.askForContacts(t)
	if got := f.signIn(t, connection.ID).Get("reauthorized"); got != connection.ID {
		t.Fatalf("reauthorization redirect named %q", got)
	}
	f.syncNow(t, "succeeded")
	if book = f.collection(t, googleContactsBook); !book.Writable || !book.RemoteWritable {
		t.Fatalf("full Contacts access should make Google Contacts writable: %+v", book)
	}
	if listed := listAddressBooks(t, f.davConnectFixture)[book.AddressBookID]; !listed.Writable || listed.PhotosWritable {
		t.Fatalf("the mirror should take Contact and group edits but not photo changes yet: %+v", listed)
	}
}

// TestGoogleContactsReauthorizeHTTP covers a Google connection made before
// Outpost asked for contacts: the Admin adds the scope, the User signs in
// again, and the contacts become available without touching the Calendars.
func TestGoogleContactsReauthorizeHTTP(t *testing.T) {
	t.Parallel()
	// Token expiry comes from the wall clock, so the test clock starts there.
	f := newGoogleFixture(t, testutil.WithStartTime(time.Now()))
	f.seed()
	f.seedContacts()

	// The sign-in option asks for Calendars only, so People is never asked.
	found := f.discoverGoogleAll(t, f.signIn(t, "").Get("oauth_grant"))
	if found.ContactsAccess != "admin_required" || len(found.AddressBooks) != 0 || len(found.Calendars) != 2 {
		t.Fatalf("a Calendar-only sign-in should need an Admin for contacts: %+v", found)
	}
	f.connectGoogle(t, nil)
	connection := f.connection(t)
	if connection.ContactsAccess != "admin_required" || len(f.peopleRequests("")) != 0 {
		t.Fatalf("a Calendar-only connection should not reach Google Contacts: %+v", connection)
	}

	// The Admin adds the scope; the existing token still lacks it.
	f.askForContacts(t)
	if connection = f.connection(t); connection.ContactsAccess != "sign_in_again" {
		t.Fatalf("the connection should ask the User to sign in again: %+v", connection)
	}
	f.syncNow(t, "succeeded")
	if connection = f.connection(t); connection.State != "ready" || connection.ContactsAccess != "sign_in_again" || len(connection.Collections) != 2 {
		t.Fatalf("a token without contacts should keep syncing Calendars: %+v", connection)
	}
	// A User who unticks contacts on Google's consent screen is told the same.
	if found = f.discoverGoogleAll(t, f.signIn(t, "").Get("oauth_grant")); found.ContactsAccess != "sign_in_again" || len(found.AddressBooks) != 0 {
		t.Fatalf("a sign-in without contacts should say to sign in again: %+v", found)
	}

	// Signing in again with contacts lists the Address Book to follow.
	f.google.grantContacts(true)
	if got := f.signIn(t, connection.ID).Get("reauthorized"); got != connection.ID {
		t.Fatalf("reauthorization redirect named %q", got)
	}
	awaitSyncJob(t, f.syncFixture, f.connectionJob(t, connection.ID), "succeeded")
	if connection = f.connection(t); connection.ContactsAccess != "available" || connection.State != "ready" {
		t.Fatalf("signing in again should make contacts available: %+v", connection)
	}
	book := f.collection(t, googleContactsBook)
	if book.Followed || book.Pillar != "contacts" {
		t.Fatalf("the contacts should be offered, not followed: %+v", book)
	}
	resp, body := f.post(t, syncCollectionsPath+"/"+book.ID+"/follow", nil)
	awaitSyncJob(t, f.syncFixture, jobOf(t, resp, body), "succeeded")
	book = f.collection(t, googleContactsBook)
	ada := contactsByName(t, f.davConnectFixture, book.AddressBookID)["Ada Lovelace"]
	if len(contactsByName(t, f.davConnectFixture, book.AddressBookID)) != 3 || ada.ID == "" {
		t.Fatalf("following the contacts did not mirror them: %+v", book)
	}

	// Google revokes the access token early: Outpost renews it once and reads
	// contacts with the new one.
	f.google.setBearer("rotated elsewhere")
	f.syncNow(t, "succeeded")
	if got := f.refreshes(t); got != 1 {
		t.Fatalf("expected one refresh, got %d", got)
	}
	people := f.peopleRequests("people/me/connections")
	if last := people[len(people)-1]; last.Authorization != "Bearer access-4-1" {
		t.Fatalf("the renewed token was not used for contacts: %+v", last)
	}

	// The User later removes the contacts permission: Calendars keep syncing,
	// the Contacts stay, and Settings says to sign in again.
	f.google.grantContacts(false)
	f.google.putPerson(googlePerson("c1001", "Ada", "King", "ada@example.test"))
	f.syncNow(t, "succeeded")
	connection = f.connection(t)
	if book = f.collection(t, googleContactsBook); connection.ContactsAccess != "sign_in_again" || book.State != "error" ||
		!strings.Contains(book.Detail, "Sign in again") || contactsByName(t, f.davConnectFixture, book.AddressBookID)["Ada Lovelace"].ID != ada.ID {
		t.Fatalf("losing the contacts permission should keep the Contacts and say why: %+v %+v", connection, book)
	}
	if events := subscriptionEvents(t, f.syncFixture); len(events) != 5 {
		t.Fatalf("losing contacts should not touch the Calendars: %+v", events)
	}
	// Without the permission the Contacts cannot be followed again.
	resp, body = f.post(t, syncCollectionsPath+"/"+book.ID+"/unfollow", map[string]any{"expected_events": 0, "expected_contacts": 3, "keep_copies": true})
	apiclient.AssertStatus(t, resp, body, 204, "")
	resp, body = f.post(t, syncCollectionsPath+"/"+book.ID+"/follow", nil)
	apiclient.AssertStatus(t, resp, body, 409, "contacts_access_required")
	if book = f.collection(t, googleContactsBook); book.Followed {
		t.Fatalf("a refused follow should leave the contacts unfollowed: %+v", book)
	}
	f.assertReadOnlyGoogle(t)
}

// TestGoogleContactsUpgradeMarksGoogleAccounts checks that Google accounts
// connected before Contacts existed are marked as missing the Contacts
// permission, and other provider accounts are not.
func TestGoogleContactsUpgradeMarksGoogleAccounts(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	f := newSyncFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "google_contacts_sync")))
	accounts := map[string]bool{}
	for _, provider := range []string{"google", "icloud"} {
		connection, kind, auth := id.MustNew(id.PrefixSyncConnection), "caldav", "password"
		if provider == "google" {
			kind, auth = "google", "oauth"
		}
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `INSERT INTO sync_connections (id, workspace_id, kind) VALUES (?, ?, ?)`,
			connection, f.Alice.WorkspaceID, kind); err != nil {
			t.Fatal(err)
		}
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `INSERT INTO dav_connections (connection_id, provider, account_label, server_url,
			origin, auth_kind, credential_cipher, calendar_home_url) VALUES (?, ?, 'alice', 'https://dav.example.test/', 'https://dav.example.test', ?, '', '')`,
			connection, provider, auth); err != nil {
			t.Fatal(err)
		}
		accounts[connection] = provider == "google"
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	for connection, want := range accounts {
		var missing bool
		if err := upgraded.DB.Reader().QueryRowContext(t.Context(), `SELECT contacts_scope_missing FROM dav_connections WHERE connection_id = ?`,
			connection).Scan(&missing); err != nil {
			t.Fatal(err)
		}
		if missing != want {
			t.Fatalf("connection %s contacts_scope_missing = %v, want %v", connection, missing, want)
		}
	}
}

func assertCardLines(t *testing.T, name, card string, lines ...string) {
	t.Helper()
	unfolded := strings.ReplaceAll(card, "\r\n ", "")
	for _, line := range lines {
		if !strings.Contains(unfolded, "\r\n"+line+"\r\n") {
			t.Errorf("%s is missing %q:\n%s", name, line, unfolded)
		}
	}
}
