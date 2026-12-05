package app_test

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const addressBooksPath = "/api/v1/address-books"
const contactsPath = "/api/v1/contacts"

func TestContactVCardInspectionAndConditionalEdit(t *testing.T) {
	f := newIsolationFixture(t)
	for _, version := range []string{"v3", "v4"} {
		t.Run(version, func(t *testing.T) {
			original, err := os.ReadFile("../contacts/testdata/" + version + ".vcf")
			if err != nil {
				t.Fatal(err)
			}
			ending, phone, date := "\n", "TEL;VALUE=uri;PREF=1:tel:+15550100", "ANNIVERSARY:20240315"
			if version == "v3" {
				ending, phone, date = "\r\n", "TEL;TYPE=HOME,VOICE:+15550100", "X-ANNIVERSARY:2024-03-15"
			}
			richFields := strings.Join([]string{
				phone, date,
				"item3.X-ABDATE:2000-12-31", "item3.X-ABLABEL:Milestone",
				"ADR;TYPE=WORK:Box 1;Unit 5;1 Main St\\nFloor 2;Old City;County;12345;Country",
				"URL:https://example.test/a?x=1&y=2",
				"IMPP:xmpp:mary@example.test",
				"X-SOCIALPROFILE;TYPE=example;X-USER=mary:https://example.test/mary",
				"NOTE:Keep the comma\\, and the newline\\nverbatim",
			}, ending)
			source := strings.Replace(string(original), "FN:Mary Example", "FN:Dr. Mary"+ending+"  Example", 1)
			original = []byte(strings.Replace(source, "END:VCARD", richFields+ending+"END:VCARD", 1))
			headers := sameOriginHeaders(f.ti)
			resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": version}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 201, "")
			book := decodeIsolation[struct{ ID string }](t, body)
			resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath+"/"+book.ID+"/contacts", map[string]string{"first_name": "Mary", "last_name": "Example", "organization": "Example Inc"}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 201, "")
			contact := decodeIsolation[struct{ ID string }](t, body)
			// Import and CardDAV are separate tickets. Seed a canonical native card
			// in an existing Contact, then exercise all reads and edits over HTTP.
			_, err = f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", string(original), contact.ID)
			if err != nil {
				t.Fatal(err)
			}
			path := contactsPath + "/" + contact.ID
			resp, body = doJSONReq(t, f.ti, "GET", path, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, 200, "")
			oldETag := resp.Header.Get("ETag")
			listResp, listBody := doJSONReq(t, f.ti, "GET", addressBooksPath+"/"+book.ID+"/contacts", nil, f.aliceCookie, nil)
			assertAccountStatus(t, listResp, listBody, 200, "")
			names := decodeIsolation[struct {
				Items []struct {
					DisplayName string `json:"display_name"`
				}
			}](t, listBody).Items
			if len(names) != 1 || names[0].DisplayName != "Dr. Mary Example" {
				t.Fatalf("Contact list lost the formatted name: %s", listBody)
			}
			card := decodeIsolation[struct {
				Details []contacts.Detail
			}](t, body)
			fields := map[string]contacts.Detail{}
			for _, detail := range card.Details {
				if detail.OtherDate {
					fields["X-ABDATE"] = detail
				} else {
					fields[detail.Kind] = detail
				}
			}
			if fields["EMAIL"].Label != "Personal projects" || fields["X-ABDATE"].Label != "Milestone" ||
				fields["ADR"].Address == nil || fields["ADR"].Address.Street != "1 Main St\nFloor 2" ||
				fields["URL"].Value != "https://example.test/a?x=1&y=2" || fields["IMPP"].Value != "xmpp:mary@example.test" ||
				fields["X-SOCIALPROFILE"].Value != "https://example.test/mary" || fields["NOTE"].Value != "Keep the comma, and the newline\nverbatim" {
				t.Fatalf("unexpected rich-card projection: %s", body)
			}
			checkRaw := func(want, etag string) {
				t.Helper()
				rawResp, rawBody := doJSONReq(t, f.ti, "GET", path+"/vcard", nil, f.aliceCookie, nil)
				assertAccountStatus(t, rawResp, rawBody, 200, "")
				raw := decodeIsolation[struct{ VCard string }](t, rawBody)
				if raw.VCard != want || rawResp.Header.Get("ETag") != etag || rawResp.Header.Get("Cache-Control") != "no-store" {
					t.Fatalf("unexpected raw vCard or headers: %q %v", raw.VCard, rawResp.Header)
				}
			}
			checkRaw(string(original), oldETag)
			email, milestone, tel := fields["EMAIL"], fields["X-ABDATE"], fields["TEL"]
			email.Value = "marie@example.test"
			tel.Value = "+15550123"
			milestone.Value = "2001-01-01"
			edit := map[string]any{"department": "Research", "details": []contacts.Detail{email, tel, milestone}}
			resp, body = doJSONReq(t, f.ti, "PATCH", path, edit, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 428, "precondition_required")
			headers["If-Match"] = oldETag
			resp, body = doJSONReq(t, f.ti, "PATCH", path, edit, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 200, "")
			newETag := resp.Header.Get("ETag")
			if newETag == "" || newETag == oldETag {
				t.Fatalf("edit did not advance the ETag: %q to %q", oldETag, newETag)
			}
			resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]string{"first_name": "Stale draft"}, f.aliceCookie, headers)
			assertAccountStatus(t, resp, body, 412, "precondition_failed")
			want := strings.NewReplacer("ORG:Example Inc;Engineering", "ORG:Example Inc;Research",
				"EMAIL;TYPE=INTERNET:mary@example.test", "EMAIL;TYPE=INTERNET:marie@example.test",
				"+15550100", "+15550123", "X-ABDATE:2000-12-31", "X-ABDATE:2001-01-01").Replace(string(original))
			checkRaw(want, newETag)
		})
	}
}

