package mail_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// discoveryNet is a fake Internet for server discovery: a DNS table of A and
// SRV records, autoconfig files served over HTTPS on port 443, and the fake
// mail server answering every mail port.
type discoveryNet struct {
	t     *testing.T
	fake  *fakemail.Server
	https *httptest.Server
	roots *x509.CertPool

	mu         sync.Mutex
	hosts      map[string]string // host name -> IP address
	srv        map[string][]*net.SRV
	autoconfig map[string]string // request host -> XML
	fetched    []string
	looked     []string // host names looked up, in order
}

// mailHosts are the names the fake mail server's certificate is valid for.
var mailHosts = []string{
	"imap.example.test", "smtp.example.test", "mail.example.test",
	"imap.guess.test", "smtp.guess.test", "mail.lan.test",
	"smtp.auto.test", "mail.srvbad.test",
}

func newDiscoveryNet(t *testing.T, options ...func(*fakemail.Options)) *discoveryNet {
	t.Helper()
	opts := fakemail.Options{Hostnames: mailHosts}
	for _, option := range options {
		option(&opts)
	}
	fake, err := fakemail.Start(opts)
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	n := &discoveryNet{
		t: t, fake: fake,
		hosts:      map[string]string{},
		srv:        map[string][]*net.SRV{},
		autoconfig: map[string]string{},
	}
	for _, h := range []string{"imap.example.test", "smtp.example.test"} {
		n.hosts[h] = fakemail.DefaultPublicIP
	}

	cert, certDER := selfSignedCert(t, "autoconfig.auto.test", "auto.test", "autoconfig.lan.test", "autoconfig.both.test")
	n.https = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.mu.Lock()
		n.fetched = append(n.fetched, r.Host+r.URL.Path)
		body, ok := n.autoconfig[r.Host]
		n.mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/xml")
		_, _ = fmt.Fprint(w, body)
	}))
	n.https.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	n.https.StartTLS()
	t.Cleanup(n.https.Close)

	n.roots = x509.NewCertPool()
	n.roots.AddCert(fake.Certificate())
	parsed, err := x509.ParseCertificate(certDER)
	if err != nil {
		t.Fatalf("ParseCertificate: %v", err)
	}
	n.roots.AddCert(parsed)
	return n
}

func (n *discoveryNet) policy() outbound.Policy {
	mailNet := n.fake.ProviderNetwork(true, mailHosts...)
	return outbound.Policy{Network: outbound.Network{
		RootCAs: n.roots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			n.mu.Lock()
			defer n.mu.Unlock()
			n.looked = append(n.looked, strings.TrimSuffix(strings.ToLower(host), "."))
			if ip, ok := n.hosts[strings.TrimSuffix(strings.ToLower(host), ".")]; ok {
				return []netip.Addr{netip.MustParseAddr(ip)}, nil
			}
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		},
		LookupSRV: func(_ context.Context, service, proto, name string) (string, []*net.SRV, error) {
			key := "_" + service + "._" + proto + "." + name
			n.mu.Lock()
			defer n.mu.Unlock()
			records, ok := n.srv[key]
			if !ok {
				return "", nil, &net.DNSError{Err: "no such host", Name: key, IsNotFound: true}
			}
			return key + ".", records, nil
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if _, port, _ := net.SplitHostPort(address); port == "443" {
				return (&net.Dialer{}).DialContext(ctx, network, n.https.Listener.Addr().String())
			}
			return mailNet.Dial(ctx, network, address)
		},
	}}
}

func (n *discoveryNet) resolve(host, ip string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.hosts[host] = ip
}

func (n *discoveryNet) serveAutoconfig(host, xml string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.autoconfig[host] = xml
}

func (n *discoveryNet) addSRV(name string, records ...*net.SRV) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.srv[name] = records
}

func (n *discoveryNet) lookups() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]string(nil), n.looked...)
}

func (n *discoveryNet) fetches() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]string(nil), n.fetched...)
}

func selfSignedCert(t *testing.T, names ...string) (tls.Certificate, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: names[0]},
		DNSNames:              names,
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, der
}

func autoconfigXML(incoming, outgoing string) string {
	return `<?xml version="1.0"?><clientConfig version="1.1"><emailProvider id="x">` + incoming + outgoing + `</emailProvider></clientConfig>`
}

func server(kind, typ, host string, port int, socket, username string) string {
	return fmt.Sprintf(`<%sServer type="%s"><hostname>%s</hostname><port>%d</port><socketType>%s</socketType><username>%s</username><authentication>password-cleartext</authentication></%sServer>`,
		kind, typ, host, port, socket, username, kind)
}

