package dav_test

import (
	"encoding/xml"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

type davVirtualCalendarSetup struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
	URL  string `json:"url"`
}

type davSetupWithVirtuals struct {
	ServerURL        string                    `json:"server_url"`
	Username         string                    `json:"username"`
	CalendarHomeURL  string                    `json:"calendar_home_url"`
	ContactsHomeURL  string                    `json:"contacts_home_url"`
	VirtualCalendars []davVirtualCalendarSetup `json:"virtual_calendars"`
}

func findVirtualCalendar(list []davVirtualCalendarSetup, kind string) (davVirtualCalendarSetup, bool) {
	for _, item := range list {
		if item.Kind == kind {
			return item, true
		}
	}
	return davVirtualCalendarSetup{}, false
}

func hasVirtualCalendar(list []davVirtualCalendarSetup, kind string) bool {
	_, ok := findVirtualCalendar(list, kind)
	return ok
}

func readDAVSetupFull(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) davSetupWithVirtuals {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, davSetupPath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[davSetupWithVirtuals](t, body)
}

func patchPreferencesHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, patch map[string]any) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodPatch, "/api/v1/me/preferences", patch, cookie, apiclient.SameOriginHeaders(ti))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
}

func createBirthdayContactHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, bookID, firstName, bday string) (string, string, []contacts.Detail) {
	t.Helper()
	payload := map[string]any{"first_name": firstName}
	if bday != "" {
		payload["details"] = []contacts.Detail{{Kind: "BDAY", Line: -1, Value: bday}}
	}
	resp, body := apiclient.DoJSON(t, ti, http.MethodPost, addressBooksPath+"/"+bookID+"/contacts", payload, cookie, apiclient.SameOriginHeaders(ti))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	card := apiclient.Decode[struct {
		ID      string            `json:"id"`
		Details []contacts.Detail `json:"details"`
	}](t, body)
	return card.ID, resp.Header.Get("ETag"), card.Details
}

func TestCalDAVBirthdaysEndToEndHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	alice := newDAVFixtureClientFor(t, f, f.AliceCookie, "")
	bob := newDAVFixtureClientFor(t, f, f.BobCookie, "")

	birthdaysPath := alice.home + virtualdav.SlugBirthdays + "/"
	bobBirthdaysPath := bob.home + virtualdav.SlugBirthdays + "/"

	// 1. Discovery & GET /api/v1/me/dav expose _birthdays by default.
	setup := readDAVSetupFull(t, f.TI, f.AliceCookie)
	bdaySetup, ok := findVirtualCalendar(setup.VirtualCalendars, virtualdav.KindBirthdays)
	if !ok || bdaySetup.Name != "Birthdays" || !strings.HasSuffix(bdaySetup.URL, birthdaysPath) {
		t.Fatalf("GET /api/v1/me/dav virtual_calendars = %+v", setup.VirtualCalendars)
	}
	if children := davChildren(t, alice, alice.home); !slices.Contains(children, birthdaysPath) {
		t.Fatalf("_birthdays missing from calendar home PROPFIND: %v", children)
	}
	colProps := alice.collection(t, birthdaysPath)
	if colProps.Name != "Birthdays" || colProps.Color != "#A855F7FF" || colProps.CTag == "" || colProps.SyncToken == "" {
		t.Fatalf("unexpected _birthdays collection props: %+v", colProps)
	}
	wantPrefix := "urn:outpost:caldav:sync:virtual-birthdays-" + f.Alice.WorkspaceID + ":"
	if !strings.HasPrefix(colProps.SyncToken, wantPrefix) || colProps.CTag != colProps.SyncToken {
		t.Fatalf("unexpected virtual sync-token/ctag: token=%q ctag=%q want prefix %q", colProps.SyncToken, colProps.CTag, wantPrefix)
	}

	// 2. Strict read-only: OPTIONS omits PUT/DELETE/PROPPATCH; privileges have DAV:read only; PUT/DELETE/PROPPATCH return 403.
	optResp, _ := alice.call(t, http.MethodOptions, birthdaysPath, "", nil, http.StatusNoContent)
	allowCol := optResp.Header.Get("Allow")
	for _, forbidden := range []string{"PUT", "DELETE", "PROPPATCH"} {
		if strings.Contains(allowCol, forbidden) {
			t.Fatalf("collection OPTIONS Allow = %q, must omit %s", allowCol, forbidden)
		}
	}
	for _, required := range []string{"OPTIONS", "PROPFIND", "REPORT"} {
		if !strings.Contains(allowCol, required) {
			t.Fatalf("collection OPTIONS Allow = %q, missing %s", allowCol, required)
		}
	}
	optMemberResp, _ := alice.call(t, http.MethodOptions, birthdaysPath+"probe.ics", "", nil, http.StatusNoContent)
	allowMember := optMemberResp.Header.Get("Allow")
	for _, forbidden := range []string{"PUT", "DELETE", "PROPPATCH"} {
		if strings.Contains(allowMember, forbidden) {
			t.Fatalf("member OPTIONS Allow = %q, must omit %s", allowMember, forbidden)
		}
	}
	for _, required := range []string{"OPTIONS", "PROPFIND", "REPORT", "GET", "HEAD"} {
		if !strings.Contains(allowMember, required) {
			t.Fatalf("member OPTIONS Allow = %q, missing %s", allowMember, required)
		}
	}

	_, privXML := alice.call(t, "PROPFIND", birthdaysPath, davPrivilegeProps, map[string]string{"Depth": "0"}, http.StatusMultiStatus)
	if !strings.Contains(privXML, "<read") {
		t.Fatalf("missing DAV:read privilege: %s", privXML)
	}
	for _, forbidden := range []string{"write-properties", "write-content", "bind", "unbind"} {
		if strings.Contains(privXML, forbidden) {
			t.Fatalf("strict read-only virtual calendar granted %s: %s", forbidden, privXML)
		}
	}
	alice.call(t, "PROPPATCH", birthdaysPath,
		`<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>Hacked</D:displayname></D:prop></D:set></D:propertyupdate>`,
		nil, http.StatusForbidden)
	alice.call(t, http.MethodPut, birthdaysPath+"probe.ics", gardenEvent,
		map[string]string{"Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*"}, http.StatusForbidden)
	alice.call(t, http.MethodDelete, birthdaysPath+"probe.ics", "",
		map[string]string{"If-Match": "*"}, http.StatusForbidden)

	// 3. Create Contacts across multiple Address Books (full year, yearless, Feb 29, no BDAY) + Bob's Contact.
	friendsBook := createAddressBookFor(t, f, f.AliceCookie, "Friends")
	workBook := createAddressBookFor(t, f, f.AliceCookie, "Work")
	bobBook := createAddressBookFor(t, f, f.BobCookie, "Bob Book")

	adaID, adaTag, adaDetails := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, friendsBook.ID, "Ada", "1996-03-14")
	graceID, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, workBook.ID, "Grace", "--0314")
	leapID, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, workBook.ID, "Leap", "--0229")
	plainID, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, friendsBook.ID, "Plain", "")
	bobContactID, _, _ := createBirthdayContactHTTP(t, f.TI, f.BobCookie, bobBook.ID, "BobFriend", "1990-03-14")

	adaHref := birthdaysPath + adaID + ".ics"
	graceHref := birthdaysPath + graceID + ".ics"
	leapHref := birthdaysPath + leapID + ".ics"
	plainHref := birthdaysPath + plainID + ".ics"

	// 4. PROPFIND Depth: 1 lists only Contacts with parseable BDAYs.
	children := davChildren(t, alice, birthdaysPath)
	for _, want := range []string{adaHref, graceHref, leapHref} {
		if !slices.Contains(children, want) {
			t.Fatalf("missing birthday member %s in %v", want, children)
		}
	}
	if slices.Contains(children, plainHref) || len(children) != 3 {
		t.Fatalf("unexpected _birthdays children: %v", children)
	}

	// 5. GET & HEAD verify VEVENT format (actual year vs 2000 for yearless/Feb 29) and conditional validators.
	getResp, adaICS := alice.call(t, http.MethodGet, adaHref, "", nil, http.StatusOK)
	adaETag := getResp.Header.Get("ETag")
	if adaETag == "" || getResp.Header.Get("Content-Type") != "text/calendar; charset=utf-8" {
		t.Fatalf("unexpected GET headers: %v", getResp.Header)
	}
	assertContains(t, adaICS,
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"BEGIN:VEVENT",
		"UID:outpost-birthday-"+adaID+"@outpost.local",
		"DTSTART;VALUE=DATE:19960314",
		"DTEND;VALUE=DATE:19960315",
		"RRULE:FREQ=YEARLY",
		"SUMMARY:Ada’s birthday",
		"TRANSP:TRANSPARENT",
		"CLASS:PRIVATE",
		"END:VEVENT",
		"END:VCALENDAR",
	)
	headResp, headBody := alice.call(t, http.MethodHead, adaHref, "", nil, http.StatusOK)
	if headBody != "" || headResp.ContentLength != int64(len(adaICS)) || headResp.Header.Get("ETag") != adaETag {
		t.Fatalf("unexpected HEAD response: len=%d etag=%q body=%q", headResp.ContentLength, headResp.Header.Get("ETag"), headBody)
	}
	alice.call(t, http.MethodGet, adaHref, "", map[string]string{"If-None-Match": adaETag}, http.StatusNotModified)
	alice.call(t, http.MethodGet, adaHref, "", map[string]string{"If-Match": `"stale"`}, http.StatusPreconditionFailed)
	alice.call(t, http.MethodGet, plainHref, "", nil, http.StatusNotFound)
	alice.call(t, http.MethodGet, birthdaysPath+"not-a-contact.ics", "", nil, http.StatusNotFound)

	_, leapICS := alice.call(t, http.MethodGet, leapHref, "", nil, http.StatusOK)
	assertContains(t, leapICS,
		"UID:outpost-birthday-"+leapID+"@outpost.local",
		"DTSTART;VALUE=DATE:20000229",
		"DTEND;VALUE=DATE:20000301",
		"RRULE:FREQ=YEARLY",
		"SUMMARY:Leap’s birthday",
	)
	_, graceICS := alice.call(t, http.MethodGet, graceHref, "", nil, http.StatusOK)
	assertContains(t, graceICS, "DTSTART;VALUE=DATE:20000314", "DTEND;VALUE=DATE:20000315")

	// 6. ETag & sync-token stability across unrelated Contact edits.
	beforeUnrelated := alice.collection(t, birthdaysPath)
	editHeaders := apiclient.SameOriginHeaders(f.TI)
	editHeaders["If-Match"] = adaTag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+adaID, map[string]any{
		"details": []contacts.Detail{{Kind: "NOTE", Line: -1, Value: "Unrelated note"}},
	}, f.AliceCookie, editHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	adaTag = resp.Header.Get("ETag")
	afterUnrelated := alice.collection(t, birthdaysPath)
	if afterUnrelated.SyncToken != beforeUnrelated.SyncToken || afterUnrelated.CTag != beforeUnrelated.CTag {
		t.Fatalf("unrelated edit churned virtual collection validators: %+v -> %+v", beforeUnrelated, afterUnrelated)
	}
	getResp2, _ := alice.call(t, http.MethodGet, adaHref, "", nil, http.StatusOK)
	if getResp2.Header.Get("ETag") != adaETag {
		t.Fatalf("unrelated edit changed member ETag: %q -> %q", adaETag, getResp2.Header.Get("ETag"))
	}

	// 7. REPORT calendar-query (time-range, including Feb 29 leap vs non-leap years).
	queryRange := func(start, end string) davFixtureMultistatus {
		t.Helper()
		q := `<C:calendar-query` + davFixtureNS + `>` + davReportProps +
			`<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="` +
			start + `" end="` + end + `"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`
		_, raw := alice.call(t, "REPORT", birthdaysPath, q, map[string]string{"Depth": "1"}, http.StatusMultiStatus)
		return readDAVMultistatus(t, raw)
	}
	mar2027 := queryRange("20270313T000000Z", "20270315T000000Z")
	if len(mar2027.Responses) != 2 {
		t.Fatalf("March 2027 query got %d matches, want 2: %+v", len(mar2027.Responses), mar2027)
	}
	feb2027 := queryRange("20270228T000000Z", "20270302T000000Z")
	if len(feb2027.Responses) != 0 {
		t.Fatalf("Feb 29 birthday unexpectedly matched non-leap year 2027: %+v", feb2027)
	}
	feb2028 := queryRange("20280228T000000Z", "20280302T000000Z")
	if len(feb2028.Responses) != 1 || feb2028.Responses[0].Href != leapHref {
		t.Fatalf("Feb 29 birthday failed to match leap year 2028: %+v", feb2028)
	}

	// 8. REPORT calendar-multiget (found + missing + foreign href).
	multigetBody := `<C:calendar-multiget` + davFixtureNS + `>` + davReportProps +
		`<D:href>` + adaHref + `</D:href>` +
		`<D:href>` + plainHref + `</D:href>` +
		`<D:href>` + bobBirthdaysPath + bobContactID + `.ics</D:href></C:calendar-multiget>`
	_, mgRaw := alice.call(t, "REPORT", birthdaysPath, multigetBody, map[string]string{"Depth": "1"}, http.StatusMultiStatus)
	mg := readDAVMultistatus(t, mgRaw)
	if len(mg.Responses) != 3 ||
		mg.Responses[0].Href != adaHref || mg.Responses[0].props(t).ETag != adaETag ||
		mg.Responses[1].Status != "HTTP/1.1 404 Not Found" ||
		mg.Responses[2].Status != "HTTP/1.1 404 Not Found" {
		t.Fatalf("unexpected multiget response: %s", mgRaw)
	}

	// 9. Paged REPORT sync-collection (initial pagination with nresults=1 -> 507 -> resume).
	const limit1 = `<D:limit><D:nresults>1</D:nresults></D:limit>`
	var seen []string
	token := ""
	for range 5 {
		page := alice.sync(t, birthdaysPath, token, limit1)
		truncated := false
		for _, r := range page.Responses {
			if r.Href == birthdaysPath && r.Status == "HTTP/1.1 507 Insufficient Storage" {
				truncated = true
				continue
			}
			seen = append(seen, r.Href)
		}
		token = page.Token
		if !truncated {
			break
		}
	}
	if len(seen) != 3 || !slices.Contains(seen, adaHref) || !slices.Contains(seen, graceHref) || !slices.Contains(seen, leapHref) {
		t.Fatalf("paged initial sync returned %v, want 3 birthdays", seen)
	}
	if quiet := alice.sync(t, birthdaysPath, token, ""); len(quiet.Responses) != 0 || quiet.Token != token {
		t.Fatalf("quiet incremental sync unexpectedly returned changes: %+v", quiet)
	}

	// 10. Tombstones on BDAY removal and Contact deletion.
	adaBday := adaDetails[0]
	adaBday.Value = ""
	editHeaders["If-Match"] = adaTag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, contactsPath+"/"+adaID, map[string]any{
		"details": []contacts.Detail{adaBday},
	}, f.AliceCookie, editHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")

	delta := alice.sync(t, birthdaysPath, token, "")
	assertOneDAVChange(t, delta, adaHref, "HTTP/1.1 404 Not Found", "")
	token = delta.Token

	// Deleting workBook tombstones both grace and leap.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, addressBooksPath+"/"+workBook.ID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	deltaBook := alice.sync(t, birthdaysPath, token, "")
	if len(deltaBook.Responses) != 2 {
		t.Fatalf("book deletion delta = %+v, want 2 tombstones", deltaBook)
	}
	for _, r := range deltaBook.Responses {
		if r.Status != "HTTP/1.1 404 Not Found" {
			t.Fatalf("expected 404 tombstone, got %+v", r)
		}
	}
	token = deltaBook.Token

	// Fresh initial sync omits tombstones.
	if fresh := alice.sync(t, birthdaysPath, "", ""); len(fresh.Responses) != 0 || fresh.Token != token {
		t.Fatalf("initial sync included tombstones: %+v", fresh)
	}

	// Re-add a birthday so we verify it survives toggle off -> on.
	newID, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, friendsBook.ID, "Katherine", "1918-08-26")
	newHref := birthdaysPath + newID + ".ics"
	beforeToggle := alice.sync(t, birthdaysPath, token, "")
	if len(beforeToggle.Responses) != 1 || beforeToggle.Responses[0].Href != newHref {
		t.Fatalf("expected Katherine in delta sync: %+v", beforeToggle)
	}
	staleToken := beforeToggle.Token

	// 11. Toggle calendar_birthdays_dav_exposed off -> hidden (404 & omitted) -> back on -> 403 valid-sync-token!
	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_birthdays_dav_exposed": false})
	if setupOff := readDAVSetupFull(t, f.TI, f.AliceCookie); hasVirtualCalendar(setupOff.VirtualCalendars, virtualdav.KindBirthdays) {
		t.Fatalf("disabled DAV exposure still listed in /me/dav: %+v", setupOff.VirtualCalendars)
	}
	if children := davChildren(t, alice, alice.home); slices.Contains(children, birthdaysPath) {
		t.Fatalf("hidden _birthdays still listed in home PROPFIND: %v", children)
	}
	alice.call(t, http.MethodOptions, birthdaysPath, "", nil, http.StatusNotFound)
	alice.call(t, "PROPFIND", birthdaysPath, "", map[string]string{"Depth": "0"}, http.StatusNotFound)
	alice.call(t, http.MethodGet, newHref, "", nil, http.StatusNotFound)
	alice.call(t, http.MethodPut, newHref, gardenEvent, nil, http.StatusNotFound)
	alice.call(t, http.MethodDelete, newHref, "", nil, http.StatusNotFound)
	alice.call(t, "PROPPATCH", birthdaysPath,
		`<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>X</D:displayname></D:prop></D:set></D:propertyupdate>`,
		nil, http.StatusNotFound)
	alice.call(t, "REPORT", birthdaysPath, syncDAVReport(staleToken, ""), nil, http.StatusNotFound)

	// Toggle back on -> old token gets 403 valid-sync-token; empty token resyncs cleanly.
	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_birthdays_dav_exposed": true})
	_, errXML := alice.call(t, "REPORT", birthdaysPath, syncDAVReport(staleToken, ""), nil, http.StatusForbidden)
	if !strings.Contains(errXML, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("stale token after toggle off->on missing valid-sync-token: %s", errXML)
	}
	resynced := alice.sync(t, birthdaysPath, "", "")
	if len(resynced.Responses) != 1 || resynced.Responses[0].Href != newHref || resynced.Token == staleToken {
		t.Fatalf("clean resync after toggle off->on failed: %+v", resynced)
	}

	// Disabling calendar_birthdays_enabled also hides _birthdays.
	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_birthdays_enabled": false})
	if setupDisabled := readDAVSetupFull(t, f.TI, f.AliceCookie); hasVirtualCalendar(setupDisabled.VirtualCalendars, virtualdav.KindBirthdays) {
		t.Fatalf("disabled Birthdays calendar still listed in /me/dav: %+v", setupDisabled.VirtualCalendars)
	}
	alice.call(t, "PROPFIND", birthdaysPath, "", map[string]string{"Depth": "0"}, http.StatusNotFound)
	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_birthdays_enabled": true})
	_, errXML = alice.call(t, "REPORT", birthdaysPath, syncDAVReport(resynced.Token, ""), nil, http.StatusForbidden)
	if !strings.Contains(errXML, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("stale token after enabled off->on missing valid-sync-token: %s", errXML)
	}

	// 12. Cross-Workspace isolation: Bob sees only his own birthday and cannot touch Alice's.
	bobSync := bob.sync(t, bobBirthdaysPath, "", "")
	if len(bobSync.Responses) != 1 || bobSync.Responses[0].Href != bobBirthdaysPath+bobContactID+".ics" {
		t.Fatalf("Bob's _birthdays leaked or missed entries: %+v", bobSync)
	}
	bob.call(t, "PROPFIND", birthdaysPath, "", map[string]string{"Depth": "0"}, http.StatusNotFound)
	bob.call(t, http.MethodGet, newHref, "", nil, http.StatusNotFound)
	bob.call(t, "REPORT", birthdaysPath, syncDAVReport("", ""), nil, http.StatusNotFound)
	_, bobBadToken := bob.call(t, "REPORT", bobBirthdaysPath, syncDAVReport(resynced.Token, ""), nil, http.StatusForbidden)
	if !strings.Contains(bobBadToken, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("Alice's token was not rejected on Bob's _birthdays: %s", bobBadToken)
	}
	// Multiget on Bob's _birthdays targeting Alice's member returns 404 without leaking data.
	_, bobMG := bob.call(t, "REPORT", bobBirthdaysPath, `<C:calendar-multiget`+davFixtureNS+`>`+davReportProps+
		`<D:href>`+newHref+`</D:href></C:calendar-multiget>`, map[string]string{"Depth": "1"}, http.StatusMultiStatus)
	if got := readDAVMultistatus(t, bobMG); len(got.Responses) != 1 || got.Responses[0].Status != "HTTP/1.1 404 Not Found" || strings.Contains(bobMG, "Katherine") {
		t.Fatalf("Bob multiget leaked Alice's birthday: %s", bobMG)
	}
}

func TestCalDAVBirthdaysForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "virtual_dav")
	dir := t.TempDir()
	old := newDAVFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	book := createAddressBookFor(t, old, old.AliceCookie, "Upgrade Book")
	contactID, _, _ := createBirthdayContactHTTP(t, old.TI, old.AliceCookie, book.ID, "PreUpgrade", "1985-11-20")
	cred, _ := createAppPassword(t, old, old.AliceCookie, "Upgrade DAV", "")
	setup := readDAVSetup(t, old.TI, old.AliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	if err := old.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	client := davFixtureClient{upgraded, setup.Username, cred.Password, principal.Path + "calendars/"}
	birthdaysPath := client.home + virtualdav.SlugBirthdays + "/"
	href := birthdaysPath + contactID + ".ics"

	got := client.sync(t, birthdaysPath, "", "")
	if len(got.Responses) != 1 || got.Responses[0].Href != href {
		t.Fatalf("upgraded DB did not backfill pre-existing birthday into _birthdays sync: %+v", got)
	}
	_, raw := client.call(t, http.MethodGet, href, "", nil, http.StatusOK)
	assertContains(t, raw, "UID:outpost-birthday-"+contactID+"@outpost.local", "DTSTART;VALUE=DATE:19851120", "SUMMARY:PreUpgrade’s birthday")
}

