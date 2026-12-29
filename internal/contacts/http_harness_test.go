package contacts_test

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	addressBooksPath   = "/api/v1/address-books"
	contactsPath       = "/api/v1/contacts"
	contactGroupsPath  = "/api/v1/contact-groups"
	contactSearchPath  = "/api/v1/contacts/search"
	contactMergeSuffix = "/contacts/merge"
	driveUploadPath    = "/api/v1/drive/items/upload"
	sharesAPIPath      = "/api/v1/shares"
	unifiedSearchPath  = "/api/v1/search"
	notesBasePath      = "/api/v1/notes"
	appPasswordPath    = "/api/v1/me/app-passwords"
	calendarEventsPath = "/api/v1/calendar/events"
	testPassword       = apiclient.DefaultPassword

	// contactsWaitLimit bounds waits for background Contacts work such as import
	// jobs and SSE connection registration. Each wait returns as soon as its
	// state appears; the limit only stops a hung test under heavy load.
	contactsWaitLimit = time.Minute
)

type contactsFixture = apiclient.WorkspaceFixture

func newContactsFixture(t testing.TB, opts ...testutil.Option) contactsFixture {
	t.Helper()
	return apiclient.NewWorkspaceFixture(t, opts...)
}

func newSingleUserContactsFixture(t testing.TB, opts ...testutil.Option) contactsFixture {
	t.Helper()
	return apiclient.NewSingleUserFixture(t, opts...)
}

func eventuallyContacts(t testing.TB, desc string, check func() bool) {
	t.Helper()
	apiclient.Eventually(t, contactsWaitLimit, desc, check)
}

type addressBookFixture struct {
	ID, Slug string
}

func createAddressBookFor(t *testing.T, f contactsFixture, cookie *http.Cookie, name string) addressBookFixture {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, addressBooksPath, map[string]string{"name": name}, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[addressBookFixture](t, body)
}

func uploadDriveFile(t *testing.T, f contactsFixture, name string) drive.UploadResult {
	t.Helper()
	endpoint := driveUploadPath + "?" + (url.Values{"name": {name}, "parent_id": {""}, "collision": {""}}).Encode()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, endpoint,
		apiclient.RawBody{ContentType: "application/octet-stream", Bytes: nil},
		f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	result := apiclient.Decode[drive.UploadResult](t, raw)
	if result.ID == "" || result.ETag == "" || result.ETag != res.Header.Get("ETag") || result.Kind != "file" || result.SizeBytes != 0 {
		t.Fatalf("invalid upload result: %+v, header ETag %q", result, res.Header.Get("ETag"))
	}
	return result
}

func createShareLinkForTest(t *testing.T, f contactsFixture, itemID, label string) shares.ShareLink {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": itemID,
		"label":   label,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	return apiclient.Decode[shares.ShareLink](t, raw)
}

func extractShareToken(t *testing.T, shareURL string) string {
	t.Helper()
	u, err := url.Parse(shareURL)
	if err != nil {
		t.Fatalf("parse share url %q: %v", shareURL, err)
	}
	token, ok := strings.CutPrefix(u.Path, "/s/")
	if !ok || token == "" || strings.Contains(token, "/") {
		t.Fatalf("unexpected share URL path %q", u.Path)
	}
	return token
}

type unifiedSearchResponse struct {
	Drive    []drive.SearchHit     `json:"drive"`
	Notes    []drive.NoteSearchHit `json:"notes"`
	Contacts []contactSearchHit    `json:"contacts"`
}

func searchWorkspace(t *testing.T, f contactsFixture, cookie *http.Cookie, headers map[string]string, query url.Values) unifiedSearchResponse {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, unifiedSearchPath+"?"+query.Encode(), nil, cookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy = %q", got)
	}
	return apiclient.Decode[unifiedSearchResponse](t, body)
}
