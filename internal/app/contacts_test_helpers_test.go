package app_test

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	addressBooksPath   = "/api/v1/address-books"
	contactsPath       = "/api/v1/contacts"
	contactGroupsPath  = "/api/v1/contact-groups"
	contactSearchPath  = "/api/v1/contacts/search"
	contactMergeSuffix = "/contacts/merge"
)

type selectedContact struct {
	ID      string `json:"id"`
	IfMatch string `json:"if_match,omitempty"`
}

type contactBatch struct {
	Action            string            `json:"action"`
	DestinationBookID string            `json:"destination_book_id,omitempty"`
	Contacts          []selectedContact `json:"contacts"`
}

type groupDocument struct {
	ID    string
	Name  string
	VCard string
	ETag  string
}

type mergeSelection struct {
	ID      string `json:"id"`
	IfMatch string `json:"if_match"`
}

type mergeRequest struct {
	SurvivorID string           `json:"survivor_id"`
	Confirmed  bool             `json:"confirmed"`
	Contacts   []mergeSelection `json:"contacts"`
}

type contactSearchHit struct {
	ID            string
	AddressBookID string `json:"address_book_id"`
	Organization  string
	NameHighlight drive.HighlightedText `json:"name_highlight"`
	Snippet       *drive.HighlightedText
}

type contactSearchPage struct {
	Items      []contactSearchHit
	TotalCount int     `json:"total_count"`
	NextCursor *string `json:"next_cursor"`
	HasMore    bool    `json:"has_more"`
}

func groupBook(t *testing.T, f isolationFixture, name string) string {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": name}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 201, "")
	return addressBooksPath + "/" + decodeIsolation[struct{ ID string }](t, body).ID
}

func groupContact(t *testing.T, f isolationFixture, book, name string) (string, string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, "POST", book+"/contacts", map[string]string{"first_name": name}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 201, "")
	return decodeIsolation[struct{ ID string }](t, body).ID, resp.Header.Get("ETag")
}

func selectContact(t *testing.T, f isolationFixture, book, name string) selectedContact {
	t.Helper()
	contactID, etag := groupContact(t, f, book, name)
	return selectedContact{contactID, etag}
}

func contactDelta(t *testing.T, f isolationFixture, since int64) httpapi.SyncChangesResponseBody {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, "GET", fmt.Sprintf("/api/v1/sync/changes?pillars=contacts&since=%d", since), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.SyncChangesResponseBody](t, body)
}

func createMergeCard(t *testing.T, f isolationFixture, book, name string, cookie *http.Cookie) mergeSelection {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, "POST", book+"/contacts", map[string]string{"first_name": name}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 201, "")
	return mergeSelection{decodeIsolation[struct{ ID string }](t, body).ID, resp.Header.Get("ETag")}
}

func assertUnchangedMergeCard(t *testing.T, f isolationFixture, cookie *http.Cookie, selection mergeSelection) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, "GET", contactsPath+"/"+selection.ID+"/vcard", nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if resp.Header.Get("ETag") != selection.IfMatch {
		t.Fatalf("failed merge changed Contact: %s", body)
	}
}

func contactPhotoPNG(t *testing.T, shade color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	img.SetNRGBA(0, 0, shade)
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func searchContactsHTTP(t *testing.T, f isolationFixture, query url.Values) contactSearchPage {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, contactSearchPath+"?"+query.Encode(), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy: %q", got)
	}
	return decodeIsolation[contactSearchPage](t, body)
}

// Upgrade tests seed an older schema directly. The current routes and
// generated queries name columns that older migrations have yet to add.

func seedLegacyAddressBook(t *testing.T, ti *testutil.TestInstance, workspaceID, slug, name string) string {
	t.Helper()
	bookID := id.MustNew(id.PrefixAddressBook)
	if _, err := ti.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, ?, ?)", bookID, workspaceID, name, slug); err != nil {
		t.Fatal(err)
	}
	return bookID
}

