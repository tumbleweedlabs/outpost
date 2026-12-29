package mail

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/xml"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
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
	// A domain's files and records can list any number of servers; only the
	// first few from each source are tried, and only a few at a time.
	maxCandidatesPerSource = 8
	maxConcurrentProbes    = 8
	probeReadLimit         = 8 << 10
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
		slots   = make(chan struct{}, maxConcurrentProbes)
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
			results[i] = probeCandidates(ctx, policy, slots, limitCandidates(find()))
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

// limitCandidates drops repeated servers and keeps the first few incoming
// and the first few outgoing ones.
func limitCandidates(candidates []DiscoveredMailServer) []DiscoveredMailServer {
	seen := map[string]bool{}
	var incoming, outgoing int
	var out []DiscoveredMailServer
	for _, c := range candidates {
		key := c.Protocol + "|" + c.Host + "|" + strconv.Itoa(c.Port) + "|" + c.Security
		if seen[key] {
			continue
		}
		count := &incoming
		if c.Protocol == "smtp" {
			count = &outgoing
		}
		if *count == maxCandidatesPerSource {
			continue
		}
		seen[key] = true
		*count++
		out = append(out, c)
	}
	return out
}

// probeCandidates keeps, in order, the candidates that accept a connection.
// Candidates are probed at the same time, at most len(slots) at once across
// every source.
func probeCandidates(ctx context.Context, policy outbound.Policy, slots chan struct{}, candidates []DiscoveredMailServer) []DiscoveredMailServer {
	ok := make([]bool, len(candidates))
	var wg sync.WaitGroup
	for i, c := range candidates {
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-slots }()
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

// probeMailServer connects to a candidate and reads its greeting. Every
// candidate must end up on TLS with a certificate valid for its host name: a
// starttls server is asked to upgrade and the handshake is completed.
func probeMailServer(ctx context.Context, policy outbound.Policy, c DiscoveredMailServer) bool {
	host, port, err := outbound.MailEndpoint(c.Host, c.Port, c.Security)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, discoveryProbeTimeout)
	defer cancel()
	address := net.JoinHostPort(host, strconv.Itoa(port))
	if c.Security == outbound.SecurityTLS {
		conn, err := policy.DialTLSContext(ctx, "tcp", address, nil)
		if err != nil {
			return false
		}
		defer func() { _ = conn.Close() }()
		setProbeDeadline(ctx, conn)
		reader := bufio.NewReader(io.LimitReader(conn, probeReadLimit))
		_, ok := readGreeting(reader, c.Protocol)
		return ok
	}
	conn, err := policy.DialContext(ctx, "tcp", address)
	if err != nil {
		return false
	}
	defer func() { _ = conn.Close() }()
	setProbeDeadline(ctx, conn)
	// The plain-text exchange is short; the TLS handshake reads conn itself.
	reader := bufio.NewReader(io.LimitReader(conn, probeReadLimit))
	if _, ok := readGreeting(reader, c.Protocol); !ok {
		return false
	}
	if !requestStartTLS(conn, reader, c.Protocol) || reader.Buffered() > 0 {
		return false
	}
	tlsConn := tls.Client(conn, policy.TLSConfig(host, nil))
	if tlsConn.HandshakeContext(ctx) != nil {
		return false
	}
	// Sign off and wait for the answer, so the server is past its side of
	// the upgrade before the connection closes.
	logout := map[string]string{"imap": "a2 LOGOUT\r\n", "pop3": "QUIT\r\n"}[c.Protocol]
	if logout == "" {
		logout = "QUIT\r\n"
	}
	if _, err := io.WriteString(tlsConn, logout); err == nil {
		_, _ = bufio.NewReader(io.LimitReader(tlsConn, probeReadLimit)).ReadString('\n')
	}
	return true
}

func setProbeDeadline(ctx context.Context, conn net.Conn) {
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
}

// readGreeting reads a server's first reply and reports whether it is the
// greeting protocol expects. An SMTP greeting may span several lines.
func readGreeting(reader *bufio.Reader, protocol string) (string, bool) {
	switch protocol {
	case "imap":
		line, err := reader.ReadString('\n')
		return line, err == nil && (strings.HasPrefix(line, "* OK") || strings.HasPrefix(line, "* PREAUTH"))
	case "pop3":
		line, err := reader.ReadString('\n')
		return line, err == nil && strings.HasPrefix(line, "+OK")
	default:
		return readSMTPReply(reader, "220")
	}
}

// readSMTPReply reads a possibly multi-line SMTP reply and reports whether
// its code is want.
func readSMTPReply(reader *bufio.Reader, want string) (string, bool) {
	for {
		line, err := reader.ReadString('\n')
		if err != nil || len(line) < 4 || line[:3] != want {
			return line, false
		}
		if line[3] == ' ' || line[3] == '\r' || line[3] == '\n' {
			return line, true
		}
	}
}

// requestStartTLS asks a server to upgrade the connection and reports
// whether it agreed.
func requestStartTLS(conn net.Conn, reader *bufio.Reader, protocol string) bool {
	switch protocol {
	case "imap":
		if _, err := io.WriteString(conn, "a1 STARTTLS\r\n"); err != nil {
			return false
		}
		// Untagged lines may come before the tagged answer.
		for range 8 {
			line, err := reader.ReadString('\n')
			if err != nil {
				return false
			}
			if strings.HasPrefix(line, "a1 ") {
				return strings.HasPrefix(line, "a1 OK")
			}
		}
		return false
	case "pop3":
		if _, err := io.WriteString(conn, "STLS\r\n"); err != nil {
			return false
		}
		line, err := reader.ReadString('\n')
		return err == nil && strings.HasPrefix(line, "+OK")
	default:
		if _, err := io.WriteString(conn, "EHLO outpost.invalid\r\n"); err != nil {
			return false
		}
		if _, ok := readSMTPReply(reader, "250"); !ok {
			return false
		}
		if _, err := io.WriteString(conn, "STARTTLS\r\n"); err != nil {
			return false
		}
		_, ok := readSMTPReply(reader, "220")
		return ok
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
	// Both files are fetched at once; the first one's servers are tried first,
	// and the second's are a fallback when those do not answer.
	configs := make([]autoconfig, len(urls))
	fetched := make([]bool, len(urls))
	var wg sync.WaitGroup
	for i, u := range urls {
		wg.Add(1)
		go func() {
			defer wg.Done()
			configs[i], fetched[i] = fetchAutoconfig(ctx, client, u)
		}()
	}
	wg.Wait()
	var out []DiscoveredMailServer
	for i, cfg := range configs {
		if !fetched[i] {
			continue
		}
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
	}
	return out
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
	type record struct {
		server   DiscoveredMailServer
		priority uint16
		service  int
	}
	found := make([][]record, len(srvServices))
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
				found[i] = append(found[i], record{server: DiscoveredMailServer{
					Protocol: svc.protocol, Host: target, Port: int(r.Port), Security: svc.security,
					Username: email, Source: DiscoverySourceSRV,
				}, priority: r.Priority, service: i})
			}
		}()
	}
	wg.Wait()
	// RFC 6186 section 3.4: the record priority says which of IMAP and POP3
	// (and which submission port) the domain prefers; the service order
	// above breaks ties.
	var all []record
	for _, f := range found {
		all = append(all, f...)
	}
	slices.SortStableFunc(all, func(a, b record) int {
		if a.priority != b.priority {
			return int(a.priority) - int(b.priority)
		}
		return a.service - b.service
	})
	out := make([]DiscoveredMailServer, len(all))
	for i, r := range all {
		out[i] = r.server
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
