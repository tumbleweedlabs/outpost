package calendar_test

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const calendarLocationSuggestionsPath = "/api/v1/calendar/locations/suggestions"

func noExternalCallsOption(t *testing.T) testutil.Option {
	t.Helper()
	return testutil.WithProviderNetwork(outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			t.Errorf("unexpected external DNS lookup for %q during local Smart Location lookup", host)
			return nil, net.UnknownNetworkError("external network disabled")
		},
		Dial: func(_ context.Context, network, addr string) (net.Conn, error) {
			t.Errorf("unexpected external dial to %s %q during local Smart Location lookup", network, addr)
			return nil, net.UnknownNetworkError("external network disabled")
		},
	})
}

func getLocationSuggestionsHTTP(t *testing.T, f calendarFixture, cookie *http.Cookie, query url.Values) httpapi.CalendarLocationSuggestionsResponse {
	t.Helper()
	endpoint := calendarLocationSuggestionsPath
	if len(query) > 0 {
		endpoint += "?" + query.Encode()
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", got)
	}
	return apiclient.Decode[httpapi.CalendarLocationSuggestionsResponse](t, body)
}

func createTimedEventWithLocation(t *testing.T, f calendarFixture, calendarID, summary, location, start, end string) httpapi.CalendarEventDocument {
	t.Helper()
	return createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": calendarID,
		"summary":     summary,
		"location":    location,
		"start":       start,
		"end":         end,
	}, "")
}

func createContactWithAddress(t *testing.T, f calendarFixture, cookie *http.Cookie, bookID, firstName, lastName, label, street, city, region, postal string) string {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/address-books/"+bookID+"/contacts", map[string]any{
		"first_name": firstName,
		"last_name":  lastName,
		"details": []map[string]any{
			{
				"line":  -1,
				"kind":  "ADR",
				"label": label,
				"value": "",
				"address": map[string]any{
					"street":      street,
					"locality":    city,
					"region":      region,
					"postal_code": postal,
				},
			},
		},
	}, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[struct{ ID string }](t, body).ID
}

func createAddressBookHTTP(t *testing.T, f calendarFixture, cookie *http.Cookie, name string) string {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/address-books", map[string]any{"name": name}, cookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[struct{ ID string }](t, body).ID
}

