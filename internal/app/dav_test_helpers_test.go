package app_test

import (
	"encoding/xml"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// Embedded CalDAV/CardDAV HTTP test suites moved to package dav_test in
// internal/dav/. The helpers below remain here because other internal/app
// tests (Calendar, Contacts, Sync Connections, Release Upgrade, and interop)
// still reference them.

const (
	davSetupPath = "/api/v1/me/dav"

	appleAda = "BEGIN:VCARD\r\nVERSION:3.0\r\nPRODID:-//Apple Inc.//iOS 18.1//EN\r\nN:Lovelace;Ada;;;\r\nFN:Ada Lovelace\r\n" +
		"ORG:Analytical Engines;\r\nitem1.EMAIL;type=INTERNET;type=pref:ada@example.test\r\nitem1.X-ABLABEL:_$!<Other>!$_\r\n" +
		"item2.TEL;type=pref:+1 555 0100\r\nitem2.X-ABLABEL:Lab line\r\nX-ABShowAs:PERSON\r\n" +
		"X-APPLE-UNKNOWN;X-ARG=\"a:b\":kept as\r\n  written\r\nUID:6F1A0B2C-3D4E-4F50-8A6B-7C8D9E0F1A2B\r\nREV:2027-01-01T00:00:00Z\r\nEND:VCARD\r\n"
)

type davSetup struct {
	ServerURL string `json:"server_url"`
	Username  string `json:"username"`
}

func readDAVSetup(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) davSetup {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, davSetupPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("setup cache policy = %q", resp.Header.Get("Cache-Control"))
	}
	return decodeIsolation[davSetup](t, body)
}

func davRequest(t *testing.T, ti *testutil.TestInstance, method, path, body, username, password string, headers map[string]string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, ti.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if username != "" {
		req.SetBasicAuth(username, password)
	}
	if body != "" {
		contentType := "application/xml"
		if method == http.MethodPut {
			contentType = "text/calendar; charset=utf-8"
		}
		req.Header.Set("Content-Type", contentType)
	}
	for name, value := range headers {
		if value == "" {
			req.Header.Del(name)
		} else {
			req.Header.Set(name, value)
		}
	}
	client := *ti.Client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, string(raw)
}

func assertDAVStatus(t *testing.T, resp *http.Response, body string, want int) {
	t.Helper()
	if resp.StatusCode != want {
		t.Fatalf("%s %s = %d, want %d: %s", resp.Request.Method, resp.Request.URL.Path, resp.StatusCode, want, body)
	}
}

type davFixtureClient struct {
	ti                       *testutil.TestInstance
	username, password, home string
}

func newDAVFixtureClientFor(t *testing.T, f isolationFixture, cookie *http.Cookie, access string) davFixtureClient {
	t.Helper()
	setup := readDAVSetup(t, f.ti, cookie)
	principal, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	fields := map[string]string{"label": "Fixture client"}
	if access != "" {
		fields["access"] = access
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, appPasswordPath, fields, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	credential := decodeIsolation[auth.CreatedAppPassword](t, body)
	return davFixtureClient{f.ti, setup.Username, credential.Password, principal.Path + "calendars/"}
}

func (c davFixtureClient) call(t *testing.T, method, path, raw string, headers map[string]string, want int) (*http.Response, string) {
	t.Helper()
	resp, body := davRequest(t, c.ti, method, path, raw, c.username, c.password, headers)
	assertDAVStatus(t, resp, body, want)
	return resp, body
}

type davFixtureProperties struct {
	ETag      string `xml:"DAV: getetag"`
	Content   string `xml:"DAV: getcontenttype"`
	Raw       string `xml:"urn:ietf:params:xml:ns:caldav calendar-data"`
	SyncToken string `xml:"DAV: sync-token"`
	CTag      string `xml:"http://calendarserver.org/ns/ getctag"`
	Color     string `xml:"http://apple.com/ns/ical/ calendar-color"`
	Order     string `xml:"http://apple.com/ns/ical/ calendar-order"`
	Name      string `xml:"DAV: displayname"`
}

type davFixtureResponse struct {
	Href      string `xml:"DAV: href"`
	Status    string `xml:"DAV: status"`
	PropStats []struct {
		Status string               `xml:"DAV: status"`
		Prop   davFixtureProperties `xml:"DAV: prop"`
	} `xml:"DAV: propstat"`
}

type davFixtureMultistatus struct {
	XMLName   xml.Name             `xml:"DAV: multistatus"`
	Responses []davFixtureResponse `xml:"DAV: response"`
	Token     string               `xml:"DAV: sync-token"`
}

func readDAVMultistatus(t *testing.T, body string) davFixtureMultistatus {
	t.Helper()
	var result davFixtureMultistatus
	if err := xml.Unmarshal([]byte(body), &result); err != nil {
		t.Fatalf("invalid multistatus: %v\n%s", err, body)
	}
	return result
}

type cardDAVClient struct {
	davFixtureClient
	contacts string
}

func newCardDAVClient(t *testing.T, f isolationFixture, cookie *http.Cookie, access string) cardDAVClient {
	t.Helper()
	c := newDAVFixtureClientFor(t, f, cookie, access)
	return cardDAVClient{c, strings.TrimSuffix(c.home, "calendars/") + "contacts/"}
}

func (c cardDAVClient) put(t *testing.T, path, card string, headers map[string]string, want int) *http.Response {
	t.Helper()
	all := map[string]string{"Content-Type": "text/vcard; charset=utf-8"}
	for name, value := range headers {
		all[name] = value
	}
	resp, _ := c.call(t, http.MethodPut, path, card, all, want)
	return resp
}

type addressBookFixture struct {
	ID, Slug string
}

func createAddressBookFor(t *testing.T, f isolationFixture, cookie *http.Cookie, name string) addressBookFixture {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": name}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 201, "")
	return decodeIsolation[addressBookFixture](t, body)
}

type bookContact struct {
	ID          string `json:"id"`
	ETag        string `json:"etag"`
	DisplayName string `json:"display_name"`
}

func bookContacts(t *testing.T, f isolationFixture, bookID, query string) []bookContact {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, addressBooksPath+"/"+bookID+"/contacts"+query, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[struct{ Items []bookContact }](t, body).Items
}

func rawContactVCard(t *testing.T, f isolationFixture, contactID string) (string, string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, contactsPath+"/"+contactID+"/vcard", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, 200, "")
	return decodeIsolation[struct{ VCard string }](t, body).VCard, resp.Header.Get("ETag")
}

func davChildren(t *testing.T, c davFixtureClient, home string) []string {
	t.Helper()
	_, raw := c.call(t, "PROPFIND", home, `<D:propfind xmlns:D="DAV:"><D:prop><D:displayname/></D:prop></D:propfind>`,
		map[string]string{"Depth": "1"}, 207)
	var hrefs []string
	for _, response := range readDAVMultistatus(t, raw).Responses {
		if response.Href != home {
			hrefs = append(hrefs, response.Href)
		}
	}
	return hrefs
}
