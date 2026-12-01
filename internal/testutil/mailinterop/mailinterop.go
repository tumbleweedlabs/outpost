// Package mailinterop runs real mail servers in Docker containers for the
// interop test tier (make test-interop): Dovecot (IMAP + POP3) and Mailpit
// (sandboxed SMTP submission). Tests that use it carry the interop build tag,
// so the lean PR suite never starts Docker containers.
//
// Every container binds only ephemeral loopback ports (127.0.0.1), uses
// throwaway test accounts, never relays mail outside the container, and is
// removed in t.Cleanup.
package mailinterop

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// DovecotImage is the pinned official Dovecot CE multi-arch (amd64/arm64) image.
	DovecotImage = "dovecot/dovecot:2.4.5@sha256:6b9904b24238f93539a54e409a0b93afe19fe03775844102a17b45a79e2d4ff5"
	// MailpitImage is the pinned official Mailpit multi-arch (amd64/arm64) image (MIT license).
	MailpitImage = "axllent/mailpit:v1.34.1@sha256:1c0beb8db617aa61841cfcbb166529a6c246f606059038e3b0bf08d609fbfb3d"

	// PublicIP is the fake public address resolved for test hostnames so
	// Outpost's outbound policy treats the test containers as public servers.
	// Nothing ever dials it: ProviderNetwork sends those connections to the
	// container's loopback ports.
	PublicIP = "93.184.216.34"

	// DefaultIMAPHost, DefaultSMTPHost, and DefaultPOP3Host are the fake
	// provider hostnames covered by the generated TLS certificate.
	DefaultIMAPHost = "imap.example.test"
	DefaultSMTPHost = "smtp.example.test"
	DefaultPOP3Host = "pop.example.test"

	dovecotIMAPContainerPort  = "31143/tcp"
	dovecotIMAPSContainerPort = "31993/tcp"
	dovecotPOP3ContainerPort  = "31110/tcp"
	dovecotPOP3SContainerPort = "31995/tcp"

	mailpitSMTPContainerPort = "1025/tcp"
	mailpitHTTPContainerPort = "8025/tcp"
)

var (
	dockerOnce sync.Once
	dockerErr  error

	imageMu     sync.Mutex
	pulledImage = map[string]bool{}
)

// ensureDocker checks that the docker CLI is available and the daemon answers.
// It fails loudly instead of skipping so an interop run with Docker stopped
// cannot look like a pass.
func ensureDocker(t testing.TB) {
	t.Helper()
	dockerOnce.Do(func() {
		if _, err := exec.LookPath("docker"); err != nil {
			dockerErr = fmt.Errorf("docker CLI not found in PATH (%w); install Docker and rerun make test-interop", err)
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, "docker", "info", "--format", "{{.ServerVersion}}").CombinedOutput()
		if err != nil {
			dockerErr = fmt.Errorf("docker daemon is not reachable (%v): %s — start Docker (e.g. colima start) and rerun make test-interop", err, strings.TrimSpace(string(out)))
		}
	})
	if dockerErr != nil {
		t.Fatal(dockerErr)
	}
}

