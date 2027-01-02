// Package fakemail provides an in-process fake mail server built on
// github.com/emersion/go-imap/v2/imapserver/imapmemserver for Go harness tests
// and the standalone Playwright test server (cmd/outpost-fakemail).
//
// Beside each IMAP listener runs a fake SMTP listener (smtp.go) that checks
// the same accounts and records what it receives, and a fake POP3 listener
// (pop3.go) serves each account's separate POP3 maildrop.
package fakemail

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// DefaultPublicIP is a routable documentation/test IPv4 address returned by
// Server.ProviderNetwork so outbound.Policy treats test hosts as public.
const DefaultPublicIP = "93.184.216.34"

// Options configures which IMAP listeners and TLS hostnames Server starts.
// A zero-value Options starts all three IMAP listeners (plain, STARTTLS, and
// implicit TLS) on 127.0.0.1:0 with a self-signed certificate covering
// imap.example.test, mail.example.test, and localhost.
//
// The server advertises SPECIAL-USE, LIST-STATUS, CONDSTORE and QRESYNC by
// default. Each Disable switch turns one off, so tests can cover servers
// that lack it. Turning off CONDSTORE turns off QRESYNC too.
type Options struct {
	Hostnames      []string
	EnablePlain    bool
	EnableStartTLS bool
	EnableTLS      bool
	ListenAddr     string
	Logger         imapserver.Logger

	DisableSpecialUse bool
	DisableListStatus bool
	DisableCondStore  bool
	DisableQResync    bool
	// DisableMove makes the server an IMAP4rev1 one without MOVE (RFC 6851),
	// so a client has to copy, mark \Deleted and expunge.
	DisableMove bool
	// DisableUIDPlus turns off UIDPLUS (RFC 4315): no COPYUID or APPENDUID
	// codes and no UID EXPUNGE.
	DisableUIDPlus bool
	// DisableIdle hides IDLE from the capability list, as on a server
	// that has no IDLE.
	DisableIdle bool
	// DisableUTF8Search makes the server an IMAP4rev1 one that searches
	// US-ASCII only: a SEARCH naming CHARSET UTF-8 fails with BADCHARSET.
	DisableUTF8Search bool

	// DisableSMTP skips the SMTP listeners that otherwise start beside each
	// enabled IMAP listener (see smtp.go).
	DisableSMTP bool
	// SMTPListenAddr is where the plain SMTP listener binds. It defaults to
	// ListenAddr's host on a free port.
	SMTPListenAddr string
	// SMTPMaxMessageBytes is the SIZE the SMTP listeners advertise and
	// enforce. It defaults to 50 MB.
	SMTPMaxMessageBytes int64
	// SMTPAllowNoAuth lets the fake SMTP server accept MAIL/RCPT/DATA without
	// an AUTH command, simulating an unauthenticated relay (such as a local
	// Postfix or msmtp daemon). When a client does send AUTH, credentials are
	// still checked against registered accounts.
	SMTPAllowNoAuth bool

	// DisablePOP3 skips the POP3 listeners that otherwise start beside each
	// enabled IMAP listener (see pop3.go). The POP3 maildrop is separate
	// from the IMAP mailboxes.
	DisablePOP3 bool
	// POP3ListenAddr is where the plain POP3 listener binds. It defaults to
	// ListenAddr's host on a free port.
	POP3ListenAddr string
	// POP3DisableUIDL makes the POP3 server answer UIDL with -ERR, as a
	// server without the optional command would.
	POP3DisableUIDL bool
	// POP3DisableSTLS hides STLS on the STLS listener and refuses it, as a
	// server (or an attacker stripping it) would.
	POP3DisableSTLS bool
	// POP3DisableTOP makes the POP3 server answer TOP with -ERR, as a
	// server without the optional TOP command does.
	POP3DisableTOP bool
	// OAuthMechanisms are the OAuth sign-ins (MechOAuthBearer, MechXOAuth2)
	// offered over IMAP and SMTP beside passwords. See oauth.go.
	OAuthMechanisms []string
	// PersonalNamespace overrides the personal NAMESPACE descriptor (and LIST
	// hierarchy delimiter) reported by the fake IMAP server, e.g. for testing
	// INBOX.-namespace servers.
	PersonalNamespace *imap.NamespaceDescriptor
}

func (o Options) specialUse() bool { return !o.DisableSpecialUse }
func (o Options) condStore() bool  { return !o.DisableCondStore }
func (o Options) qresync() bool    { return !o.DisableCondStore && !o.DisableQResync }

