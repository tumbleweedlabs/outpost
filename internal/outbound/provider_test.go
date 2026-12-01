package outbound

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
)

func TestURLNormalizesAndRejects(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]string{
		"https://Calendar.Example.COM./feed.ics?k=v": "https://calendar.example.com/feed.ics?k=v",
		"http://calendar.example.com:80/a":           "http://calendar.example.com/a",
		"https://calendar.example.com:8443/a":        "https://calendar.example.com:8443/a",
		"https://[2606:4700::1111]:443/a":            "https://[2606:4700::1111]/a",
	} {
		got, err := URL(raw)
		if err != nil || got.String() != want {
			t.Errorf("URL(%q) = %v, %v; want %q", raw, got, err, want)
		}
	}
	for raw, want := range map[string]error{
		"ftp://calendar.example.com/feed":         ErrURL,
		"https://user:pass@calendar.example.com/": ErrURL,
		"https://calendar.example.com/feed#frag":  ErrURL,
		"https://calendar.example.com:0/feed":     ErrURL,
		"webcal://calendar.example.com/feed":      ErrURL,
		"http://localhost/feed":                   ErrDestination,
		"http://printer.localhost/feed":           ErrDestination,
		"http://metadata.google.internal/":        ErrDestination,
		"http://127.0.0.1/feed":                   ErrDestination,
		"http://[::1]/feed":                       ErrDestination,
		"http://10.0.0.5/feed":                    ErrDestination,
		"http://[fe80::1%25eth0]/feed":            ErrDestination,
		"http://100.64.0.1/feed":                  ErrDestination,
		"http://100.100.100.200/feed":             ErrDestination,
		"http://[64:ff9b::7f00:1]/feed":           ErrDestination,
	} {
		if _, err := URL(raw); !errors.Is(err, want) {
			t.Errorf("URL(%q) error = %v, want %v", raw, err, want)
		}
	}
}

func TestPrivateOriginsNeedExactNamedOrigins(t *testing.T) {
	t.Parallel()
	if got, err := PrivateOrigin("https://NAS.lan.example:5232/"); err != nil || got != "https://nas.lan.example:5232" {
		t.Fatalf("PrivateOrigin = %q, %v", got, err)
	}
	for _, raw := range []string{"https://192.168.1.2/", "https://nas.lan.example/calendars", "https://nas.lan.example/?x=1"} {
		if _, err := PrivateOrigin(raw); err == nil {
			t.Errorf("PrivateOrigin(%q) accepted a non-origin", raw)
		}
	}
	if got, err := PrivateHostPort("MAIL.lan.example.:993"); err != nil || got != "mail.lan.example:993" {
		t.Fatalf("PrivateHostPort = %q, %v", got, err)
	}
	for _, raw := range []string{"192.168.1.2:993", "mail.lan.example", "mail.lan.example:0", "bridge.localhost:1143", "metadata.google.internal:80"} {
		if _, err := PrivateHostPort(raw); err == nil {
			t.Errorf("PrivateHostPort(%q) accepted an invalid private host", raw)
		}
	}
}

func TestAddressesVetEveryDNSAnswer(t *testing.T) {
	t.Parallel()
	answers := map[string][]string{
		"public.example.":   {"93.184.216.34", "2606:4700::1111"},
		"nas.example.":      {"192.168.1.20"},
		"mixed.example.":    {"93.184.216.34", "10.0.0.1"},
		"rebind.example.":   {"169.254.169.254"},
		"metadata.example.": {"100.100.100.200"},
		"carrier.example.":  {"100.64.0.10"},
	}
	policy := Policy{
		PrivateOrigins: []string{"https://nas.example", "https://rebind.example", "https://carrier.example", "https://metadata.example"},
		Network: Network{LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			var out []netip.Addr
			for _, ip := range answers[host] {
				out = append(out, netip.MustParseAddr(ip))
			}
			return out, nil
		}},
	}
	for raw, allowed := range map[string]bool{
		"https://public.example/feed":      true,
		"https://nas.example/feed":         true,
		"http://nas.example/feed":          false, // The approval names the HTTPS origin only.
		"https://nas.example:8443/feed":    false,
		"https://mixed.example/feed":       false,
		"https://rebind.example/feed":      false, // Approval never unlocks link-local metadata.
		"https://carrier.example/feed":     true,  // Tailscale and other CGNAT hosts.
		"https://metadata.example/feed":    false, // A cloud metadata address inside CGNAT.
		"https://unresolvable.example/abc": false,
	} {
		u, err := URL(raw)
		if err != nil {
			t.Fatal(err)
		}
		_, err = policy.addresses(t.Context(), u)
		if (err == nil) != allowed {
			t.Errorf("addresses(%q) error = %v, want allowed=%t", raw, err, allowed)
		}
	}
}