// seedLegacyContact requires the uid column from the Contact Groups migration.
func seedLegacyContact(t *testing.T, ti *testutil.TestInstance, workspaceID, bookID, contactID, uid, firstName, card string) {
	t.Helper()
	if _, err := ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO contacts
		(id, workspace_id, address_book_id, first_name, last_name, organization, card, uid) VALUES (?, ?, ?, ?, '', '', ?, ?)`,
		contactID, workspaceID, bookID, firstName, card, uid); err != nil {
		t.Fatal(err)
	}
}

func seedLegacyContactGroup(t *testing.T, ti *testutil.TestInstance, workspaceID, bookID, groupID, uid, name, card string, members ...string) {
	t.Helper()
	if _, err := ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO contact_groups
		(id, workspace_id, address_book_id, uid, name, card) VALUES (?, ?, ?, ?, ?, ?)`,
		groupID, workspaceID, bookID, uid, name, card); err != nil {
		t.Fatal(err)
	}
	for _, member := range members {
		if _, err := ti.DB.Writer().ExecContext(t.Context(),
			"INSERT INTO contact_group_members (group_id, member_uid) VALUES (?, ?)", groupID, member); err != nil {
			t.Fatal(err)
		}
	}
}

func contactIsolationTarget(card bool) func(*testing.T, isolationFixture) isolationTarget {
	return func(t *testing.T, f isolationFixture) isolationTarget {
		t.Helper()
		headers := sameOriginHeaders(f.ti)
		resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": "Personal"}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, 201, "")
		book := decodeIsolation[struct{ ID string }](t, body)
		target := isolationTarget{id: book.ID, payload: map[string]string{"first_name": "Pat"}}
		if card {
			resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath+"/"+book.ID+"/contacts", target.payload, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 201, "")
			target.id = decodeIsolation[struct{ ID string }](t, body).ID
			target.headers = map[string]string{"If-Match": resp.Header.Get("ETag")}
			target.payload = map[string]string{"first_name": "Jan"}
		}
		return target
	}
}

func contactGroupIsolationTarget(groupID bool) func(*testing.T, isolationFixture) isolationTarget {
	return func(t *testing.T, f isolationFixture) isolationTarget {
		t.Helper()
		book := groupBook(t, f, "Personal")
		target := isolationTarget{id: strings.TrimPrefix(book, addressBooksPath+"/"), payload: map[string]string{"name": "Friends"}}
		if groupID {
			resp, body := doJSONReq(t, f.ti, "POST", book+"/groups", target.payload, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, 201, "")
			group := decodeIsolation[groupDocument](t, body)
			target.id = group.ID
			target.headers = map[string]string{"If-Match": group.ETag}
			target.payload = map[string]string{"name": "Neighbors"}
		}
		return target
	}
}

func bulkContactIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	book := groupBook(t, f, "Personal")
	contact := selectContact(t, f, book, "Ada")
	return isolationTarget{
		id:      strings.TrimPrefix(book, addressBooksPath+"/"),
		payload: contactBatch{Action: "delete", Contacts: []selectedContact{contact}},
		assertUnchanged: func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, "GET", contactsPath+"/"+contact.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if resp.Header.Get("ETag") != contact.IfMatch {
				t.Fatalf("denied request changed Contact: %s", body)
			}
		},
	}
}

func mergeContactIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	book := groupBook(t, f, "Merge isolation")
	keep := createMergeCard(t, f, book, "Ada", f.aliceCookie)
	copy := createMergeCard(t, f, book, "Augusta", f.aliceCookie)
	return isolationTarget{
		id:      strings.TrimPrefix(book, addressBooksPath+"/"),
		payload: mergeRequest{keep.ID, true, []mergeSelection{keep, copy}},
		assertUnchanged: func(t *testing.T) {
			assertUnchangedMergeCard(t, f, f.aliceCookie, keep)
			assertUnchangedMergeCard(t, f, f.aliceCookie, copy)
		},
	}
}

func contactPhotoIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := contactIsolationTarget(true)(t, f)
	data := contactPhotoPNG(t, color.NRGBA{R: 255, A: 255})
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = target.headers["If-Match"]
	resp, body := doJSONReq(t, f.ti, "PATCH", contactsPath+"/"+target.id, map[string]string{
		"photo": "data:image/png;base64," + base64.StdEncoding.EncodeToString(data),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	return isolationTarget{id: target.id}
}

func contactImportIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target := contactIsolationTarget(false)(t, f)
	target.payload = map[string]string{
		"address_book_id": target.id,
		"vcard":           "BEGIN:VCARD\nVERSION:4.0\nFN:Private\nUID:urn:example:private\nEND:VCARD\n",
	}
	return target
}