// Server hosts an in-memory IMAP server reachable over plain TCP (Local
// bridge), STARTTLS, and/or implicit TLS. Every listener feeds one protocol
// layer (proxy.go) in front of a single in-memory server.
type Server struct {
	opts    Options
	mem     *imapmemserver.Server
	tlsCfg  *tls.Config
	cert    *x509.Certificate
	rootCAs *x509.CertPool

	inner     *imapserver.Server
	innerLn   *pipeListener
	innerDone chan struct{}
	proxies   sync.Map // server end of the inner pipe -> *proxy

	mu              sync.RWMutex
	accounts        map[string]*Account
	listeners       []net.Listener
	conns           map[net.Conn]struct{}
	wg              sync.WaitGroup
	closed          bool
	dropAfterAppend map[string]int
	beforeCommand   func(cmd, mailbox, args string)

	plainAddr    string
	startTLSAddr string
	tlsAddr      string

	smtp smtpState
	pop3 pop3State

	saslMu     sync.Mutex
	saslErrors []string
}

// Account is one mailbox user on a Server, with helpers for seeding mailboxes
// and simulating changes made from another mail client.
type Account struct {
	server   *Server
	username string
	auth     authState
	user     *imapmemserver.User

	mu         sync.RWMutex
	specialUse map[string][]imap.MailboxAttr

	modseq        modseqTracker
	conns         connTracker
	bulkSeedBatch atomic.Uint64
}

// SeedMessage defines structured fields for Account.DeliverMessage.
type SeedMessage struct {
	From    string
	To      []string
	Subject string
	Body    string
	Date    time.Time
	Flags   []imap.Flag
	Headers map[string]string
}

// DeliverOption customizes raw message delivery via Account.Deliver.
type DeliverOption func(*imap.AppendOptions)

// WithFlags sets initial IMAP flags on a delivered message.
func WithFlags(flags ...imap.Flag) DeliverOption {
	return func(o *imap.AppendOptions) {
		o.Flags = append(o.Flags, flags...)
	}
}

// WithInternalDate sets the IMAP INTERNALDATE on a delivered message.
func WithInternalDate(t time.Time) DeliverOption {
	return func(o *imap.AppendOptions) {
		o.Time = t
	}
}

// Start creates and starts a fake mail Server.
func Start(opts Options) (*Server, error) {
	if !opts.EnablePlain && !opts.EnableStartTLS && !opts.EnableTLS {
		opts.EnablePlain = true
		opts.EnableStartTLS = true
		opts.EnableTLS = true
	}
	if opts.ListenAddr == "" {
		opts.ListenAddr = "127.0.0.1:0"
	}
	hostnames := opts.Hostnames
	if len(hostnames) == 0 {
		hostnames = []string{"imap.example.test", "mail.example.test", "localhost"}
	}
	logger := opts.Logger
	if logger == nil {
		logger = log.New(io.Discard, "", 0)
	}

	s := &Server{
		opts:     opts,
		mem:      imapmemserver.New(),
		accounts: make(map[string]*Account),
		conns:    make(map[net.Conn]struct{}),
		innerLn:  newPipeListener(),
	}

	if opts.EnableStartTLS || opts.EnableTLS {
		cert, tlsCfg, pool, err := generateTestCertificate(hostnames)
		if err != nil {
			return nil, fmt.Errorf("fakemail: generate certificate: %w", err)
		}
		s.cert = cert
		s.tlsCfg = tlsCfg
		s.rootCAs = pool
	}

	caps := imap.CapSet{
		imap.CapIMAP4rev1:    {},
		imap.CapIdle:         {},
		imap.CapMove:         {},
		imap.CapListExtended: {},
		imap.CapNamespace:    {},
		imap.CapStatusSize:   {},
	}
	if !opts.DisableUIDPlus {
		caps[imap.CapUIDPlus] = struct{}{}
	}
	if !opts.DisableListStatus {
		caps[imap.CapListStatus] = struct{}{}
	}
	if !opts.DisableListStatus && !opts.DisableUIDPlus {
		caps[imap.CapIMAP4rev2] = struct{}{}
	}
	if opts.specialUse() {
		caps[imap.CapSpecialUse] = struct{}{}
		caps[imap.CapCreateSpecialUse] = struct{}{}
	}

	// The in-memory server only ever sees in-process pipes; the proxy in
	// front of it handles TLS and STARTTLS.
	s.inner = imapserver.New(&imapserver.Options{
		NewSession: func(conn *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			sess := &serverSession{server: s, inner: s.mem.NewSession()}
			if p, ok := s.proxies.Load(conn.NetConn()); ok {
				sess.proxy = p.(*proxy)
			}
			return sess, nil, nil
		},
		Caps:         caps,
		Logger:       logger,
		InsecureAuth: true,
	})
	s.innerDone = make(chan struct{})
	go func() {
		defer close(s.innerDone)
		_ = s.inner.Serve(s.innerLn)
	}()

	listen := func(mode listenerMode, addr *string) error {
		ln, err := net.Listen("tcp", opts.ListenAddr)
		if err != nil {
			return err
		}
		*addr = ln.Addr().String()
		if mode == modeImplicitTLS {
			ln = tls.NewListener(ln, s.tlsCfg.Clone())
		}
		s.listeners = append(s.listeners, ln)
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.acceptLoop(ln, mode)
		}()
		return nil
	}
	if opts.EnablePlain {
		if err := listen(modePlain, &s.plainAddr); err != nil {
			_ = s.Close()
			return nil, fmt.Errorf("fakemail: listen plain: %w", err)
		}
	}
	if opts.EnableStartTLS {
		if err := listen(modeStartTLS, &s.startTLSAddr); err != nil {
			_ = s.Close()
			return nil, fmt.Errorf("fakemail: listen starttls: %w", err)
		}
	}
	if opts.EnableTLS {
		if err := listen(modeImplicitTLS, &s.tlsAddr); err != nil {
			_ = s.Close()
			return nil, fmt.Errorf("fakemail: listen tls: %w", err)
		}
	}
	if !opts.DisableSMTP {
		if err := s.startSMTP(); err != nil {
			_ = s.Close()
			return nil, err
		}
	}
	if !opts.DisablePOP3 {
		if err := s.startPOP3(); err != nil {
			_ = s.Close()
			return nil, err
		}
	}
	return s, nil
}

