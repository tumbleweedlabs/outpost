package app_test

import (
	"io/fs"
	"net/http"
	"path/filepath"
	"testing"
	"testing/fstest"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const addressBooksPath = "/api/v1/address-books"
const contactsPath = "/api/v1/contacts"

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
	if len(changes.Items) != 4 || changes.Items[3].ResourceID != contact.ID || changes.Items[3].Op != "delete" {
		t.Fatalf("expected book creation and one change per committed Contact mutation: %s", body)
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
	migrations := fstest.MapFS{}
	for _, entry := range mustReadDir(t, db.MigrationsFS()) {
		if entry.Name() >= "00025_" {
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
	backups, err := filepath.Glob(filepath.Join(upgraded.DB.PreMigrationBackupDir(), "outpost-pre-migration-v24-*.db"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one version 24 pre-migration backup, got %v (%v)", backups, err)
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
	for _, contact := range []map[string]string{
		{"first_name": "Ada", "last_name": "Zed"},
		{"first_name": "ada", "last_name": "Able"},
		{"first_name": "Zoe", "last_name": "Able"},
		{"organization": "Solo"},
	} {
		resp, body = doJSONReq(t, f.ti, "POST", path, contact, f.aliceCookie, headers)
		assertAccountStatus(t, resp, body, 201, "")
	}
	for _, test := range []struct {
		sort string
		want []string
	}{
		{"first", []string{"ada Able", "Ada Zed", "Solo", "Zoe Able"}},
		{"last", []string{"ada Able", "Zoe Able", "Solo", "Ada Zed"}},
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
					}
					Cursor *string `json:"next_cursor"`
				}](t, body)
				if len(page.Items) != 1 {
					t.Fatalf("page %d: expected one Contact, got %s", i, body)
				}
				item := page.Items[0]
				name := item.FirstName + " " + item.LastName
				if name == " " {
					name = item.Organization
				}
				if name != want {
					t.Fatalf("page %d: expected %q, got %s", i, want, body)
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