func ensureImage(t testing.TB, image string) {
	t.Helper()
	ensureDocker(t)

	imageMu.Lock()
	defer imageMu.Unlock()
	if pulledImage[image] {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if err := exec.CommandContext(ctx, "docker", "image", "inspect", image).Run(); err != nil {
		out, pullErr := exec.CommandContext(ctx, "docker", "pull", image).CombinedOutput()
		if pullErr != nil {
			t.Fatalf("docker pull %s: %v\n%s", image, pullErr, string(out))
		}
	}
	pulledImage[image] = true
}

// CertBundle holds a fresh self-signed TLS certificate and private key for the
// test mail servers.
type CertBundle struct {
	CertPEM []byte
	KeyPEM  []byte
	RootCAs *x509.CertPool
}

// NewCertBundle generates an ECDSA self-signed certificate valid for hosts and
// loopback. It sets IsCA so it works both in ProviderNetwork.RootCAs and as a
// Mail Account PinnedCertPEM.
func NewCertBundle(t testing.TB, hosts ...string) CertBundle {
	t.Helper()
	if len(hosts) == 0 {
		hosts = []string{DefaultIMAPHost, DefaultSMTPHost, DefaultPOP3Host, "mail.example.test", "localhost"}
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate TLS key: %v", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		t.Fatalf("generate cert serial: %v", err)
	}
	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: hosts[0]},
		NotBefore:             now.Add(-24 * time.Hour),
		NotAfter:              now.Add(48 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		DNSNames:              hosts,
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("create TLS cert: %v", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatalf("marshal TLS key: %v", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(certPEM) {
		t.Fatal("append generated cert to RootCAs")
	}
	return CertBundle{CertPEM: certPEM, KeyPEM: keyPEM, RootCAs: roots}
}

func randomSuffix(t testing.TB) string {
	t.Helper()
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b[:])
}

func dockerCmd(ctx context.Context, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, "docker", args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func dockerCP(t testing.TB, src, dst string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	if out, err := dockerCmd(ctx, "cp", src, dst); err != nil {
		t.Fatalf("docker cp %s %s: %v\n%s", src, dst, err, out)
	}
}

func dockerPort(t testing.TB, containerID, containerPort string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	out, err := dockerCmd(ctx, "port", containerID, containerPort)
	if err != nil {
		t.Fatalf("docker port %s %s: %v\n%s", containerID, containerPort, err, out)
	}
	// docker port may return multiple lines (IPv4 and IPv6); take the first.
	line := strings.TrimSpace(strings.Split(out, "\n")[0])
	if line == "" {
		t.Fatalf("docker port %s %s returned empty address", containerID, containerPort)
	}
	return line
}

func registerContainerCleanup(t testing.TB, containerID, label string) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if t.Failed() {
			if logs, err := dockerCmd(ctx, "logs", containerID); err == nil {
				t.Logf("%s (%s) logs:\n%s", label, containerID[:12], logs)
			}
		}
		if out, err := dockerCmd(ctx, "rm", "-f", "-v", containerID); err != nil {
			t.Logf("cleanup docker rm -f -v %s (%s): %v\n%s", label, containerID, err, out)
		}
	})
}

// Dovecot is one running Dovecot 2.4 container providing IMAP/IMAPS and
// POP3/POP3S for throwaway test users.
type Dovecot struct {
	ContainerID string
	IMAPAddr    string // 127.0.0.1:<port> (STARTTLS)
	IMAPSAddr   string // 127.0.0.1:<port> (implicit TLS)
	POP3Addr    string // 127.0.0.1:<port> (STLS)
	POP3SAddr   string // 127.0.0.1:<port> (implicit TLS)
	Cert        CertBundle
	users       map[string]string
}