func TestCalDAVBirthdaysWebDAVIfHeaderHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	alice := newDAVFixtureClientFor(t, f, f.AliceCookie, "")
	book := createAddressBookFor(t, f, f.AliceCookie, "Friends")
	adaID, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, book.ID, "Ada", "1996-03-14")

	birthdaysPath := alice.home + virtualdav.SlugBirthdays + "/"
	adaHref := birthdaysPath + adaID + ".ics"
	col := alice.collection(t, birthdaysPath)
	resp, _ := alice.call(t, http.MethodGet, adaHref, "", nil, http.StatusOK)
	etag := resp.Header.Get("ETag")

	// Matching If header with sync-token passes; mismatched fails with 412.
	alice.call(t, "PROPFIND", birthdaysPath, "", map[string]string{"Depth": "0", "If": "(<" + col.SyncToken + ">)"}, http.StatusMultiStatus)
	alice.call(t, "PROPFIND", birthdaysPath, "", map[string]string{"Depth": "0", "If": "(<urn:outpost:caldav:sync:stale>)"}, http.StatusPreconditionFailed)

	// Matching member ETag in If header passes GET; mismatched fails with 412.
	alice.call(t, http.MethodGet, adaHref, "", map[string]string{"If": "([" + etag + "])"}, http.StatusOK)
	alice.call(t, http.MethodGet, adaHref, "", map[string]string{"If": `(["stale"])`}, http.StatusPreconditionFailed)

	// Propname on _birthdays returns supported property names without values.
	_, propname := alice.call(t, "PROPFIND", birthdaysPath, `<D:propfind xmlns:D="DAV:"><D:propname/></D:propfind>`, map[string]string{"Depth": "0"}, http.StatusMultiStatus)
	var ms struct {
		XMLName xml.Name `xml:"DAV: multistatus"`
	}
	if err := xml.Unmarshal([]byte(propname), &ms); err != nil || !strings.Contains(propname, "supported-calendar-component-set") || strings.Contains(propname, "Birthdays") {
		t.Fatalf("unexpected propname on _birthdays: %s (%v)", propname, err)
	}
}