func wantServer(t *testing.T, label string, got *mail.DiscoveredMailServer, want mail.DiscoveredMailServer) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s: nothing found, want %+v", label, want)
	}
	if *got != want {
		t.Fatalf("%s = %+v, want %+v", label, *got, want)
	}
}

func TestDiscoverMailServersAutoconfig(t *testing.T) {
	n := newDiscoveryNet(t)
	n.resolve("autoconfig.auto.test", fakemail.DefaultPublicIP)
	n.serveAutoconfig("autoconfig.auto.test", autoconfigXML(
		// A plain-text server is never offered, even when listed first.
		server("incoming", "imap", "imap.example.test", 143, "plain", "%EMAILADDRESS%")+
			server("incoming", "imap", "imap.example.test", 993, "SSL", "%EMAILLOCALPART%"),
		server("outgoing", "smtp", "smtp.%EMAILDOMAIN%", 587, "STARTTLS", "%EMAILADDRESS%"),
	))
	// The autoconfig points smtp at smtp.auto.test, which upgrades with
	// STARTTLS to a certificate valid for that name.
	n.resolve("smtp.auto.test", fakemail.DefaultPublicIP)

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "alice@auto.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	if !got.Found {
		t.Fatalf("Found = false, want true: %+v", got)
	}
	wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
		Protocol: "imap", Host: "imap.example.test", Port: 993, Security: "tls", Username: "alice", Source: "autoconfig",
	})
	wantServer(t, "outgoing", got.Outgoing, mail.DiscoveredMailServer{
		Protocol: "smtp", Host: "smtp.auto.test", Port: 587, Security: "starttls", Username: "alice@auto.test", Source: "autoconfig",
	})
}

func TestDiscoverMailServersWellKnownAutoconfig(t *testing.T) {
	n := newDiscoveryNet(t)
	n.resolve("auto.test", fakemail.DefaultPublicIP)
	n.serveAutoconfig("auto.test", autoconfigXML(
		server("incoming", "pop3", "imap.example.test", 995, "SSL", "%EMAILADDRESS%"),
		server("outgoing", "smtp", "smtp.example.test", 465, "SSL", "%EMAILADDRESS%"),
	))

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "bob@auto.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
		Protocol: "pop3", Host: "imap.example.test", Port: 995, Security: "tls", Username: "bob@auto.test", Source: "autoconfig",
	})
	wantServer(t, "outgoing", got.Outgoing, mail.DiscoveredMailServer{
		Protocol: "smtp", Host: "smtp.example.test", Port: 465, Security: "tls", Username: "bob@auto.test", Source: "autoconfig",
	})
	fetched := n.fetches()
	if len(fetched) != 1 || fetched[0] != "auto.test/.well-known/autoconfig/mail/config-v1.1.xml" {
		t.Fatalf("fetched %v, want only the well-known autoconfig path", fetched)
	}
}

func TestDiscoverMailServersFallsBackToWellKnownAutoconfig(t *testing.T) {
	n := newDiscoveryNet(t)
	// The autoconfig host names a server that is gone; the well-known file
	// on the domain itself names one that answers.
	n.resolve("autoconfig.auto.test", fakemail.DefaultPublicIP)
	n.serveAutoconfig("autoconfig.auto.test", autoconfigXML(
		server("incoming", "imap", "old.auto.test", 993, "SSL", "%EMAILADDRESS%"), ""))
	n.resolve("auto.test", fakemail.DefaultPublicIP)
	n.serveAutoconfig("auto.test", autoconfigXML(
		server("incoming", "imap", "imap.example.test", 993, "SSL", "%EMAILADDRESS%"),
		server("outgoing", "smtp", "smtp.example.test", 465, "SSL", "%EMAILADDRESS%"),
	))

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "kim@auto.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
		Protocol: "imap", Host: "imap.example.test", Port: 993, Security: "tls", Username: "kim@auto.test", Source: "autoconfig",
	})
	wantServer(t, "outgoing", got.Outgoing, mail.DiscoveredMailServer{
		Protocol: "smtp", Host: "smtp.example.test", Port: 465, Security: "tls", Username: "kim@auto.test", Source: "autoconfig",
	})
}

func TestDiscoverMailServersSRV(t *testing.T) {
	n := newDiscoveryNet(t)
	// "." means the domain does not offer plain IMAP.
	n.addSRV("_imap._tcp.srv.test", &net.SRV{Target: ".", Port: 0})
	n.addSRV("_imaps._tcp.srv.test", &net.SRV{Target: "imap.example.test.", Port: 993, Priority: 10})
	n.addSRV("_submission._tcp.srv.test", &net.SRV{Target: "smtp.example.test.", Port: 587, Priority: 10})

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "carol@srv.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
		Protocol: "imap", Host: "imap.example.test", Port: 993, Security: "tls", Username: "carol@srv.test", Source: "srv",
	})
	wantServer(t, "outgoing", got.Outgoing, mail.DiscoveredMailServer{
		Protocol: "smtp", Host: "smtp.example.test", Port: 587, Security: "starttls", Username: "carol@srv.test", Source: "srv",
	})
}