// StartDovecot starts a pinned Dovecot container with the given email->password
// accounts, configured with IMAP4rev1/IMAP4rev2, IDLE, UIDPLUS, MOVE,
// SPECIAL-USE (\Drafts, \Sent, \Archive, \Trash, \Junk), CONDSTORE, QRESYNC,
// SEARCH, and POP3 (UIDL, TOP, STLS).
func StartDovecot(t testing.TB, cert CertBundle, users map[string]string) *Dovecot {
	t.Helper()
	ensureImage(t, DovecotImage)

	dir := t.TempDir()
	var passwd strings.Builder
	userNames := make([]string, 0, len(users))
	for u := range users {
		userNames = append(userNames, u)
	}
	slices.Sort(userNames)
	for _, u := range userNames {
		fmt.Fprintf(&passwd, "%s:{PLAIN}%s::::::\n", u, users[u])
	}

	const conf = `dovecot_config_version = 2.4.3
dovecot_storage_version = 2.4.3
default_internal_user = vmail
default_internal_group = vmail
default_login_user = vmail
state_dir = /run/dovecot
log_path = /dev/stdout
protocols = imap pop3
mail_driver = maildir
mail_uid = vmail
mail_gid = vmail
mail_home = /srv/vmail/%{user | lower}
mail_path = ~/mail
mailbox_list_layout = index
mailbox_list_utf8 = yes
mail_utf8_extensions = yes
imap4rev2_enable = yes
mailbox_idle_check_interval = 1s
auth_failure_delay = 0
passdb passwd-file {
  passwd_file_path = /etc/dovecot/users
}
namespace inbox {
  inbox = yes
  separator = /
  mailbox Drafts {
    auto = subscribe
    special_use = \Drafts
  }
  mailbox Sent {
    auto = subscribe
    special_use = \Sent
  }
  mailbox Archive {
    auto = subscribe
    special_use = \Archive
  }
  mailbox Trash {
    auto = subscribe
    special_use = \Trash
  }
  mailbox Junk {
    auto = subscribe
    special_use = \Junk
  }
}
service imap-login {
  inet_listener imap {
    port = 31143
  }
  inet_listener imaps {
    port = 31993
    ssl = yes
  }
}
service pop3-login {
  inet_listener pop3 {
    port = 31110
  }
  inet_listener pop3s {
    port = 31995
    ssl = yes
  }
}
ssl_server {
  cert_file = /etc/dovecot/tls.crt
  key_file = /etc/dovecot/tls.key
}
`
	writeMode := func(name string, data []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, data, 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		return p
	}
	confPath := writeMode("dovecot.conf", []byte(conf))
	usersPath := writeMode("users", []byte(passwd.String()))
	certPath := writeMode("tls.crt", cert.CertPEM)
	keyPath := writeMode("tls.key", cert.KeyPEM)

	name := "outpost-interop-dovecot-" + randomSuffix(t)
	createCtx, cancelCreate := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancelCreate()
	containerID, err := dockerCmd(createCtx, "create",
		"--name", name,
		"--label", "outpost.interop=mail",
		"-p", "127.0.0.1::31143",
		"-p", "127.0.0.1::31993",
		"-p", "127.0.0.1::31110",
		"-p", "127.0.0.1::31995",
		DovecotImage,
	)
	if err != nil {
		t.Fatalf("docker create dovecot: %v\n%s", err, containerID)
	}
	registerContainerCleanup(t, containerID, "dovecot")

	// Use docker cp rather than host bind mounts so t.TempDir() works on both
	// Linux CI and macOS Colima (where /var/folders is not shared into the VM).
	dockerCP(t, confPath, containerID+":/etc/dovecot/dovecot.conf")
	dockerCP(t, usersPath, containerID+":/etc/dovecot/users")
	dockerCP(t, certPath, containerID+":/etc/dovecot/tls.crt")
	dockerCP(t, keyPath, containerID+":/etc/dovecot/tls.key")

	startCtx, cancelStart := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancelStart()
	if out, err := dockerCmd(startCtx, "start", containerID); err != nil {
		t.Fatalf("docker start dovecot: %v\n%s", err, out)
	}

	d := &Dovecot{
		ContainerID: containerID,
		IMAPAddr:    dockerPort(t, containerID, dovecotIMAPContainerPort),
		IMAPSAddr:   dockerPort(t, containerID, dovecotIMAPSContainerPort),
		POP3Addr:    dockerPort(t, containerID, dovecotPOP3ContainerPort),
		POP3SAddr:   dockerPort(t, containerID, dovecotPOP3SContainerPort),
		Cert:        cert,
		users:       make(map[string]string, len(users)),
	}
	for k, v := range users {
		d.users[k] = v
	}

	waitForContainerLog(t, containerID, "starting up for imap, pop3")
	waitForTLSGreeting(t, d.IMAPSAddr, DefaultIMAPHost, cert.RootCAs, "* OK")
	waitForTLSGreeting(t, d.POP3SAddr, DefaultPOP3Host, cert.RootCAs, "+OK")
	return d
}

// Mailpit is one running Mailpit container providing sandboxed SMTP submission
// (STARTTLS + AUTH) and an HTTP API for asserting submitted messages. Mailpit
// never relays mail outside the container.
type Mailpit struct {
	ContainerID string
	SMTPAddr    string // 127.0.0.1:<port> (STARTTLS)
	APIURL      string // http://127.0.0.1:<port>
	Cert        CertBundle
}