func TestCalDAVBirthdaysPagedInitialSyncSkipsStaleRowWithoutDataLossHTTP(t *testing.T) {
	t.Parallel()
	f := newDAVFixture(t)
	alice := newDAVFixtureClientFor(t, f, f.AliceCookie, "")
	book := createAddressBookFor(t, f, f.AliceCookie, "Paged")
	c1, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, book.ID, "First", "1991-01-01")
	c2, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, book.ID, "Second", "1992-02-02")
	c3, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, book.ID, "Third", "1993-03-03")
	c4, _, _ := createBirthdayContactHTTP(t, f.TI, f.AliceCookie, book.ID, "Fourth", "1994-04-04")

	// Simulate a stale virtual_dav_changes row for c1 (deleted directly in SQL)
	// so page 1 with nresults=2 fetches 3 rows [c1(stale), c2, c3] and must
	// still return 507 and resume to deliver c4 on page 2.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(), `DELETE FROM contacts WHERE id = ?`, c1); err != nil {
		t.Fatal(err)
	}

	birthdaysPath := alice.home + virtualdav.SlugBirthdays + "/"
	const limit2 = `<D:limit><D:nresults>2</D:nresults></D:limit>`
	var seen []string
	token := ""
	pages := 0
	for range 5 {
		pages++
		page := alice.sync(t, birthdaysPath, token, limit2)
		truncated := false
		for _, r := range page.Responses {
			if r.Href == birthdaysPath && r.Status == "HTTP/1.1 507 Insufficient Storage" {
				truncated = true
				continue
			}
			if r.Status == "" {
				seen = append(seen, r.Href)
			}
		}
		token = page.Token
		if !truncated {
			break
		}
	}
	if pages < 2 {
		t.Fatalf("expected paged sync across at least 2 pages, got %d", pages)
	}
	for _, want := range []string{birthdaysPath + c2 + ".ics", birthdaysPath + c3 + ".ics", birthdaysPath + c4 + ".ics"} {
		if !slices.Contains(seen, want) {
			t.Fatalf("paged sync lost %s; got %v", want, seen)
		}
	}
	if slices.Contains(seen, birthdaysPath+c1+".ics") {
		t.Fatalf("stale row %s unexpectedly returned live: %v", c1, seen)
	}
}

type davTaskHTTP struct {
	ID   string `json:"id"`
	Ref  string `json:"ref"`
	ETag string `json:"etag"`
}

func createTaskForDAVHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, payload map[string]any) davTaskHTTP {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodPost, "/api/v1/tasks", payload, cookie, apiclient.SameOriginHeaders(ti))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	out := apiclient.Decode[davTaskHTTP](t, body)
	if out.ETag == "" {
		out.ETag = resp.Header.Get("ETag")
	}
	return out
}

