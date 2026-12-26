package providersync

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func TestDAVWriteScheduleReplyHeader(t *testing.T) {
	t.Parallel()
	type recorded struct {
		method        string
		scheduleReply string
	}
	var got []recorded
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, recorded{
			method:        r.Method,
			scheduleReply: r.Header.Get("Schedule-Reply"),
		})
		w.Header().Set("ETag", `"e2"`)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	policy := outbound.Policy{Network: outbound.Network{
		LookupIP: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.215.14")}, nil
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}}
	client := NewDAVClient(policy, Scope{Origin: "http://dav.example.test"}, BasicAuth{Username: "alice", Password: "secret"})

	ics := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:u1\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	if _, err := client.PutWithOptions(t.Context(), "http://dav.example.test/cal/e1.ics", ics, `"e1"`, DAVWriteOptions{SuppressScheduleReply: true}); err != nil {
		t.Fatalf("PutWithOptions(suppress=true): %v", err)
	}
	if _, err := client.PutWithOptions(t.Context(), "http://dav.example.test/cal/e1.ics", ics, `"e2"`, DAVWriteOptions{}); err != nil {
		t.Fatalf("PutWithOptions(suppress=false): %v", err)
	}
	if err := client.DeleteWithOptions(t.Context(), "http://dav.example.test/cal/e1.ics", `"e2"`, DAVWriteOptions{SuppressScheduleReply: true}); err != nil {
		t.Fatalf("DeleteWithOptions(suppress=true): %v", err)
	}
	if err := client.DeleteWithOptions(t.Context(), "http://dav.example.test/cal/e1.ics", `"e2"`, DAVWriteOptions{}); err != nil {
		t.Fatalf("DeleteWithOptions(suppress=false): %v", err)
	}

	want := []recorded{
		{method: http.MethodPut, scheduleReply: "F"},
		{method: http.MethodPut, scheduleReply: ""},
		{method: http.MethodDelete, scheduleReply: "F"},
		{method: http.MethodDelete, scheduleReply: ""},
	}
	if len(got) != len(want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("req[%d] = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestWriteStatus(t *testing.T) {
	for _, tc := range []struct {
		status    int
		deleting  bool
		temporary bool
		rejected  bool
		want      error
	}{
		{status: http.StatusPreconditionFailed, want: ErrPrecondition},
		{status: http.StatusNotFound, want: ErrPrecondition},
		{status: http.StatusNotFound, deleting: true},
		{status: http.StatusRequestTimeout, temporary: true},
		{status: http.StatusLocked, temporary: true},
		{status: http.StatusTooManyRequests, temporary: true},
		{status: http.StatusServiceUnavailable, temporary: true},
		{status: http.StatusForbidden, rejected: true},
		{status: http.StatusConflict, rejected: true},
	} {
		err := writeStatus(tc.status, tc.deleting)
		var temporary TemporaryError
		var rejected RejectedError
		switch {
		case tc.temporary && !errors.As(err, &temporary):
			t.Errorf("status %d: got %v, want a temporary error", tc.status, err)
		case tc.rejected && !errors.As(err, &rejected):
			t.Errorf("status %d: got %v, want a rejection", tc.status, err)
		case !tc.temporary && !tc.rejected && !errors.Is(err, tc.want):
			t.Errorf("status %d (deleting %v): got %v, want %v", tc.status, tc.deleting, err, tc.want)
		}
	}
}