func (s *Server) acceptLoop(ln net.Listener, mode listenerMode) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			_ = conn.Close()
			return
		}
		s.conns[conn] = struct{}{}
		s.wg.Add(1)
		s.mu.Unlock()
		go func() {
			defer s.wg.Done()
			defer func() {
				s.mu.Lock()
				delete(s.conns, conn)
				s.mu.Unlock()
				_ = conn.Close()
			}()
			s.serveProxy(conn, mode)
		}()
	}
}

// Close shuts down every IMAP listener and connection and waits for them.
func (s *Server) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	listeners := append([]net.Listener(nil), s.listeners...)
	conns := make([]net.Conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	s.mu.Unlock()

	var firstErr error
	for _, ln := range listeners {
		if err := ln.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	for _, c := range conns {
		_ = c.Close()
	}
	s.closeSMTP()
	s.closePOP3()
	// Stop the inner Serve loop before closing the inner server: imapserver
	// races if Close runs while Serve is still starting.
	_ = s.innerLn.Close()
	if s.innerDone != nil {
		<-s.innerDone
	}
	if s.inner != nil {
		_ = s.inner.Close()
	}
	s.wg.Wait()
	return firstErr
}

// PlainAddr returns the host:port of the plain TCP (Local bridge) listener, if enabled.
func (s *Server) PlainAddr() string { return s.plainAddr }

// StartTLSAddr returns the host:port of the STARTTLS listener, if enabled.
func (s *Server) StartTLSAddr() string { return s.startTLSAddr }

// TLSAddr returns the host:port of the implicit TLS listener, if enabled.
func (s *Server) TLSAddr() string { return s.tlsAddr }

// RootCAs returns a CertPool trusting this Server's generated test certificate.
func (s *Server) RootCAs() *x509.CertPool { return s.rootCAs }

// Certificate returns this Server's generated TLS certificate, if TLS was enabled.
func (s *Server) Certificate() *x509.Certificate { return s.cert }

// ProviderNetwork returns an outbound.Network that resolves hosts to a public
// IP and routes port 993 to the implicit TLS listener, port 143 to the STARTTLS
// listener, SMTP ports 465 (implicit TLS) and 587 or 25 (STARTTLS) to the fake
// SMTP listeners, POP3 ports 995 (implicit TLS) and 110 (STLS) to the fake
// POP3 listeners, and any other port (including loopback dials) to the plain
// IMAP listener.
// Pass trustCert=true so verified TLS trusts this Server's generated certificate.
func (s *Server) ProviderNetwork(trustCert bool, hosts ...string) outbound.Network {
	if len(hosts) == 0 {
		hosts = []string{"imap.example.test", "mail.example.test"}
	}
	allowed := make(map[string]struct{}, len(hosts))
	for _, h := range hosts {
		h = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(h), "."))
		if h != "" {
			allowed[h+"."] = struct{}{}
		}
	}
	var roots *x509.CertPool
	if trustCert {
		roots = s.rootCAs
	}
	return outbound.Network{
		RootCAs: roots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			norm := strings.ToLower(host)
			if norm == "localhost" || norm == "localhost." || strings.HasSuffix(norm, ".localhost.") {
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			}
			if _, ok := allowed[norm]; ok {
				return []netip.Addr{netip.MustParseAddr(DefaultPublicIP)}, nil
			}
			return nil, fmt.Errorf("fakemail: unknown test host %q", host)
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			target := ""
			if ip, err := netip.ParseAddr(host); err == nil && ip.IsLoopback() && s.plainAddr != "" {
				// Direct loopback dials (Local bridge) hit the literal address if it
				// matches one of our listeners, otherwise fall back to PlainAddr.
				if address == s.plainAddr || address == s.startTLSAddr || address == s.tlsAddr ||
					address == s.smtp.plainAddr || address == s.smtp.startTLSAddr || address == s.smtp.tlsAddr ||
					address == s.pop3.plainAddr || address == s.pop3.startTLSAddr || address == s.pop3.tlsAddr {
					target = address
				} else {
					target = s.plainAddr
				}
			} else {
				switch port {
				case "993":
					target = s.tlsAddr
				case "143":
					target = s.startTLSAddr
				case "465":
					target = s.smtp.tlsAddr
				case "587", "25":
					target = s.smtp.startTLSAddr
				case "995":
					target = s.pop3.tlsAddr
				case "110":
					target = s.pop3.startTLSAddr
				default:
					if s.plainAddr != "" {
						target = s.plainAddr
					} else if s.startTLSAddr != "" {
						target = s.startTLSAddr
					} else {
						target = s.tlsAddr
					}
				}
			}
			if target == "" {
				return nil, fmt.Errorf("fakemail: no listener enabled for port %s", port)
			}
			return (&net.Dialer{}).DialContext(ctx, network, target)
		},
	}
}