// StartMailpit starts a pinned Mailpit container requiring STARTTLS and SMTP
// authentication for users (email->password).
func StartMailpit(t testing.TB, cert CertBundle, users map[string]string) *Mailpit {
	t.Helper()
	ensureImage(t, MailpitImage)

	dir := t.TempDir()
	var authBuf strings.Builder
	userNames := make([]string, 0, len(users))
	for u := range users {
		userNames = append(userNames, u)
	}
	slices.Sort(userNames)
	for _, u := range userNames {
		fmt.Fprintf(&authBuf, "%s:%s\n", u, users[u])
	}
	writeMode := func(name string, data []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, data, 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		return p
	}
	authPath := writeMode("smtp-auth", []byte(authBuf.String()))
	certPath := writeMode("tls.crt", cert.CertPEM)
	keyPath := writeMode("tls.key", cert.KeyPEM)

	name := "outpost-interop-mailpit-" + randomSuffix(t)
	createCtx, cancelCreate := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancelCreate()
	containerID, err := dockerCmd(createCtx, "create",
		"--name", name,
		"--label", "outpost.interop=mail",
		"-p", "127.0.0.1::1025",
		"-p", "127.0.0.1::8025",
		MailpitImage,
		"--smtp", "0.0.0.0:1025",
		"--listen", "0.0.0.0:8025",
		"--smtp-auth-file", "/tmp/smtp-auth",
		"--smtp-tls-cert", "/tmp/tls.crt",
		"--smtp-tls-key", "/tmp/tls.key",
		"--smtp-require-starttls",
		"--smtp-disable-rdns",
	)
	if err != nil {
		t.Fatalf("docker create mailpit: %v\n%s", err, containerID)
	}
	registerContainerCleanup(t, containerID, "mailpit")

	dockerCP(t, authPath, containerID+":/tmp/smtp-auth")
	dockerCP(t, certPath, containerID+":/tmp/tls.crt")
	dockerCP(t, keyPath, containerID+":/tmp/tls.key")

	startCtx, cancelStart := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancelStart()
	if out, err := dockerCmd(startCtx, "start", containerID); err != nil {
		t.Fatalf("docker start mailpit: %v\n%s", err, out)
	}

	m := &Mailpit{
		ContainerID: containerID,
		SMTPAddr:    dockerPort(t, containerID, mailpitSMTPContainerPort),
		APIURL:      "http://" + dockerPort(t, containerID, mailpitHTTPContainerPort),
		Cert:        cert,
	}
	waitForHTTPReady(t, m.APIURL+"/readyz")
	waitForPlainGreeting(t, m.SMTPAddr, "220 ")
	return m
}

// Stack bundles a Dovecot container and an optional Mailpit container sharing
// one TLS certificate and one Outpost outbound.Network.
type Stack struct {
	Cert    CertBundle
	Dovecot *Dovecot
	Mailpit *Mailpit
}

// StartStack starts Dovecot and (when withSMTP is true) Mailpit with one shared
// certificate and the given throwaway email->password users.
func StartStack(t testing.TB, users map[string]string, withSMTP bool) *Stack {
	t.Helper()
	cert := NewCertBundle(t)
	s := &Stack{
		Cert:    cert,
		Dovecot: StartDovecot(t, cert, users),
	}
	if withSMTP {
		s.Mailpit = StartMailpit(t, cert, users)
	}
	return s
}

// ProviderNetwork returns an outbound.Network that resolves only the test mail
// hostnames to PublicIP and routes their standard mail ports (993, 143, 995,
// 110, 587) to the containers' loopback ports. Any other destination is refused,
// so tests can never contact a real mail server.
func (s *Stack) ProviderNetwork(trustCert bool, hosts ...string) outbound.Network {
	if len(hosts) == 0 {
		hosts = []string{DefaultIMAPHost, DefaultSMTPHost, DefaultPOP3Host}
	}
	allowed := make(map[string]struct{}, len(hosts))
	for _, h := range hosts {
		h = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(h), "."))
		if h != "" {
			allowed[h] = struct{}{}
		}
	}
	var roots *x509.CertPool
	if trustCert {
		roots = s.Cert.RootCAs
	}
	return outbound.Network{
		RootCAs: roots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			norm := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
			if _, ok := allowed[norm]; ok {
				return []netip.Addr{netip.MustParseAddr(PublicIP)}, nil
			}
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			if host != PublicIP {
				return nil, fmt.Errorf("mailinterop: refused dial to %s", address)
			}
			var target string
			switch port {
			case "993":
				target = s.Dovecot.IMAPSAddr
			case "143":
				target = s.Dovecot.IMAPAddr
			case "995":
				target = s.Dovecot.POP3SAddr
			case "110":
				target = s.Dovecot.POP3Addr
			case "587":
				if s.Mailpit == nil {
					return nil, fmt.Errorf("mailinterop: SMTP port 587 requested without Mailpit running")
				}
				target = s.Mailpit.SMTPAddr
			default:
				return nil, fmt.Errorf("mailinterop: unexpected port %s on %s", port, host)
			}
			return (&net.Dialer{}).DialContext(ctx, network, target)
		},
	}
}

// StoredMessage is a message inspected directly on Dovecot via an independent
// IMAP client.
type StoredMessage struct {
	UID     imap.UID
	Flags   []imap.Flag
	Subject string
	Raw     []byte
}

