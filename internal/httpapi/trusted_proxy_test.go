package httpapi_test

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

func TestTrustedProxyMiddlewareFailClosedAndCIDRToggle(t *testing.T) {
	t.Parallel()

	var trusted []netip.Prefix
	var got httpapi.ClientInfo

	handler := httpapi.TrustedProxyMiddleware(func() []netip.Prefix {
		return trusted
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = httpapi.ClientInfoFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	makeReq := func() *http.Request {
		req := httptest.NewRequest(http.MethodGet, "http://internal.local/api/v1/meta", nil)
		req.RemoteAddr = "127.0.0.1:54321"
		req.Host = "internal.local"
		req.Header.Set("X-Forwarded-For", "198.51.100.7, 203.0.113.42")
		req.Header.Set("X-Forwarded-Proto", "https")
		req.Header.Set("X-Forwarded-Host", "outpost.example.com")
		return req
	}

	// 1. Default empty trusted_proxies: ignore all forwarded headers (fail-closed).
	trusted = nil
	handler.ServeHTTP(httptest.NewRecorder(), makeReq())
	if got.FromTrustedProxy {
		t.Fatal("expected FromTrustedProxy=false with empty allowlist")
	}
	if got.IP != "127.0.0.1" {
		t.Fatalf("IP = %q, want 127.0.0.1 (forwarded header must be ignored)", got.IP)
	}
	if got.Scheme != "http" || got.Host != "internal.local" {
		t.Fatalf("Scheme=%q Host=%q, want http / internal.local", got.Scheme, got.Host)
	}

	// 2. Non-matching CIDR: still fail-closed.
	trusted = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	handler.ServeHTTP(httptest.NewRecorder(), makeReq())
	if got.FromTrustedProxy || got.IP != "127.0.0.1" || got.Scheme != "http" {
		t.Fatalf("expected non-matching CIDR to stay fail-closed, got %+v", got)
	}

	// 3. Toggle 127.0.0.1/32 IN: honor right-most untrusted XFF, XFP, XFH.
	trusted = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
	handler.ServeHTTP(httptest.NewRecorder(), makeReq())
	if !got.FromTrustedProxy {
		t.Fatal("expected FromTrustedProxy=true when 127.0.0.1/32 is trusted")
	}
	if got.IP != "203.0.113.42" {
		t.Fatalf("IP = %q, want 203.0.113.42 (right-most untrusted hop)", got.IP)
	}
	if got.Scheme != "https" || got.Host != "outpost.example.com" {
		t.Fatalf("Scheme=%q Host=%q, want https / outpost.example.com", got.Scheme, got.Host)
	}

	// 4. Toggle 127.0.0.1/32 back OUT: fail-closed immediately.
	trusted = nil
	handler.ServeHTTP(httptest.NewRecorder(), makeReq())
	if got.FromTrustedProxy || got.IP != "127.0.0.1" || got.Scheme != "http" || got.Host != "internal.local" {
		t.Fatalf("expected fail-closed after removing 127.0.0.1/32, got %+v", got)
	}
}