func TestCalendarLocationSuggestionsContactsAndDeduplication(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 4, 15, 12, 0, 0, 0, time.UTC)
	f := newSingleUserCalendarFixture(t, testutil.WithStartTime(now), noExternalCallsOption(t))

	// Empty Workspace returns an empty non-null array and outside_enabled=false.
	empty := getLocationSuggestionsHTTP(t, f, f.AliceCookie, nil)
	if empty.Items == nil || len(empty.Items) != 0 {
		t.Fatalf("empty workspace suggestions = %+v, want non-null empty slice", empty)
	}
	if empty.OutsideEnabled || empty.ProviderAttribution != nil {
		t.Fatalf("unexpected outside metadata on default local lookup: %+v", empty)
	}

	bookID := createAddressBookHTTP(t, f, f.AliceCookie, "People")
	createContactWithAddress(t, f, f.AliceCookie, bookID, "Mom", "(Personal)", "Home", "123 Pine St", "Seattle", "WA", "98101")
	createContactWithAddress(t, f, f.AliceCookie, bookID, "Élodie", "Café", "Work", "400 Broad St", "Seattle", "WA", "98109")

	calA := createCalendarHTTP(t, f)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, map[string]any{"name": "Work"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	calB := apiclient.Decode[httpapi.CalendarResource](t, body)

	// Case-insensitive duplicate of Mom's Contact address in a past Calendar event.
	createTimedEventWithLocation(t, f, calA.ID, "Dinner", "123 pine st, seattle, wa 98101", "2027-04-14T18:00:00", "2027-04-14T20:00:00")
	// Past event with empty location (must be ignored).
	createTimedEventWithLocation(t, f, calA.ID, "Walk", "   ", "2027-04-14T10:00:00", "2027-04-14T11:00:00")
	// Distinct location on calB.
	createTimedEventWithLocation(t, f, calB.ID, "Lunch", "Tamarind Tree, 1036 S Jackson St, Seattle, WA", "2027-04-13T12:00:00", "2027-04-13T13:00:00")
	// Trashed event location must not appear.
	trashed := createTimedEventWithLocation(t, f, calA.ID, "Canceled spot", "Ghost Cafe", "2027-04-14T09:00:00", "2027-04-14T10:00:00")
	delHeaders := apiclient.SameOriginHeaders(f.TI)
	delHeaders["If-Match"] = trashed.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, calendarEventsPath+"/"+trashed.ID, nil, f.AliceCookie, delHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")

	// 1. Matching by Contact name returns dropdown context metadata while
	//    keeping value strictly the clean formatted street address.
	momHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"Mom"}})
	if len(momHits.Items) != 1 {
		t.Fatalf("q=Mom items = %+v, want 1", momHits.Items)
	}
	mom := momHits.Items[0]
	if mom.Source != "contact" {
		t.Fatalf("mom.Source = %q, want contact", mom.Source)
	}
	if mom.Value != "123 Pine St, Seattle, WA 98101" {
		t.Fatalf("mom.Value = %q, want clean street address only", mom.Value)
	}
	if strings.Contains(mom.Value, "Mom") || strings.Contains(mom.Value, "Home") || strings.Contains(mom.Value, "Personal") {
		t.Fatalf("mom.Value leaked private contact metadata: %q", mom.Value)
	}
	if mom.ContactName != "Mom (Personal)" || mom.AddressLabel != "Home" || mom.Subtitle != "Mom (Personal) · Home" {
		t.Fatalf("mom dropdown context metadata = %+v", mom)
	}
	if mom.Retrieve != nil {
		t.Fatalf("local contact hit should not carry retrieve metadata: %+v", mom.Retrieve)
	}

	// 2. Accent-folded search matches accented Contact name.
	elodieHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"elodie"}})
	if len(elodieHits.Items) != 1 || elodieHits.Items[0].Value != "400 Broad St, Seattle, WA 98109" {
		t.Fatalf("q=elodie hits = %+v", elodieHits.Items)
	}

	// 3. Searching by street deduplicates the case-insensitive past Calendar
	//    event against the Contact address (Contact wins).
	pineHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"123 pine"}})
	if len(pineHits.Items) != 1 || pineHits.Items[0].Source != "contact" {
		t.Fatalf("q=123 pine did not deduplicate past event against Contact address: %+v", pineHits.Items)
	}

	// 3b. Multi-word token matching works across comma punctuation and across
	//     Contact name + city fields.
	multiAddrHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"123 Pine St Seattle"}})
	if len(multiAddrHits.Items) != 1 || multiAddrHits.Items[0].Value != "123 Pine St, Seattle, WA 98101" {
		t.Fatalf("q='123 Pine St Seattle' hits = %+v, want Mom's address", multiAddrHits.Items)
	}
	multiMetaHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"Mom Seattle"}})
	if len(multiMetaHits.Items) != 1 || multiMetaHits.Items[0].Value != "123 Pine St, Seattle, WA 98101" {
		t.Fatalf("q='Mom Seattle' hits = %+v, want Mom's address", multiMetaHits.Items)
	}
	multiPastHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"Tamarind Seattle"}})
	if len(multiPastHits.Items) != 1 || multiPastHits.Items[0].Source != "past_event" {
		t.Fatalf("q='Tamarind Seattle' hits = %+v, want Tamarind Tree past event", multiPastHits.Items)
	}

	// 4. Trashed event location is excluded.
	ghostHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"Ghost"}})
	if len(ghostHits.Items) != 0 {
		t.Fatalf("trashed event location appeared: %+v", ghostHits.Items)
	}

	// 5. calendar_id scopes past Calendar event locations to that Calendar.
	calAHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"Tamarind"}, "calendar_id": {calA.ID}})
	if len(calAHits.Items) != 0 {
		t.Fatalf("calA should not return calB location: %+v", calAHits.Items)
	}
	calBHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"Tamarind"}, "calendar_id": {calB.ID}})
	if len(calBHits.Items) != 1 || calBHits.Items[0].Source != "past_event" || calBHits.Items[0].Value != "Tamarind Tree, 1036 S Jackson St, Seattle, WA" {
		t.Fatalf("calB Tamarind hits = %+v", calBHits.Items)
	}

	// Unknown calendar_id returns 404.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarLocationSuggestionsPath+"?calendar_id=cal_01ab7736-a7a2-7000-8000-000000000999", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "not_found")
}

