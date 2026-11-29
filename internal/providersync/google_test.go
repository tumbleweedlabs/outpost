package providersync

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strconv"
	"sync"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// googleTestClient points a GoogleClient at handler through a public-looking
// host, so the outbound policy is exercised as in production.
func googleTestClient(t *testing.T, handler http.HandlerFunc) (*GoogleClient, *[]*http.Request) {
	t.Helper()
	var mu sync.Mutex
	var seen []*http.Request
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		mu.Lock()
		seen = append(seen, req.Clone(context.Background()))
		mu.Unlock()
		handler(w, req)
	}))
	t.Cleanup(server.Close)
	policy := outbound.Policy{Network: outbound.Network{
		LookupIP: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.215.14")}, nil
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
		},
	}}
	base, err := url.Parse("http://calendar.example.test/calendar/v3")
	if err != nil {
		t.Fatal(err)
	}
	return NewGoogleClient(policy, base, BearerToken("token")), &seen
}

func writeJSON(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func TestGoogleClientListsAndPages(t *testing.T) {
	client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		if req.Header.Get("Authorization") != "Bearer token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch req.URL.EscapedPath() {
		case "/calendar/v3/users/me/calendarList":
			if req.URL.Query().Get("pageToken") == "" {
				writeJSON(w, map[string]any{"items": []map[string]any{{"id": "a@example.test"}, {"id": "gone", "deleted": true}}, "nextPageToken": "p2"})
				return
			}
			writeJSON(w, map[string]any{"items": []map[string]any{{"id": "team#work@group.calendar.google.com", "summary": "Team"}}})
		case "/calendar/v3/calendars/team%23work@group.calendar.google.com/events":
			if req.URL.Query().Get("singleEvents") != "false" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if req.URL.Query().Get("pageToken") == "" {
				writeJSON(w, map[string]any{"items": []map[string]any{{"id": "e1"}, {"summary": "no id"}}, "nextPageToken": "p2"})
				return
			}
			writeJSON(w, map[string]any{"items": []map[string]any{{"id": "e2", "status": "cancelled"}}, "nextSyncToken": "s1"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	calendars, err := client.Calendars(context.Background())
	if err != nil || len(calendars) != 2 || calendars[1].Name() != "Team" {
		t.Fatalf("calendars = %+v, %v", calendars, err)
	}
	href := client.CalendarHref(calendars[1].ID)
	if href != "http://calendar.example.test/calendar/v3/calendars/team%23work@group.calendar.google.com" {
		t.Fatalf("href = %q", href)
	}
	changes, err := client.Events(context.Background(), href, "")
	if err != nil || changes.Token != "s1" || len(changes.Events) != 2 || !changes.Events[1].Cancelled() {
		t.Fatalf("events = %+v, %v", changes, err)
	}
	for _, req := range *seen {
		if req.Method != http.MethodGet || req.Host != "calendar.example.test" {
			t.Errorf("unexpected request %s %s", req.Method, req.Host)
		}
	}
	if query := (*seen)[len(*seen)-1].URL.Query(); query.Get("showDeleted") != "false" || query.Get("pageToken") != "p2" {
		t.Errorf("full listing query = %v", query)
	}
}

func TestGoogleClientErrors(t *testing.T) {
	status := http.StatusUnauthorized
	client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		if status == http.StatusFound {
			http.Redirect(w, req, "http://elsewhere.example.test/steal", status)
			return
		}
		if status == http.StatusOK {
			writeJSON(w, map[string]any{"items": []any{}})
			return
		}
		w.WriteHeader(status)
	})
	href := client.CalendarHref("primary")
	if _, err := client.Events(context.Background(), href, "s1"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("401 = %v", err)
	}
	status = http.StatusGone
	if _, err := client.Events(context.Background(), href, "s1"); !errors.Is(err, ErrInvalidSyncToken) {
		t.Fatalf("410 = %v", err)
	}
	if query := (*seen)[len(*seen)-1].URL.Query(); query.Get("syncToken") != "s1" || query.Has("showDeleted") {
		t.Errorf("incremental query = %v", query)
	}
	status = http.StatusFound
	before := len(*seen)
	if _, err := client.Calendars(context.Background()); err == nil || len(*seen) != before+1 {
		t.Fatalf("redirect followed: %v (%d requests)", err, len(*seen)-before)
	}
	status = http.StatusOK
	if _, err := client.Events(context.Background(), href, ""); err == nil {
		t.Fatal("a listing without a sync token was accepted")
	}
	before = len(*seen)
	if _, err := client.Events(context.Background(), "http://elsewhere.example.test/calendars/x", ""); !errors.Is(err, ErrOutOfScope) || len(*seen) != before {
		t.Fatalf("out of scope = %v", err)
	}
}

func TestGoogleClientTooManyChanges(t *testing.T) {
	client, _ := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		page, _ := strconv.Atoi(req.URL.Query().Get("pageToken"))
		items := make([]map[string]any, 2500)
		for i := range items {
			items[i] = map[string]any{"id": "e" + strconv.Itoa(page*2500+i)}
		}
		writeJSON(w, map[string]any{"items": items, "nextPageToken": strconv.Itoa(page + 1)})
	})
	href := client.CalendarHref("primary")
	if _, err := client.Events(context.Background(), href, "s1"); !errors.Is(err, ErrTooManyChanges) {
		t.Fatalf("incremental overflow = %v", err)
	}
	if _, err := client.Events(context.Background(), href, ""); err == nil || errors.Is(err, ErrTooManyChanges) {
		t.Fatalf("full overflow = %v", err)
	}
}
