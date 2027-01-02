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
	var events []GoogleEvent
	token, err := client.StreamEvents(context.Background(), href, "", func(page []GoogleEvent) error {
		events = append(events, page...)
		return nil
	})
	if err != nil || token != "s1" || len(events) != 2 || !events[1].Cancelled() {
		t.Fatalf("events = %+v, token=%q, err=%v", events, token, err)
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
	if _, err := client.StreamEvents(context.Background(), href, "s1", nil); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("401 = %v", err)
	}
	status = http.StatusGone
	if _, err := client.StreamEvents(context.Background(), href, "s1", nil); !errors.Is(err, ErrInvalidSyncToken) {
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
	if _, err := client.StreamEvents(context.Background(), href, "", nil); err == nil {
		t.Fatal("a listing without a sync token was accepted")
	}
	before = len(*seen)
	if _, err := client.StreamEvents(context.Background(), "http://elsewhere.example.test/calendars/x", "", nil); !errors.Is(err, ErrOutOfScope) || len(*seen) != before {
		t.Fatalf("out of scope = %v", err)
	}
}

func TestGoogleClientStreamEventsOverFiveThousand(t *testing.T) {
	t.Parallel()
	const (
		totalPages = 3
		perPage    = 2500
	)
	client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Query().Get("maxResults") != googlePageSize || req.URL.Query().Get("singleEvents") != "false" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		page, _ := strconv.Atoi(req.URL.Query().Get("pageToken"))
		items := make([]map[string]any, perPage)
		for i := range items {
			items[i] = map[string]any{"id": "e" + strconv.Itoa(page*perPage+i)}
		}
		resp := map[string]any{"items": items}
		if page+1 < totalPages {
			resp["nextPageToken"] = strconv.Itoa(page + 1)
		} else {
			resp["nextSyncToken"] = "sync-7500"
		}
		writeJSON(w, resp)
	})
	href := client.CalendarHref("primary")
	var pageCounts []int
	total := 0
	token, err := client.StreamEvents(context.Background(), href, "", func(events []GoogleEvent) error {
		pageCounts = append(pageCounts, len(events))
		total += len(events)
		return nil
	})
	if err != nil {
		t.Fatalf("StreamEvents(>5000) failed: %v", err)
	}
	if token != "sync-7500" {
		t.Fatalf("token = %q, want %q", token, "sync-7500")
	}
	if total != totalPages*perPage || len(pageCounts) != totalPages {
		t.Fatalf("streamed %d events across %v, want %d across %d pages", total, pageCounts, totalPages*perPage, totalPages)
	}
	if len(*seen) != totalPages {
		t.Fatalf("requests = %d, want %d", len(*seen), totalPages)
	}
}

func TestGoogleClientStreamEventsRunawayPaginationGuards(t *testing.T) {
	t.Parallel()
	t.Run("repeating page token", func(t *testing.T) {
		t.Parallel()
		client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
			writeJSON(w, map[string]any{
				"items":         []map[string]any{{"id": "e1"}},
				"nextPageToken": "loop",
			})
		})
		href := client.CalendarHref("primary")
		if _, err := client.StreamEvents(context.Background(), href, "", nil); err == nil {
			t.Fatal("expected error on repeating nextPageToken")
		}
		if len(*seen) != 2 {
			t.Fatalf("expected runaway repeating token to stop on page 2, got %d requests", len(*seen))
		}
	})

	t.Run("exceeds max pages", func(t *testing.T) {
		t.Parallel()
		client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
			page, _ := strconv.Atoi(req.URL.Query().Get("pageToken"))
			writeJSON(w, map[string]any{
				"items":         []map[string]any{{"id": "e" + strconv.Itoa(page)}},
				"nextPageToken": strconv.Itoa(page + 1),
			})
		})
		href := client.CalendarHref("primary")
		if _, err := client.StreamEvents(context.Background(), href, "", nil); err == nil {
			t.Fatal("expected error when exceeding runaway page limit")
		}
		if len(*seen) != maxGoogleEventPages {
			t.Fatalf("requests = %d, want %d", len(*seen), maxGoogleEventPages)
		}
	})

	t.Run("callback error aborts remaining pages", func(t *testing.T) {
		t.Parallel()
		client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
			writeJSON(w, map[string]any{
				"items":         []map[string]any{{"id": "e1"}},
				"nextPageToken": "p2",
			})
		})
		href := client.CalendarHref("primary")
		sentinel := errors.New("stop streaming")
		if _, err := client.StreamEvents(context.Background(), href, "", func([]GoogleEvent) error {
			return sentinel
		}); !errors.Is(err, sentinel) {
			t.Fatalf("err = %v, want %v", err, sentinel)
		}
		if len(*seen) != 1 {
			t.Fatalf("requests = %d, want 1", len(*seen))
		}
	})

	t.Run("mid-pagination 410 returns ErrInvalidSyncToken", func(t *testing.T) {
		t.Parallel()
		client, _ := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
			if req.URL.Query().Get("pageToken") == "" {
				writeJSON(w, map[string]any{
					"items":         []map[string]any{{"id": "e1"}},
					"nextPageToken": "p2",
				})
				return
			}
			w.WriteHeader(http.StatusGone)
		})
		href := client.CalendarHref("primary")
		if _, err := client.StreamEvents(context.Background(), href, "s1", nil); !errors.Is(err, ErrInvalidSyncToken) {
			t.Fatalf("err = %v, want ErrInvalidSyncToken", err)
		}
	})
}
