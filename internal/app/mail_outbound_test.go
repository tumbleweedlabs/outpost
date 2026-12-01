package app_test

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

	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestMailOutboundPolicyAndLocalBridgeHTTP(t *testing.T) {
	t.Parallel()

	// In-process plain TCP listener simulating an IMAP/bridge socket.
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
				_, _ = io.WriteString(c, "* OK tcp-ready\r\n")
			}(conn)
		}
	}()
	_, tcpPort, err := net.SplitHostPort(tcpLn.Addr().String())
	if err != nil {
		t.Fatal(err)
	}

	// In-process TLS server (cert names example.com) for TLS dial verification.
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(tlsSrv.Close)
	tlsRoots := x509.NewCertPool()
	tlsRoots.AddCert(tlsSrv.Certificate())

	// In-process plain HTTP server for testing HTTP redirect DNS rebinding through the Instance policy.
	var plainPort string
	plainSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "http://rebind-http.example.test:"+plainPort+"/target", http.StatusFound)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(plainSrv.Close)
	_, plainPort, err = net.SplitHostPort(plainSrv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}

	var tcpRebindLookups atomic.Int32
	var httpRebindLookups atomic.Int32
	var bridgeRebindLookups atomic.Int32
	var dials atomic.Int32

	f := newIsolationFixture(t, testutil.WithProviderNetwork(outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "example.com.":
				return []netip.Addr{netip.MustParseAddr(fixturePublicIP)}, nil
			case "lan.example.test.":
				return []netip.Addr{netip.MustParseAddr(fixturePrivateIP)}, nil
			case "loop.example.test.":
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			case "metadata.example.test.":
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			case "rebind.example.test.":
				if tcpRebindLookups.Add(1) == 1 {
					return []netip.Addr{netip.MustParseAddr(fixturePublicIP)}, nil
				}
				return []netip.Addr{netip.MustParseAddr(fixturePrivateIP)}, nil
			case "rebind-http.example.test.":
				if httpRebindLookups.Add(1) == 1 {
					return []netip.Addr{netip.MustParseAddr(fixturePublicIP)}, nil
				}
				return []netip.Addr{netip.MustParseAddr(fixturePrivateIP)}, nil
			case "bridge.localhost.":
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			case "bridge-rebind.localhost.":
				if bridgeRebindLookups.Add(1) == 1 {
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				}
				return []netip.Addr{netip.MustParseAddr(fixturePrivateIP)}, nil
			default:
				return nil, errors.New("unknown host: " + host)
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
			if port == plainPort {
				return (&net.Dialer{}).DialContext(ctx, network, plainSrv.Listener.Addr().String())
			}
			return (&net.Dialer{}).DialContext(ctx, network, tcpLn.Addr().String())
		},
	}))

	mailSvc := f.ti.Instance.Mail()
	if mailSvc == nil {
		t.Fatal("Instance.Mail() is nil after Start")
	}

	// 1. Public TCP and TLS connections succeed through ProviderNetwork.
	conn, err := mailSvc.DialContext(t.Context(), "tcp", "example.com:143")
	if err != nil {
		t.Fatalf("DialContext public TCP: %v", err)
	}
	greeting, err := bufio.NewReader(conn).ReadString('\n')
	_ = conn.Close()
	if err != nil || greeting != "* OK tcp-ready\r\n" {
		t.Fatalf("TCP greeting = %q, %v", greeting, err)
	}

	tlsConn, err := mailSvc.DialTLSContext(t.Context(), "tcp", "example.com:993", &tls.Config{RootCAs: tlsRoots})
	if err != nil {
		t.Fatalf("DialTLSContext public TLS: %v", err)
	}
	_ = tlsConn.Close()

	// 2. Private, loopback, and metadata addresses are refused before approval.
	beforeBlocked := dials.Load()
	for _, addr := range []string{"lan.example.test:993", "loop.example.test:993", "metadata.example.test:993", "127.0.0.1:143"} {
		if _, err := mailSvc.DialContext(t.Context(), "tcp", addr); !errors.Is(err, outbound.ErrDestination) {
			t.Fatalf("DialContext(%q) = %v, want ErrDestination", addr, err)
		}
	}
	if dials.Load() != beforeBlocked {
		t.Fatalf("blocked destinations dialed %d times, want 0", dials.Load()-beforeBlocked)
	}

	// 3. Approving https://lan.example.test:993 via the Admin HTTP settings endpoint
	// unlocks that exact private host:port for Mail without unlocking other ports or loopback.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/settings/sync", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	etag := resp.Header.Get("ETag")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = etag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, "/api/v1/admin/settings/sync", map[string]any{
		"feed_poll_minutes": 60,
		"private_origins":   []string{"https://lan.example.test:993"},
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	lanConn, err := mailSvc.DialTLSContext(t.Context(), "tcp", "lan.example.test:993", &tls.Config{
		RootCAs:    tlsRoots,
		ServerName: "example.com",
	})
	if err != nil {
		t.Fatalf("DialTLSContext approved private origin: %v", err)
	}
	_ = lanConn.Close()

	beforeUnapproved := dials.Load()
	if _, err := mailSvc.DialContext(t.Context(), "tcp", "lan.example.test:143"); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("unapproved port on private host: %v, want ErrDestination", err)
	}
	if dials.Load() != beforeUnapproved {
		t.Fatalf("unapproved port dialed %d times, want 0", dials.Load()-beforeUnapproved)
	}

	// 4. DNS rebinding: hostname resolves to a public address first, then private at dial time -> refused.
	rebindFirst, err := mailSvc.DialContext(t.Context(), "tcp", "rebind.example.test:143")
	if err != nil {
		t.Fatalf("first dial of rebind host: %v", err)
	}
	_ = rebindFirst.Close()
	beforeRebind := dials.Load()
	if _, err := mailSvc.DialContext(t.Context(), "tcp", "rebind.example.test:143"); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("rebound TCP dial = %v, want ErrDestination", err)
	}
	if _, err := mailSvc.DialTLSContext(t.Context(), "tcp", "rebind.example.test:993", &tls.Config{RootCAs: tlsRoots}); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("rebound TLS dial = %v, want ErrDestination", err)
	}
	if dials.Load() != beforeRebind {
		t.Fatalf("rebound TCP/TLS dialed %d times, want 0", dials.Load()-beforeRebind)
	}

	// HTTP client built from the Instance outbound policy also refuses a redirect that rebinds to a private IP.
	policy, err := mailSvc.OutboundPolicy(t.Context())
	if err != nil {
		t.Fatalf("OutboundPolicy: %v", err)
	}
	rebindHTTPReq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://rebind-http.example.test:"+plainPort+"/redirect", nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp, err := policy.Client().Do(rebindHTTPReq); !errors.Is(err, outbound.ErrDestination) {
		if resp != nil {
			_ = resp.Body.Close()
		}
		t.Fatalf("HTTP redirect rebind = %v, want ErrDestination", err)
	}

	// 5. Local bridge loopback-only plain-connection mode allows loopback and refuses any non-loopback address.
	for _, addr := range []string{"127.0.0.1:" + tcpPort, "bridge.localhost:" + tcpPort} {
		c, err := mailSvc.DialLocalBridge(t.Context(), "tcp", addr)
		if err != nil {
			t.Fatalf("DialLocalBridge(%q): %v", addr, err)
		}
		line, err := bufio.NewReader(c).ReadString('\n')
		_ = c.Close()
		if err != nil || line != "* OK tcp-ready\r\n" {
			t.Fatalf("Local bridge(%q) greeting = %q, %v", addr, line, err)
		}
	}

	beforeBridgeRefused := dials.Load()
	for _, refused := range []string{
		"lan.example.test:993", // Even an Admin-approved private origin is refused by Local bridge mode.
		"example.com:143",
		"metadata.example.test:143",
		fixturePrivateIP + ":143",
		fixturePublicIP + ":143",
	} {
		if _, err := mailSvc.DialLocalBridge(t.Context(), "tcp", refused); !errors.Is(err, outbound.ErrDestination) {
			t.Fatalf("DialLocalBridge(%q) = %v, want ErrDestination", refused, err)
		}
	}
	if dials.Load() != beforeBridgeRefused {
		t.Fatalf("refused Local bridge addresses dialed %d times, want 0", dials.Load()-beforeBridgeRefused)
	}

	// Local bridge DNS rebinding from loopback to private is also refused at dial time.
	bridgeFirst, err := mailSvc.DialLocalBridge(t.Context(), "tcp", "bridge-rebind.localhost:"+tcpPort)
	if err != nil {
		t.Fatalf("first DialLocalBridge(bridge-rebind.localhost): %v", err)
	}
	_ = bridgeFirst.Close()
	beforeBridgeRebind := dials.Load()
	if _, err := mailSvc.DialLocalBridge(t.Context(), "tcp", "bridge-rebind.localhost:"+tcpPort); !errors.Is(err, outbound.ErrDestination) {
		t.Fatalf("rebound DialLocalBridge = %v, want ErrDestination", err)
	}
	if dials.Load() != beforeBridgeRebind {
		t.Fatalf("rebound Local bridge dialed %d times, want 0", dials.Load()-beforeBridgeRebind)
	}
}