// AddAccount registers a user with an empty INBOX on the server.
func (s *Server) AddAccount(username, password string) (*Account, error) {
	if strings.TrimSpace(username) == "" {
		return nil, errors.New("fakemail: username is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.accounts[username]; exists {
		return nil, fmt.Errorf("fakemail: account %q already exists", username)
	}
	user := imapmemserver.NewUser(username, password)
	if err := user.Create("INBOX", nil); err != nil {
		return nil, fmt.Errorf("fakemail: create INBOX: %w", err)
	}
	s.mem.AddUser(user)
	acct := &Account{
		server:     s,
		username:   username,
		auth:       authState{password: password, memPassword: password},
		user:       user,
		specialUse: make(map[string][]imap.MailboxAttr),
	}
	s.accounts[username] = acct
	return acct, nil
}

// Account returns a previously registered Account, or nil.
func (s *Server) Account(username string) *Account {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.accounts[username]
}

// Username returns the account's login username.
func (a *Account) Username() string { return a.username }

// User returns the underlying imapmemserver.User for low-level protocol tests.
func (a *Account) User() *imapmemserver.User { return a.user }

// CreateMailbox creates a named mailbox and optionally tags it with RFC 6154
// SPECIAL-USE attributes (e.g. imap.MailboxAttrSent, imap.MailboxAttrDrafts).
func (a *Account) CreateMailbox(name string, specialUse ...imap.MailboxAttr) error {
	if err := a.user.Create(name, &imap.CreateOptions{SpecialUse: specialUse}); err != nil {
		return err
	}
	if len(specialUse) > 0 {
		a.mu.Lock()
		a.specialUse[name] = append([]imap.MailboxAttr(nil), specialUse...)
		a.mu.Unlock()
	}
	return nil
}

// DeleteMailbox deletes a mailbox from the account.
func (a *Account) DeleteMailbox(name string) error {
	if err := a.user.Delete(name); err != nil {
		return err
	}
	a.mu.Lock()
	delete(a.specialUse, name)
	a.mu.Unlock()
	return nil
}

// RenameMailbox renames a mailbox on the account.
func (a *Account) RenameMailbox(oldName, newName string) error {
	if err := a.user.Rename(oldName, newName, nil); err != nil {
		return err
	}
	a.mu.Lock()
	if attrs, ok := a.specialUse[oldName]; ok {
		delete(a.specialUse, oldName)
		a.specialUse[newName] = attrs
	}
	a.mu.Unlock()
	return nil
}

// MailboxNames lists every mailbox on the account, sorted.
func (a *Account) MailboxNames() ([]string, error) {
	client, err := a.innerClient()
	if err != nil {
		return nil, err
	}
	defer func() { _ = client.Close() }()
	boxes, err := client.List("", "*", nil).Collect()
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(boxes))
	for _, b := range boxes {
		names = append(names, b.Mailbox)
	}
	slices.Sort(names)
	return names, nil
}