func TestDiscoverMailServersSRVPriorityPicksPOP3(t *testing.T) {
	n := newDiscoveryNet(t)
	// RFC 6186: a lower priority number wins, across IMAP and POP3.
	n.addSRV("_imaps._tcp.pop.test", &net.SRV{Target: "imap.example.test.", Port: 993, Priority: 20})
	n.addSRV("_pop3s._tcp.pop.test", &net.SRV{Target: "imap.example.test.", Port: 995, Priority: 10})

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "lee@pop.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
		Protocol: "pop3", Host: "imap.example.test", Port: 995, Security: "tls", Username: "lee@pop.test", Source: "srv",
	})
}

func TestDiscoverMailServersRequiresSTARTTLSUpgrade(t *testing.T) {
	// The POP3 server greets but refuses STLS, so it is not offered.
	n := newDiscoveryNet(t, func(o *fakemail.Options) { o.POP3DisableSTLS = true })
	n.addSRV("_pop3._tcp.stls.test", &net.SRV{Target: "imap.example.test.", Port: 110})

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "max@stls.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	if got.Incoming != nil {
		t.Fatalf("Incoming = %+v, want a server that refuses STLS skipped", *got.Incoming)
	}
}

func TestDiscoverMailServersLimitsCandidates(t *testing.T) {
	n := newDiscoveryNet(t)
	// A domain listing a hundred servers gets only the first few tried.
	var records []*net.SRV
	for i := range 100 {
		records = append(records, &net.SRV{Target: fmt.Sprintf("h%d.many.test.", i), Port: 993, Priority: uint16(i)})
	}
	n.addSRV("_imaps._tcp.many.test", records...)

	if _, err := mail.DiscoverMailServers(t.Context(), n.policy(), "ned@many.test"); err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	var tried []string
	for _, host := range n.lookups() {
		if strings.HasSuffix(host, ".many.test") && strings.HasPrefix(host, "h") {
			tried = append(tried, host)
		}
	}
	if len(tried) == 0 || len(tried) > 8 {
		t.Fatalf("looked up %d SRV targets (%v), want between 1 and 8", len(tried), tried)
	}
}

func TestDiscoverMailServersGuess(t *testing.T) {
	n := newDiscoveryNet(t)
	n.resolve("imap.guess.test", fakemail.DefaultPublicIP)
	n.resolve("smtp.guess.test", fakemail.DefaultPublicIP)

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "dan@guess.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
		Protocol: "imap", Host: "imap.guess.test", Port: 993, Security: "tls", Username: "dan@guess.test", Source: "guess",
	})
	wantServer(t, "outgoing", got.Outgoing, mail.DiscoveredMailServer{
		Protocol: "smtp", Host: "smtp.guess.test", Port: 465, Security: "tls", Username: "dan@guess.test", Source: "guess",
	})
}

func TestDiscoverMailServersPrefersAutoconfigThenSRV(t *testing.T) {
	n := newDiscoveryNet(t)
	n.resolve("autoconfig.both.test", fakemail.DefaultPublicIP)
	n.serveAutoconfig("autoconfig.both.test", autoconfigXML(
		server("incoming", "imap", "imap.example.test", 143, "STARTTLS", "%EMAILADDRESS%"), ""))
	n.addSRV("_imaps._tcp.both.test", &net.SRV{Target: "imap.example.test.", Port: 993})
	n.addSRV("_submissions._tcp.both.test", &net.SRV{Target: "smtp.example.test.", Port: 465})

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "erin@both.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	// Autoconfig named only an incoming server, so outgoing comes from SRV.
	wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
		Protocol: "imap", Host: "imap.example.test", Port: 143, Security: "starttls", Username: "erin@both.test", Source: "autoconfig",
	})
	wantServer(t, "outgoing", got.Outgoing, mail.DiscoveredMailServer{
		Protocol: "smtp", Host: "smtp.example.test", Port: 465, Security: "tls", Username: "erin@both.test", Source: "srv",
	})
}

func TestDiscoverMailServersNothingFound(t *testing.T) {
	n := newDiscoveryNet(t)
	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "frank@nowhere.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	if got.Found || got.Incoming != nil || got.Outgoing != nil {
		t.Fatalf("got %+v, want nothing found", got)
	}
}

