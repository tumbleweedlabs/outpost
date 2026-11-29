package app_test

import (
	"io/fs"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const contactGroupsPath = "/api/v1/contact-groups"

type groupDocument struct {
	ID    string
	Name  string
	VCard string
	ETag  string
}

func TestContactGroupLifecycle(t *testing.T) {
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": "Personal"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	book := decodeIsolation[struct{ ID string }](t, body)
	bookGroups := addressBooksPath + "/" + book.ID + "/groups"
	headers["Idempotency-Key"] = "a023d593-ddeb-4aa9-b51b-494b44112aaf"
	resp, body = doJSONReq(t, f.ti, "POST", bookGroups, map[string]string{"name": "Friends"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	group := decodeIsolation[groupDocument](t, body)
	path := contactGroupsPath + "/" + group.ID
	resp, replay := doJSONReq(t, f.ti, "POST", bookGroups, map[string]string{"name": "Friends"}, f.aliceCookie, headers)
	if resp.StatusCode != 201 || string(replay) != string(body) || resp.Header.Get("ETag") != group.ETag {
		t.Fatalf("retry did not replay original group: %d %s", resp.StatusCode, replay)
	}
	delete(headers, "Idempotency-Key")

	resp, body = doJSONReq(t, f.ti, "GET", bookGroups, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	page := decodeIsolation[struct{ Items []groupDocument }](t, body)
	if len(page.Items) != 1 || page.Items[0].ID != group.ID || page.Items[0].Name != "Friends" {
		t.Fatalf("empty Group missing from list: %s", body)
	}
	if group.VCard != "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:"+group.ID+"\r\nFN:Friends\r\nN:Friends;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD\r\n" {
		t.Fatalf("unexpected empty Group vCard: %q", group.VCard)
	}
	resp, body = doJSONReq(t, f.ti, "POST", bookGroups, map[string]string{"name": "friends"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 409, "contact_group_conflict")
	headers["If-Match"] = group.ETag
	resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]string{"name": "Neighbors"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	renamed := decodeIsolation[groupDocument](t, body)
	if renamed.Name != "Neighbors" || renamed.ETag == group.ETag || renamed.ETag != resp.Header.Get("ETag") {
		t.Fatalf("unexpected rename response: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, "DELETE", path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 412, "precondition_failed")
	headers["If-Match"] = renamed.ETag
	resp, body = doJSONReq(t, f.ti, "DELETE", path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	resp, body = doJSONReq(t, f.ti, "GET", path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 404, "not_found")
	resp, body = doJSONReq(t, f.ti, "GET", "/api/v1/sync/changes?pillars=contacts", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	changes := decodeIsolation[struct {
		Items []struct {
			ResourceType string `json:"resource_type"`
			ResourceID   string `json:"resource_id"`
			ParentID     string `json:"parent_id"`
			Op           string
			ETag         string
		}
	}](t, body)
	if len(changes.Items) != 4 {
		t.Fatalf("expected one Address Book and three Group changes: %s", body)
	}
	for i, op := range []string{"upsert", "upsert", "delete"} {
		change := changes.Items[i+1]
		if change.ResourceID != group.ID || change.ResourceType != "contact_group" || change.ParentID != book.ID || change.Op != op {
			t.Fatalf("unexpected Group change: %+v", change)
		}
	}
	if changes.Items[2].ETag != renamed.ETag {
		t.Fatalf("rename delta did not report current Group ETag: %s", body)
	}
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

func TestContactGroupMembership(t *testing.T) {
	f := newIsolationFixture(t)
	book, otherBook := groupBook(t, f, "Personal"), groupBook(t, f, "Work")
	ada, adaETag := groupContact(t, f, book, "Ada")
	lin, linETag := groupContact(t, f, book, "Lin")
	groupContact(t, f, book, "Zoe")
	other, _ := groupContact(t, f, otherBook, "Grace")
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, "POST", book+"/groups", map[string]string{"name": "Friends"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	group := decodeIsolation[groupDocument](t, body)
	resp, body = doJSONReq(t, f.ti, "POST", otherBook+"/groups", map[string]string{"name": group.Name}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	path := contactGroupsPath + "/" + group.ID
	headers["If-Match"] = group.ETag

	bob := isolationFixture{ti: f.ti, aliceCookie: f.bobCookie}
	bobBook := groupBook(t, bob, "Bob's book")
	bobContact, _ := groupContact(t, bob, bobBook, "Bob")
	for _, outside := range []string{other, bobContact} {
		resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string][]string{"add_contact_ids": {ada, outside}}, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, 422, "invalid_group_membership")
	}
	resp, body = doJSONReq(t, f.ti, "GET", bobBook+"/contacts?group_id="+group.ID, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, 404, "not_found")
	resp, body = doJSONReq(t, f.ti, "GET", path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if actual := decodeIsolation[groupDocument](t, body); actual != group {
		t.Fatalf("rejected bulk change altered group: %+v", actual)
	}

	resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string][]string{"add_contact_ids": {ada, lin}}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	assigned := decodeIsolation[groupDocument](t, body)
	for _, uid := range []string{ada, lin} {
		urn := "urn:uuid:" + strings.TrimPrefix(uid, "cnt_")
		if !strings.Contains(assigned.VCard, "X-ADDRESSBOOKSERVER-MEMBER:"+urn+"\r\n") {
			t.Fatalf("missing member %q: %s", uid, assigned.VCard)
		}
	}

	filter := book + "/contacts?group_id=" + group.ID + "&limit=1&sort=last"
	resp, body = doJSONReq(t, f.ti, "GET", filter, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	type contactPage struct {
		Items      []struct{ ID string }
		NextCursor string `json:"next_cursor"`
	}
	first := decodeIsolation[contactPage](t, body)
	if len(first.Items) != 1 || first.Items[0].ID != ada || first.NextCursor == "" {
		t.Fatalf("first filtered page: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, "GET", filter+"&cursor="+url.QueryEscape(first.NextCursor), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	last := decodeIsolation[contactPage](t, body)
	if len(last.Items) != 1 || last.Items[0].ID != lin || last.NextCursor != "" {
		t.Fatalf("last filtered page: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, "GET", book+"/contacts?limit=1&sort=last&cursor="+url.QueryEscape(first.NextCursor), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 400, "invalid_cursor")
	resp, body = doJSONReq(t, f.ti, "GET", otherBook+"/contacts?group_id="+group.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 404, "not_found")

	adaPath := contactsPath + "/" + ada
	resp, body = doJSONReq(t, f.ti, "GET", adaPath+"/groups", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	memberships := decodeIsolation[struct{ Items []groupDocument }](t, body)
	if len(memberships.Items) != 1 || memberships.Items[0].ID != group.ID {
		t.Fatalf("Contact groups: %s", body)
	}

	headers["If-Match"] = assigned.ETag
	resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string][]string{"add_contact_ids": {ada, lin}}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	if actual := decodeIsolation[groupDocument](t, body); actual != assigned {
		t.Fatalf("repeated assignment changed Group: %+v", actual)
	}

	headers["If-Match"] = linETag
	resp, body = doJSONReq(t, f.ti, "DELETE", contactsPath+"/"+lin, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	resp, body = doJSONReq(t, f.ti, "GET", path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	updated := decodeIsolation[groupDocument](t, body)
	memberLine := func(id string) string {
		return "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + strings.TrimPrefix(id, "cnt_") + "\r\n"
	}
	if strings.Contains(updated.VCard, memberLine(lin)) || !strings.Contains(updated.VCard, memberLine(ada)) {
		t.Fatalf("unexpected remaining members: %s", body)
	}
	headers["If-Match"] = updated.ETag
	resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]string{"name": "Old Friends"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, "DELETE", path, nil, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 204, "")
	resp, body = doJSONReq(t, f.ti, "GET", adaPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if resp.Header.Get("ETag") != adaETag {
		t.Fatal("Group mutations changed the Contact ETag")
	}
	resp, body = doJSONReq(t, f.ti, "GET", adaPath+"/groups", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if remaining := decodeIsolation[struct{ Items []groupDocument }](t, body); len(remaining.Items) != 0 {
		t.Fatalf("deleted group remains listed: %s", body)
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

func TestContactGroupListRetainsNicknameOnlyNames(t *testing.T) {
	f := newIsolationFixture(t)
	book := groupBook(t, f, "Personal")
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, "POST", book+"/contacts", map[string]any{
		"details": []map[string]any{{"kind": "NICKNAME", "line": -1, "value": "Augusta", "label": ""}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	contact := decodeIsolation[struct{ ID string }](t, body)
	resp, body = doJSONReq(t, f.ti, "POST", book+"/groups", map[string]string{"name": "Friends"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	group := decodeIsolation[groupDocument](t, body)
	headers["If-Match"] = group.ETag
	resp, body = doJSONReq(t, f.ti, "PATCH", contactGroupsPath+"/"+group.ID, map[string][]string{"add_contact_ids": {contact.ID}}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	for _, order := range []string{"first", "last"} {
		resp, body = doJSONReq(t, f.ti, "GET", book+"/contacts?group_id="+group.ID+"&sort="+order, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		page := decodeIsolation[struct {
			Items []struct {
				ID          string
				DisplayName string `json:"display_name"`
			}
		}](t, body)
		if len(page.Items) != 1 || page.Items[0].ID != contact.ID || page.Items[0].DisplayName != "Augusta" {
			t.Fatalf("group list sorted by %s lost the contact's name: %s", order, body)
		}
	}
}

func TestContactGroupUIDConflictsWithinAddressBook(t *testing.T) {
	f := newIsolationFixture(t)
	book := groupBook(t, f, "Personal")
	otherBook := groupBook(t, f, "Work")
	contactID, _ := groupContact(t, f, book, "Ada")
	urn := "urn:uuid:" + strings.TrimPrefix(contactID, "cnt_")
	raw := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + urn + "\r\nFN:Matched UID\r\nKIND:group\r\nEND:VCARD\r\n"
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, book+"/groups", map[string]string{"vcard": raw}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "duplicate_contact_uid")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, otherBook+"/groups", map[string]string{"vcard": raw}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
}

func TestContactGroupLosslessCards(t *testing.T) {
	f := newIsolationFixture(t)
	book := groupBook(t, f, "Personal")
	headers := sameOriginHeaders(f.ti)
	contactID, contactETag := groupContact(t, f, book, "Ada")
	const uid = "6939ac5b-81cd-439a-b5bc-bdf55996df69"
	const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:Ada\r\nN:;Ada;;;\r\n" +
		"CATEGORIES:Friends,Work\\, Inc,Travel\\\\Gear\r\nCATEGORIES;LANGUAGE=en:Book\r\n  Club,Friends\r\n" +
		"item1.EMAIL:ada@example.test\r\nitem1.X-ABLABEL:Personal\r\nEND:VCARD\r\n"
	// Seed the Contact an import would have stored. The import job is a later ticket.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ?, uid = ? WHERE id = ?", card, uid, contactID); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, version, groupKind, memberKind, ending string
	}{
		{"Apple", "3.0", "X-ADDRESSBOOKSERVER-KIND", "X-ADDRESSBOOKSERVER-MEMBER", "\r\n"},
		{"Standard", "4.0", "KIND", "MEMBER", "\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			unresolved := tc.memberKind + ":urn:uuid:75b24369-79a0-40b7-b56e-d0dcb9afb2a0"
			keep := "X-CUSTOM;X-NOTE=\"one:two\":preserve" + tc.ending + " this"
			lines := []string{
				"BEGIN:VCARD", "VERSION:" + tc.version, "UID:urn:uuid:6a5f914c-0f17-46b1-a6b1-cdc4d591f64" + tc.version[:1],
				"FN:" + tc.name, tc.groupKind + ":group",
				tc.memberKind + ":urn:uuid:" + strings.ToUpper(uid),
				unresolved, keep,
			}
			if tc.version == "3.0" {
				lines = append(lines, "N:Apple;;;;")
			}
			lines = append(lines, "END:VCARD", "", "")
			raw := strings.Join(lines, tc.ending)
			resp, body := doJSONReq(t, f.ti, "POST", book+"/groups", map[string]string{"vcard": raw}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 201, "")
			group := decodeIsolation[groupDocument](t, body)
			path := contactGroupsPath + "/" + group.ID
			resp, body = doJSONReq(t, f.ti, "GET", path, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, 200, "")
			if got := decodeIsolation[groupDocument](t, body).VCard; got != raw {
				t.Fatalf("import rewrote original vCard: %q", got)
			}
			resp, body = doJSONReq(t, f.ti, "GET", book+"/contacts?group_id="+group.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, 200, "")
			filtered := decodeIsolation[struct{ Items []struct{ ID string } }](t, body)
			if len(filtered.Items) != 1 || filtered.Items[0].ID != contactID {
				t.Fatalf("raw UID did not match the imported Contact: %s", body)
			}
			resp, body = doJSONReq(t, f.ti, "GET", contactsPath+"/"+contactID+"/groups", nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, 200, "")
			memberships := decodeIsolation[struct {
				InlineCategories []string `json:"inline_categories"`
				Items            []groupDocument
			}](t, body)
			wantLabels := []string{"Friends", "Work, Inc", "Travel\\Gear", "Book Club"}
			if !slices.Equal(memberships.InlineCategories, wantLabels) || len(memberships.Items) != 1 || memberships.Items[0].ID != group.ID {
				t.Fatalf("unexpected categories or memberships: %s", body)
			}
			headers["If-Match"] = group.ETag
			resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]any{
				"name": "After, edit", "remove_contact_ids": []string{contactID},
			}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 200, "")
			lines[3] = "FN:After\\, edit"
			want := strings.Join(slices.Delete(lines, 5, 6), tc.ending)
			if tc.version == "3.0" {
				want = strings.Replace(want, "N:Apple;;;;", "N:After\\, edit;;;;", 1)
			}
			if got := decodeIsolation[groupDocument](t, body).VCard; got != want {
				t.Fatalf("surgical edit changed unrelated content:\n got %q\nwant %q", got, want)
			}
			headers["If-Match"] = resp.Header.Get("ETag")
			resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string][]string{"add_contact_ids": {contactID}}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 200, "")
			if got := decodeIsolation[groupDocument](t, body).VCard; !strings.Contains(got, tc.memberKind+":urn:uuid:"+uid+tc.ending) {
				t.Fatalf("membership referenced an Outpost ID instead of the imported UID: %q", got)
			}
			headers["If-Match"] = resp.Header.Get("ETag")
			resp, body = doJSONReq(t, f.ti, "DELETE", path, nil, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 204, "")
		})
	}
	resp, body := doJSONReq(t, f.ti, "GET", contactsPath+"/"+contactID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if resp.Header.Get("ETag") != contactETag {
		t.Fatal("group edits changed imported Contact's version")
	}
	var stored string
	if err := f.ti.DB.Writer().QueryRowContext(t.Context(), "SELECT card FROM contacts WHERE id = ?", contactID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != card {
		t.Fatalf("group edits changed original Contact vCard: %q", stored)
	}
}

func TestContactGroupsUpgradePopulatedAddressBook(t *testing.T) {
	migrations := fstest.MapFS{}
	for _, entry := range mustReadDir(t, db.MigrationsFS()) {
		if entry.Name() >= "00029_" {
			continue
		}
		data, err := fs.ReadFile(db.MigrationsFS(), entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		migrations[entry.Name()] = &fstest.MapFile{Data: data}
	}
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := setupAdminHTTP(t, older, "group-upgrade@example.test", "group-upgrade", isolationPassword)
	book := addressBooksPath + "/" + seedLegacyAddressBook(t, older, user.WorkspaceID, "existing-address-book", "Existing Address Book")
	contactID := id.MustNew(id.PrefixContact)
	card := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + contactID + "\r\nFN:Ada\r\nN:;Ada;;;\r\nEND:VCARD\r\n"
	// Use the previous version's schema since the current Contact route writes UID.
	_, err := older.DB.Writer().ExecContext(t.Context(),
		"INSERT INTO contacts (id, workspace_id, address_book_id, first_name, last_name, organization, card, version) VALUES (?, ?, ?, 'Ada', '', '', ?, 4)",
		contactID, user.WorkspaceID, strings.TrimPrefix(book, addressBooksPath+"/"), card)
	if err != nil {
		t.Fatal(err)
	}
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	backups, err := filepath.Glob(filepath.Join(upgraded.DB.PreMigrationBackupDir(), "outpost-pre-migration-v28-*.db"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one version 28 pre-migration backup, got %v (%v)", backups, err)
	}
	headers := sameOriginHeaders(upgraded)
	resp, body := doJSONReq(t, upgraded, "POST", book+"/groups", map[string]string{"name": "Friends"}, cookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	group := decodeIsolation[groupDocument](t, body)
	headers["If-Match"] = group.ETag
	resp, body = doJSONReq(t, upgraded, "PATCH", contactGroupsPath+"/"+group.ID, map[string][]string{"add_contact_ids": {contactID}}, cookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	legacyURN := "urn:uuid:" + strings.TrimPrefix(contactID, "cnt_")
	if !strings.Contains(decodeIsolation[groupDocument](t, body).VCard, "X-ADDRESSBOOKSERVER-MEMBER:"+legacyURN+"\r\n") {
		t.Fatalf("pre-migration Contact UID was lost: %s", body)
	}
	delete(headers, "If-Match")
	const standard = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:6939ac5b-81cd-439a-b5bc-bdf55996df69\r\nFN:Standard\r\nKIND:group\r\nEND:VCARD\r\n"
	resp, body = doJSONReq(t, upgraded, http.MethodPost, book+"/groups", map[string]string{"vcard": standard}, cookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	group = decodeIsolation[groupDocument](t, body)
	headers["If-Match"] = group.ETag
	resp, body = doJSONReq(t, upgraded, http.MethodPatch, contactGroupsPath+"/"+group.ID, map[string][]string{"add_contact_ids": {contactID}}, cookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	if !strings.Contains(decodeIsolation[groupDocument](t, body).VCard, "MEMBER:"+legacyURN+"\r\n") {
		t.Fatalf("standard group did not use a MEMBER URI for the legacy Contact: %s", body)
	}
	resp, body = doJSONReq(t, upgraded, "GET", contactsPath+"/"+contactID, nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if resp.Header.Get("ETag") != `"`+contactID+`-4"` {
		t.Fatal("pre-migration Contact ETag changed")
	}
}