func TestFeedURLAcceptsWebcalLinks(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]string{
		"webcal://calendar.example.com/feed.ics":  "https://calendar.example.com/feed.ics",
		"WEBCALS://calendar.example.com/feed.ics": "https://calendar.example.com/feed.ics",
		"http://calendar.example.com/feed.ics":    "http://calendar.example.com/feed.ics",
	} {
		got, err := FeedURL(raw)
		if err != nil || got.String() != want {
			t.Errorf("FeedURL(%q) = %v, %v; want %q", raw, got, err, want)
		}
	}
	if _, err := FeedURL("webcal://127.0.0.1/feed"); !errors.Is(err, ErrDestination) {
		t.Errorf("FeedURL accepted loopback: %v", err)
	}
}

// iCloud picks HTTP/2 whenever the client offers it. The policy client clones
// its transport per request, and a cloned transport offers "h2" without being
// able to speak it, so the client must offer only HTTP/1.1.
func TestClientReachesServerThatPrefersHTTP2(t *testing.T) {
	t.Parallel()
	offered := make(chan []string, 2)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Proto", r.Proto)
		w.WriteHeader(http.StatusMultiStatus)
	}))
	srv.TLS = &tls.Config{GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		offered <- hello.SupportedProtos
		return nil, nil
	}}
	srv.EnableHTTP2 = true
	srv.StartTLS()
	t.Cleanup(srv.Close)

	policy := Policy{Network: Network{
		LookupIP: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}}
	client := policy.Client()
	propfind := func() (*http.Response, error) {
		// The httptest certificate names example.com.
		req, err := http.NewRequestWithContext(t.Context(), "PROPFIND", "https://example.com/", nil)
		if err != nil {
			t.Fatal(err)
		}
		return client.Do(req)
	}

	// The test CA isn't trusted yet, so the handshake fails after the server
	// has seen the protocols the production client offers.
	if resp, err := propfind(); err == nil {
		_ = resp.Body.Close()
		t.Fatal("PROPFIND succeeded without trusting the test certificate")
	}
	if protos := <-offered; len(protos) != 1 || protos[0] != "http/1.1" {
		t.Fatalf("client offered protocols %q, want only http/1.1", protos)
	}

	transport := client.Transport.(policyTransport).transport
	if transport.TLSClientConfig == nil {
		transport.TLSClientConfig = &tls.Config{}
	}
	roots := x509.NewCertPool()
	roots.AddCert(srv.Certificate())
	transport.TLSClientConfig.RootCAs = roots
	resp, err := propfind()
	if err != nil {
		t.Fatalf("PROPFIND to an HTTP/2-capable server: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusMultiStatus || resp.Header.Get("X-Proto") != "HTTP/1.1" {
		t.Fatalf("got %d over %q, want 207 over HTTP/1.1", resp.StatusCode, resp.Header.Get("X-Proto"))
	}
}

