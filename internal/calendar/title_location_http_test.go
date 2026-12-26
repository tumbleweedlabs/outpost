package calendar_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const calendarTitleLocationPath = "/api/v1/calendar/locations/from-title"

func TestCalendarTitleLocationHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t, noExternalCallsOption(t))

	// Unauthenticated request is rejected.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarTitleLocationPath+"?title="+url.QueryEscape("Lunch at Tamarind Tree"), nil, nil, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Extracts place and strips trailing clock time with zero external dials.
	q := url.Values{"title": {"Lunch at Tamarind Tree at 12:30"}}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarTitleLocationPath+"?"+q.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", got)
	}
	got := apiclient.Decode[httpapi.CalendarTitleLocationResponse](t, body)
	if !got.Matched || got.Location != "Tamarind Tree" {
		t.Fatalf("got %+v, want matched=true location=%q", got, "Tamarind Tree")
	}

	// Non-place title returns matched=false and empty location.
	q = url.Values{"title": {"Look at Q4 budget at 3pm"}}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarTitleLocationPath+"?"+q.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	got = apiclient.Decode[httpapi.CalendarTitleLocationResponse](t, body)
	if got.Matched || got.Location != "" {
		t.Fatalf("non-place title got %+v, want matched=false empty location", got)
	}

	// Empty title returns matched=false.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarTitleLocationPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	got = apiclient.Decode[httpapi.CalendarTitleLocationResponse](t, body)
	if got.Matched || got.Location != "" {
		t.Fatalf("empty title got %+v, want matched=false empty location", got)
	}

	// Optional calendar_id is Workspace-scoped: Alice's calendar succeeds, Bob gets 404.
	aliceCal := createCalendarHTTP(t, f)
	q = url.Values{
		"title":       {"Coffee @ Victrola"},
		"calendar_id": {aliceCal.ID},
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarTitleLocationPath+"?"+q.Encode(), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	got = apiclient.Decode[httpapi.CalendarTitleLocationResponse](t, body)
	if !got.Matched || got.Location != "Victrola" {
		t.Fatalf("scoped title extraction got %+v, want matched=true location=%q", got, "Victrola")
	}

	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarTitleLocationPath+"?"+q.Encode(), nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusNotFound, "not_found")
}
