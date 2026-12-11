package providersync

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
)

// recorded serves a People API response saved in testdata. The files follow
// the shape of Google's documented responses; they are not live captures.
func recorded(t *testing.T, w http.ResponseWriter, status int, name string) {
	t.Helper()
	data, err := os.ReadFile("testdata/google-people/" + name)
	if err != nil {
		t.Error(err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=UTF-8")
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

func unfoldCard(card string) string { return strings.ReplaceAll(card, "\r\n ", "") }

func assertCard(t *testing.T, name, card string, lines ...string) {
	t.Helper()
	unfolded := unfoldCard(card)
	for _, line := range lines {
		if !strings.Contains(unfolded, "\r\n"+line+"\r\n") {
			t.Errorf("%s is missing %q:\n%s", name, line, unfolded)
		}
	}
}

func TestGooglePeopleBase(t *testing.T) {
	for raw, want := range map[string]string{
		GoogleAPI: GooglePeopleAPI,
		"http://fake.example.test:8080/calendar/v3/":     "http://fake.example.test:8080/people/v1/",
		"https://proxy.example.test/google/calendar/v3/": "https://proxy.example.test/google/people/v1/",
		"https://proxy.example.test/api/":                "https://proxy.example.test/api/people/v1/",
	} {
		base, _ := url.Parse(raw)
		if got := GooglePeopleBase(base).String(); got != want {
			t.Errorf("GooglePeopleBase(%s) = %s, want %s", raw, got, want)
		}
	}
	google, _ := url.Parse(GoogleAPI)
	scope := GoogleScope(google)
	for target, want := range map[string]bool{
		"https://www.googleapis.com/calendar/v3/users/me/calendarList": true,
		"https://people.googleapis.com/v1/people/me/connections":       true,
		"http://people.googleapis.com/v1/people/me/connections":        false,
		"https://people.googleapis.com:8443/v1/":                       false,
		"https://evil.example.test/v1/":                                false,
	} {
		u, _ := url.Parse(target)
		if got := scope.Allows(u); got != want {
			t.Errorf("Google scope allows %s = %v, want %v", target, got, want)
		}
	}
	custom, _ := url.Parse("https://proxy.example.test/calendar/v3/")
	if u, _ := url.Parse(GooglePeopleAPI); GoogleScope(custom).Allows(u) {
		t.Error("an Admin-supplied API address must not also reach Google's People host")
	}
}

func TestGoogleContactsRecordedResponses(t *testing.T) {
	client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		query := req.URL.Query()
		switch req.URL.EscapedPath() {
		case "/people/v1/people/me/connections":
			if query.Get("requestSyncToken") != "true" || !strings.Contains(query.Get("personFields"), "memberships") {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			switch {
			case query.Get("syncToken") == "expired":
				recorded(t, w, http.StatusBadRequest, "error-expired-sync-token.json")
			case query.Get("syncToken") != "":
				recorded(t, w, http.StatusOK, "connections-changes.json")
			case query.Get("pageToken") == "page-2":
				recorded(t, w, http.StatusOK, "connections-page2.json")
			default:
				recorded(t, w, http.StatusOK, "connections-page1.json")
			}
		case "/people/v1/contactGroups":
			recorded(t, w, http.StatusOK, "contact-groups.json")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	ctx := context.Background()
	full, err := client.Contacts(ctx, "")
	if err != nil || len(full.Contacts) != 2 || full.Token != "EMeT5o6sMxoECAEQAg" {
		t.Fatalf("full listing = %+v, %v", full, err)
	}
	if got := (*seen)[1].URL.Query().Get("pageToken"); got != "page-2" {
		t.Fatalf("second page token = %q", got)
	}
	groups, err := client.ContactGroups(ctx)
	if err != nil || len(groups) != 4 || !groups[0].UserGroup() || groups[1].UserGroup() || groups[2].UserGroup() {
		t.Fatalf("groups = %+v, %v", groups, err)
	}
	if href := client.ContactsHref(); href != "http://calendar.example.test/people/v1/people/me/connections" {
		t.Fatalf("contacts href = %s", href)
	}

	people := "http://calendar.example.test/people/v1/"
	objects := GoogleCards(people, full.Contacts, groups)
	if len(objects) != 3 || objects[0].Href != people+"people/c1001" || objects[1].Href != people+"people/c1002" ||
		objects[2].Href != people+"contactGroups/5a1b" {
		t.Fatalf("cards = %+v", objects)
	}
	ada, bakery, club := objects[0].Data, objects[1].Data, objects[2].Data
	adaUID, bakeryUID := GoogleUID("people/c1001"), GoogleUID("people/c1002")
	if strings.HasPrefix(strings.ToLower(adaUID), "urn:uuid:") || strings.HasPrefix(strings.ToLower(bakeryUID), "urn:uuid:") {
		t.Fatalf("GoogleUID must emit a bare UUID without urn:uuid: prefix, got %q, %q", adaUID, bakeryUID)
	}
	assertCard(t, "Ada", ada,
		"VERSION:4.0",
		"UID:"+adaUID,
		"FN:Dr. Ada Lovelace",
		"N:Lovelace;Ada;;Dr.;",
		"NICKNAME:Countess",
		`ORG:Analytical Engines\; Ltd;Research`,
		"TITLE:Programmer",
		"EMAIL;TYPE=work;PREF=1:ada@example.test",
		"EMAIL;TYPE=home:ada@home.example.test",
		"item1.EMAIL:ada@club.example.test", "item1.X-ABLABEL:Analytical Society",
		"TEL;TYPE=cell;PREF=1:(555) 010-0001",
		"TEL;TYPE=work,fax:555 010 0002",
		"item2.TEL:555 010 0003", "item2.X-ABLABEL:Main",
		`ADR;TYPE=home;PREF=1:;;12 St James's Square;London;;SW1Y 4JH;UK`,
		"item3.URL:https://ada.example.test", "item3.X-ABLABEL:Blog",
		"item4.IMPP:xmpp:ada@chat.example.test", "item4.X-ABLABEL:Jabber",
		"BDAY:18151210",
		"ANNIVERSARY:--0708",
		"item5.X-ABDATE:18430901", "item5.X-ABLABEL:Notes published",
		"item6.RELATED;VALUE=text:Charles Babbage", "item6.X-ABLABEL:Collaborator",
		`NOTE:Wrote the first program\,\nfor the Analytical Engine.`,
		"X-GOOGLE-GROUP:contactGroups/myContacts",
		"X-GOOGLE-GROUP:contactGroups/starred",
		"X-GOOGLE-GROUP:contactGroups/5a1b",
		"X-GOOGLE-RESOURCE:people/c1001",
		"REV:20270201T083000Z",
	)
	// An unnamed contact is shown by its company, as in Google.
	assertCard(t, "the bakery", bakery, "FN:Corner Bakery", "TEL;TYPE=home,voice;PREF=1:555 010 0100", "BDAY:--0229", "ORG:Corner Bakery")
	if strings.Contains(bakery, "\r\nN:") {
		t.Errorf("a contact without names should not get an N property:\n%s", bakery)
	}
	assertCard(t, "Book club", club, "VERSION:3.0", "UID:"+GoogleUID("contactGroups/5a1b"), "FN:Book club",
		"X-ADDRESSBOOKSERVER-KIND:group", "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+adaUID, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+bakeryUID)
	if strings.Contains(strings.ToLower(club), "urn:uuid:urn:uuid:") {
		t.Errorf("Book club doubled urn:uuid: prefix:\n%s", club)
	}
	for _, object := range objects {
		if strings.Contains(object.Data, "Old") || strings.Contains(object.Data, "My Contacts") {
			t.Errorf("deleted and system groups should not become group cards:\n%s", object.Data)
		}
	}
	// Order and repeat listings never change a card or its etag.
	again := GoogleCards(people, []GoogleContact{full.Contacts[1], full.Contacts[0]}, groups)
	for i := range objects {
		if again[i] != objects[i] {
			t.Fatalf("cards are not deterministic: %+v vs %+v", again[i], objects[i])
		}
	}

	changes, err := client.Contacts(ctx, full.Token)
	if err != nil || len(changes.Contacts) != 2 || !changes.Contacts[0].Deleted() || changes.Contacts[1].Deleted() || changes.Token != "EMeT5o6sMxoECAEQAw" {
		t.Fatalf("incremental listing = %+v, %v", changes, err)
	}
	assertCard(t, "Grace", GoogleCards(people, changes.Contacts[1:], nil)[0].Data, "FN:Grace Hopper", "EMAIL;PREF=1:grace@example.test")
	if _, err := client.Contacts(ctx, "expired"); !errors.Is(err, ErrInvalidSyncToken) {
		t.Fatalf("an expired People sync token = %v, want ErrInvalidSyncToken", err)
	}
	for _, req := range *seen {
		if req.Method != http.MethodGet || req.Header.Get("Authorization") != "Bearer token" {
			t.Fatalf("unexpected request %s %s", req.Method, req.URL)
		}
	}
}

func TestGoogleContactsFaults(t *testing.T) {
	for name, tc := range map[string]struct {
		status int
		file   string
		want   string
		is     error
	}{
		"missing scope":    {http.StatusForbidden, "error-insufficient-scope.json", "", ErrContactsScope},
		"api turned off":   {http.StatusForbidden, "error-service-disabled.json", "Google Contacts is turned off for Outpost's Google app.", nil},
		"rejected token":   {http.StatusUnauthorized, "error-insufficient-scope.json", "", ErrUnauthorized},
		"server error":     {http.StatusInternalServerError, "error-service-disabled.json", "Google Contacts answered with HTTP 500.", nil},
		"redirect refused": {http.StatusFound, "error-service-disabled.json", "Google Contacts answered with an unexpected redirect.", nil},
	} {
		t.Run(name, func(t *testing.T) {
			client, _ := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
				if tc.status == http.StatusFound {
					w.Header().Set("Location", "https://elsewhere.example.test/")
				}
				recorded(t, w, tc.status, tc.file)
			})
			_, err := client.Contacts(context.Background(), "")
			if tc.is != nil && !errors.Is(err, tc.is) {
				t.Fatalf("error = %v, want %v", err, tc.is)
			}
			if tc.want != "" && (err == nil || !strings.HasPrefix(err.Error(), tc.want)) {
				t.Fatalf("error = %v, want %q", err, tc.want)
			}
		})
	}
	// The Calendar API keeps its own messages for the same faults.
	client, _ := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		recorded(t, w, http.StatusForbidden, "error-insufficient-scope.json")
	})
	if _, err := client.Calendars(context.Background()); err == nil || errors.Is(err, ErrContactsScope) || !strings.HasPrefix(err.Error(), "Google Calendar refused access.") {
		t.Fatalf("calendar error = %v", err)
	}
}

// Only Google's own NOT_FOUND error means the contact was deleted. A bare 404,
// such as one from a proxy or a wrong address, must not delete anything.
func TestGooglePersonGoneOnlyOnGooglesNotFound(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		name string
		body string
		gone bool
	}{
		{name: "Google NOT_FOUND", body: `{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found."}}`, gone: true},
		{name: "bare 404", body: "Not Found"},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			client, _ := googleTestClient(t, func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, test.body)
			})
			person, err := client.Person(context.Background(), "people/c1")
			if test.gone && (person != nil || err != nil) {
				t.Fatalf("Person = %v, %v; want nil, nil for a deleted contact", person, err)
			}
			if !test.gone && err == nil {
				t.Fatalf("Person after a bare 404 = %v, nil; want an error, not a deletion", person)
			}
		})
	}
}