// Deliver appends a raw RFC 5322 message to mailbox (defaulting to "INBOX")
// and returns its assigned IMAP UID.
func (a *Account) Deliver(mailbox string, raw []byte, opts ...DeliverOption) (imap.UID, error) {
	if mailbox == "" {
		mailbox = "INBOX"
	}
	appendOpts := &imap.AppendOptions{}
	for _, opt := range opts {
		if opt != nil {
			opt(appendOpts)
		}
	}
	data, err := a.user.Append(mailbox, literalBytesReader{Reader: bytes.NewReader(raw), size: int64(len(raw))}, appendOpts)
	if err != nil {
		return 0, err
	}
	return data.UID, nil
}

// DeliverMessage constructs a minimal RFC 5322 plain-text message from msg and
// delivers it into mailbox (defaulting to "INBOX").
func (a *Account) DeliverMessage(mailbox string, msg SeedMessage) (imap.UID, error) {
	var opts []DeliverOption
	if len(msg.Flags) > 0 {
		opts = append(opts, WithFlags(msg.Flags...))
	}
	if !msg.Date.IsZero() {
		opts = append(opts, WithInternalDate(msg.Date))
	}
	return a.Deliver(mailbox, a.buildSeedMessage(msg), opts...)
}

// buildSeedMessage renders msg as a plain-text RFC 5322 message.
func (a *Account) buildSeedMessage(msg SeedMessage) []byte {
	date := msg.Date
	if date.IsZero() {
		date = time.Now().UTC()
	}
	var buf bytes.Buffer
	from := msg.From
	if from == "" {
		from = "sender@example.test"
	}
	to := strings.Join(msg.To, ", ")
	if to == "" {
		to = a.username
	}
	fmt.Fprintf(&buf, "From: %s\r\n", from)
	fmt.Fprintf(&buf, "To: %s\r\n", to)
	fmt.Fprintf(&buf, "Subject: %s\r\n", msg.Subject)
	fmt.Fprintf(&buf, "Date: %s\r\n", date.UTC().Format(time.RFC1123Z))
	fmt.Fprintf(&buf, "MIME-Version: 1.0\r\n")
	fmt.Fprintf(&buf, "Content-Type: text/plain; charset=utf-8\r\n")
	for k, v := range msg.Headers {
		fmt.Fprintf(&buf, "%s: %s\r\n", k, v)
	}
	buf.WriteString("\r\n")
	body := strings.ReplaceAll(strings.ReplaceAll(msg.Body, "\r\n", "\n"), "\n", "\r\n")
	buf.WriteString(body)
	if !strings.HasSuffix(body, "\r\n") {
		buf.WriteString("\r\n")
	}
	return buf.Bytes()
}

// SetFlags modifies flags on the given UIDs in mailbox, simulating a change
// made from another mail client and notifying any active IDLE sessions.
func (a *Account) SetFlags(mailbox string, uids []imap.UID, op imap.StoreFlagsOp, flags ...imap.Flag) error {
	if len(uids) == 0 {
		return nil
	}
	if mailbox == "" {
		mailbox = "INBOX"
	}
	sess := imapmemserver.NewUserSession(a.user)
	defer func() { _ = sess.Close() }()
	if _, err := sess.Select(mailbox, nil); err != nil {
		return err
	}
	var uidSet imap.UIDSet
	for _, u := range uids {
		uidSet.AddNum(u)
	}
	if err := sess.Store(nil, uidSet, &imap.StoreFlags{
		Op:     op,
		Silent: true,
		Flags:  flags,
	}, nil); err != nil {
		return err
	}
	_, _ = a.observe(mailbox)
	return nil
}

// Expunge permanently removes messages marked \Deleted from mailbox (optionally
// limited to uids), simulating an expunge from another mail client.
func (a *Account) Expunge(mailbox string, uids ...imap.UID) error {
	if mailbox == "" {
		mailbox = "INBOX"
	}
	sess := imapmemserver.NewUserSession(a.user)
	defer func() { _ = sess.Close() }()
	if _, err := sess.Select(mailbox, nil); err != nil {
		return err
	}
	var uidSet *imap.UIDSet
	if len(uids) > 0 {
		var set imap.UIDSet
		for _, u := range uids {
			set.AddNum(u)
		}
		uidSet = &set
	}
	return sess.Expunge(nil, uidSet)
}