func TestDialContextTCPAndTLSWithDNSRebinding(t *testing.T) {
	t.Parallel()

	// Start a plain TCP echo listener for TCP dial tests.
	tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tcpLn.Close() })
	go func() {
		for {
			conn, err := tcpLn.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, _ = io.WriteString(c, "+OK ready\r\n")
			}(conn)
		}
	}()

	// Start a TLS server (using httptest for a clean self-signed cert for example.com).
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(tlsSrv.Close)
	tlsRoots := x509.NewCertPool()
	tlsRoots.AddCert(tlsSrv.Certificate())

	var lookups atomic.Int32
	var dials atomic.Int32
	policy := Policy{
		PrivateOrigins: []string{"https://lan.example.test:993", "http://router.example.test", "https://nas.example.test"},
		PrivateHosts:   []string{"mail.lan.test:587"},
		Network: Network{
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				switch host {
				case "example.com.":
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				case "rebind.example.test.":
					// First lookup returns a public IP; subsequent dial-time lookup returns a private IP.
					if lookups.Add(1) == 1 {
						return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
					}
					return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
				case "lan.example.test.", "router.example.test.", "nas.example.test.", "mail.lan.test.":
					return []netip.Addr{netip.MustParseAddr("192.168.1.20")}, nil
				case "loop.example.test.":
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				case "meta.example.test.":
					return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
				default:
					return nil, errors.New("unknown host")
				}
			},
			Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
				dials.Add(1)
				_, port, err := net.SplitHostPort(address)
				if err != nil {
					return nil, err
				}
				if port == "993" {
					return (&net.Dialer{}).DialContext(ctx, network, tlsSrv.Listener.Addr().String())
				}
				return (&net.Dialer{}).DialContext(ctx, network, tcpLn.Addr().String())
			},
		},
	}

	// Plain TCP to a public host succeeds through ProviderNetwork.
	conn, err := policy.DialContext(t.Context(), "tcp", "example.com:143")
	if err != nil {
		t.Fatalf("DialContext public host: %v", err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	_ = conn.Close()
	if err != nil || line != "+OK ready\r\n" {
		t.Fatalf("TCP read = %q, %v; want +OK ready", line, err)
	}

	// Implicit TLS verifies the original hostname even though the dialer receives the vetted IP.
	tlsConn, err := policy.DialTLSContext(t.Context(), "tcp", "example.com:993", &tls.Config{RootCAs: tlsRoots})
	if err != nil {
		t.Fatalf("DialTLSContext public host: %v", err)
	}
	_ = tlsConn.Close()

	// Approved private origin unlocks exact host:port, not other ports.
	lanTLS, err := policy.DialTLSContext(t.Context(), "tcp", "lan.example.test:993", &tls.Config{
		RootCAs:    tlsRoots,
		ServerName: "example.com",
	})
	if err != nil {
		t.Fatalf("DialTLSContext approved private host:port: %v", err)
	}
	_ = lanTLS.Close()

	// Explicit PrivateHosts entry unlocks its exact host:port.
	privHostConn, err := policy.DialContext(t.Context(), "tcp", "mail.lan.test:587")
	if err != nil {
		t.Fatalf("DialContext approved PrivateHosts entry: %v", err)
	}
	_ = privHostConn.Close()

	beforeBlocked := dials.Load()
	if _, err := policy.DialContext(t.Context(), "tcp", "lan.example.test:143"); !errors.Is(err, ErrDestination) {
		t.Fatalf("unapproved port on private host: err = %v, want ErrDestination", err)
	}
	// Plain http:// and default-port https:// web origins never unlock raw TCP/TLS.
	if _, err := policy.DialContext(t.Context(), "tcp", "router.example.test:80"); !errors.Is(err, ErrDestination) {
		t.Fatalf("http origin unlocked raw TCP: err = %v, want ErrDestination", err)
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "nas.example.test:443"); !errors.Is(err, ErrDestination) {
		t.Fatalf("default-port https origin unlocked raw TCP: err = %v, want ErrDestination", err)
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "mail.lan.test:143"); !errors.Is(err, ErrDestination) {
		t.Fatalf("unapproved port on PrivateHosts entry: err = %v, want ErrDestination", err)
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "loop.example.test:143"); !errors.Is(err, ErrDestination) {
		t.Fatalf("loopback host: err = %v, want ErrDestination", err)
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "meta.example.test:143"); !errors.Is(err, ErrDestination) {
		t.Fatalf("metadata host: err = %v, want ErrDestination", err)
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "127.0.0.1:143"); !errors.Is(err, ErrDestination) {
		t.Fatalf("loopback literal: err = %v, want ErrDestination", err)
	}
	if _, err := policy.DialContext(t.Context(), "tcp", "example.com:0"); !errors.Is(err, ErrAddress) {
		t.Fatalf("port 0: err = %v, want ErrAddress", err)
	}

	// DNS rebinding: first lookup (check/first connection) sees a public IP; dial-time lookup returns private and is refused.
	firstConn, err := policy.DialContext(t.Context(), "tcp", "rebind.example.test:143")
	if err != nil {
		t.Fatalf("first dial of rebind host (public IP): %v", err)
	}
	_ = firstConn.Close()
	beforeRebind := dials.Load()
	if _, err := policy.DialContext(t.Context(), "tcp", "rebind.example.test:143"); !errors.Is(err, ErrDestination) {
		t.Fatalf("rebound TCP dial: err = %v, want ErrDestination", err)
	}
	if _, err := policy.DialTLSContext(t.Context(), "tcp", "rebind.example.test:993", &tls.Config{RootCAs: tlsRoots}); !errors.Is(err, ErrDestination) {
		t.Fatalf("rebound TLS dial: err = %v, want ErrDestination", err)
	}
	if dials.Load() != beforeRebind {
		t.Fatalf("rebound host dialed %d times after private rebind, want 0", dials.Load()-beforeRebind)
	}
	// Verify none of the blocked hosts above triggered a dial before the first rebind connection.
	if beforeRebind != beforeBlocked+1 {
		t.Fatalf("blocked hosts triggered unexpected dials: beforeBlocked=%d beforeRebind=%d", beforeBlocked, beforeRebind)
	}
}

func TestDialLocalBridgeLoopbackOnly(t *testing.T) {
	t.Parallel()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, _ = io.WriteString(c, "* OK local bridge\r\n")
			}(conn)
		}
	}()
	_, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}

	// Real system dialer (Network.Dial == nil) connects to 127.0.0.1 and refuses non-loopback.
	systemPolicy := Policy{
		PrivateOrigins: []string{"https://lan.example.test:" + port},
	}
	conn, err := systemPolicy.DialLocalBridge(t.Context(), "tcp", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		t.Fatalf("DialLocalBridge(127.0.0.1) error = %v", err)
	}
	greeting, err := bufio.NewReader(conn).ReadString('\n')
	_ = conn.Close()
	if err != nil || greeting != "* OK local bridge\r\n" {
		t.Fatalf("Local bridge read = %q, %v", greeting, err)
	}

	// Fake DNS tests for Local bridge: loopback hostnames succeed, any non-loopback (even private/approved) is refused.
	var rebindCount atomic.Int32
	var dials atomic.Int32
	fakePolicy := Policy{
		PrivateOrigins: []string{"https://lan.example.test:" + port},
		Network: Network{
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				switch host {
				case "localhost", "bridge.localhost.":
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				case "mixed.localhost.":
					return []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("192.168.1.5")}, nil
				case "lan.example.test.":
					return []netip.Addr{netip.MustParseAddr("192.168.1.5")}, nil
				case "public.example.test.":
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				case "rebind.localhost.":
					if rebindCount.Add(1) == 1 {
						return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
					}
					return []netip.Addr{netip.MustParseAddr("10.0.0.5")}, nil
				default:
					return nil, errors.New("unknown host")
				}
			},
			Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
				dials.Add(1)
				return (&net.Dialer{}).DialContext(ctx, network, ln.Addr().String())
			},
		},
	}

	for _, allowed := range []string{"localhost:" + port, "bridge.localhost:" + port, "127.0.0.1:" + port, "[::1]:" + port} {
		c, err := fakePolicy.DialLocalBridge(t.Context(), "tcp", allowed)
		if err != nil {
			t.Fatalf("DialLocalBridge(%q) error = %v", allowed, err)
		}
		_ = c.Close()
	}

	beforeRefused := dials.Load()
	for _, refused := range []string{
		"mixed.localhost:" + port,
		"lan.example.test:" + port,
		"public.example.test:" + port,
		"192.168.1.5:" + port,
		"93.184.216.34:" + port,
		"169.254.169.254:" + port,
		"0.0.0.0:" + port,
		"[::]:" + port,
	} {
		if _, err := fakePolicy.DialLocalBridge(t.Context(), "tcp", refused); !errors.Is(err, ErrDestination) {
			t.Errorf("DialLocalBridge(%q) error = %v, want ErrDestination", refused, err)
		}
	}
	if dials.Load() != beforeRefused {
		t.Fatalf("refused Local bridge targets dialed %d times, want 0", dials.Load()-beforeRefused)
	}

	// Rebinding from loopback to private is refused at dial time.
	c, err := fakePolicy.DialLocalBridge(t.Context(), "tcp", "rebind.localhost:"+port)
	if err != nil {
		t.Fatalf("first DialLocalBridge(rebind.localhost) = %v", err)
	}
	_ = c.Close()
	if _, err := fakePolicy.DialLocalBridge(t.Context(), "tcp", "rebind.localhost:"+port); !errors.Is(err, ErrDestination) {
		t.Fatalf("second DialLocalBridge(rebind.localhost) = %v, want ErrDestination", err)
	}
}