func TestCalendarLocationSuggestionsExcludesVideoConferenceURLs(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 4, 15, 12, 0, 0, 0, time.UTC)
	f := newSingleUserCalendarFixture(t, testutil.WithStartTime(now), noExternalCallsOption(t))
	cal := createCalendarHTTP(t, f)

	excluded := []string{
		"https://meet.google.com/abc-defg-hij",
		"https://g.co/meet/outpost-standup",
		"https://us04web.zoom.us/j/1234567890?pwd=secret",
		"http://zoom.us/j/987654321",
		"zoom.us/j/555444333",
		"https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc",
		"https://teams.cloud.microsoft/l/meetup-join/19%3ameeting_cloud",
		"https://gov.teams.microsoft.us/l/meetup-join/19%3ameeting_gov",
		"https://acme.webex.com/meet/alice",
		"https://meet.jit.si/OutpostStandup",
		"<https://whereby.com/room-1>",
		"https://facetime.apple.com/join#v=1",
		"https://discord.gg/outpost-call",
		"https://discord.com/channels/123456/789012",
		"https://discordapp.com/invite/outpost-room",
	}
	for _, loc := range excluded {
		createTimedEventWithLocation(t, f, cal.ID, "Call", loc, "2027-04-14T10:00:00", "2027-04-14T11:00:00")
	}

	kept := []string{
		"Conference Room 4B",
		"Room 201 (https://zoom.us/j/123456789)",
		"Tamarind Tree",
	}
	for _, loc := range kept {
		createTimedEventWithLocation(t, f, cal.ID, "In Person", loc, "2027-04-14T12:00:00", "2027-04-14T13:00:00")
	}

	got := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"limit": {"50"}})
	if len(got.Items) != len(kept) {
		t.Fatalf("got %d items (%+v), want %d (%v)", len(got.Items), got.Items, len(kept), kept)
	}
	seen := make(map[string]bool, len(got.Items))
	for _, item := range got.Items {
		seen[item.Value] = true
	}
	for _, want := range kept {
		if !seen[want] {
			t.Errorf("missing expected non-conference location %q in %+v", want, got.Items)
		}
	}
}

func TestCalendarLocationSuggestionsRankingAndCasing(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 4, 15, 12, 0, 0, 0, time.UTC)
	f := newSingleUserCalendarFixture(t, testutil.WithStartTime(now), noExternalCallsOption(t))
	cal := createCalendarHTTP(t, f)

	// Frequent recent venue (3 recent visits, mixed casing -> keeps newest casing).
	createTimedEventWithLocation(t, f, cal.ID, "Lunch 1", "victrola coffee roasters", "2027-04-01T10:00:00", "2027-04-01T11:00:00")
	createTimedEventWithLocation(t, f, cal.ID, "Lunch 2", "Victrola coffee roasters", "2027-04-08T10:00:00", "2027-04-08T11:00:00")
	createTimedEventWithLocation(t, f, cal.ID, "Lunch 3", "Victrola Coffee Roasters", "2027-04-14T10:00:00", "2027-04-14T11:00:00")

	// Single very recent venue.
	createTimedEventWithLocation(t, f, cal.ID, "Dinner", "Pike Place Market", "2027-04-15T11:00:00", "2027-04-15T12:00:00")

	// Ancient venue (5 visits 2 years ago -> decayed below recent venues).
	for _, d := range []string{"2025-01-05", "2025-01-12", "2025-01-19", "2025-01-26", "2025-02-02"} {
		createTimedEventWithLocation(t, f, cal.ID, "Old", "Old Warehouse", d+"T10:00:00", d+"T11:00:00")
	}

	got := getLocationSuggestionsHTTP(t, f, f.AliceCookie, nil)
	if len(got.Items) != 3 {
		t.Fatalf("got %d items (%+v), want 3 distinct locations", len(got.Items), got.Items)
	}
	wantOrder := []string{"Victrola Coffee Roasters", "Pike Place Market", "Old Warehouse"}
	for i, want := range wantOrder {
		if got.Items[i].Value != want {
			t.Fatalf("item[%d] = %q, want %q (all=%+v)", i, got.Items[i].Value, want, got.Items)
		}
		if got.Items[i].Source != "past_event" {
			t.Fatalf("item[%d].Source = %q, want past_event", i, got.Items[i].Source)
		}
	}

	// Prefix match ranks above mid-string substring match.
	createTimedEventWithLocation(t, f, cal.ID, "Mid", "Downtown Victor Plaza", "2027-04-15T11:30:00", "2027-04-15T12:30:00")
	qHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"Victor"}})
	if len(qHits.Items) != 1 || qHits.Items[0].Value != "Downtown Victor Plaza" {
		t.Fatalf("q=Victor hits = %+v", qHits.Items)
	}
	prefixHits := getLocationSuggestionsHTTP(t, f, f.AliceCookie, url.Values{"q": {"Vic"}})
	if len(prefixHits.Items) != 2 || prefixHits.Items[0].Value != "Victrola Coffee Roasters" {
		t.Fatalf("q=Vic expected prefix match first, got %+v", prefixHits.Items)
	}
}

