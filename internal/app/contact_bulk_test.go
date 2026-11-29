package app_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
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

func selectContact(t *testing.T, f isolationFixture, book, name string) selectedContact {
	t.Helper()
	id, etag := groupContact(t, f, book, name)
	return selectedContact{id, etag}
}

func contactDelta(t *testing.T, f isolationFixture, since int64) httpapi.SyncChangesResponseBody {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, "GET", fmt.Sprintf("/api/v1/sync/changes?pillars=contacts&since=%d", since), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[httpapi.SyncChangesResponseBody](t, body)
}

func TestBulkMoveContacts(t *testing.T) {
	f := newIsolationFixture(t)
	source, dest := groupBook(t, f, "Source"), groupBook(t, f, "Destination")
	sourceID := strings.TrimPrefix(source, addressBooksPath+"/")
	destID := strings.TrimPrefix(dest, addressBooksPath+"/")
	ada := selectContact(t, f, source, "Ada")
	lin := selectContact(t, f, source, "Lin")
	stays := selectContact(t, f, source, "Stays")
	headers := sameOriginHeaders(f.ti)

	resp, body := doJSONReq(t, f.ti, "POST", source+"/groups", map[string]string{"name": "Friends"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	group := decodeIsolation[groupDocument](t, body)
	groupPath := contactGroupsPath + "/" + group.ID
	headers["If-Match"] = group.ETag
	resp, body = doJSONReq(t, f.ti, "PATCH", groupPath, map[string][]string{"add_contact_ids": {ada.ID, lin.ID, stays.ID}}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	group = decodeIsolation[groupDocument](t, body)
	delete(headers, "If-Match")

	cardPath := contactsPath + "/" + ada.ID + "/vcard"
	resp, body = doJSONReq(t, f.ti, "GET", cardPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	original := decodeIsolation[struct{ VCard string }](t, body).VCard
	destGroupCard := strings.Replace(contacts.NewGroupCard("assembly", "Assembly"), "END:VCARD",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+strings.TrimPrefix(ada.ID, "cnt_")+"\r\nEND:VCARD", 1)
	resp, body = doJSONReq(t, f.ti, "POST", dest+"/groups", map[string]string{"vcard": destGroupCard}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	assertContactSearchIDs(t, f, "friends", sourceID, ada.ID, lin.ID, stays.ID)
	assertContactSearchIDs(t, f, "assembly", destID)
	since := contactDelta(t, f, 0).LatestSeq

	batch := contactBatch{"move", destID, []selectedContact{ada, {lin.ID, `"obsolete"`}}}
	resp, body = doJSONReq(t, f.ti, "POST", source+"/contacts/bulk", batch, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 412, "precondition_failed")
	problem := decodeIsolation[struct {
		ContactID   string `json:"contact_id"`
		CurrentETag string `json:"current_etag"`
	}](t, body)
	if problem.ContactID != lin.ID || problem.CurrentETag != lin.IfMatch {
		t.Fatalf("stale selection did not identify the Contact and its ETag: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, "GET", groupPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if unchanged := decodeIsolation[groupDocument](t, body); unchanged != group {
		t.Fatalf("stale batch changed source Group: %+v", unchanged)
	}
	if delta := contactDelta(t, f, since); len(delta.Items) != 0 {
		t.Fatalf("stale batch emitted Workspace changes: %+v", delta.Items)
	}

	batch.Contacts[1] = lin
	resp, body = doJSONReq(t, f.ti, "POST", source+"/contacts/bulk", batch, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	if got := decodeIsolation[struct{ Count int }](t, body).Count; got != 2 {
		t.Fatalf("moved %d Contacts, want 2", got)
	}
	resp, body = doJSONReq(t, f.ti, "GET", cardPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	newETag := resp.Header.Get("ETag")
	if card := decodeIsolation[struct{ VCard string }](t, body).VCard; card != original || newETag == ada.IfMatch {
		t.Fatalf("move changed the original vCard or kept the old ETag: %q %s", newETag, body)
	}
	resp, body = doJSONReq(t, f.ti, "GET", dest+"/contacts", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	to := decodeIsolation[struct {
		Items []struct {
			ID   string
			ETag string
		}
	}](t, body).Items
	if len(to) != 2 || to[0].ID != ada.ID || to[0].ETag != newETag || to[1].ID != lin.ID {
		t.Fatalf("moved Contacts did not retain IDs: %+v", to)
	}
	resp, body = doJSONReq(t, f.ti, "GET", source+"/contacts?group_id="+group.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	remaining := decodeIsolation[struct{ Items []selectedContact }](t, body).Items
	if len(remaining) != 1 || remaining[0].ID != stays.ID {
		t.Fatalf("unexpected source Group members: %+v", remaining)
	}
	resp, body = doJSONReq(t, f.ti, "GET", groupPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	card := decodeIsolation[groupDocument](t, body).VCard
	for _, c := range []selectedContact{ada, lin} {
		if strings.Contains(card, strings.TrimPrefix(c.ID, "cnt_")) {
			t.Fatalf("moved Contact remains in canonical Group vCard: %s", card)
		}
	}

	var changedContacts, changedGroups int
	for _, change := range contactDelta(t, f, since).Items {
		if change.Op != "upsert" || change.ParentID == nil || change.ETag == nil {
			t.Fatalf("unexpected Workspace change: %+v", change)
		}
		switch change.ResourceID {
		case ada.ID, lin.ID:
			changedContacts++
			if *change.ParentID != destID || (change.ResourceID == ada.ID && *change.ETag != newETag) {
				t.Fatalf("incorrect move change: %+v", change)
			}
		case group.ID:
			changedGroups++
			if *change.ParentID != sourceID {
				t.Fatalf("incorrect Group change: %+v", change)
			}
		default:
			t.Fatalf("unexpected changed resource: %+v", change)
		}
	}
	if changedContacts != 2 || changedGroups != 1 {
		t.Fatalf("want two Contact changes and one Group change, got %d and %d", changedContacts, changedGroups)
	}

	assertContactSearchIDs(t, f, "friends", sourceID, stays.ID)
	assertContactSearchIDs(t, f, "ada", sourceID)
	assertContactSearchIDs(t, f, "friends", destID)
	assertContactSearchIDs(t, f, "assembly", destID, ada.ID)
	resp, body = doJSONReq(t, f.ti, "POST", dest+"/contacts/bulk",
		contactBatch{"delete", "", []selectedContact{{ID: ada.ID, IfMatch: newETag}}}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	assertContactSearchIDs(t, f, "ada", destID)
	assertContactSearchIDs(t, f, "assembly", destID)
}

func TestBulkContactFailuresAndDelete(t *testing.T) {
	f := newIsolationFixture(t)
	source, dest := groupBook(t, f, "Source"), groupBook(t, f, "Destination")
	sourceID := strings.TrimPrefix(source, addressBooksPath+"/")
	destID := strings.TrimPrefix(dest, addressBooksPath+"/")
	first := selectContact(t, f, source, "First")
	second := selectContact(t, f, source, "Second")
	other := selectContact(t, f, dest, "Other")

	bob := isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}
	bobBook := groupBook(t, bob, "Bob's Address Book")
	bobContact := selectContact(t, bob, bobBook, "Bob")
	headers := sameOriginHeaders(f.ti)

	groupCard := contacts.NewGroupCard("urn:uuid:"+strings.TrimPrefix(second.ID, "cnt_"), "Collision")
	resp, body := doJSONReq(t, f.ti, "POST", dest+"/groups", map[string]string{"vcard": groupCard}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")

	sourceGroupCard := strings.Replace(contacts.NewGroupCard("team", "Team"), "END:VCARD",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+strings.TrimPrefix(first.ID, "cnt_")+"\r\nEND:VCARD", 1)
	resp, body = doJSONReq(t, f.ti, "POST", source+"/groups", map[string]string{"vcard": sourceGroupCard}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	sourceGroup := decodeIsolation[groupDocument](t, body)

	since := contactDelta(t, f, 0).LatestSeq
	tokensStatus, token := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, auth.ScopeRead))
	if tokensStatus != http.StatusOK || token.Access == "" {
		t.Fatalf("OAuth exchange returned %d", tokensStatus)
	}
	path := source + "/contacts/bulk"
	resp, body = doJSONReq(t, f.ti, "POST", path, contactBatch{"move", destID, []selectedContact{first}}, nil, bearer(token.Access))
	assertAccountStatus(t, resp, body, 403, "insufficient_scope")
	resp, body = doJSONReq(t, f.ti, "POST", path, contactBatch{"delete", "", []selectedContact{first}}, nil, bearer(token.Access))
	assertAccountStatus(t, resp, body, 403, "insufficient_scope")

	oversized := make([]selectedContact, 201)
	for i := range oversized {
		oversized[i] = first
	}
	for _, tc := range []struct {
		name      string
		batch     contactBatch
		status    int
		code      string
		contactID string
	}{
		{"cross-Workspace destination", contactBatch{"move", strings.TrimPrefix(bobBook, addressBooksPath+"/"), []selectedContact{first}}, 404, "not_found", ""},
		{"cross-Workspace Contact", contactBatch{"delete", "", []selectedContact{first, bobContact}}, 404, "not_found", bobContact.ID},
		{"wrong source book", contactBatch{"delete", "", []selectedContact{first, other}}, 404, "not_found", other.ID},
		{"UID already in destination", contactBatch{"move", destID, []selectedContact{first, second}}, 409, "duplicate_contact_uid", second.ID},
		{"missing ETag", contactBatch{"delete", "", []selectedContact{first, {ID: second.ID}}}, 428, "precondition_required", second.ID},
		{"duplicate selection", contactBatch{"delete", "", []selectedContact{first, first}}, 422, "duplicate_contact", first.ID},
		{"same Address Book", contactBatch{"move", sourceID, []selectedContact{first}}, 409, "same_address_book", ""},
		{"move without destination", contactBatch{"move", "", []selectedContact{first}}, 422, "invalid_destination", ""},
		{"delete with destination", contactBatch{"delete", destID, []selectedContact{first}}, 422, "invalid_destination", ""},
		{"more than 200 Contacts", contactBatch{"delete", "", oversized}, 422, "validation_failed", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, "POST", path, tc.batch, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, tc.status, tc.code)
			if problem := decodeIsolation[struct {
				ContactID string `json:"contact_id"`
			}](t, body); problem.ContactID != tc.contactID {
				t.Fatalf("expected failed Contact %q: %s", tc.contactID, body)
			}
		})
	}
	if delta := contactDelta(t, f, since); len(delta.Items) != 0 {
		t.Fatalf("rejected batches emitted Workspace changes: %+v", delta.Items)
	}
	groupPath := contactGroupsPath + "/" + sourceGroup.ID
	resp, body = doJSONReq(t, f.ti, "GET", groupPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if unchanged := decodeIsolation[groupDocument](t, body); unchanged != sourceGroup {
		t.Fatalf("rejected batches changed source Group: %+v", unchanged)
	}

	resp, body = doJSONReq(t, f.ti, "POST", path, contactBatch{"delete", "", []selectedContact{first, second}}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	if count := decodeIsolation[struct{ Count int }](t, body).Count; count != 2 {
		t.Fatalf("deleted %d Contacts, want 2", count)
	}
	for _, card := range []selectedContact{first, second} {
		resp, body := doJSONReq(t, f.ti, "GET", contactsPath+"/"+card.ID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, 404, "not_found")
	}
	resp, body = doJSONReq(t, f.ti, "GET", groupPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if current := decodeIsolation[groupDocument](t, body); strings.Contains(current.VCard, "X-ADDRESSBOOKSERVER-MEMBER:") || current.ETag == sourceGroup.ETag {
		t.Fatalf("bulk delete did not update Group: %s", body)
	}
	delta := contactDelta(t, f, since)
	if len(delta.Items) != 3 || delta.Items[0].ResourceID != sourceGroup.ID || delta.Items[0].Op != "upsert" {
		t.Fatalf("wrong changes after bulk delete: %+v", delta.Items)
	}
	for i, entry := range []selectedContact{first, second} {
		change := delta.Items[i+1]
		if change.ResourceID != entry.ID || change.Op != "delete" || change.ParentID == nil || *change.ParentID != sourceID {
			t.Fatalf("missing Contact tombstone: %+v", change)
		}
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
