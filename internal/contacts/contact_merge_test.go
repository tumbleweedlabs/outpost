package contacts_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type mergeSelection struct {
	ID      string `json:"id"`
	IfMatch string `json:"if_match"`
}

type mergeRequest struct {
	SurvivorID string           `json:"survivor_id"`
	Confirmed  bool             `json:"confirmed"`
	Contacts   []mergeSelection `json:"contacts"`
}

func createMergeCard(t *testing.T, f contactsFixture, book, name string, cookie *http.Cookie) mergeSelection {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, "POST", book+"/contacts", map[string]string{"first_name": name}, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	return mergeSelection{apiclient.Decode[struct{ ID string }](t, body).ID, resp.Header.Get("ETag")}
}

func TestMergeContactsPreservesSurvivorAndDistinctDetails(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	book := groupBook(t, f, "Merge contacts")
	keep := createMergeCard(t, f, book, "Ada", f.AliceCookie)
	duplicate := createMergeCard(t, f, book, "Augusta", f.AliceCookie)
	third := createMergeCard(t, f, book, "A. Lovelace", f.AliceCookie)
	unrelated := createMergeCard(t, f, book, "Lin", f.AliceCookie)
	uid := func(c mergeSelection) string { return "urn:uuid:" + strings.TrimPrefix(c.ID, "cnt_") }
	card := func(c mergeSelection, version, fields string) string {
		return strings.Join([]string{"BEGIN:VCARD", "VERSION:" + version, "UID:" + uid(c), fields, "END:VCARD", ""}, "\r\n")
	}
	// Seed imported-card properties through the same fixture seam as the Contact
	// editor test until the import endpoint lands. Observe results over HTTP.
	for _, fixture := range []struct {
		contact mergeSelection
		card    string
	}{
		{keep, card(keep, "4.0", "FN:Ada\r\nN:;Ada;;;\r\nORG:Home Lab\r\nBDAY:18151210\r\nitem1.EMAIL:ada@example.test\r\nitem1.X-ABLABEL:Home lab\r\nEMAIL;TYPE=WORK,HOME:shared@example.test\r\nNOTE:First note\r\nX-PRIVATE;X-ARG=\"a:b\":survivor\r\n continued")},
		{duplicate, card(duplicate, "3.0", "FN:Augusta\r\nN:;Augusta;;;\r\nORG:Studio\r\nBDAY:1815-12-11\r\nPHOTO;ENCODING=BASE64;TYPE=JPEG:/9j/4AAQ\r\n SkZJRg==\r\nitem2.EMAIL:ada@example.test\r\nitem2.X-ABLABEL:Home lab\r\nEMAIL;type=HOME,internet,work:shared@EXAMPLE.TEST\r\nitem1.TEL;TYPE=HOME:+15550100\r\nitem1.X-ABLABEL:Studio\r\nNOTE:Second note\r\nCATEGORIES:Imported\\, label\r\nX-OTHER:unknown")},
		{third, card(third, "4.0", "FN:A. Lovelace\r\nN:;A. Lovelace;;;\r\nBDAY;VALUE=DATE:1815-12-10\r\nADR:;;1 Main Street;London;;;UK\r\nNOTE:Second note")},
	} {
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", fixture.card, fixture.contact.ID); err != nil {
			t.Fatal(err)
		}
	}

	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", book+"/groups", map[string]string{"name": "Friends"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	group := apiclient.Decode[groupDocument](t, body)
	groupPath := contactGroupsPath + "/" + group.ID
	headers["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", groupPath, map[string][]string{"add_contact_ids": {duplicate.ID, third.ID, unrelated.ID}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	delete(headers, "If-Match")
	since := mergeDelta(t, f, 0).LatestSeq

	request := mergeRequest{keep.ID, true, []mergeSelection{duplicate, third, keep}}
	resp, body = apiclient.DoJSON(t, f.TI, "POST", book+contactMergeSuffix, request, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[struct {
		ID           string
		DisplayName  string `json:"display_name"`
		Organization string
	}](t, body); got.ID != keep.ID || got.DisplayName != "Ada" || got.Organization != "Home Lab" || resp.Header.Get("ETag") == keep.IfMatch {
		t.Fatalf("unexpected survivor: %s (%s)", body, resp.Header.Get("ETag"))
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", contactsPath+"/"+keep.ID+"/vcard", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	raw := apiclient.Decode[struct{ VCard string }](t, body).VCard
	for _, want := range []string{"VERSION:4.0", "UID:" + uid(keep), "FN:Ada", "X-PRIVATE;X-ARG=\"a:b\":survivor\r\n continued", "TEL;TYPE=HOME:+15550100", "X-ABLABEL:Studio", "X-OTHER:unknown", "CATEGORIES:Imported\\, label", "NOTE:First note", "ADR:;;1 Main Street;London;;;UK", "ORG:Studio", "BDAY:18151210", "X-ABDATE:1815-12-11", "X-ABLABEL:Birthday", "PHOTO:data:image/jpeg;base64,/9j/4AAQSkZJRg=="} {
		if !strings.Contains(raw, want) {
			t.Errorf("missing %q in merged vCard: %q", want, raw)
		}
	}
	for _, once := range []string{"EMAIL:ada@example.test", "NOTE:Second note", "\r\nUID:", "FN:", "BDAY:", "X-ABDATE:"} {
		if strings.Count(raw, once) != 1 {
			t.Errorf("want exactly one %q in merged vCard: %q", once, raw)
		}
	}
	if strings.Count(strings.ToLower(raw), "shared@example.test") != 1 {
		t.Errorf("equivalent EMAIL parameters produced a duplicate: %q", raw)
	}
	for _, retired := range []mergeSelection{duplicate, third} {
		resp, body = apiclient.DoJSON(t, f.TI, "GET", contactsPath+"/"+retired.ID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, 404, "not_found")
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", groupPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	raw = apiclient.Decode[groupDocument](t, body).VCard
	if strings.Count(raw, uid(keep)) != 1 || !strings.Contains(raw, uid(unrelated)) ||
		strings.Contains(raw, uid(duplicate)) || strings.Contains(raw, uid(third)) {
		t.Fatalf("unexpected canonical Group vCard: %q", raw)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", book+"/contacts?group_id="+group.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	members := apiclient.Decode[struct{ Items []struct{ ID string } }](t, body).Items
	if len(members) != 2 || members[0].ID != keep.ID || members[1].ID != unrelated.ID {
		t.Fatalf("incorrect Group membership projection: %s", body)
	}
	want := map[string]string{keep.ID: "upsert", group.ID: "upsert", duplicate.ID: "delete", third.ID: "delete"}
	changes := mergeDelta(t, f, since).Items
	if len(changes) != len(want) {
		t.Fatalf("expected a single committed change per affected object: %+v", changes)
	}
	for _, change := range changes {
		if change.Op != want[change.ResourceID] {
			t.Fatalf("unexpected change: %+v", change)
		}
		delete(want, change.ResourceID)
	}
	// Search follows the survivor's merged card and Groups, and drops the
	// retired Contacts.
	bookID := strings.TrimPrefix(book, addressBooksPath+"/")
	assertContactSearchIDs(t, f, "imported", bookID, keep.ID)
	assertContactSearchIDs(t, f, "friends", bookID, keep.ID, unrelated.ID)
	assertContactSearchIDs(t, f, "augusta", bookID)
}

type mergeChanges struct {
	LatestSeq int64 `json:"latest_seq"`
	Items     []struct {
		ResourceID string `json:"resource_id"`
		Op         string
	}
}

func mergeDelta(t *testing.T, f contactsFixture, since int64) mergeChanges {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, "GET", fmt.Sprintf("/api/v1/sync/changes?pillars=contacts&since=%d", since), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[mergeChanges](t, body)
}

func TestMergeContactsRejectionsLeaveCardsAndChangesUntouched(t *testing.T) {
	t.Parallel()
	f := newContactsFixture(t)
	book := groupBook(t, f, "Source")
	keep := createMergeCard(t, f, book, "Ada", f.AliceCookie)
	copy := createMergeCard(t, f, book, "Ada copy", f.AliceCookie)
	otherBook := groupBook(t, f, "Other")
	other := createMergeCard(t, f, otherBook, "Other", f.AliceCookie)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": "Bob's Address Book"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	foreign := createMergeCard(t, f, addressBooksPath+"/"+apiclient.Decode[struct{ ID string }](t, body).ID, "Bob", f.BobCookie)
	status, token := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.AliceCookie, "workspace:read"))
	if status != http.StatusOK || token.Access == "" {
		t.Fatal("could not issue read-only OAuth token")
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", book+"/contacts", nil, nil, apiclient.BearerHeader(token.Access))
	apiclient.AssertStatus(t, resp, body, 200, "")
	since := mergeDelta(t, f, 0).LatestSeq
	for _, tc := range []struct {
		name    string
		request mergeRequest
		status  int
		code    string
	}{
		{"confirmation", mergeRequest{keep.ID, false, []mergeSelection{keep, copy}}, 422, "merge_confirmation_required"},
		{"survivor", mergeRequest{other.ID, true, []mergeSelection{keep, copy}}, 422, "invalid_merge_survivor"},
		{"one Contact", mergeRequest{keep.ID, true, []mergeSelection{keep}}, 422, ""},
		{"repeated Contact", mergeRequest{keep.ID, true, []mergeSelection{keep, keep}}, 422, "duplicate_contact"},
		{"missing ETag", mergeRequest{keep.ID, true, []mergeSelection{keep, {copy.ID, ""}}}, 428, "precondition_required"},
		{"stale survivor", mergeRequest{keep.ID, true, []mergeSelection{{keep.ID, `"obsolete"`}, copy}}, 412, "precondition_failed"},
		{"stale duplicate", mergeRequest{keep.ID, true, []mergeSelection{keep, {copy.ID, `"obsolete"`}}}, 412, "precondition_failed"},
		{"cross-book", mergeRequest{keep.ID, true, []mergeSelection{keep, copy, other}}, 404, "not_found"},
		{"cross-Workspace", mergeRequest{keep.ID, true, []mergeSelection{keep, copy, foreign}}, 404, "not_found"},
		{"read-only", mergeRequest{keep.ID, true, []mergeSelection{keep, copy}}, 403, "insufficient_scope"},
		{"read-only without confirmation", mergeRequest{keep.ID, false, []mergeSelection{keep, copy}}, 403, "insufficient_scope"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cookie, headers := f.AliceCookie, apiclient.SameOriginHeaders(f.TI)
			if tc.status == http.StatusForbidden {
				cookie, headers = nil, apiclient.BearerHeader(token.Access)
			}
			resp, body := apiclient.DoJSON(t, f.TI, "POST", book+contactMergeSuffix, tc.request, cookie, headers)
			apiclient.AssertStatus(t, resp, body, tc.status, tc.code)
			if resp.Header.Get("ETag") != "" || (tc.status == 404 && strings.Contains(string(body), "current_etag")) {
				t.Fatalf("rejected merge disclosed a card ETag: %s", body)
			}
			for _, old := range []mergeSelection{keep, copy, other} {
				assertUnchangedMergeCard(t, f, f.AliceCookie, old)
			}
			assertUnchangedMergeCard(t, f, f.BobCookie, foreign)
			if changes := mergeDelta(t, f, since).Items; len(changes) != 0 {
				t.Fatalf("rejected merge emitted changes: %+v", changes)
			}
		})
	}
}

func TestMergeContactsRollsBackAfterGroupAndCardWrites(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	book := groupBook(t, f, "Source")
	keep := createMergeCard(t, f, book, "Ada", f.AliceCookie)
	first := createMergeCard(t, f, book, "First copy", f.AliceCookie)
	last := createMergeCard(t, f, book, "Last copy", f.AliceCookie)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", book+"/groups", map[string]string{"name": "Friends"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	group := apiclient.Decode[groupDocument](t, body)
	groupPath := contactGroupsPath + "/" + group.ID
	headers["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", groupPath, map[string][]string{"add_contact_ids": {first.ID, last.ID}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	before := apiclient.Decode[groupDocument](t, body)
	delete(headers, "If-Match")
	since := mergeDelta(t, f, 0).LatestSeq

	// Abort the last retirement after the preceding writes executed.
	_, err := f.TI.DB.Writer().ExecContext(t.Context(), fmt.Sprintf(`
		CREATE TRIGGER fail_contact_merge BEFORE DELETE ON contacts
		WHEN OLD.id = '%s' BEGIN SELECT RAISE(ABORT, 'forced merge failure'); END`, last.ID))
	if err != nil {
		t.Fatal(err)
	}
	request := mergeRequest{keep.ID, true, []mergeSelection{keep, first, last}}
	resp, body = apiclient.DoJSON(t, f.TI, "POST", book+contactMergeSuffix, request, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 500, "")
	for _, old := range request.Contacts {
		assertUnchangedMergeCard(t, f, f.AliceCookie, old)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", groupPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[groupDocument](t, body); got != before {
		t.Fatalf("failed merge changed Group: %+v", got)
	}
	if changes := mergeDelta(t, f, since).Items; len(changes) != 0 {
		t.Fatalf("failed merge committed changes: %+v", changes)
	}
	bookID := strings.TrimPrefix(book, addressBooksPath+"/")
	assertContactSearchIDs(t, f, "copy", bookID, first.ID, last.ID)
	assertContactSearchIDs(t, f, "friends", bookID, first.ID, last.ID)
}

func assertUnchangedMergeCard(t *testing.T, f contactsFixture, cookie *http.Cookie, selection mergeSelection) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, "GET", contactsPath+"/"+selection.ID+"/vcard", nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if resp.Header.Get("ETag") != selection.IfMatch {
		t.Fatalf("failed merge changed Contact: %s", body)
	}
}
