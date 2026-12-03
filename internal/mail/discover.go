package mail

import (
	"bufio"
	"context"
	"encoding/xml"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// Where a discovered mail server came from, in the order they are trusted.
const (
	DiscoverySourceAutoconfig = "autoconfig"
	DiscoverySourceSRV        = "srv"
	DiscoverySourceGuess      = "guess"
)

// ErrDiscoveryEmail means the address has no domain to look servers up for.
var ErrDiscoveryEmail = errors.New("Enter an email address like name@example.com.")

const (
	discoveryBudget       = 7 * time.Second
	discoveryFetchTimeout = 4 * time.Second
	discoveryProbeTimeout = 3 * time.Second
	autoconfigMaxBytes    = 64 << 10
)

// DiscoveredMailServer is one mail server found for an address.
type DiscoveredMailServer struct {
	Protocol string `json:"protocol" enum:"imap,pop3,smtp" doc:"imap or pop3 for incoming mail, smtp for outgoing."`
	Host     string `json:"host" doc:"Server host name."`
	Port     int    `json:"port" doc:"Server TCP port."`
	Security string `json:"security" enum:"tls,starttls" doc:"tls connects with TLS from the start; starttls upgrades a plain connection."`
	Username string `json:"username" doc:"Login name the provider expects, usually the email address."`
	Source   string `json:"source" enum:"autoconfig,srv,guess" doc:"autoconfig is the domain's published config file, srv its DNS SRV records (RFC 6186), guess a common host name that answered."`
}

// MailServerDiscovery is what DiscoverMailServers found. A nil server means
// nothing answered for that direction and the User enters it by hand.
type MailServerDiscovery struct {
	Found    bool                  `json:"found" doc:"True when an incoming server was found."`
	Incoming *DiscoveredMailServer `json:"incoming,omitempty"`
	Outgoing *DiscoveredMailServer `json:"outgoing,omitempty"`
}

// DiscoverMailServers looks up the incoming and outgoing servers for email:
// the domain's autoconfig file over HTTPS, then its SRV records, then common
// host names. Every candidate is connected to before it is returned, and
// every request and connection goes through policy, so private addresses are
// refused unless an Admin approved them. It returns within about seven
// seconds even when nothing answers.
func DiscoverMailServers(ctx context.Context, policy outbound.Policy, email string) (MailServerDiscovery, error) {
	local, domain, err := discoveryAddress(email)
	if err != nil {
		return MailServerDiscovery{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, discoveryBudget)
	defer cancel()

	// The three sources are looked up at the same time; the most trusted
	// one that answered wins.
	var (
		wg      sync.WaitGroup
		results [3][]DiscoveredMailServer
	)
	sources := []func() []DiscoveredMailServer{
		func() []DiscoveredMailServer { return autoconfigCandidates(ctx, policy, email, local, domain) },
		func() []DiscoveredMailServer { return srvCandidates(ctx, policy, email, domain) },
		func() []DiscoveredMailServer { return guessCandidates(email, domain) },
	}
	for i, find := range sources {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = probeCandidates(ctx, policy, find())
		}()
	}
	wg.Wait()

	var out MailServerDiscovery
	for _, found := range results {
		for i := range found {
			server := found[i]
			if server.Protocol == "smtp" {
				if out.Outgoing == nil {
					out.Outgoing = &server
				}
			} else if out.Incoming == nil {
				out.Incoming = &server
			}
		}
	}
	out.Found = out.Incoming != nil
	return out, nil
}

func discoveryAddress(email string) (local, domain string, err error) {
	email = strings.TrimSpace(email)
	at := strings.LastIndex(email, "@")
	if at < 1 || at == len(email)-1 {
		return "", "", ErrDiscoveryEmail
	}
	local, domain = email[:at], strings.ToLower(strings.TrimSuffix(email[at+1:], "."))
	if strings.ContainsAny(local, " \t\r\n") {
		return "", "", ErrDiscoveryEmail
	}
	// The domain must be a public DNS name: no IP literals, no localhost.
	host, _, err := outbound.MailEndpoint(domain, 1, outbound.SecurityTLS)
	if err != nil || host != domain || !strings.Contains(domain, ".") || net.ParseIP(domain) != nil {
		return "", "", ErrDiscoveryEmail
	}
	return local, domain, nil
}

// probeCandidates keeps, in order, the candidates that accept a connection.
// Candidates are probed at the same time.
func probeCandidates(ctx context.Context, policy outbound.Policy, candidates []DiscoveredMailServer) []DiscoveredMailServer {
	ok := make([]bool, len(candidates))
	var wg sync.WaitGroup
	for i, c := range candidates {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok[i] = probeMailServer(ctx, policy, c)
		}()
	}
	wg.Wait()
	var out []DiscoveredMailServer
	for i, c := range candidates {
		if ok[i] {
			out = append(out, c)
		}
	}
	return out
}

// probeMailServer connects to a candidate and reads its greeting. A tls
// server must also present a certificate valid for its host name.
func probeMailServer(ctx context.Context, policy outbound.Policy, c DiscoveredMailServer) bool {
	host, port, err := outbound.MailEndpoint(c.Host, c.Port, c.Security)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, discoveryProbeTimeout)
	defer cancel()
	address := net.JoinHostPort(host, strconv.Itoa(port))
	var conn net.Conn
	if c.Security == outbound.SecurityTLS {
		conn, err = policy.DialTLSContext(ctx, "tcp", address, nil)
	} else {
		conn, err = policy.DialContext(ctx, "tcp", address)
	}
	if err != nil {
		return false
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetReadDeadline(deadline)
	}
	line, err := bufio.NewReaderSize(io.LimitReader(conn, 1024), 1024).ReadString('\n')
	if err != nil {
		return false
	}
	switch c.Protocol {
	case "imap":
		return strings.HasPrefix(line, "* OK") || strings.HasPrefix(line, "* PREAUTH")
	case "pop3":
		return strings.HasPrefix(line, "+OK")
	default:
		return strings.HasPrefix(line, "220")
	}
}