// SpecialUse returns any RFC 6154 SPECIAL-USE attributes registered for name.
func (a *Account) SpecialUse(name string) []imap.MailboxAttr {
	a.mu.RLock()
	defer a.mu.RUnlock()
	attrs := a.specialUse[name]
	if len(attrs) == 0 {
		return nil
	}
	out := make([]imap.MailboxAttr, len(attrs))
	copy(out, attrs)
	return out
}

// StoredMessage is one message as the server holds it.
type StoredMessage struct {
	UID       imap.UID
	Subject   string
	MessageID string
	Flags     []imap.Flag
	Raw       []byte
}

// Messages lists every message in a mailbox in UID order with its flags,
// envelope fields and exact bytes, without setting \Seen.
func (a *Account) Messages(mailbox string) ([]StoredMessage, error) {
	client, err := a.innerClient()
	if err != nil {
		return nil, err
	}
	defer func() { _ = client.Close() }()
	sel, err := client.Select(mailbox, &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		return nil, err
	}
	out := []StoredMessage{}
	if sel.NumMessages == 0 {
		_ = client.Logout().Wait()
		return out, nil
	}
	var all imap.UIDSet
	all.AddRange(1, 0)
	section := &imap.FetchItemBodySection{Peek: true}
	msgs, err := client.Fetch(all, &imap.FetchOptions{
		UID:         true,
		Flags:       true,
		Envelope:    true,
		BodySection: []*imap.FetchItemBodySection{section},
	}).Collect()
	if err != nil {
		return nil, err
	}
	_ = client.Logout().Wait()
	for _, m := range msgs {
		sm := StoredMessage{
			UID:   m.UID,
			Flags: append([]imap.Flag(nil), m.Flags...),
			Raw:   bytes.Clone(m.FindBodySection(section)),
		}
		if m.Envelope != nil {
			sm.Subject = m.Envelope.Subject
			sm.MessageID = m.Envelope.MessageID
		}
		out = append(out, sm)
	}
	slices.SortFunc(out, func(x, y StoredMessage) int { return int(x.UID) - int(y.UID) })
	return out, nil
}

// MessageFlags returns the current IMAP flags stored on the server for uid in
// mailbox without modifying \Seen.
func (a *Account) MessageFlags(mailbox string, uid imap.UID) ([]imap.Flag, error) {
	if mailbox == "" {
		mailbox = "INBOX"
	}
	client, err := a.innerClient()
	if err != nil {
		return nil, err
	}
	defer func() { _ = client.Close() }()
	if _, err = client.Select(mailbox, &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
		return nil, err
	}
	var uidSet imap.UIDSet
	uidSet.AddNum(uid)
	msgs, err := client.Fetch(uidSet, &imap.FetchOptions{UID: true, Flags: true}).Collect()
	if err != nil {
		return nil, err
	}
	_ = client.Logout().Wait()
	for _, m := range msgs {
		if m.UID == uid {
			out := make([]imap.Flag, len(m.Flags))
			copy(out, m.Flags)
			return out, nil
		}
	}
	return nil, fmt.Errorf("fakemail: uid %d not found in %q", uid, mailbox)
}

// Move moves one message to another mailbox, as another mail client would,
// and returns its UID there.
func (a *Account) Move(from, to string, uid imap.UID) (imap.UID, error) {
	sess := imapmemserver.NewUserSession(a.user)
	defer func() { _ = sess.Close() }()
	if _, err := sess.Select(from, nil); err != nil {
		return 0, err
	}
	var set imap.UIDSet
	set.AddNum(uid)
	data, err := sess.Copy(set, to)
	if err != nil {
		return 0, err
	}
	if err := sess.Store(nil, set, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil); err != nil {
		return 0, err
	}
	if err := sess.Expunge(nil, &set); err != nil {
		return 0, err
	}
	dest, ok := data.DestUIDs.Nums()
	if !ok || len(dest) != 1 {
		return 0, fmt.Errorf("fakemail: move of uid %d returned %v", uid, data.DestUIDs)
	}
	return dest[0], nil
}