// DialIMAP opens an independent verified TLS IMAP session to Dovecot logged in
// as user, acting as another mail client for seeding and assertions. The
// connection is closed in t.Cleanup; callers that only need a short operation
// should use the helper methods on Dovecot, which close immediately.
func (d *Dovecot) DialIMAP(t testing.TB, user string) *imapclient.Client {
	t.Helper()
	c := d.openIMAP(t, user)
	t.Cleanup(func() {
		_ = c.Logout().Wait()
		_ = c.Close()
	})
	return c
}

func (d *Dovecot) openIMAP(t testing.TB, user string) *imapclient.Client {
	t.Helper()
	pass, ok := d.users[user]
	if !ok {
		t.Fatalf("mailinterop: unknown dovecot user %q", user)
	}
	rawConn, err := tls.DialWithDialer(&net.Dialer{Timeout: 10 * time.Second}, "tcp", d.IMAPSAddr, &tls.Config{
		MinVersion: tls.VersionTLS12,
		ServerName: DefaultIMAPHost,
		RootCAs:    d.Cert.RootCAs,
	})
	if err != nil {
		t.Fatalf("dovecot DialTLS %s: %v", d.IMAPSAddr, err)
	}
	// Strip IMAP4rev2 from dual IMAP4rev1/IMAP4rev2 CAPABILITY lines so
	// go-imap/v2 stays in mUTF-7 mode and handles both '&' and non-ASCII
	// mailbox names cleanly on Dovecot 2.4.
	c := imapclient.New(&imapRev1Conn{Conn: rawConn, br: bufio.NewReader(rawConn)}, nil)
	if err := c.Login(user, pass).Wait(); err != nil {
		_ = c.Close()
		t.Fatalf("dovecot LOGIN %s: %v", user, err)
	}
	return c
}

// imapRev1Conn strips IMAP4rev2 from CAPABILITY responses that also advertise
// IMAP4rev1, matching Outpost's imapWire workaround for go-imap/v2.
type imapRev1Conn struct {
	net.Conn
	br  *bufio.Reader
	out []byte
}

func (c *imapRev1Conn) Read(p []byte) (int, error) {
	for len(c.out) == 0 {
		line, err := c.br.ReadBytes('\n')
		if len(line) > 0 {
			if bytes.Contains(line, []byte("IMAP4rev1")) && bytes.Contains(line, []byte("IMAP4rev2")) && bytes.Contains(bytes.ToUpper(line), []byte("CAPABILITY")) {
				line = bytes.Replace(line, []byte(" IMAP4rev2"), nil, 1)
			}
			c.out = append(c.out, line...)
		}
		if err != nil {
			if len(c.out) > 0 {
				break
			}
			return 0, err
		}
	}
	n := copy(p, c.out)
	c.out = c.out[n:]
	return n, nil
}

func (d *Dovecot) withIMAP(t testing.TB, user string, fn func(c *imapclient.Client)) {
	t.Helper()
	c := d.openIMAP(t, user)
	defer func() {
		_ = c.Logout().Wait()
		_ = c.Close()
	}()
	fn(c)
}

// SeedMessage builds a minimal RFC 5322 plain-text message.
func SeedMessage(from, to, subject, body string, date time.Time, msgID string) []byte {
	if date.IsZero() {
		date = time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC)
	}
	if msgID == "" {
		msgID = fmt.Sprintf("<%d.%s@seed.example.test>", date.UnixNano(), strings.Map(func(r rune) rune {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
				return r
			}
			return '-'
		}, subject))
	}
	lines := []string{
		"From: " + from,
		"To: " + to,
		"Subject: " + subject,
		"Date: " + date.UTC().Format(time.RFC1123Z),
		"Message-ID: " + msgID,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		body,
		"",
	}
	return []byte(strings.Join(lines, "\r\n"))
}

// AppendMessage appends raw to mailbox as user on Dovecot and returns the
// assigned UID (via UIDPLUS APPENDUID).
func (d *Dovecot) AppendMessage(t testing.TB, user, mailbox string, raw []byte, internalDate time.Time, flags ...imap.Flag) imap.UID {
	t.Helper()
	var uid imap.UID
	d.withIMAP(t, user, func(c *imapclient.Client) {
		opts := &imap.AppendOptions{Flags: flags}
		if !internalDate.IsZero() {
			opts.Time = internalDate.UTC()
		}
		cmd := c.Append(mailbox, int64(len(raw)), opts)
		if _, err := cmd.Write(raw); err != nil {
			t.Fatalf("dovecot APPEND write %s: %v", mailbox, err)
		}
		if err := cmd.Close(); err != nil {
			t.Fatalf("dovecot APPEND close %s: %v", mailbox, err)
		}
		data, err := cmd.Wait()
		if err != nil {
			t.Fatalf("dovecot APPEND wait %s: %v", mailbox, err)
		}
		uid = data.UID
	})
	return uid
}

