package contacts_test

import (
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

type groupDocument struct {
	ID    string
	Name  string
	VCard string
	ETag  string
}

func TestContactGroupLifecycle(t *testing.T) {
	f := newContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": "Personal"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	book := apiclient.Decode[struct{ ID string }](t, body)
	bookGroups := addressBooksPath + "/" + book.ID + "/groups"
	headers["Idempotency-Key"] = "a023d593-ddeb-4aa9-b51b-494b44112aaf"
	resp, body = apiclient.DoJSON(t, f.TI, "POST", bookGroups, map[string]string{"name": "Friends"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	group := apiclient.Decode[groupDocument](t, body)
	path := contactGroupsPath + "/" + group.ID
	resp, replay := apiclient.DoJSON(t, f.TI, "POST", bookGroups, map[string]string{"name": "Friends"}, f.AliceCookie, headers)
	if resp.StatusCode != 201 || string(replay) != string(body) || resp.Header.Get("ETag") != group.ETag {
		t.Fatalf("retry did not replay original group: %d %s", resp.StatusCode, replay)
	}
	delete(headers, "Idempotency-Key")

	resp, body = apiclient.DoJSON(t, f.TI, "GET", bookGroups, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	page := apiclient.Decode[struct{ Items []groupDocument }](t, body)
	if len(page.Items) != 1 || page.Items[0].ID != group.ID || page.Items[0].Name != "Friends" {
		t.Fatalf("empty Group missing from list: %s", body)
	}
	if group.VCard != "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:"+group.ID+"\r\nFN:Friends\r\nN:Friends;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD\r\n" {
		t.Fatalf("unexpected empty Group vCard: %q", group.VCard)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "POST", bookGroups, map[string]string{"name": "friends"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 409, "contact_group_conflict")
	headers["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]string{"name": "Neighbors"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	renamed := apiclient.Decode[groupDocument](t, body)
	if renamed.Name != "Neighbors" || renamed.ETag == group.ETag || renamed.ETag != resp.Header.Get("ETag") {
		t.Fatalf("unexpected rename response: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "DELETE", path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 412, "precondition_failed")
	headers["If-Match"] = renamed.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "DELETE", path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
	resp, body = apiclient.DoJSON(t, f.TI, "GET", "/api/v1/sync/changes?pillars=contacts", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	changes := apiclient.Decode[struct {
		Items []struct {
			ResourceType string `json:"resource_type"`
			ResourceID   string `json:"resource_id"`
			ParentID     string `json:"parent_id"`
			Op           string
			ETag         string
		}
	}](t, body)
	if len(changes.Items) != 5 {
		t.Fatalf("expected the starting Address Book, one new Address Book and three Group changes: %s", body)
	}
	for i, op := range []string{"upsert", "upsert", "delete"} {
		change := changes.Items[i+2]
		if change.ResourceID != group.ID || change.ResourceType != "contact_group" || change.ParentID != book.ID || change.Op != op {
			t.Fatalf("unexpected Group change: %+v", change)
		}
	}
	if changes.Items[3].ETag != renamed.ETag {
		t.Fatalf("rename delta did not report current Group ETag: %s", body)
	}
}

func groupBook(t *testing.T, f contactsFixture, name string) string {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": name}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	return addressBooksPath + "/" + apiclient.Decode[struct{ ID string }](t, body).ID
}

func groupContact(t *testing.T, f contactsFixture, book, name string) (string, string) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, "POST", book+"/contacts", map[string]string{"first_name": name}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, 201, "")
	return apiclient.Decode[struct{ ID string }](t, body).ID, resp.Header.Get("ETag")
}

func TestContactGroupMembership(t *testing.T) {
	f := newContactsFixture(t)
	book, otherBook := groupBook(t, f, "Personal"), groupBook(t, f, "Work")
	ada, adaETag := groupContact(t, f, book, "Ada")
	lin, linETag := groupContact(t, f, book, "Lin")
	groupContact(t, f, book, "Zoe")
	other, _ := groupContact(t, f, otherBook, "Grace")
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", book+"/groups", map[string]string{"name": "Friends"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	group := apiclient.Decode[groupDocument](t, body)
	resp, body = apiclient.DoJSON(t, f.TI, "POST", otherBook+"/groups", map[string]string{"name": group.Name}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	path := contactGroupsPath + "/" + group.ID
	headers["If-Match"] = group.ETag

	bob := contactsFixture{TI: f.TI, AliceCookie: f.BobCookie}
	bobBook := groupBook(t, bob, "Bob's book")
	bobContact, _ := groupContact(t, bob, bobBook, "Bob")
	for _, outside := range []string{other, bobContact} {
		resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string][]string{"add_contact_ids": {ada, outside}}, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, body, 422, "invalid_group_membership")
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", bobBook+"/contacts?group_id="+group.ID, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
	resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if actual := apiclient.Decode[groupDocument](t, body); actual != group {
		t.Fatalf("rejected bulk change altered group: %+v", actual)
	}

	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string][]string{"add_contact_ids": {ada, lin}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	assigned := apiclient.Decode[groupDocument](t, body)
	for _, uid := range []string{ada, lin} {
		urn := "urn:uuid:" + strings.TrimPrefix(uid, "cnt_")
		if !strings.Contains(assigned.VCard, "X-ADDRESSBOOKSERVER-MEMBER:"+urn+"\r\n") {
			t.Fatalf("missing member %q: %s", uid, assigned.VCard)
		}
	}

	filter := book + "/contacts?group_id=" + group.ID + "&limit=1&sort=last"
	resp, body = apiclient.DoJSON(t, f.TI, "GET", filter, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	type contactPage struct {
		Items      []struct{ ID string }
		NextCursor string `json:"next_cursor"`
	}
	first := apiclient.Decode[contactPage](t, body)
	if len(first.Items) != 1 || first.Items[0].ID != ada || first.NextCursor == "" {
		t.Fatalf("first filtered page: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", filter+"&cursor="+url.QueryEscape(first.NextCursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	last := apiclient.Decode[contactPage](t, body)
	if len(last.Items) != 1 || last.Items[0].ID != lin || last.NextCursor != "" {
		t.Fatalf("last filtered page: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", book+"/contacts?limit=1&sort=last&cursor="+url.QueryEscape(first.NextCursor), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 400, "invalid_cursor")
	resp, body = apiclient.DoJSON(t, f.TI, "GET", otherBook+"/contacts?group_id="+group.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")

	adaPath := contactsPath + "/" + ada
	resp, body = apiclient.DoJSON(t, f.TI, "GET", adaPath+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	memberships := apiclient.Decode[struct{ Items []groupDocument }](t, body)
	if len(memberships.Items) != 1 || memberships.Items[0].ID != group.ID {
		t.Fatalf("Contact groups: %s", body)
	}

	headers["If-Match"] = assigned.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string][]string{"add_contact_ids": {ada, lin}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if actual := apiclient.Decode[groupDocument](t, body); actual != assigned {
		t.Fatalf("repeated assignment changed Group: %+v", actual)
	}

	headers["If-Match"] = linETag
	resp, body = apiclient.DoJSON(t, f.TI, "DELETE", contactsPath+"/"+lin, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	updated := apiclient.Decode[groupDocument](t, body)
	memberLine := func(id string) string {
		return "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + strings.TrimPrefix(id, "cnt_") + "\r\n"
	}
	if strings.Contains(updated.VCard, memberLine(lin)) || !strings.Contains(updated.VCard, memberLine(ada)) {
		t.Fatalf("unexpected remaining members: %s", body)
	}
	headers["If-Match"] = updated.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]string{"name": "Old Friends"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = apiclient.DoJSON(t, f.TI, "DELETE", path, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	resp, body = apiclient.DoJSON(t, f.TI, "GET", adaPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if resp.Header.Get("ETag") != adaETag {
		t.Fatal("Group mutations changed the Contact ETag")
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", adaPath+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if remaining := apiclient.Decode[struct{ Items []groupDocument }](t, body); len(remaining.Items) != 0 {
		t.Fatalf("deleted group remains listed: %s", body)
	}
}

func TestContactGroupListRetainsNicknameOnlyNames(t *testing.T) {
	f := newContactsFixture(t)
	book := groupBook(t, f, "Personal")
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", book+"/contacts", map[string]any{
		"details": []map[string]any{{"kind": "NICKNAME", "line": -1, "value": "Augusta", "label": ""}},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	contact := apiclient.Decode[struct{ ID string }](t, body)
	resp, body = apiclient.DoJSON(t, f.TI, "POST", book+"/groups", map[string]string{"name": "Friends"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	group := apiclient.Decode[groupDocument](t, body)
	headers["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", contactGroupsPath+"/"+group.ID, map[string][]string{"add_contact_ids": {contact.ID}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	for _, order := range []string{"first", "last"} {
		resp, body = apiclient.DoJSON(t, f.TI, "GET", book+"/contacts?group_id="+group.ID+"&sort="+order, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		page := apiclient.Decode[struct {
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
	f := newContactsFixture(t)
	book := groupBook(t, f, "Personal")
	otherBook := groupBook(t, f, "Work")
	contactID, _ := groupContact(t, f, book, "Ada")
	urn := "urn:uuid:" + strings.TrimPrefix(contactID, "cnt_")
	raw := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:" + urn + "\r\nFN:Matched UID\r\nKIND:group\r\nEND:VCARD\r\n"
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, book+"/groups", map[string]string{"vcard": raw}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "duplicate_contact_uid")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, otherBook+"/groups", map[string]string{"vcard": raw}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
}

func TestContactGroupLosslessCards(t *testing.T) {
	f := newContactsFixture(t)
	book := groupBook(t, f, "Personal")
	headers := apiclient.SameOriginHeaders(f.TI)
	contactID, contactETag := groupContact(t, f, book, "Ada")
	const uid = "6939ac5b-81cd-439a-b5bc-bdf55996df69"
	const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:Ada\r\nN:;Ada;;;\r\n" +
		"CATEGORIES:Friends,Work\\, Inc,Travel\\\\Gear\r\nCATEGORIES;LANGUAGE=en:Book\r\n  Club,Friends\r\n" +
		"item1.EMAIL:ada@example.test\r\nitem1.X-ABLABEL:Personal\r\nEND:VCARD\r\n"
	// Seed the Contact an import would have stored. The import job is a later ticket.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ?, uid = ? WHERE id = ?", card, uid, contactID); err != nil {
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
			resp, body := apiclient.DoJSON(t, f.TI, "POST", book+"/groups", map[string]string{"vcard": raw}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 201, "")
			group := apiclient.Decode[groupDocument](t, body)
			path := contactGroupsPath + "/" + group.ID
			resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			if got := apiclient.Decode[groupDocument](t, body).VCard; got != raw {
				t.Fatalf("import rewrote original vCard: %q", got)
			}
			resp, body = apiclient.DoJSON(t, f.TI, "GET", book+"/contacts?group_id="+group.ID, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			filtered := apiclient.Decode[struct{ Items []struct{ ID string } }](t, body)
			if len(filtered.Items) != 1 || filtered.Items[0].ID != contactID {
				t.Fatalf("raw UID did not match the imported Contact: %s", body)
			}
			resp, body = apiclient.DoJSON(t, f.TI, "GET", contactsPath+"/"+contactID+"/groups", nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			memberships := apiclient.Decode[struct {
				InlineCategories []string `json:"inline_categories"`
				Items            []groupDocument
			}](t, body)
			wantLabels := []string{"Friends", "Work, Inc", "Travel\\Gear", "Book Club"}
			if !slices.Equal(memberships.InlineCategories, wantLabels) || len(memberships.Items) != 1 || memberships.Items[0].ID != group.ID {
				t.Fatalf("unexpected categories or memberships: %s", body)
			}
			headers["If-Match"] = group.ETag
			resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]any{
				"name": "After, edit", "remove_contact_ids": []string{contactID},
			}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 200, "")
			lines[3] = "FN:After\\, edit"
			want := strings.Join(slices.Delete(lines, 5, 6), tc.ending)
			if tc.version == "3.0" {
				want = strings.Replace(want, "N:Apple;;;;", "N:After\\, edit;;;;", 1)
			}
			if got := apiclient.Decode[groupDocument](t, body).VCard; got != want {
				t.Fatalf("surgical edit changed unrelated content:\n got %q\nwant %q", got, want)
			}
			headers["If-Match"] = resp.Header.Get("ETag")
			resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string][]string{"add_contact_ids": {contactID}}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 200, "")
			if got := apiclient.Decode[groupDocument](t, body).VCard; !strings.Contains(got, tc.memberKind+":urn:uuid:"+uid+tc.ending) {
				t.Fatalf("membership referenced an Outpost ID instead of the imported UID: %q", got)
			}
			headers["If-Match"] = resp.Header.Get("ETag")
			resp, body = apiclient.DoJSON(t, f.TI, "DELETE", path, nil, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 204, "")
		})
	}
	resp, body := apiclient.DoJSON(t, f.TI, "GET", contactsPath+"/"+contactID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if resp.Header.Get("ETag") != contactETag {
		t.Fatal("group edits changed imported Contact's version")
	}
	var stored string
	if err := f.TI.DB.Writer().QueryRowContext(t.Context(), "SELECT card FROM contacts WHERE id = ?", contactID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != card {
		t.Fatalf("group edits changed original Contact vCard: %q", stored)
	}
}

func TestContactGroupsUpgradePopulatedAddressBook(t *testing.T) {
	migrations := testutil.MigrationsBefore(t, "contact_groups")
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := apiclient.SetupAdmin(t, older, "group-upgrade@example.test", "group-upgrade", testPassword)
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
	version := testutil.MigrationVersionBefore(t, "contact_groups")
	backups, err := filepath.Glob(filepath.Join(upgraded.DB.PreMigrationBackupDir(), fmt.Sprintf("outpost-pre-migration-v%d-*.db", version)))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one version %d pre-migration backup, got %v (%v)", version, backups, err)
	}
	headers := apiclient.SameOriginHeaders(upgraded)
	resp, body := apiclient.DoJSON(t, upgraded, "POST", book+"/groups", map[string]string{"name": "Friends"}, cookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	group := apiclient.Decode[groupDocument](t, body)
	headers["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, upgraded, "PATCH", contactGroupsPath+"/"+group.ID, map[string][]string{"add_contact_ids": {contactID}}, cookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	bareUUID := strings.TrimPrefix(contactID, "cnt_")
	legacyURN := "urn:uuid:" + bareUUID
	unfolded := strings.NewReplacer("\r\n ", "", "\r\n\t", "", "\n ", "", "\n\t", "").Replace(apiclient.Decode[groupDocument](t, body).VCard)
	// The one-time CardDAV UID startup repair rewrote legacy local UID:cnt_<uuid>
	// to bare UID:<uuid>, so Apple groups reference urn:uuid:<bare-uuid>.
	if !strings.Contains(unfolded, "X-ADDRESSBOOKSERVER-MEMBER:"+legacyURN+"\r\n") {
		t.Fatalf("Apple group did not reference repaired bare UID: %s", body)
	}
	delete(headers, "If-Match")
	const standard = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:6939ac5b-81cd-439a-b5bc-bdf55996df69\r\nFN:Standard\r\nKIND:group\r\nEND:VCARD\r\n"
	resp, body = apiclient.DoJSON(t, upgraded, http.MethodPost, book+"/groups", map[string]string{"vcard": standard}, cookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	group = apiclient.Decode[groupDocument](t, body)
	headers["If-Match"] = group.ETag
	resp, body = apiclient.DoJSON(t, upgraded, http.MethodPatch, contactGroupsPath+"/"+group.ID, map[string][]string{"add_contact_ids": {contactID}}, cookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if !strings.Contains(apiclient.Decode[groupDocument](t, body).VCard, "MEMBER:"+legacyURN+"\r\n") {
		t.Fatalf("standard group did not use a MEMBER URI for the legacy Contact: %s", body)
	}
	resp, body = apiclient.DoJSON(t, upgraded, "GET", contactsPath+"/"+contactID, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if resp.Header.Get("ETag") != `"`+contactID+`-5"` {
		t.Fatalf("pre-migration Contact ETag = %q, want %q after one-time CardDAV UID repair", resp.Header.Get("ETag"), `"`+contactID+`-5"`)
	}
}

func TestContactGroupPreservesRawMemberUIDsAndBareLocalUID(t *testing.T) {
	f := newContactsFixture(t)
	book := groupBook(t, f, "Apple Sync")
	headers := apiclient.SameOriginHeaders(f.TI)

	// 1. Newly created local Contact emits bare UID:<uuid> (no urn:uuid: prefix).
	localID, _ := groupContact(t, f, book, "Local Person")
	localUUID := strings.TrimPrefix(localID, "cnt_")
	resp, body := apiclient.DoJSON(t, f.TI, "GET", contactsPath+"/"+localID+"/vcard", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	localCard := apiclient.Decode[struct{ VCard string }](t, body).VCard
	if !strings.Contains(localCard, "\r\nUID:"+localUUID+"\r\n") || strings.Contains(localCard, "UID:urn:uuid:") {
		t.Fatalf("local Contact should carry bare UID:%s without urn:uuid:, got:\n%s", localUUID, localCard)
	}

	// 2. Seed uppercase Apple UUID, legacy urn:uuid: UUID, and opaque non-UUID contacts.
	upperRaw := "D588FDC7-1111-4222-8333-0123456789AB"
	upperNorm := strings.ToLower(upperRaw)
	upperID, _ := groupContact(t, f, book, "Upper")
	upperCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + upperRaw + "\r\nFN:Upper\r\nN:;Upper;;;\r\nEND:VCARD\r\n"

	legacyUUID := "019a0000-0000-7000-8000-000000000001"
	legacyID, _ := groupContact(t, f, book, "Legacy")
	legacyCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:urn:uuid:" + legacyUUID + "\r\nFN:Legacy\r\nN:;Legacy;;;\r\nEND:VCARD\r\n"

	opaqueRaw := "imp-person-1"
	opaqueID, _ := groupContact(t, f, book, "Opaque")
	opaqueCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + opaqueRaw + "\r\nFN:Opaque\r\nN:;Opaque;;;\r\nEND:VCARD\r\n"

	for _, seed := range []struct{ id, uid, card string }{
		{upperID, upperNorm, upperCard},
		{legacyID, legacyUUID, legacyCard},
		{opaqueID, opaqueRaw, opaqueCard},
	} {
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET uid = ?, card = ? WHERE id = ?", seed.uid, seed.card, seed.id); err != nil {
			t.Fatal(err)
		}
	}

	// 3. Apple-style group resolves exact raw UIDs (preserving uppercase, stripping urn:uuid:, supporting opaque UID).
	resp, body = apiclient.DoJSON(t, f.TI, "POST", book+"/groups", map[string]string{"name": "Apple Group"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	appleGroup := apiclient.Decode[groupDocument](t, body)
	headers["If-Match"] = appleGroup.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", contactGroupsPath+"/"+appleGroup.ID, map[string][]string{
		"add_contact_ids": {localID, upperID, legacyID, opaqueID},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	appleGroup = apiclient.Decode[groupDocument](t, body)
	for _, want := range []string{
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + localUUID + "\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + upperRaw + "\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + legacyUUID + "\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + opaqueRaw + "\r\n",
	} {
		if !strings.Contains(appleGroup.VCard, want) {
			t.Fatalf("Apple group missing %q:\n%s", want, appleGroup.VCard)
		}
	}
	if strings.Contains(appleGroup.VCard, "urn:uuid:urn:uuid:") {
		t.Fatalf("Apple group doubled urn:uuid: prefix:\n%s", appleGroup.VCard)
	}

	// All 4 members resolve via group_id filter and opaque removal works cleanly.
	resp, body = apiclient.DoJSON(t, f.TI, "GET", book+"/contacts?group_id="+appleGroup.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := len(apiclient.Decode[struct{ Items []struct{ ID string } }](t, body).Items); got != 4 {
		t.Fatalf("expected 4 group members, got %d: %s", got, body)
	}
	headers["If-Match"] = appleGroup.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", contactGroupsPath+"/"+appleGroup.ID, map[string][]string{
		"remove_contact_ids": {upperID, opaqueID},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	appleGroup = apiclient.Decode[groupDocument](t, body)
	if strings.Contains(appleGroup.VCard, upperRaw) || strings.Contains(appleGroup.VCard, opaqueRaw) {
		t.Fatalf("removed members stayed in Apple group:\n%s", appleGroup.VCard)
	}

	// 4. vCard 4.0 KIND:group stays RFC 6350 compliant (lowercase urn:uuid: for UUIDs).
	delete(headers, "If-Match")
	kindVCard := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:kind-group-1\r\nFN:Standard Group\r\nKIND:group\r\nEND:VCARD\r\n"
	resp, body = apiclient.DoJSON(t, f.TI, "POST", book+"/groups", map[string]string{"vcard": kindVCard}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	kindGroup := apiclient.Decode[groupDocument](t, body)
	headers["If-Match"] = kindGroup.ETag
	resp, body = apiclient.DoJSON(t, f.TI, "PATCH", contactGroupsPath+"/"+kindGroup.ID, map[string][]string{
		"add_contact_ids": {localID, upperID, legacyID},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	kindGroup = apiclient.Decode[groupDocument](t, body)
	for _, want := range []string{
		"MEMBER:urn:uuid:" + localUUID + "\r\n",
		"MEMBER:urn:uuid:" + upperNorm + "\r\n",
		"MEMBER:urn:uuid:" + legacyUUID + "\r\n",
	} {
		if !strings.Contains(kindGroup.VCard, want) {
			t.Fatalf("vCard 4.0 KIND:group missing %q:\n%s", want, kindGroup.VCard)
		}
	}
	if strings.Contains(kindGroup.VCard, "X-ADDRESSBOOKSERVER") {
		t.Fatalf("vCard 4.0 KIND:group emitted Apple extension for UUID members:\n%s", kindGroup.VCard)
	}
}