// ResetUIDValidity deletes and recreates mailbox with the same messages,
// flags and dates, so it comes back with a new UIDVALIDITY and new UIDs. Real
// servers do this after a restore or migration.
func (a *Account) ResetUIDValidity(mailbox string) error {
	client, err := a.innerClient()
	if err != nil {
		return err
	}
	if _, err := client.Select(mailbox, &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
		_ = client.Close()
		return err
	}
	section := &imap.FetchItemBodySection{Peek: true}
	msgs, err := client.Fetch(allUIDs(), &imap.FetchOptions{
		UID: true, Flags: true, InternalDate: true,
		BodySection: []*imap.FetchItemBodySection{section},
	}).Collect()
	_ = client.Close()
	if err != nil {
		return err
	}
	if err := a.user.Delete(mailbox); err != nil {
		return err
	}
	if err := a.user.Create(mailbox, nil); err != nil {
		return err
	}
	for _, m := range msgs {
		flags := slices.DeleteFunc(slices.Clone(m.Flags), func(f imap.Flag) bool { return strings.EqualFold(string(f), `\Recent`) })
		if _, err := a.Deliver(mailbox, m.FindBodySection(section), WithFlags(flags...), WithInternalDate(m.InternalDate)); err != nil {
			return err
		}
	}
	return nil
}

type literalBytesReader struct {
	*bytes.Reader
	size int64
}

func (r literalBytesReader) Size() int64 { return r.size }

// serverSession wraps imapmemserver's session to attach SPECIAL-USE attributes
// recorded on Account.CreateMailbox when clients call LIST.
type serverSession struct {
	server *Server
	inner  imapserver.Session
	acct   *Account
	proxy  *proxy

	counted   bool
	closeOnce sync.Once
}

func (s *serverSession) Login(username, password string) error {
	// fakemail's own in-process pipe connections (no client proxy) sign in
	// with the backend password and are not counted.
	if acct := s.server.Account(username); acct != nil && s.proxy != nil {
		memPassword, err := acct.checkLogin(password)
		if err != nil {
			return err
		}
		password = memPassword
	}
	return s.signIn(username, password)
}

// signIn signs the in-memory backend in with its own password.
func (s *serverSession) signIn(username, password string) error {
	if err := s.inner.Login(username, password); err != nil {
		return err
	}
	s.acct = s.server.Account(username)
	if s.proxy != nil && s.acct != nil {
		s.proxy.acct.Store(s.acct)
	}
	s.countLogin()
	return nil
}

func (s *serverSession) Select(mailbox string, options *imap.SelectOptions) (*imap.SelectData, error) {
	return s.inner.Select(mailbox, options)
}

func (s *serverSession) Create(mailbox string, options *imap.CreateOptions) error {
	if err := s.inner.Create(mailbox, options); err != nil {
		return err
	}
	if s.acct != nil && options != nil && len(options.SpecialUse) > 0 {
		s.acct.mu.Lock()
		s.acct.specialUse[mailbox] = append([]imap.MailboxAttr(nil), options.SpecialUse...)
		s.acct.mu.Unlock()
	}
	return nil
}

func (s *serverSession) Delete(mailbox string) error {
	if err := s.inner.Delete(mailbox); err != nil {
		return err
	}
	if s.acct != nil {
		s.acct.mu.Lock()
		delete(s.acct.specialUse, mailbox)
		s.acct.mu.Unlock()
	}
	return nil
}

// Rename renames the mailbox and, as RFC 3501 6.3.5 requires, the
// mailboxes under it, keeping their SPECIAL-USE tags.
func (s *serverSession) Rename(mailbox, newName string, options *imap.RenameOptions) error {
	delim := "/"
	if s.server.opts.PersonalNamespace != nil && s.server.opts.PersonalNamespace.Delim != 0 {
		delim = string(s.server.opts.PersonalNamespace.Delim)
	}
	var children []string
	if s.acct != nil {
		names, err := s.acct.MailboxNames()
		if err != nil {
			return err
		}
		for _, n := range names {
			if strings.HasPrefix(n, mailbox+delim) {
				children = append(children, n)
			}
		}
	}
	if err := s.inner.Rename(mailbox, newName, options); err != nil {
		return err
	}
	renamed := map[string]string{mailbox: newName}
	for _, c := range children {
		to := newName + c[len(mailbox):]
		if err := s.inner.Rename(c, to, nil); err != nil {
			return err
		}
		renamed[c] = to
	}
	if s.acct != nil {
		s.acct.mu.Lock()
		for from, to := range renamed {
			if attrs, ok := s.acct.specialUse[from]; ok {
				delete(s.acct.specialUse, from)
				s.acct.specialUse[to] = attrs
			}
		}
		s.acct.mu.Unlock()
	}
	return nil
}
func (s *serverSession) Subscribe(mailbox string) error   { return s.inner.Subscribe(mailbox) }
func (s *serverSession) Unsubscribe(mailbox string) error { return s.inner.Unsubscribe(mailbox) }

func (s *serverSession) List(w *imapserver.ListWriter, ref string, patterns []string, options *imap.ListOptions) error {
	return s.inner.List(w, ref, patterns, options)
}