// CreateMailbox creates a mailbox on Dovecot as user.
func (d *Dovecot) CreateMailbox(t testing.TB, user, mailbox string) {
	t.Helper()
	d.withIMAP(t, user, func(c *imapclient.Client) {
		if err := c.Create(mailbox, nil).Wait(); err != nil {
			t.Fatalf("dovecot CREATE %q: %v", mailbox, err)
		}
	})
}

// RenameMailbox renames a mailbox on Dovecot as another mail client would.
func (d *Dovecot) RenameMailbox(t testing.TB, user, oldName, newName string) {
	t.Helper()
	d.withIMAP(t, user, func(c *imapclient.Client) {
		if err := c.Rename(oldName, newName, nil).Wait(); err != nil {
			t.Fatalf("dovecot RENAME %q -> %q: %v", oldName, newName, err)
		}
	})
}

// DeleteMailbox deletes a mailbox on Dovecot as another mail client would.
func (d *Dovecot) DeleteMailbox(t testing.TB, user, mailbox string) {
	t.Helper()
	d.withIMAP(t, user, func(c *imapclient.Client) {
		if err := c.Delete(mailbox).Wait(); err != nil {
			t.Fatalf("dovecot DELETE %q: %v", mailbox, err)
		}
	})
}

// Mailboxes returns the sorted list of mailbox names on Dovecot for user.
func (d *Dovecot) Mailboxes(t testing.TB, user string) []string {
	t.Helper()
	var names []string
	d.withIMAP(t, user, func(c *imapclient.Client) {
		list, err := c.List("", "*", nil).Collect()
		if err != nil {
			t.Fatalf("dovecot LIST: %v", err)
		}
		names = make([]string, 0, len(list))
		for _, m := range list {
			names = append(names, m.Mailbox)
		}
	})
	slices.Sort(names)
	return names
}

// Messages fetches all messages currently in mailbox on Dovecot for user
// (without marking them \Seen, using BODY.PEEK[]).
func (d *Dovecot) Messages(t testing.TB, user, mailbox string) []StoredMessage {
	t.Helper()
	var out []StoredMessage
	d.withIMAP(t, user, func(c *imapclient.Client) {
		sel, err := c.Select(mailbox, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			t.Fatalf("dovecot SELECT %q: %v", mailbox, err)
		}
		if sel.NumMessages == 0 {
			return
		}
		var seq imap.SeqSet
		seq.AddRange(1, sel.NumMessages)
		bodySection := &imap.FetchItemBodySection{Peek: true}
		buffers, err := c.Fetch(seq, &imap.FetchOptions{
			UID:         true,
			Flags:       true,
			Envelope:    true,
			BodySection: []*imap.FetchItemBodySection{bodySection},
		}).Collect()
		if err != nil {
			t.Fatalf("dovecot FETCH %q: %v", mailbox, err)
		}
		out = make([]StoredMessage, 0, len(buffers))
		for _, buf := range buffers {
			var subj string
			if buf.Envelope != nil {
				subj = buf.Envelope.Subject
			}
			out = append(out, StoredMessage{
				UID:     buf.UID,
				Flags:   slices.Clone(buf.Flags),
				Subject: subj,
				Raw:     buf.FindBodySection(bodySection),
			})
		}
	})
	return out
}

// SetFlags modifies flags on uid in mailbox on Dovecot as another device.
func (d *Dovecot) SetFlags(t testing.TB, user, mailbox string, uid imap.UID, op imap.StoreFlagsOp, flags ...imap.Flag) {
	t.Helper()
	d.withIMAP(t, user, func(c *imapclient.Client) {
		if _, err := c.Select(mailbox, nil).Wait(); err != nil {
			t.Fatalf("dovecot SELECT %q: %v", mailbox, err)
		}
		var set imap.UIDSet
		set.AddNum(uid)
		if err := c.Store(set, &imap.StoreFlags{Op: op, Silent: true, Flags: flags}, nil).Close(); err != nil {
			t.Fatalf("dovecot UID STORE %q uid=%d: %v", mailbox, uid, err)
		}
	})
}

