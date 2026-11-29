package providersync

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestGoogleClientWatchAndStop(t *testing.T) {
	var bodies []map[string]any
	client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		bodies = append(bodies, body)
		switch req.URL.EscapedPath() {
		case "/calendar/v3/calendars/team%23work@group.calendar.google.com/events/watch":
			writeJSON(w, map[string]any{"kind": "api#channel", "id": body["id"], "resourceId": "res-1", "expiration": "1795000000000"})
		case "/calendar/v3/calendars/refused/events/watch":
			w.WriteHeader(http.StatusUnauthorized)
			writeJSON(w, map[string]any{"error": map[string]any{"code": 401, "message": "Unauthorized WebHook callback\nchannel: https://outpost.example.com"}})
		case "/calendar/v3/calendars/odd/events/watch":
			writeJSON(w, map[string]any{"id": "someone-else", "resourceId": "res-2"})
		case "/calendar/v3/channels/stop":
			if body["id"] == "gone" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	ctx := context.Background()
	channel, err := client.Watch(ctx, client.CalendarHref("team#work@group.calendar.google.com"), GoogleWatchRequest{
		ID: "chan-1", Address: "https://outpost.example.com/hook", Token: "secret", TTL: 7 * 24 * time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	if channel.ID != "chan-1" || channel.ResourceID != "res-1" || !channel.Expires.Equal(time.UnixMilli(1795000000000)) {
		t.Fatalf("channel = %+v", channel)
	}
	if got := bodies[0]; got["type"] != "web_hook" || got["address"] != "https://outpost.example.com/hook" || got["token"] != "secret" ||
		got["params"].(map[string]any)["ttl"] != "604800" {
		t.Fatalf("watch body = %#v", got)
	}
	if (*seen)[0].Method != http.MethodPost || (*seen)[0].Header.Get("Authorization") != "Bearer token" {
		t.Fatalf("watch request = %s %v", (*seen)[0].Method, (*seen)[0].Header)
	}

	// Google's refusal is shown on one line and never asks the User to sign in again.
	_, err = client.Watch(ctx, client.CalendarHref("refused"), GoogleWatchRequest{ID: "chan-2", Address: "https://x.example/h", Token: "t"})
	if err == nil || errors.Is(err, ErrUnauthorized) || !strings.Contains(err.Error(), "Unauthorized WebHook callback channel: https://outpost.example.com") {
		t.Fatalf("refused watch err = %v", err)
	}
	if _, err := client.Watch(ctx, client.CalendarHref("odd"), GoogleWatchRequest{ID: "chan-3", Address: "https://x.example/h", Token: "t"}); err == nil {
		t.Fatal("a channel with another id was accepted")
	}
	if _, err := client.Watch(ctx, "https://elsewhere.example/calendars/x", GoogleWatchRequest{ID: "c"}); !errors.Is(err, ErrOutOfScope) {
		t.Fatalf("out of scope watch err = %v", err)
	}

	if err := client.Stop(ctx, "chan-1", "res-1"); err != nil {
		t.Fatal(err)
	}
	if got := bodies[len(bodies)-1]; got["id"] != "chan-1" || got["resourceId"] != "res-1" {
		t.Fatalf("stop body = %#v", got)
	}
	if err := client.Stop(ctx, "gone", "res-9"); err != nil {
		t.Fatalf("stopping an unknown channel: %v", err)
	}
}