func (s *serverSession) Status(mailbox string, options *imap.StatusOptions) (*imap.StatusData, error) {
	return s.inner.Status(mailbox, options)
}

// DropAfterAppend arms a one-shot fault: the next APPEND to mailbox stores the
// message in memory, then drops the IMAP connection before replying, simulating
// a link loss after the server already accepted the draft.
func (s *Server) DropAfterAppend(mailbox string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dropAfterAppend == nil {
		s.dropAfterAppend = make(map[string]int)
	}
	s.dropAfterAppend[mailbox]++
}

func (s *Server) consumeDropAfterAppend(mailbox string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dropAfterAppend[mailbox] <= 0 {
		return false
	}
	s.dropAfterAppend[mailbox]--
	return true
}

// SetBeforeCommand registers a hook called by the IMAP proxy just before each
// client command is handled, with the uppercase command name (e.g. "FETCH",
// "STORE"), the selected mailbox, and the raw command arguments. Pass nil to
// clear it. Internal server-side calls (such as Account.SetFlags) bypass the
// proxy and never invoke the hook.
func (s *Server) SetBeforeCommand(fn func(cmd, mailbox, args string)) {
	s.mu.Lock()
	s.beforeCommand = fn
	s.mu.Unlock()
}

func (s *Server) getBeforeCommand() func(cmd, mailbox, args string) {
	s.mu.RLock()
	fn := s.beforeCommand
	s.mu.RUnlock()
	return fn
}

func (s *serverSession) Append(mailbox string, r imap.LiteralReader, options *imap.AppendOptions) (*imap.AppendData, error) {
	data, err := s.inner.Append(mailbox, r, options)
	if err != nil {
		return nil, err
	}
	if s.server.consumeDropAfterAppend(mailbox) {
		if s.proxy != nil {
			_ = s.proxy.closeClient()
		}
		return nil, errors.New("fakemail: connection lost after append")
	}
	if s.server.opts.DisableUIDPlus {
		return &imap.AppendData{}, nil
	}
	return data, nil
}
func (s *serverSession) Poll(w *imapserver.UpdateWriter, allowExpunge bool) error {
	return s.inner.Poll(w, allowExpunge)
}
func (s *serverSession) Unselect() error {
	if u, ok := s.inner.(imapserver.SessionIMAP4rev2); ok {
		return u.Unselect()
	}
	return nil
}
func (s *serverSession) Expunge(w *imapserver.ExpungeWriter, uids *imap.UIDSet) error {
	if uids != nil && s.server.opts.DisableUIDPlus {
		return &imap.Error{Type: imap.StatusResponseTypeBad, Text: "UIDPLUS not supported"}
	}
	return s.inner.Expunge(w, uids)
}
func (s *serverSession) Search(kind imapserver.NumKind, criteria *imap.SearchCriteria, options *imap.SearchOptions) (*imap.SearchData, error) {
	return s.inner.Search(kind, criteria, options)
}
func (s *serverSession) Fetch(w *imapserver.FetchWriter, numSet imap.NumSet, options *imap.FetchOptions) error {
	return s.inner.Fetch(w, numSet, options)
}
func (s *serverSession) Store(w *imapserver.FetchWriter, numSet imap.NumSet, flags *imap.StoreFlags, options *imap.StoreOptions) error {
	return s.inner.Store(w, numSet, flags, options)
}
func (s *serverSession) Copy(numSet imap.NumSet, dest string) (*imap.CopyData, error) {
	return s.inner.Copy(numSet, dest)
}
func (s *serverSession) Move(w *imapserver.MoveWriter, numSet imap.NumSet, dest string) error {
	if m, ok := s.inner.(imapserver.SessionMove); ok {
		return m.Move(w, numSet, dest)
	}
	return errors.New("MOVE not supported")
}
func (s *serverSession) Namespace() (*imap.NamespaceData, error) {
	if s.server.opts.PersonalNamespace != nil {
		return &imap.NamespaceData{
			Personal: []imap.NamespaceDescriptor{*s.server.opts.PersonalNamespace},
		}, nil
	}
	if ns, ok := s.inner.(imapserver.SessionNamespace); ok {
		return ns.Namespace()
	}
	return nil, errors.New("NAMESPACE not supported")
}

func generateTestCertificate(hostnames []string) (*x509.Certificate, *tls.Config, *x509.CertPool, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, nil, nil, err
	}
	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName: hostnames[0],
		},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		DNSNames:              hostnames,
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, nil, nil, err
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
		Certificates: []tls.Certificate{{
			Certificate: [][]byte{der},
			PrivateKey:  key,
			Leaf:        cert,
		}},
	}
	return cert, tlsCfg, pool, nil
}