// Expunge marks uids \Deleted and runs UID EXPUNGE in mailbox on Dovecot.
func (d *Dovecot) Expunge(t testing.TB, user, mailbox string, uids ...imap.UID) {
	t.Helper()
	d.withIMAP(t, user, func(c *imapclient.Client) {
		if _, err := c.Select(mailbox, nil).Wait(); err != nil {
			t.Fatalf("dovecot SELECT %q: %v", mailbox, err)
		}
		var set imap.UIDSet
		for _, uid := range uids {
			set.AddNum(uid)
		}
		if err := c.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
			t.Fatalf("dovecot UID STORE \\Deleted %q: %v", mailbox, err)
		}
		if err := c.UIDExpunge(set).Close(); err != nil {
			t.Fatalf("dovecot UID EXPUNGE %q: %v", mailbox, err)
		}
	})
}

// WaitIMAPSession waits until Dovecot reports at least one active IMAP session
// for user (via doveadm who), so IDLE tests do not rely on sleeps.
func (d *Dovecot) WaitIMAPSession(t testing.TB, user string) {
	t.Helper()
	waitProbe(t, "active Dovecot IMAP session for "+user, func(ctx context.Context) error {
		out, err := dockerCmd(ctx, "exec", d.ContainerID, "/dovecot/bin/doveadm", "who", "-1", user)
		if err != nil {
			return fmt.Errorf("doveadm who: %w (%s)", err, out)
		}
		for _, line := range strings.Split(out, "\n") {
			fields := strings.Fields(line)
			if len(fields) >= 2 && fields[0] == user && fields[1] == "imap" {
				return nil
			}
		}
		return fmt.Errorf("no active imap session for %s yet (doveadm who=%q)", user, out)
	})
}

// POP3UIDLs connects directly to Dovecot over POP3S, authenticates as user,
// runs UIDL, and returns the UIDLs currently on the server.
func (d *Dovecot) POP3UIDLs(t testing.TB, user string) []string {
	t.Helper()
	pass, ok := d.users[user]
	if !ok {
		t.Fatalf("mailinterop: unknown dovecot user %q", user)
	}
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 10 * time.Second}, "tcp", d.POP3SAddr, &tls.Config{
		MinVersion: tls.VersionTLS12,
		ServerName: DefaultPOP3Host,
		RootCAs:    d.Cert.RootCAs,
	})
	if err != nil {
		t.Fatalf("dovecot POP3S dial: %v", err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	br := bufio.NewReader(conn)
	readLine := func() string {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("dovecot POP3S read: %v", err)
		}
		return strings.TrimRight(line, "\r\n")
	}
	cmd := func(c string) string {
		if _, err := io.WriteString(conn, c+"\r\n"); err != nil {
			t.Fatalf("dovecot POP3S write %q: %v", c, err)
		}
		resp := readLine()
		if !strings.HasPrefix(resp, "+OK") {
			t.Fatalf("dovecot POP3S %q failed: %s", c, resp)
		}
		return resp
	}
	if greet := readLine(); !strings.HasPrefix(greet, "+OK") {
		t.Fatalf("dovecot POP3S greeting: %s", greet)
	}
	cmd("USER " + user)
	cmd("PASS " + pass)
	cmd("UIDL")
	var uidls []string
	for {
		line := readLine()
		if line == "." {
			break
		}
		fields := strings.Fields(line)
		if len(fields) >= 2 {
			uidls = append(uidls, fields[1])
		}
	}
	cmd("QUIT")
	return uidls
}

// MailpitAddress is one email address returned by Mailpit's HTTP API.
type MailpitAddress struct {
	Name    string `json:"Name"`
	Address string `json:"Address"`
}

// MailpitMessage is one captured SMTP submission returned by Mailpit's API.
type MailpitMessage struct {
	ID        string           `json:"ID"`
	MessageID string           `json:"MessageID"`
	From      MailpitAddress   `json:"From"`
	To        []MailpitAddress `json:"To"`
	Cc        []MailpitAddress `json:"Cc"`
	Bcc       []MailpitAddress `json:"Bcc"`
	Subject   string           `json:"Subject"`
	Snippet   string           `json:"Snippet"`
	Username  string           `json:"Username"`
}

