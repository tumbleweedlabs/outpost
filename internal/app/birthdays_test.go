package app_test

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const birthdaysPath = "/api/v1/calendar/birthdays"

type birthdayOccurrence struct {
	ContactID string `json:"contact_id"`
	Summary   string `json:"summary"`
	Date      string `json:"date"`
}

func TestBirthdayOccurrencesHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	addContact := func(cookie *http.Cookie, bookName, name, date string) (string, string, contacts.Detail) {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": bookName}, cookie, headers)
		assertAccountStatus(t, resp, body, 201, "")
		book := decodeIsolation[struct{ ID string }](t, body)
		resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath+"/"+book.ID+"/contacts", map[string]any{
			"first_name": name, "details": []contacts.Detail{{Kind: "BDAY", Line: -1, Value: date}},
		}, cookie, headers)
		assertAccountStatus(t, resp, body, 201, "")
		card := decodeIsolation[struct {
			ID      string
			Details []contacts.Detail
		}](t, body)
		return card.ID, resp.Header.Get("ETag"), card.Details[0]
	}

	ada, tag, date := addContact(f.aliceCookie, "Friends", "Ada", "1996-03-14")
	grace, _, _ := addContact(f.aliceCookie, "Work", "Grace", "--0314")
	addContact(f.bobCookie, "Private", "Hidden", "--0314")
	addContact(f.aliceCookie, "Leap days", "Leap", "--0229")

	get := func(cookie *http.Cookie, query string) pagination.Page[birthdayOccurrence] {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, "GET", birthdaysPath+"?"+query, nil, cookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		if resp.Header.Get("Cache-Control") != "private, no-store" {
			t.Fatalf("birthday cache policy = %q", resp.Header.Get("Cache-Control"))
		}
		return decodeIsolation[pagination.Page[birthdayOccurrence]](t, body)
	}
	const range2027 = "from=2027-03-13&to=2027-03-15"
	first := get(f.aliceCookie, range2027+"&limit=1")
	if len(first.Items) != 1 || first.NextCursor == nil {
		t.Fatalf("expected first birthday page, got %+v", first)
	}
	second := get(f.aliceCookie, range2027+"&limit=1&after="+*first.NextCursor)
	if len(second.Items) != 1 || second.NextCursor != nil {
		t.Fatalf("expected last birthday page, got %+v", second)
	}
	got := map[string]birthdayOccurrence{first.Items[0].ContactID: first.Items[0], second.Items[0].ContactID: second.Items[0]}
	for id, summary := range map[string]string{ada: "Ada’s birthday", grace: "Grace’s birthday"} {
		if want := (birthdayOccurrence{id, summary, "2027-03-14"}); got[id] != want {
			t.Errorf("birthday = %+v, want %+v", got[id], want)
		}
	}
	if got := get(f.bobCookie, range2027).Items; len(got) != 1 || got[0].Summary != "Hidden’s birthday" {
		t.Fatalf("unexpected Bob birthdays: %+v", got)
	}
	if got := get(f.adminCookie, range2027).Items; len(got) != 0 {
		t.Fatalf("Admin received other Workspaces' birthdays: %+v", got)
	}
	for _, year := range []int{2027, 2028} {
		query := fmt.Sprintf("from=%d-02-28&to=%d-03-01", year, year)
		got := get(f.aliceCookie, query).Items
		if year == 2027 && len(got) != 0 || year == 2028 && (len(got) != 1 || got[0].Date != "2028-02-29") {
			t.Errorf("February 29 birthday in %d: %+v", year, got)
		}
	}

	date.Value = "--0315"
	headers["If-Match"] = tag
	resp, body := doJSONReq(t, f.ti, "PATCH", contactsPath+"/"+ada, map[string]any{
		"first_name": "Augusta", "details": []contacts.Detail{date},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	headers["If-Match"] = resp.Header.Get("ETag")
	const range2028 = "from=2028-03-14&to=2028-03-15"
	if items := get(f.aliceCookie, range2028).Items; len(items) != 2 ||
		items[0].ContactID != ada || items[0].Date != "2028-03-15" || items[0].Summary != "Augusta’s birthday" ||
		items[1].ContactID != grace || items[1].Date != "2028-03-14" {
		t.Fatalf("unexpected birthdays after edit: %+v", items)
	}
	date.Value = ""
	resp, body = doJSONReq(t, f.ti, "PATCH", contactsPath+"/"+ada, map[string]any{"details": []contacts.Detail{date}}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, 200, "")
	if items := get(f.aliceCookie, range2028).Items; len(items) != 1 || items[0].ContactID != grace {
		t.Fatalf("birthday removal did not refresh projection: %+v", items)
	}

	resp, body = doJSONReq(t, f.ti, "GET", calendarEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if items := decodeIsolation[pagination.Page[struct{ ID string }]](t, body).Items; len(items) != 0 {
		t.Fatalf("virtual birthdays leaked into stored events: %+v", items)
	}
	dav := readDAVSetup(t, f.ti, f.aliceCookie)
	server, err := url.Parse(dav.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	credential, _ := f.createAppPassword(t, f.aliceCookie, "Calendar client", "")
	davResp, xml := davRequest(t, f.ti, "PROPFIND", server.Path+"calendars/", "", dav.Username, credential.Password, map[string]string{"Depth": "1"})
	assertDAVStatus(t, davResp, xml, http.StatusMultiStatus)
	birthdaysHref := server.Path + "calendars/_birthdays/"
	if !strings.Contains(xml, birthdaysHref) || !strings.Contains(xml, "Birthdays") {
		t.Fatalf("virtual Birthdays Calendar missing from DAV home by default: %s", xml)
	}
	// Turning off calendar_birthdays_dav_exposed hides _birthdays from DAV.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences",
		map[string]bool{"calendar_birthdays_dav_exposed": false}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 200, "")
	davResp, xml = davRequest(t, f.ti, "PROPFIND", server.Path+"calendars/", "", dav.Username, credential.Password, map[string]string{"Depth": "1"})
	assertDAVStatus(t, davResp, xml, http.StatusMultiStatus)
	if strings.Contains(xml, birthdaysHref) {
		t.Fatalf("hidden virtual Birthdays Calendar still appeared in DAV: %s", xml)
	}
	davResp, xml = davRequest(t, f.ti, "PROPFIND", birthdaysHref, "", dav.Username, credential.Password, map[string]string{"Depth": "0"})
	assertDAVStatus(t, davResp, xml, http.StatusNotFound)
	davResp, json := davRequest(t, f.ti, "GET", birthdaysPath+"?"+range2027, "", dav.Username, credential.Password, nil)
	assertDAVStatus(t, davResp, json, http.StatusUnauthorized)

	resp, body = doJSONReq(t, f.ti, "GET", birthdaysPath+"?"+range2027, nil, nil, nil)
	assertAccountStatus(t, resp, body, 401, "")
	resp, body = doJSONReq(t, f.ti, "GET", birthdaysPath+"?from=2027-03-15&to=2027-03-14", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 422, "")

	// Imported vCards in Admin's clean Workspace: a full empty page still resumes to later cards.
	resp, body = doJSONReq(t, f.ti, "POST", addressBooksPath, map[string]string{"name": "Imported"}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, 201, "")
	impBook := decodeIsolation[struct{ ID string }](t, body)
	for i := range 128 {
		resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath+"/"+impBook.ID+"/contacts",
			map[string]string{"first_name": fmt.Sprintf("No date %d", i)}, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, 201, "")
	}
	for _, source := range []struct {
		name, version, birthday string
	}{
		{"Extended", "3.0", "BDAY;VALUE=date:2000-03-14"},
		{"Folded", "4.0", "item1.bda\r\n y:--03\r\n 14"},
		{"Date and time", "4.0", "BDAY:19960314T230000-0800"},
		{"Unknown year", "3.0", "BDAY:0000-03-14"},
		{"Text", "4.0", "BDAY;VALUE=text:19960314"},
		{"Month only", "4.0", "BDAY:1996-03"},
		{"Invalid date", "4.0", "BDAY:19960230"},
		{"Invalid time", "4.0", "BDAY:19960314T293000"},
		{"Anniversary", "4.0", "ANNIVERSARY:19960314"},
	} {
		resp, body := doJSONReq(t, f.ti, "POST", addressBooksPath+"/"+impBook.ID+"/contacts", map[string]string{"first_name": source.name}, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, 201, "")
		card := decodeIsolation[struct{ ID string }](t, body)
		raw := "BEGIN:VCARD\r\nVERSION:" + source.version + "\r\nUID:" + card.ID + "\r\nFN:" + source.name +
			"\r\n" + source.birthday + "\r\nEND:VCARD\r\n"
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", raw, card.ID); err != nil {
			t.Fatal(err)
		}
	}
	resp, body = doJSONReq(t, f.ti, "GET", birthdaysPath+"?from=2028-03-13&to=2028-03-15", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	impFirst := decodeIsolation[pagination.Page[birthdayOccurrence]](t, body)
	if len(impFirst.Items) != 0 || !impFirst.HasMore || impFirst.NextCursor == nil {
		t.Fatalf("expected a resumable empty page before imported birthdays: %+v", impFirst)
	}
	resp, body = doJSONReq(t, f.ti, "GET", birthdaysPath+"?from=2028-03-13&to=2028-03-15&after="+*impFirst.NextCursor, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	impPage := decodeIsolation[pagination.Page[birthdayOccurrence]](t, body)
	impItems := impPage.Items
	if len(impItems) != 4 || impPage.HasMore || impPage.NextCursor != nil {
		t.Fatalf("unexpected imported birthdays: %+v", impItems)
	}
	for i, name := range []string{"Extended", "Folded", "Date and time", "Unknown year"} {
		if impItems[i].Summary != name+"’s birthday" || impItems[i].Date != "2028-03-14" {
			t.Errorf("unexpected imported birthday %d: %+v", i, impItems[i])
		}
	}
}
