//go:build interop

package app_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

const (
	davSyncProps = `<D:prop><D:getcontenttype/><D:getetag/></D:prop>`
	davFixtureNS = ` xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"`
)

func syncDAVReport(token, more string) string {
	return `<D:sync-collection` + davFixtureNS + `><D:sync-token>` + token + `</D:sync-token><D:sync-level>1</D:sync-level>` + davSyncProps + more + `</D:sync-collection>`
}

func (c davFixtureClient) sync(t *testing.T, collection, token, more string) davFixtureMultistatus {
	t.Helper()
	_, raw := c.call(t, "REPORT", collection, syncDAVReport(token, more), nil, 207)
	result := readDAVMultistatus(t, raw)
	if result.Token == "" {
		t.Fatalf("missing sync token: %s", raw)
	}
	return result
}

func bookGroups(t *testing.T, f isolationFixture, bookID string) []groupDocument {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, addressBooksPath+"/"+bookID+"/groups", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[struct{ Items []groupDocument }](t, body).Items
}

func providerGroup(uid, name string, members ...string) string {
	var lines strings.Builder
	for _, member := range members {
		lines.WriteString("MEMBER:urn:uuid:" + member + "\r\n")
	}
	return "BEGIN:VCARD\r\nVERSION:4.0\r\nKIND:group\r\nUID:" + uid + "\r\nFN:" + name + "\r\n" + lines.String() + "END:VCARD\r\n"
}

func appleCard(uid, name string, extra ...string) string {
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + name + "\r\nN:" + name + ";;;;\r\n" +
		strings.Join(extra, "") + "END:VCARD\r\n"
}

func appleGroup(uid, name string, members ...string) string {
	var lines strings.Builder
	for _, member := range members {
		lines.WriteString("X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + member + "\r\n")
	}
	return "BEGIN:VCARD\r\nVERSION:3.0\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nUID:" + uid + "\r\nFN:" + name +
		"\r\nN:" + name + ";;;;\r\n" + lines.String() + "END:VCARD\r\n"
}

func (f davConnectFixture) event(t *testing.T, eventID string) httpapi.CalendarEventDocument {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, calendarEventsPath+"/"+eventID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.CalendarEventDocument](t, body)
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

type listedAddressBook struct {
	ID               string
	Name             string
	Slug             string
	Writable         bool
	SyncConnectionID string `json:"sync_connection_id"`
	DAVExposed       bool   `json:"dav_exposed"`
	PhotosWritable   bool   `json:"photos_writable"`
}

func listAddressBooks(t *testing.T, f davConnectFixture) map[string]listedAddressBook {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, addressBooksPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	books := map[string]listedAddressBook{}
	for _, book := range decodeIsolation[struct{ Items []listedAddressBook }](t, body).Items {
		books[book.ID] = book
	}
	return books
}

type contactMemberships struct {
	Items            []struct{ ID, Name string }
	InlineCategories []string `json:"inline_categories"`
}

func memberships(t *testing.T, f davConnectFixture, contactID string) contactMemberships {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+contactID+"/groups", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[contactMemberships](t, body)
}

type cardTwoWayFixture struct {
	twoWayFixture
	people, work string
}

func (f cardTwoWayFixture) contacts(t *testing.T, bookID string) map[string]bookContact {
	t.Helper()
	return contactsByName(t, f.davConnectFixture, bookID)
}

func (f cardTwoWayFixture) group(t *testing.T, bookID, name string) groupDocument {
	t.Helper()
	for _, group := range bookGroups(t, f.isolationFixture, bookID) {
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
	assertAccountStatus(t, resp, body, 201, "")
	return decodeIsolation[bookContact](t, body)
}

func (f cardTwoWayFixture) editContact(t *testing.T, contact bookContact, fields any) bookContact {
	t.Helper()
	return decodeIsolation[bookContact](t, f.change(t, http.MethodPatch, contactsPath+"/"+contact.ID, contact.ETag, fields, 200, ""))
}

func (f cardTwoWayFixture) createGroup(t *testing.T, bookID, name string) groupDocument {
	t.Helper()
	resp, body := f.post(t, addressBooksPath+"/"+bookID+"/groups", map[string]string{"name": name})
	assertAccountStatus(t, resp, body, 201, "")
	return decodeIsolation[groupDocument](t, body)
}

func (f cardTwoWayFixture) cardOf(t *testing.T, contactID string) string {
	t.Helper()
	card, _ := rawContactVCard(t, f.isolationFixture, contactID)
	return card
}

func sorted(items ...string) []string {
	slices.Sort(items)
	return items
}

func assertContains(t *testing.T, raw string, want ...string) {
	t.Helper()
	for _, line := range want {
		if !strings.Contains(raw, line+"\r\n") {
			t.Fatalf("missing %q in:\n%s", line, raw)
		}
	}
}
