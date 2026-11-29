package providersync

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// TestMultigetRestoresCRLF covers servers such as Radicale that put the
// object's CRLF line breaks into the XML reply unescaped. The XML parser
// reads them as bare LF, and stored cards and events must not keep that.
func TestMultigetRestoresCRLF(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		pillar  Pillar
		element string
		data    string
	}{
		{PillarContacts, "CR:address-data", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ada\r\nFN:Ada\r\nEND:VCARD\r\n"},
		{PillarCalendar, "C:calendar-data", "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:a\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"},
		// Escaped CRs, as Outpost's own fixtures send them, stay as they are.
		{PillarContacts, "CR:address-data", "BEGIN:VCARD&#13;\nVERSION:4.0&#13;\nUID:ada&#13;\nEND:VCARD&#13;\n"},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			w.WriteHeader(http.StatusMultiStatus)
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>` + "\n" +
				`<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CR="urn:ietf:params:xml:ns:carddav">` +
				`<response><href>/book/a</href><propstat><prop><getetag>"1"</getetag><` + tc.element + `>` + tc.data +
				`</` + tc.element + `></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`))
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
		client := NewDAVClient(policy, Scope{Origin: "http://dav.example.test"}, BasicAuth{Username: "a", Password: "b"})
		objects, err := client.Multiget(t.Context(), tc.pillar, "http://dav.example.test/book/", []string{"http://dav.example.test/book/a"})
		if err != nil {
			t.Fatal(err)
		}
		want := strings.ReplaceAll(strings.ReplaceAll(tc.data, "&#13;\n", "\n"), "\r\n", "\n")
		want = strings.ReplaceAll(want, "\n", "\r\n")
		if len(objects) != 1 || objects[0].Data != want {
			t.Fatalf("%s: got %q, want %q", tc.pillar, objects, want)
		}
	}
}