func TestNicknameOnlyContact(t *testing.T) {
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": "Friends"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	book := decodeIsolation[struct{ ID string }](t, body)
	listPath := addressBooksPath + "/" + book.ID + "/contacts"
	resp, body = doJSONReq(t, f.ti, "POST", listPath, map[string]any{
		"details": []any{map[string]any{"kind": "NICKNAME", "line": -1, "value": "Ada", "label": ""}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	type identity struct {
		ID          string
		DisplayName string `json:"display_name"`
		FirstName   string `json:"first_name"`
	}
	card := decodeIsolation[struct {
		identity
		Details []struct{ Line int }
	}](t, body)
	if card.DisplayName != "Ada" || card.FirstName != "" {
		t.Fatalf("nickname should name the Contact: %s", body)
	}
	path := contactsPath + "/" + card.ID
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, "PATCH", path, map[string]any{
		"details": []any{map[string]any{"kind": "NICKNAME", "line": card.Details[0].Line, "value": "Augusta", "label": ""}},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	if got := decodeIsolation[identity](t, body); got.DisplayName != "Augusta" {
		t.Fatalf("nickname did not update the displayed name: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, "GET", listPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	items := decodeIsolation[struct{ Items []identity }](t, body).Items
	if len(items) != 1 || items[0].DisplayName != "Augusta" || items[0].FirstName != "" {
		t.Fatalf("nickname-only Contact is not identifiable in the list: %s", body)
	}
}

func TestLocalContacts(t *testing.T) {
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": "Friends"}, f.aliceCookie, headers)
	if resp.StatusCode != 201 {
		t.Fatalf("create Address Book: %d %s", resp.StatusCode, body)
	}
	book := decodeIsolation[struct{ ID, Slug string }](t, body)
	if book.Slug != "friends" {
		t.Fatalf("Address Book slug = %q, want friends", book.Slug)
	}
	path := addressBooksPath + "/" + book.ID + "/contacts"
	payload := map[string]string{"first_name": "Ada", "last_name": "Lovelace"}
	headers["Idempotency-Key"] = "a87a1e95-9b72-4548-8b93-7594232b53a9"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, path, payload, f.aliceCookie, headers)
	if resp.StatusCode != 201 {
		t.Fatalf("create Contact: %d %s", resp.StatusCode, body)
	}
	contact := decodeIsolation[struct{ ID string }](t, body)
	etag := resp.Header.Get("ETag")
	resp, replay := doJSONReq(t, f.ti, http.MethodPost, path, payload, f.aliceCookie, headers)
	if resp.StatusCode != 201 || string(replay) != string(body) {
		t.Fatalf("retry: %d %s", resp.StatusCode, replay)
	}
	path = contactsPath + "/" + contact.ID
	var currentETag string
	for _, step := range []struct {
		method, match string
		status        int
	}{
		{"GET", "", 200}, {"PATCH", "", 428}, {"PATCH", etag, 200}, {"DELETE", etag, 412},
	} {
		if step.match != "" {
			headers["If-Match"] = step.match
		} else {
			delete(headers, "If-Match")
		}
		resp, body = doJSONReq(t, f.ti, step.method, path, map[string]string{"first_name": "Augusta"}, f.aliceCookie, headers)
		if resp.StatusCode != step.status {
			t.Fatalf("%s: %d %s", step.method, resp.StatusCode, body)
		}
		if step.method == "PATCH" && step.status == 200 {
			currentETag = resp.Header.Get("ETag")
		}
	}
	headers["If-Match"] = currentETag
	resp, body = doJSONReq(t, f.ti, "DELETE", path, nil, f.aliceCookie, headers)
	if resp.StatusCode != 204 {
		t.Fatalf("delete: %d %s", resp.StatusCode, body)
	}
	resp, body = doJSONReq(t, f.ti, "GET", "/api/v1/sync/changes?pillars=contacts", nil, f.aliceCookie, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("delta catch-up: %d %s", resp.StatusCode, body)
	}
	changes := decodeIsolation[struct {
		Items []struct {
			ResourceID string `json:"resource_id"`
			Op         string
		}
	}](t, body)
	if len(changes.Items) != 5 || changes.Items[4].ResourceID != contact.ID || changes.Items[4].Op != "delete" {
		t.Fatalf("expected the starting Address Book, book creation and one change per committed Contact mutation: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, "GET", path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 404, "not_found")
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

func TestLocalContactsUpgradePreservesWorkspace(t *testing.T) {
	migrations := testutil.MigrationsBefore(t, "local_contacts")
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := setupAdminHTTP(t, older, "contacts-upgrade@example.test", "contacts-upgrade", isolationPassword)
	fixture := isolationFixture{ti: older, aliceCookie: cookie}
	doc := createNoteHTTP(t, fixture, map[string]any{"name": "Before contacts.md", "content": "Existing Workspace content"}, nil)
	credential, _ := fixture.createAppPassword(t, cookie, "Existing DAV client", "")
	calendarID, eventID := seedLegacyCalendarEvent(t, older, user.WorkspaceID, gardenEvent)
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	if got := getNoteHTTP(t, upgraded, cookie, doc.ID).Content; got != "Existing Workspace content" {
		t.Fatalf("existing Note changed: %q", got)
	}
	verified, err := upgraded.Instance.Auth().VerifyDAVPassword(t.Context(), "contacts-upgrade", credential.Password)
	if err != nil || verified.AppPasswordID != credential.ID {
		t.Fatalf("existing DAV credential did not survive upgrade: %v", err)
	}
	resp, body := doJSONReq(t, upgraded, http.MethodGet, calendarEventsPath+"/"+eventID, nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	got := decodeIsolation[httpapi.CalendarEventDocument](t, body)
	if got.ID != eventID || got.CalendarID != calendarID || got.ICalendar != gardenEvent || got.Start != "2027-03-14" {
		t.Fatal("existing Calendar event changed across Contacts migration")
	}
	version := testutil.MigrationVersionBefore(t, "local_contacts")
	backups, err := filepath.Glob(filepath.Join(upgraded.DB.PreMigrationBackupDir(), fmt.Sprintf("outpost-pre-migration-v%d-*.db", version)))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one version %d pre-migration backup, got %v (%v)", version, backups, err)
	}
	resp, body = doJSONReq(t, upgraded, "POST", addressBooksPath, map[string]string{"name": "New after upgrade"}, cookie, sameOriginHeaders(upgraded))
	assertAccountStatus(t, resp, body, 201, "")
}

func TestContactListsSortAndPageByEitherName(t *testing.T) {
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)
	resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": "Sort test"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	path := addressBooksPath + "/" + decodeIsolation[struct{ ID string }](t, body).ID + "/contacts"
	// A sort key skips a leading [tag] and punctuation, so "[UI test] Zed"
	// sorts under Z, "#bea" under B and "“Cy”" under C.
	for _, contact := range []map[string]any{
		{"first_name": "Ada", "last_name": "Zed", "details": []map[string]any{
			{"line": -1, "kind": "EMAIL", "label": "home", "value": "ada@example.test"},
			{"line": -1, "kind": "TEL", "label": "cell", "value": "+15550100"},
		}},
		{"first_name": "ada", "last_name": "Able"},
		{"first_name": "Zoe", "last_name": "Able"},
		{"organization": "Solo"},
		{"first_name": "[UI test] Zed"},
		{"first_name": "#bea"},
		{"first_name": "“Cy”"},
	} {
		resp, body = doJSONReq(t, f.ti, "POST", path, contact, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, 201, "")
	}
	for _, test := range []struct {
		sort string
		want []string
	}{
		{"first", []string{"ada Able", "Ada Zed", "#bea", "“Cy”", "Solo", "[UI test] Zed", "Zoe Able"}},
		{"last", []string{"ada Able", "Zoe Able", "#bea", "“Cy”", "Solo", "Ada Zed", "[UI test] Zed"}},
	} {
		t.Run(test.sort, func(t *testing.T) {
			query := path + "?limit=1&sort=" + test.sort
			for i, want := range test.want {
				resp, body := doJSONReq(t, f.ti, "GET", query, nil, f.aliceCookie, nil)
				assertAccountStatus(t, resp, body, 200, "")
				page := decodeIsolation[struct {
					Items []struct {
						FirstName    string `json:"first_name"`
						LastName     string `json:"last_name"`
						Organization string `json:"organization"`
						Email        string `json:"email"`
						Phone        string `json:"phone"`
					}
					Cursor *string `json:"next_cursor"`
				}](t, body)
				if len(page.Items) != 1 {
					t.Fatalf("page %d: expected one Contact, got %s", i, body)
				}
				item := page.Items[0]
				name := strings.TrimSpace(item.FirstName + " " + item.LastName)
				if name == "" {
					name = item.Organization
				}
				if name != want {
					t.Fatalf("page %d: expected %q, got %s", i, want, body)
				}
				// The list's second line falls back to email, then phone.
				if name == "Ada Zed" && (item.Email != "ada@example.test" || item.Phone != "+15550100") {
					t.Fatalf("list row lost its email or phone: %s", body)
				}
				if i < len(test.want)-1 {
					if page.Cursor == nil {
						t.Fatalf("no continuation on page %d", i)
					}
					query = path + "?limit=1&sort=" + test.sort + "&cursor=" + *page.Cursor
				} else if page.Cursor != nil {
					t.Fatalf("unexpected continuation: %s", body)
				}
			}
		})
	}
}

func TestAddressBookSlugsAndRetry(t *testing.T) {
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = "be89585b-185f-420d-8bcf-23e43b7b6c78"
	payload := map[string]string{"name": "Work & Friends"}
	resp, first := doJSONReq(t, f.ti, "POST", addressBooksPath, payload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, first, 201, "")
	book := decodeIsolation[struct{ ID, Slug string }](t, first)
	if book.Slug != "work-friends" {
		t.Fatalf("slug = %q, want work-friends", book.Slug)
	}
	resp, replay := doJSONReq(t, f.ti, "POST", addressBooksPath, payload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, replay, 201, "")
	if string(first) != string(replay) {
		t.Fatalf("retry produced a different Address Book: %s", replay)
	}
	delete(headers, "Idempotency-Key")
	resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, payload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	if another := decodeIsolation[struct{ ID, Slug string }](t, body); another.ID == book.ID || another.Slug != "work-friends-2" {
		t.Fatalf("Address Book slug collision: %s", body)
	}
	resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath, payload, f.bobCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	if another := decodeIsolation[struct{ Slug string }](t, body); another.Slug != book.Slug {
		t.Fatalf("Workspace scope did not isolate slugs: %s", body)
	}
}
