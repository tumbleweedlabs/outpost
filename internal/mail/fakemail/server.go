// Package fakemail provides an in-process fake mail server built on
// github.com/emersion/go-imap/v2/imapserver/imapmemserver for Go harness tests
// and the standalone Playwright test server (cmd/outpost-fakemail).
//
// Later Phase 3 tickets extend Server with POP3 and SMTP listeners sharing the
// same accounts and in-memory mailboxes.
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
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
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
type Options struct {
	Hostnames      []string
	EnablePlain    bool
	EnableStartTLS bool
	EnableTLS      bool
	ListenAddr     string
	Logger         imapserver.Logger
}

// Server hosts an in-memory IMAP server reachable over plain TCP (Local
// bridge), STARTTLS, and/or implicit TLS.
type Server struct {
	mem     *imapmemserver.Server
	tlsCfg  *tls.Config
	cert    *x509.Certificate
	rootCAs *x509.CertPool

	mu       sync.RWMutex
	accounts map[string]*Account
	servers  []*imapserver.Server
	wg       sync.WaitGroup
	closed   bool

	plainAddr    string
	startTLSAddr string
	tlsAddr      string
}

// Account is one mailbox user on a Server, with helpers for seeding mailboxes
// and simulating changes made from another mail client.
type Account struct {
	server   *Server
	username string
	password string
	user     *imapmemserver.User

	mu         sync.RWMutex
	specialUse map[string][]imap.MailboxAttr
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
		mem:      imapmemserver.New(),
		accounts: make(map[string]*Account),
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
		imap.CapIMAP4rev1:     {},
		imap.CapIMAP4rev2:     {},
		imap.CapIdle:          {},
		imap.CapMove:          {},
		imap.CapUIDPlus:       {},
		imap.CapListExtended:  {},
		imap.CapListStatus:    {},
		imap.CapNamespace:     {},
		imap.CapStatusSize:    {},
		imap.CapSpecialUse:    {},
		imap.CapCreateSpecialUse: {},
	}

	newSession := func(_ *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
		return &serverSession{server: s, inner: s.mem.NewSession()}, nil, nil
	}

	startListener := func(srv *imapserver.Server, ln net.Listener) {
		s.servers = append(s.servers, srv)
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			_ = srv.Serve(ln)
		}()
	}

	if opts.EnablePlain {
		ln, err := net.Listen("tcp", opts.ListenAddr)
		if err != nil {
			_ = s.Close()
			return nil, fmt.Errorf("fakemail: listen plain: %w", err)
		}
		s.plainAddr = ln.Addr().String()
		srv := imapserver.New(&imapserver.Options{
			NewSession:   newSession,
			Caps:         caps,
			Logger:       logger,
			InsecureAuth: true,
		})
		startListener(srv, ln)
	}

	if opts.EnableStartTLS {
		ln, err := net.Listen("tcp", opts.ListenAddr)
		if err != nil {
			_ = s.Close()
			return nil, fmt.Errorf("fakemail: listen starttls: %w", err)
		}
		s.startTLSAddr = ln.Addr().String()
		srv := imapserver.New(&imapserver.Options{
			NewSession:   newSession,
			Caps:         caps,
			Logger:       logger,
			TLSConfig:    s.tlsCfg.Clone(),
			InsecureAuth: false,
		})
		startListener(srv, ln)
	}

	if opts.EnableTLS {
		rawLn, err := net.Listen("tcp", opts.ListenAddr)
		if err != nil {
			_ = s.Close()
			return nil, fmt.Errorf("fakemail: listen tls: %w", err)
		}
		s.tlsAddr = rawLn.Addr().String()
		tlsLn := tls.NewListener(rawLn, s.tlsCfg.Clone())
		srv := imapserver.New(&imapserver.Options{
			NewSession:   newSession,
			Caps:         caps,
			Logger:       logger,
			InsecureAuth: true, // Connection is already wrapped in implicit TLS.
		})
		startListener(srv, tlsLn)
	}

	return s, nil
}