// autoconfig is the subset of Thunderbird's config-v1.1.xml Outpost reads.
type autoconfig struct {
	Provider struct {
		Incoming []autoconfigServer `xml:"incomingServer"`
		Outgoing []autoconfigServer `xml:"outgoingServer"`
	} `xml:"emailProvider"`
}

type autoconfigServer struct {
	Type       string `xml:"type,attr"`
	Hostname   string `xml:"hostname"`
	Port       int    `xml:"port"`
	SocketType string `xml:"socketType"`
	Username   string `xml:"username"`
}

func autoconfigCandidates(ctx context.Context, policy outbound.Policy, email, local, domain string) []DiscoveredMailServer {
	urls := []string{
		"https://autoconfig." + domain + "/mail/config-v1.1.xml?emailaddress=" + url.QueryEscape(email),
		"https://" + domain + "/.well-known/autoconfig/mail/config-v1.1.xml",
	}
	client := policy.Client()
	for _, u := range urls {
		cfg, ok := fetchAutoconfig(ctx, client, u)
		if !ok {
			continue
		}
		var out []DiscoveredMailServer
		for _, s := range cfg.Provider.Incoming {
			if s.Type == "imap" || s.Type == "pop3" {
				if c, ok := s.candidate(email, local, domain); ok {
					out = append(out, c)
				}
			}
		}
		for _, s := range cfg.Provider.Outgoing {
			if s.Type == "smtp" {
				if c, ok := s.candidate(email, local, domain); ok {
					out = append(out, c)
				}
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	return nil
}

func fetchAutoconfig(ctx context.Context, client *http.Client, u string) (autoconfig, bool) {
	ctx, cancel := context.WithTimeout(ctx, discoveryFetchTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return autoconfig{}, false
	}
	resp, err := client.Do(req)
	if err != nil {
		return autoconfig{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return autoconfig{}, false
	}
	var cfg autoconfig
	if err := xml.NewDecoder(io.LimitReader(resp.Body, autoconfigMaxBytes)).Decode(&cfg); err != nil {
		return autoconfig{}, false
	}
	return cfg, true
}

func (s autoconfigServer) candidate(email, local, domain string) (DiscoveredMailServer, bool) {
	var security string
	switch strings.ToUpper(strings.TrimSpace(s.SocketType)) {
	case "SSL", "TLS":
		security = outbound.SecurityTLS
	case "STARTTLS":
		security = outbound.SecurityStartTLS
	default:
		// Plain-text connections are never offered.
		return DiscoveredMailServer{}, false
	}
	expand := strings.NewReplacer("%EMAILADDRESS%", email, "%EMAILLOCALPART%", local, "%EMAILDOMAIN%", domain)
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(expand.Replace(s.Hostname)), "."))
	username := strings.TrimSpace(expand.Replace(s.Username))
	if username == "" || strings.Contains(username, "%") {
		username = email
	}
	return DiscoveredMailServer{
		Protocol: s.Type, Host: host, Port: s.Port, Security: security,
		Username: username, Source: DiscoverySourceAutoconfig,
	}, true
}

// srvServices are the RFC 6186 and RFC 8314 services, most preferred first.
var srvServices = []struct {
	service, protocol, security string
}{
	{"imaps", "imap", outbound.SecurityTLS},
	{"imap", "imap", outbound.SecurityStartTLS},
	{"pop3s", "pop3", outbound.SecurityTLS},
	{"pop3", "pop3", outbound.SecurityStartTLS},
	{"submissions", "smtp", outbound.SecurityTLS},
	{"submission", "smtp", outbound.SecurityStartTLS},
}

func srvCandidates(ctx context.Context, policy outbound.Policy, email, domain string) []DiscoveredMailServer {
	ctx, cancel := context.WithTimeout(ctx, discoveryFetchTimeout)
	defer cancel()
	found := make([][]DiscoveredMailServer, len(srvServices))
	var wg sync.WaitGroup
	for i, svc := range srvServices {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, records, err := policy.LookupSRV(ctx, svc.service, "tcp", domain)
			if err != nil {
				return
			}
			for _, r := range records {
				target := strings.ToLower(strings.TrimSuffix(r.Target, "."))
				// A target of "." means the domain does not offer the service.
				if target == "" || r.Port == 0 {
					continue
				}
				found[i] = append(found[i], DiscoveredMailServer{
					Protocol: svc.protocol, Host: target, Port: int(r.Port), Security: svc.security,
					Username: email, Source: DiscoverySourceSRV,
				})
			}
		}()
	}
	wg.Wait()
	var out []DiscoveredMailServer
	for _, f := range found {
		out = append(out, f...)
	}
	return out
}

func guessCandidates(email, domain string) []DiscoveredMailServer {
	var out []DiscoveredMailServer
	add := func(protocol, host string, port int, security string) {
		out = append(out, DiscoveredMailServer{
			Protocol: protocol, Host: host + "." + domain, Port: port, Security: security,
			Username: email, Source: DiscoverySourceGuess,
		})
	}
	for _, host := range []string{"imap", "mail"} {
		add("imap", host, 993, outbound.SecurityTLS)
		add("imap", host, 143, outbound.SecurityStartTLS)
	}
	for _, host := range []string{"smtp", "mail"} {
		add("smtp", host, 465, outbound.SecurityTLS)
		add("smtp", host, 587, outbound.SecurityStartTLS)
	}
	return out
}