func TestCalendarLocationSuggestionsFarFutureAndRecurringRanking(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 4, 15, 12, 0, 0, 0, time.UTC)
	f := newSingleUserCalendarFixture(t, testutil.WithStartTime(now), noExternalCallsOption(t))
	cal := createCalendarHTTP(t, f)

	// 1. Far-future event (year 2035) must neither skew past-event decay nor
	//    outrank recent real visits.
	createTimedEventWithLocation(t, f, cal.ID, "World Fair", "Far Future Dome", "2035-06-01T10:00:00", "2035-06-01T12:00:00")

	// 2. Recent one-off visit (yesterday) vs stale one-off visit (6 months ago).
	createTimedEventWithLocation(t, f, cal.ID, "Recent", "Recent Bistro", "2027-04-14T12:00:00", "2027-04-14T13:00:00")
	createTimedEventWithLocation(t, f, cal.ID, "Stale", "Stale Hall", "2026-10-15T12:00:00", "2026-10-15T13:00:00")

	// 3. Long-running weekly recurring series started 2 years ago with recent
	//    occurrences up to this week: must outrank both stale and single recent
	//    one-offs because occurrences up to now drive recency and frequency.
	weeklyICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:weekly-gym@example.test",
		"DTSTAMP:20250101T000000Z",
		"DTSTART:20250410T180000Z",
		"DTEND:20250410T190000Z",
		"RRULE:FREQ=WEEKLY",
		"SUMMARY:Climbing Club",
		"LOCATION:Bouldering Project Seattle",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": cal.ID,
		"icalendar":   weeklyICS,
	}, "")

	got := getLocationSuggestionsHTTP(t, f, f.AliceCookie, nil)
	wantOrder := []string{
		"Bouldering Project Seattle",
		"Recent Bistro",
		"Stale Hall",
		"Far Future Dome",
	}
	if len(got.Items) != len(wantOrder) {
		t.Fatalf("got %d items (%+v), want %d (%v)", len(got.Items), got.Items, len(wantOrder), wantOrder)
	}
	for i, want := range wantOrder {
		if got.Items[i].Value != want {
			t.Fatalf("item[%d] = %q, want %q (all=%+v)", i, got.Items[i].Value, want, got.Items)
		}
	}
}

func TestCalendarLocationSuggestionsWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t, noExternalCallsOption(t))

	aliceBook := createAddressBookHTTP(t, f, f.AliceCookie, "Alice Book")
	createContactWithAddress(t, f, f.AliceCookie, aliceBook, "Secret", "Friend", "Home", "999 Private Ln", "Seattle", "WA", "98101")
	aliceCal := createCalendarHTTP(t, f)
	createTimedEventWithLocation(t, f, aliceCal.ID, "Private", "Alice Secret Venue", "2027-04-14T10:00:00", "2027-04-14T11:00:00")

	// Unauthenticated request is rejected with 401.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarLocationSuggestionsPath+"?q=Secret", nil, nil, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Bob and Admin never see Alice's Contact addresses or past Calendar locations.
	for _, actor := range []struct {
		name   string
		cookie *http.Cookie
	}{
		{"bob", f.BobCookie},
		{"admin", f.AdminCookie},
	} {
		for _, q := range []string{"", "Secret", "999 Private"} {
			hits := getLocationSuggestionsHTTP(t, f, actor.cookie, url.Values{"q": {q}})
			if len(hits.Items) != 0 {
				t.Fatalf("%s with q=%q saw Alice's locations: %+v", actor.name, q, hits.Items)
			}
		}
		resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarLocationSuggestionsPath+"?calendar_id="+url.QueryEscape(aliceCal.ID), nil, actor.cookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
}