// Close shuts down every IMAP listener and waits for active serve goroutines.
func (s *Server) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	servers := append([]*imapserver.Server(nil), s.servers...)
	s.mu.Unlock()

	var firstErr error
	for _, srv := range servers {
		if err := srv.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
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
// listener, and any other port (including loopback dials) to the plain listener.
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
				if address == s.plainAddr || address == s.startTLSAddr || address == s.tlsAddr {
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
		password:   password,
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

// Password returns the account's password.
func (a *Account) Password() string { return a.password }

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

	var opts []DeliverOption
	if len(msg.Flags) > 0 {
		opts = append(opts, WithFlags(msg.Flags...))
	}
	if !msg.Date.IsZero() {
		opts = append(opts, WithInternalDate(msg.Date))
	}
	return a.Deliver(mailbox, buf.Bytes(), opts...)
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
	return sess.Store(nil, uidSet, &imap.StoreFlags{
		Op:     op,
		Silent: true,
		Flags:  flags,
	}, nil)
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

// MessageFlags returns the current IMAP flags stored on the server for uid in
// mailbox without modifying \Seen.
func (a *Account) MessageFlags(mailbox string, uid imap.UID) ([]imap.Flag, error) {
	if mailbox == "" {
		mailbox = "INBOX"
	}
	var (
		client *imapclient.Client
		err    error
	)
	switch {
	case a.server.plainAddr != "":
		conn, derr := net.Dial("tcp", a.server.plainAddr)
		if derr != nil {
			return nil, derr
		}
		client = imapclient.New(conn, nil)
	case a.server.tlsAddr != "":
		conn, derr := tls.Dial("tcp", a.server.tlsAddr, &tls.Config{
			RootCAs:    a.server.rootCAs,
			ServerName: "localhost",
			MinVersion: tls.VersionTLS12,
		})
		if derr != nil {
			return nil, derr
		}
		client = imapclient.New(conn, nil)
	default:
		return nil, errors.New("fakemail: no plain or TLS listener enabled for flag inspection")
	}
	defer func() { _ = client.Close() }()

	if err = client.Login(a.username, a.password).Wait(); err != nil {
		return nil, err
	}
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
}

func (s *serverSession) Close() error { return s.inner.Close() }

func (s *serverSession) Login(username, password string) error {
	if err := s.inner.Login(username, password); err != nil {
		return err
	}
	s.acct = s.server.Account(username)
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

func (s *serverSession) Delete(mailbox string) error { return s.inner.Delete(mailbox) }
func (s *serverSession) Rename(mailbox, newName string, options *imap.RenameOptions) error {
	return s.inner.Rename(mailbox, newName, options)
}
func (s *serverSession) Subscribe(mailbox string) error   { return s.inner.Subscribe(mailbox) }
func (s *serverSession) Unsubscribe(mailbox string) error { return s.inner.Unsubscribe(mailbox) }

func (s *serverSession) List(w *imapserver.ListWriter, ref string, patterns []string, options *imap.ListOptions) error {
	return s.inner.List(w, ref, patterns, options)
}

func (s *serverSession) Status(mailbox string, options *imap.StatusOptions) (*imap.StatusData, error) {
	return s.inner.Status(mailbox, options)
}
func (s *serverSession) Append(mailbox string, r imap.LiteralReader, options *imap.AppendOptions) (*imap.AppendData, error) {
	return s.inner.Append(mailbox, r, options)
}
func (s *serverSession) Poll(w *imapserver.UpdateWriter, allowExpunge bool) error {
	return s.inner.Poll(w, allowExpunge)
}
func (s *serverSession) Idle(w *imapserver.UpdateWriter, stop <-chan struct{}) error {
	return s.inner.Idle(w, stop)
}
func (s *serverSession) Unselect() error {
	if u, ok := s.inner.(imapserver.SessionIMAP4rev2); ok {
		return u.Unselect()
	}
	return nil
}
func (s *serverSession) Expunge(w *imapserver.ExpungeWriter, uids *imap.UIDSet) error {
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