func TestCalDAVTasksEndToEndHTTP(t *testing.T) {
	t.Parallel()
	startTime := time.Date(2027, 5, 10, 14, 0, 0, 0, time.UTC)
	f := newDAVFixture(t, testutil.WithStartTime(startTime))

	alice := newDAVFixtureClientFor(t, f, f.AliceCookie, "")
	bob := newDAVFixtureClientFor(t, f, f.BobCookie, "")

	tasksPath := alice.home + virtualdav.SlugTasks + "/"
	bobTasksPath := bob.home + virtualdav.SlugTasks + "/"

	// 1. Discovery & GET /api/v1/me/dav expose _tasks by default.
	setup := readDAVSetupFull(t, f.TI, f.AliceCookie)
	taskSetup, ok := findVirtualCalendar(setup.VirtualCalendars, virtualdav.KindTasks)
	if !ok || taskSetup.Name != "Tasks" || !strings.HasSuffix(taskSetup.URL, tasksPath) {
		t.Fatalf("GET /api/v1/me/dav virtual_calendars = %+v", setup.VirtualCalendars)
	}
	if children := davChildren(t, alice, alice.home); !slices.Contains(children, tasksPath) {
		t.Fatalf("_tasks missing from calendar home PROPFIND: %v", children)
	}
	colProps := alice.collection(t, tasksPath)
	if colProps.Name != "Tasks" || colProps.Color != "#0891B2FF" || colProps.CTag == "" || colProps.SyncToken == "" {
		t.Fatalf("unexpected _tasks collection props: %+v", colProps)
	}
	wantPrefix := "urn:outpost:caldav:sync:virtual-tasks-" + f.Alice.WorkspaceID + ":"
	if !strings.HasPrefix(colProps.SyncToken, wantPrefix) || colProps.CTag != colProps.SyncToken {
		t.Fatalf("unexpected virtual sync-token/ctag: token=%q ctag=%q want prefix %q", colProps.SyncToken, colProps.CTag, wantPrefix)
	}

	// 2. Strict read-only: OPTIONS omits PUT/DELETE/PROPPATCH; privileges have DAV:read only; PUT/DELETE/PROPPATCH return 403.
	optResp, _ := alice.call(t, http.MethodOptions, tasksPath, "", nil, http.StatusNoContent)
	allowCol := optResp.Header.Get("Allow")
	for _, forbidden := range []string{"PUT", "DELETE", "PROPPATCH"} {
		if strings.Contains(allowCol, forbidden) {
			t.Fatalf("collection OPTIONS Allow = %q, must omit %s", allowCol, forbidden)
		}
	}
	for _, required := range []string{"OPTIONS", "PROPFIND", "REPORT"} {
		if !strings.Contains(allowCol, required) {
			t.Fatalf("collection OPTIONS Allow = %q, missing %s", allowCol, required)
		}
	}
	optMemberResp, _ := alice.call(t, http.MethodOptions, tasksPath+"probe.ics", "", nil, http.StatusNoContent)
	allowMember := optMemberResp.Header.Get("Allow")
	for _, forbidden := range []string{"PUT", "DELETE", "PROPPATCH"} {
		if strings.Contains(allowMember, forbidden) {
			t.Fatalf("member OPTIONS Allow = %q, must omit %s", allowMember, forbidden)
		}
	}
	_, privXML := alice.call(t, "PROPFIND", tasksPath, davPrivilegeProps, map[string]string{"Depth": "0"}, http.StatusMultiStatus)
	if !strings.Contains(privXML, "<read") {
		t.Fatalf("missing DAV:read privilege: %s", privXML)
	}
	for _, forbidden := range []string{"write-properties", "write-content", "bind", "unbind"} {
		if strings.Contains(privXML, forbidden) {
			t.Fatalf("strict read-only _tasks granted %s: %s", forbidden, privXML)
		}
	}
	alice.call(t, "PROPPATCH", tasksPath,
		`<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>Hacked</D:displayname></D:prop></D:set></D:propertyupdate>`,
		nil, http.StatusForbidden)
	alice.call(t, http.MethodPut, tasksPath+"probe.ics", gardenEvent,
		map[string]string{"Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*"}, http.StatusForbidden)
	alice.call(t, http.MethodDelete, tasksPath+"probe.ics", "",
		map[string]string{"If-Match": "*"}, http.StatusForbidden)

	// 3. Create date-only task, dated subtask, floating timed task, undated task, and Bob's task.
	allDayTask := createTaskForDAVHTTP(t, f.TI, f.AliceCookie, map[string]any{
		"title":       "File taxes",
		"description": "**Important**: gather [[Receipts|2027 receipts]]",
		"due_date":    "2027-05-10",
	})
	datedSub := createTaskForDAVHTTP(t, f.TI, f.AliceCookie, map[string]any{
		"title":     "Download W2",
		"parent_id": allDayTask.ID,
		"due_date":  "2027-05-11",
	})
	timedTask := createTaskForDAVHTTP(t, f.TI, f.AliceCookie, map[string]any{
		"title":    "Dentist call",
		"due_date": "2027-05-10",
		"due_time": "15:30",
	})
	undatedTask := createTaskForDAVHTTP(t, f.TI, f.AliceCookie, map[string]any{
		"title": "Someday task",
	})
	bobTask := createTaskForDAVHTTP(t, f.TI, f.BobCookie, map[string]any{
		"title":    "Bob private task",
		"due_date": "2027-05-10",
	})

	allDayHref := tasksPath + allDayTask.ID + ".ics"
	subHref := tasksPath + datedSub.ID + ".ics"
	timedHref := tasksPath + timedTask.ID + ".ics"
	undatedHref := tasksPath + undatedTask.ID + ".ics"

	// 4. PROPFIND Depth: 1 includes dated tasks & subtasks, excludes undated task.
	children := davChildren(t, alice, tasksPath)
	for _, want := range []string{allDayHref, subHref, timedHref} {
		if !slices.Contains(children, want) {
			t.Fatalf("missing task member %s in %v", want, children)
		}
	}
	if slices.Contains(children, undatedHref) || len(children) != 3 {
		t.Fatalf("unexpected _tasks children: %v", children)
	}
	alice.call(t, http.MethodGet, undatedHref, "", nil, http.StatusNotFound)

	// 5. Verify date-only and floating timed VEVENT payloads.
	getAllDayResp, allDayICS := alice.call(t, http.MethodGet, allDayHref, "", nil, http.StatusOK)
	allDayETag := getAllDayResp.Header.Get("ETag")
	assertContains(t, allDayICS,
		"BEGIN:VCALENDAR",
		"UID:outpost-task-"+allDayTask.ID+"@outpost.local",
		"DTSTART;VALUE=DATE:20270510",
		"DTEND;VALUE=DATE:20270511",
		"SUMMARY:File taxes",
		"TRANSP:TRANSPARENT",
	)
	unfoldedAllDay := strings.ReplaceAll(allDayICS, "\r\n ", "")
	if !strings.Contains(unfoldedAllDay, `DESCRIPTION:`+allDayTask.Ref+`\n\nImportant: gather 2027 receipts`) {
		t.Fatalf("unexpected DESCRIPTION in %s", unfoldedAllDay)
	}

	_, floatingICS := alice.call(t, http.MethodGet, timedHref, "", nil, http.StatusOK)
	assertContains(t, floatingICS,
		"UID:outpost-task-"+timedTask.ID+"@outpost.local",
		"DTSTART:20270510T153000",
		"DTEND:20270510T160000",
		"SUMMARY:Dentist call",
		"TRANSP:TRANSPARENT",
	)
	if strings.Contains(floatingICS, "TZID") || strings.Contains(floatingICS, "VTIMEZONE") || strings.Contains(floatingICS, "20270510T153000Z") {
		t.Fatalf("floating timed task must omit TZID/VTIMEZONE/Z:\n%s", floatingICS)
	}

	// 6. Unrelated edit (priority) must not churn ETag or collection sync-token.
	beforeUnrelated := alice.collection(t, tasksPath)
	patchHeaders := apiclient.SameOriginHeaders(f.TI)
	patchHeaders["If-Match"] = allDayTask.ETag
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/tasks/"+allDayTask.ID, map[string]any{
		"priority": "high",
	}, f.AliceCookie, patchHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	allDayTask = apiclient.Decode[davTaskHTTP](t, body)
	afterUnrelated := alice.collection(t, tasksPath)
	if afterUnrelated.SyncToken != beforeUnrelated.SyncToken || afterUnrelated.CTag != beforeUnrelated.CTag {
		t.Fatalf("unrelated priority edit churned _tasks validators: %+v -> %+v", beforeUnrelated, afterUnrelated)
	}
	getAllDayResp2, _ := alice.call(t, http.MethodGet, allDayHref, "", nil, http.StatusOK)
	if getAllDayResp2.Header.Get("ETag") != allDayETag {
		t.Fatalf("unrelated priority edit changed member ETag: %q -> %q", allDayETag, getAllDayResp2.Header.Get("ETag"))
	}

	// 7. Changing calendar_timezone rotates token_epoch -> 403 valid-sync-token -> clean resync emits TZID + VTIMEZONE!
	initialSync := alice.sync(t, tasksPath, "", "")
	if len(initialSync.Responses) != 3 {
		t.Fatalf("initial _tasks sync returned %d items, want 3: %+v", len(initialSync.Responses), initialSync)
	}
	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_timezone": "America/New_York"})
	_, errXML := alice.call(t, "REPORT", tasksPath, syncDAVReport(initialSync.Token, ""), nil, http.StatusForbidden)
	if !strings.Contains(errXML, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("stale token after calendar_timezone change missing valid-sync-token: %s", errXML)
	}
	tzSync := alice.sync(t, tasksPath, "", "")
	if len(tzSync.Responses) != 3 || tzSync.Token == initialSync.Token {
		t.Fatalf("clean resync after timezone change failed: %+v", tzSync)
	}
	_, tzICS := alice.call(t, http.MethodGet, timedHref, "", nil, http.StatusOK)
	assertContains(t, tzICS,
		"BEGIN:VTIMEZONE",
		"TZID:America/New_York",
		"END:VTIMEZONE",
		"DTSTART;TZID=America/New_York:20270510T153000",
		"DTEND;TZID=America/New_York:20270510T160000",
	)
	token := tzSync.Token

	// 8. Complete timedTask today -> stays live with "✓ " prefix; complete daily recurring task -> waiting (tombstoned).
	recTask := createTaskForDAVHTTP(t, f.TI, f.AliceCookie, map[string]any{
		"title":      "Take vitamins",
		"due_date":   "2027-05-10",
		"recurrence": map[string]any{"frequency": "daily", "interval": 1},
	})
	recHref := tasksPath + recTask.ID + ".ics"

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/tasks/"+timedTask.ID+"/complete", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/tasks/"+recTask.ID+"/complete", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")

	_, doneTodayICS := alice.call(t, http.MethodGet, timedHref, "", nil, http.StatusOK)
	assertContains(t, doneTodayICS, "SUMMARY:✓ Dentist call")
	alice.call(t, http.MethodGet, recHref, "", nil, http.StatusNotFound)

	day1Delta := alice.sync(t, tasksPath, token, "")
	token = day1Delta.Token

	// 9. Midnight rollover: advance clock past midnight in America/New_York to 2027-05-11 ->
	//    pre-ReadTx rollover runs ONCE to tombstone yesterday's completed timedTask AND add returned recTask!
	f.TI.Clock.Set(time.Date(2027, 5, 11, 12, 0, 0, 0, time.UTC))
	rolloverDelta := alice.sync(t, tasksPath, token, "")
	token = rolloverDelta.Token
	sawTimedTombstone := false
	sawRecReturned := false
	for _, r := range rolloverDelta.Responses {
		if r.Href == timedHref && r.Status == "HTTP/1.1 404 Not Found" {
			sawTimedTombstone = true
		}
		if r.Href == recHref && r.Status == "" {
			sawRecReturned = true
		}
	}
	if !sawTimedTombstone || !sawRecReturned {
		t.Fatalf("midnight rollover delta missing expected changes (tombstone=%v, returned=%v): %+v",
			sawTimedTombstone, sawRecReturned, rolloverDelta)
	}
	alice.call(t, http.MethodGet, timedHref, "", nil, http.StatusNotFound)
	_, recReturnedICS := alice.call(t, http.MethodGet, recHref, "", nil, http.StatusOK)
	assertContains(t, recReturnedICS, "SUMMARY:Take vitamins", "DTSTART;VALUE=DATE:20270511")
	if strings.Contains(recReturnedICS, "✓ ") {
		t.Fatalf("returned recurring task must not have checkmark: %s", recReturnedICS)
	}

	// Verify subsequent polls on 2027-05-11 stay strictly ReadTx (virtual_dav_collections.updated_at unchanged).
	var updatedAtBefore string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT updated_at FROM virtual_dav_collections WHERE workspace_id = ? AND kind = ?`,
		f.Alice.WorkspaceID, virtualdav.KindTasks,
	).Scan(&updatedAtBefore); err != nil {
		t.Fatalf("read updated_at: %v", err)
	}
	f.TI.Clock.Advance(time.Hour)
	if quiet := alice.sync(t, tasksPath, token, ""); len(quiet.Responses) != 0 || quiet.Token != token {
		t.Fatalf("same-day repeat sync unexpectedly returned changes: %+v", quiet)
	}
	var updatedAtAfter string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(),
		`SELECT updated_at FROM virtual_dav_collections WHERE workspace_id = ? AND kind = ?`,
		f.Alice.WorkspaceID, virtualdav.KindTasks,
	).Scan(&updatedAtAfter); err != nil {
		t.Fatalf("read updated_at after poll: %v", err)
	}
	if updatedAtAfter != updatedAtBefore {
		t.Fatalf("same-day poll modified virtual_dav_collections.updated_at: %q -> %q", updatedAtBefore, updatedAtAfter)
	}

	// 10. Trashed and archived exclusion + tombstones + restore/unarchive.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/tasks/"+datedSub.ID+"/archive", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	archDelta := alice.sync(t, tasksPath, token, "")
	assertOneDAVChange(t, archDelta, subHref, "HTTP/1.1 404 Not Found", "")
	token = archDelta.Token
	alice.call(t, http.MethodGet, subHref, "", nil, http.StatusNotFound)

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, "/api/v1/tasks/"+allDayTask.ID, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	trashDelta := alice.sync(t, tasksPath, token, "")
	assertOneDAVChange(t, trashDelta, allDayHref, "HTTP/1.1 404 Not Found", "")
	token = trashDelta.Token

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/tasks/"+allDayTask.ID+"/restore", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	restoreDelta := alice.sync(t, tasksPath, token, "")
	if len(restoreDelta.Responses) != 1 || restoreDelta.Responses[0].Href != allDayHref || restoreDelta.Responses[0].Status != "" {
		t.Fatalf("restore delta = %+v, want live %s", restoreDelta, allDayHref)
	}
	token = restoreDelta.Token

	// 11. Event-following reschedule immediately updates _tasks VEVENT & sync-token!
	cal := createCalendarHTTP(t, f)
	evResp, evBody := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarEventsPath, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Product Launch",
		"start":       "2027-06-01",
		"end":         "2027-06-02",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, evResp, evBody, http.StatusCreated, "")
	evt := apiclient.Decode[struct {
		ID   string `json:"id"`
		ETag string `json:"etag"`
	}](t, evBody)
	if evt.ETag == "" {
		evt.ETag = evResp.Header.Get("ETag")
	}
	followTask := createTaskForDAVHTTP(t, f.TI, f.AliceCookie, map[string]any{
		"title": "Publish blog post",
		"follow": map[string]any{
			"kind":             "event",
			"event_id":         evt.ID,
			"show_days_before": 3,
		},
	})
	followHref := tasksPath + followTask.ID + ".ics"
	beforeMoveDelta := alice.sync(t, tasksPath, token, "")
	token = beforeMoveDelta.Token
	_, followBeforeICS := alice.call(t, http.MethodGet, followHref, "", nil, http.StatusOK)
	assertContains(t, followBeforeICS, "DTSTART;VALUE=DATE:20270601", "DTEND;VALUE=DATE:20270602")

	evPatchHeaders := apiclient.SameOriginHeaders(f.TI)
	evPatchHeaders["If-Match"] = evt.ETag
	evPatchResp, evPatchBody := apiclient.DoJSON(t, f.TI, http.MethodPatch, calendarEventsPath+"/"+evt.ID, map[string]any{
		"start": "2027-06-08",
		"end":   "2027-06-09",
	}, f.AliceCookie, evPatchHeaders)
	apiclient.AssertStatus(t, evPatchResp, evPatchBody, http.StatusOK, "")

	moveDelta := alice.sync(t, tasksPath, token, "")
	if len(moveDelta.Responses) != 1 || moveDelta.Responses[0].Href != followHref || moveDelta.Responses[0].Status != "" {
		t.Fatalf("event reschedule delta = %+v, want updated %s", moveDelta, followHref)
	}
	token = moveDelta.Token
	_, followAfterICS := alice.call(t, http.MethodGet, followHref, "", nil, http.StatusOK)
	assertContains(t, followAfterICS, "DTSTART;VALUE=DATE:20270608", "DTEND;VALUE=DATE:20270609")

	// 12. Toggling calendar_tasks_dav_exposed and calendar_tasks_enabled hides _tasks and rotates epoch.
	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_tasks_dav_exposed": false})
	if setupOff := readDAVSetupFull(t, f.TI, f.AliceCookie); hasVirtualCalendar(setupOff.VirtualCalendars, virtualdav.KindTasks) {
		t.Fatalf("disabled _tasks still listed in /me/dav: %+v", setupOff.VirtualCalendars)
	}
	if homeChildren := davChildren(t, alice, alice.home); slices.Contains(homeChildren, tasksPath) {
		t.Fatalf("hidden _tasks still in home PROPFIND: %v", homeChildren)
	}
	alice.call(t, "PROPFIND", tasksPath, "", map[string]string{"Depth": "0"}, http.StatusNotFound)
	alice.call(t, http.MethodGet, followHref, "", nil, http.StatusNotFound)
	alice.call(t, "REPORT", tasksPath, syncDAVReport(token, ""), nil, http.StatusNotFound)

	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_tasks_dav_exposed": true})
	_, errXML = alice.call(t, "REPORT", tasksPath, syncDAVReport(token, ""), nil, http.StatusForbidden)
	if !strings.Contains(errXML, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("stale token after dav_exposed toggle missing valid-sync-token: %s", errXML)
	}
	resynced := alice.sync(t, tasksPath, "", "")

	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_tasks_enabled": false})
	alice.call(t, "PROPFIND", tasksPath, "", map[string]string{"Depth": "0"}, http.StatusNotFound)
	patchPreferencesHTTP(t, f.TI, f.AliceCookie, map[string]any{"calendar_tasks_enabled": true})
	_, errXML = alice.call(t, "REPORT", tasksPath, syncDAVReport(resynced.Token, ""), nil, http.StatusForbidden)
	if !strings.Contains(errXML, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("stale token after tasks_enabled toggle missing valid-sync-token: %s", errXML)
	}

	// 13. Cross-Workspace isolation: Bob sees only his own task and cannot read Alice's.
	bobSync := bob.sync(t, bobTasksPath, "", "")
	if len(bobSync.Responses) != 1 || bobSync.Responses[0].Href != bobTasksPath+bobTask.ID+".ics" {
		t.Fatalf("Bob's _tasks leaked or missed entries: %+v", bobSync)
	}
	bob.call(t, "PROPFIND", tasksPath, "", map[string]string{"Depth": "0"}, http.StatusNotFound)
	bob.call(t, http.MethodGet, followHref, "", nil, http.StatusNotFound)
	bob.call(t, "REPORT", tasksPath, syncDAVReport("", ""), nil, http.StatusNotFound)
	_, bobBadToken := bob.call(t, "REPORT", bobTasksPath, syncDAVReport(resynced.Token, ""), nil, http.StatusForbidden)
	if !strings.Contains(bobBadToken, `<valid-sync-token xmlns="DAV:">`) {
		t.Fatalf("Alice's token was not rejected on Bob's _tasks: %s", bobBadToken)
	}
	_, bobMG := bob.call(t, "REPORT", bobTasksPath, `<C:calendar-multiget`+davFixtureNS+`>`+davReportProps+
		`<D:href>`+followHref+`</D:href></C:calendar-multiget>`, map[string]string{"Depth": "1"}, http.StatusMultiStatus)
	if got := readDAVMultistatus(t, bobMG); len(got.Responses) != 1 || got.Responses[0].Status != "HTTP/1.1 404 Not Found" || strings.Contains(bobMG, "Publish blog post") {
		t.Fatalf("Bob multiget leaked Alice's task: %s", bobMG)
	}
}

func TestCalDAVTasksForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "virtual_dav")
	dir := t.TempDir()
	old := newDAVFixture(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	task := createTaskForDAVHTTP(t, old.TI, old.AliceCookie, map[string]any{
		"title":    "Pre-upgrade task",
		"due_date": "2027-07-04",
	})
	cred, _ := createAppPassword(t, old, old.AliceCookie, "Upgrade Tasks DAV", "")
	setup := readDAVSetup(t, old.TI, old.AliceCookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	if err := old.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	client := davFixtureClient{upgraded, setup.Username, cred.Password, principal.Path + "calendars/"}
	tasksPath := client.home + virtualdav.SlugTasks + "/"
	href := tasksPath + task.ID + ".ics"

	got := client.sync(t, tasksPath, "", "")
	if len(got.Responses) != 1 || got.Responses[0].Href != href {
		t.Fatalf("upgraded DB did not backfill pre-existing task into _tasks sync: %+v", got)
	}
	_, raw := client.call(t, http.MethodGet, href, "", nil, http.StatusOK)
	assertContains(t, raw, "UID:outpost-task-"+task.ID+"@outpost.local", "DTSTART;VALUE=DATE:20270704", "SUMMARY:Pre-upgrade task")
}