func TestDiscoverMailServersSkipsUnansweredCandidates(t *testing.T) {
	n := newDiscoveryNet(t)
	// SRV names a host with no certificate for its name: the TLS probe fails
	// verification, so the guess that does answer is used instead.
	n.resolve("wrong.srvbad.test", fakemail.DefaultPublicIP)
	n.addSRV("_imaps._tcp.srvbad.test", &net.SRV{Target: "wrong.srvbad.test.", Port: 993})
	n.resolve("imap.srvbad.test", fakemail.DefaultPublicIP)
	n.resolve("mail.srvbad.test", fakemail.DefaultPublicIP)

	got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "gail@srvbad.test")
	if err != nil {
		t.Fatalf("DiscoverMailServers: %v", err)
	}
	// imap.srvbad.test has no certificate either, on 993 or after STARTTLS
	// on 143, so the next guess, mail.srvbad.test, is used.
	wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
		Protocol: "imap", Host: "mail.srvbad.test", Port: 993, Security: "tls", Username: "gail@srvbad.test", Source: "guess",
	})
}

func TestDiscoverMailServersOutboundPolicy(t *testing.T) {
	t.Run("refuses private addresses from every source", func(t *testing.T) {
		n := newDiscoveryNet(t)
		// The autoconfig host itself is on the LAN.
		n.resolve("autoconfig.lan.test", "192.168.1.10")
		n.serveAutoconfig("autoconfig.lan.test", autoconfigXML(
			server("incoming", "imap", "imap.example.test", 993, "SSL", "%EMAILADDRESS%"), ""))
		// SRV points at a LAN host, and the guessed name is a LAN host too.
		n.resolve("mail.lan.test", "10.0.0.5")
		n.addSRV("_imaps._tcp.lan.test", &net.SRV{Target: "mail.lan.test.", Port: 993})
		n.resolve("imap.lan.test", "10.0.0.6")

		got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "hal@lan.test")
		if err != nil {
			t.Fatalf("DiscoverMailServers: %v", err)
		}
		if got.Found {
			t.Fatalf("got %+v, want private servers refused", got)
		}
		if fetched := n.fetches(); len(fetched) != 0 {
			t.Fatalf("fetched %v from a private autoconfig host", fetched)
		}
	})

	t.Run("refuses an autoconfig that names a private IP", func(t *testing.T) {
		n := newDiscoveryNet(t)
		n.resolve("autoconfig.auto.test", fakemail.DefaultPublicIP)
		n.serveAutoconfig("autoconfig.auto.test", autoconfigXML(
			server("incoming", "imap", "127.0.0.1", 993, "SSL", "%EMAILADDRESS%"),
			server("outgoing", "smtp", "10.0.0.1", 465, "SSL", "%EMAILADDRESS%")))

		got, err := mail.DiscoverMailServers(t.Context(), n.policy(), "ivy@auto.test")
		if err != nil {
			t.Fatalf("DiscoverMailServers: %v", err)
		}
		if got.Found || got.Outgoing != nil {
			t.Fatalf("got %+v, want private IPs refused", got)
		}
	})

	t.Run("allows a private host an Admin approved", func(t *testing.T) {
		n := newDiscoveryNet(t)
		n.resolve("mail.lan.test", "10.0.0.5")
		n.addSRV("_imaps._tcp.lan.test", &net.SRV{Target: "mail.lan.test.", Port: 993})
		policy := n.policy()
		policy.PrivateHosts = []string{"mail.lan.test:993"}

		got, err := mail.DiscoverMailServers(t.Context(), policy, "jo@lan.test")
		if err != nil {
			t.Fatalf("DiscoverMailServers: %v", err)
		}
		wantServer(t, "incoming", got.Incoming, mail.DiscoveredMailServer{
			Protocol: "imap", Host: "mail.lan.test", Port: 993, Security: "tls", Username: "jo@lan.test", Source: "srv",
		})
	})
}

func TestDiscoverMailServersRejectsBadAddresses(t *testing.T) {
	n := newDiscoveryNet(t)
	for _, email := range []string{"", "alice", "alice@", "@example.test", "alice@localhost", "alice@mail.localhost", "alice@10.0.0.1", "alice@[127.0.0.1]", "a b@example.test", "alice@nodot"} {
		if _, err := mail.DiscoverMailServers(t.Context(), n.policy(), email); !errors.Is(err, mail.ErrDiscoveryEmail) {
			t.Errorf("DiscoverMailServers(%q) error = %v, want ErrDiscoveryEmail", email, err)
		}
	}
}
