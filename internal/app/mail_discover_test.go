package app_test

import (
	"context"
	"net"
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// TestMailServerDiscoveryHTTP checks POST /api/v1/mail/accounts/discover
// end to end: it finds servers through the Instance's provider network, refuses
// an address with no public domain, and needs a signed-in User.
func TestMailServerDiscoveryHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test", "smtp.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	network := fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test")
	network.LookupSRV = func(_ context.Context, service, proto, name string) (string, []*net.SRV, error) {
		if name == "srv.test" && service == "imaps" {
			return "", []*net.SRV{{Target: "imap.example.test.", Port: 993}}, nil
		}
		if name == "srv.test" && service == "submission" {
			return "", []*net.SRV{{Target: "smtp.example.test.", Port: 587}}, nil
		}
		return "", nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
	}
	f := newSingleUserFixture(t, testutil.WithProviderNetwork(network))
	path := mailAccountsPath + "/discover"

	resp, body := doJSONReq(t, f.ti, http.MethodPost, path, map[string]string{"email": "alice@srv.test"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	got := decodeIsolation[mail.MailServerDiscovery](t, body)
	if !got.Found || got.Incoming == nil || got.Outgoing == nil {
		t.Fatalf("discovery = %s, want both servers", body)
	}
	if got.Incoming.Host != "imap.example.test" || got.Incoming.Port != 993 || got.Incoming.Security != "tls" || got.Incoming.Source != "srv" {
		t.Fatalf("incoming = %+v, want imap.example.test:993 tls from srv", *got.Incoming)
	}
	if got.Outgoing.Host != "smtp.example.test" || got.Outgoing.Port != 587 || got.Outgoing.Security != "starttls" || got.Outgoing.Source != "srv" {
		t.Fatalf("outgoing = %+v, want smtp.example.test:587 starttls from srv", *got.Outgoing)
	}
	if cc := resp.Header.Get("Cache-Control"); cc == "" {
		t.Fatalf("Cache-Control missing")
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, path, map[string]string{"email": "alice@nowhere.test"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := decodeIsolation[mail.MailServerDiscovery](t, body); got.Found || got.Incoming != nil || got.Outgoing != nil {
		t.Fatalf("discovery for an unknown domain = %s, want nothing found", body)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, path, map[string]string{"email": "alice@localhost"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_email")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, path, map[string]string{"email": "alice@srv.test"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "")
}