// Messages queries Mailpit's HTTP API for all captured SMTP submissions.
func (m *Mailpit) Messages(t testing.TB) []MailpitMessage {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, m.APIURL+"/api/v1/messages", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("mailpit GET /api/v1/messages: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("mailpit GET /api/v1/messages HTTP %d: %s", resp.StatusCode, string(body))
	}
	var payload struct {
		Messages []MailpitMessage `json:"messages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode mailpit messages: %v", err)
	}
	return payload.Messages
}

// RawMessage downloads the exact RFC 5322 raw bytes of one Mailpit message.
func (m *Mailpit) RawMessage(t testing.TB, id string) string {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, m.APIURL+"/api/v1/message/"+id+"/raw", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("mailpit GET raw %s: %v", id, err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("mailpit GET raw %s HTTP %d: %s", id, resp.StatusCode, string(body))
	}
	return string(body)
}

// waitForContainerLog follows docker logs until marker appears or the container
// exits, matching davinterop's startup wait pattern and bounded by t.Context().
func waitForContainerLog(t testing.TB, containerID, marker string) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	cmd := exec.CommandContext(ctx, "docker", "logs", "-f", containerID)
	pr, pw := io.Pipe()
	cmd.Stdout = pw
	cmd.Stderr = pw
	if err := cmd.Start(); err != nil {
		t.Fatalf("docker logs -f %s: %v", containerID, err)
	}

	var buf bytes.Buffer
	found := make(chan struct{})
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		scanner := bufio.NewScanner(pr)
		scanner.Buffer(make([]byte, 0, 16<<10), 256<<10)
		for scanner.Scan() {
			line := scanner.Text()
			buf.WriteString(line)
			buf.WriteByte('\n')
			if strings.Contains(line, marker) {
				close(found)
				return
			}
		}
	}()

	cmdDone := make(chan error, 1)
	go func() {
		err := cmd.Wait()
		_ = pw.Close()
		cmdDone <- err
	}()

	select {
	case <-found:
		cancel()
		_ = pr.Close()
		<-cmdDone
		<-scanDone
	case err := <-cmdDone:
		_ = pr.Close()
		<-scanDone
		t.Fatalf("container %s exited before %q appeared (%v):\n%s", containerID[:12], marker, err, buf.String())
	case <-ctx.Done():
		cancel()
		_ = pr.Close()
		<-cmdDone
		<-scanDone
		t.Fatalf("container %s did not log %q before timeout (%v):\n%s", containerID[:12], marker, ctx.Err(), buf.String())
	}
}

func waitForTLSGreeting(t testing.TB, addr, serverName string, roots *x509.CertPool, prefix string) {
	t.Helper()
	waitProbe(t, "TLS greeting "+prefix+" on "+addr, func(ctx context.Context) error {
		d := &tls.Dialer{
			NetDialer: &net.Dialer{Timeout: 2 * time.Second},
			Config: &tls.Config{
				MinVersion: tls.VersionTLS12,
				ServerName: serverName,
				RootCAs:    roots,
			},
		}
		conn, err := d.DialContext(ctx, "tcp", addr)
		if err != nil {
			return err
		}
		defer func() { _ = conn.Close() }()
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		line, err := bufio.NewReader(conn).ReadString('\n')
		if err != nil {
			return err
		}
		if !strings.HasPrefix(line, prefix) {
			return fmt.Errorf("unexpected greeting %q", strings.TrimSpace(line))
		}
		return nil
	})
}

func waitForPlainGreeting(t testing.TB, addr, prefix string) {
	t.Helper()
	waitProbe(t, "greeting "+prefix+" on "+addr, func(ctx context.Context) error {
		conn, err := (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "tcp", addr)
		if err != nil {
			return err
		}
		defer func() { _ = conn.Close() }()
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		line, err := bufio.NewReader(conn).ReadString('\n')
		if err != nil {
			return err
		}
		if !strings.HasPrefix(line, prefix) {
			return fmt.Errorf("unexpected greeting %q", strings.TrimSpace(line))
		}
		return nil
	})
}

func waitForHTTPReady(t testing.TB, url string) {
	t.Helper()
	client := &http.Client{Timeout: 2 * time.Second}
	waitProbe(t, "HTTP 200 on "+url, func(ctx context.Context) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		return nil
	})
}

// waitProbe retries a container readiness probe until it succeeds or t.Context() ends.
func waitProbe(t testing.TB, desc string, probe func(context.Context) error) {
	t.Helper()
	ctx := t.Context()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	var lastErr error
	for {
		if err := probe(ctx); err == nil {
			return
		} else {
			lastErr = err
		}
		select {
		case <-ctx.Done():
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				t.Fatalf("readiness probe (%s) timed out: %v", desc, lastErr)
			}
			t.Fatalf("readiness probe (%s) cancelled: %v (last error: %v)", desc, ctx.Err(), lastErr)
		case <-ticker.C:
		}
	}
}
