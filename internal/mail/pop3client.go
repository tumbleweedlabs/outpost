package mail

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// POP3 (RFC 1939) client. Outpost speaks only the handful of commands it
// needs, over verified TLS, STLS (RFC 2595) or a loopback Local bridge, and
// caps every reply so a hostile server cannot exhaust memory.

const (
	// pop3MaxLine caps one reply line. RFC 1939 allows 512 octets for a
	// status line; message lines are capped separately by the message limit.
	pop3MaxLine = 8 << 10
	// pop3MaxListing caps the entries a LIST or UIDL reply may hold.
	pop3MaxListing = 200_000
	// pop3IdleTimeout is how long one read may wait for the server.
	pop3IdleTimeout = 2 * time.Minute
)

// errPOP3TooLarge is returned by retr when a message is larger than the cap.
// The reply has been read to its end, so the session can carry on.
var errPOP3TooLarge = errors.New("pop3: message larger than the limit")

// pop3Error is an -ERR reply. Code is the RFC 2449/3206 response code in
// square brackets at the start of the text ("AUTH", "SYS/TEMP", "IN-USE"),
// or "" when the server sent none.
type pop3Error struct {
	Command string
	Code    string
	Text    string
}

func (e *pop3Error) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("pop3 %s: -ERR [%s] %s", e.Command, e.Code, e.Text)
	}
	return fmt.Sprintf("pop3 %s: -ERR %s", e.Command, e.Text)
}

func parsePOP3Error(cmd, rest string) *pop3Error {
	rest = strings.TrimSpace(rest)
	e := &pop3Error{Command: cmd, Text: rest}
	if strings.HasPrefix(rest, "[") {
		if end := strings.IndexByte(rest, ']'); end > 0 {
			e.Code = strings.ToUpper(rest[1:end])
			e.Text = strings.TrimSpace(rest[end+1:])
		}
	}
	return e
}

// pop3Conn is one POP3 session.
type pop3Conn struct {
	conn net.Conn
	br   *bufio.Reader
}

// pop3Listing is one message in the maildrop as LIST and UIDL describe it.
type pop3Listing struct {
	Num  int
	Size int64
	UIDL string // "" when the server has no UIDL
}

// dialPOP3 opens a POP3 session and reads the greeting. TLS is verified,
// pinned when the account pins a certificate, and STLS must succeed: a server
// that refuses it fails the dial instead of falling back to plain text.
func (s *Service) dialPOP3(ctx context.Context, cfg IMAPConnectConfig) (*pop3Conn, error) {
	host, port, err := validateEndpoint(cfg.Host, cfg.Port, cfg.Security)
	if err != nil {
		return nil, err
	}
	pinnedPEM := strings.TrimSpace(cfg.PinnedCertPEM)
	if pinnedPEM == "" {
		if pinnedPEM, err = s.resolvePinnedCertPEM(ctx, cfg); err != nil {
			return nil, err
		}
	}
	if pinnedPEM != "" && cfg.Security == SecurityLocalBridge {
		return nil, fmt.Errorf("%w: a pinned custom certificate requires TLS or STARTTLS security, not Local bridge", ErrInvalidAccount)
	}
	var pinnedTLS *tls.Config
	if pinnedPEM != "" {
		if pinnedTLS, err = TLSConfigWithPinnedCert(host, pinnedPEM); err != nil {
			return nil, err
		}
	}
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	localBridge := cfg.Security == SecurityLocalBridge

	var conn net.Conn
	switch cfg.Security {
	case SecurityTLS:
		conn, err = s.DialTLSContext(ctx, "tcp", addr, pinnedTLS)
	case SecurityLocalBridge:
		conn, err = s.DialLocalBridge(ctx, "tcp", addr)
	case SecurityStartTLS:
		policy, perr := s.OutboundPolicy(ctx)
		if perr != nil {
			return nil, fmt.Errorf("%w: %v", ErrMailConnectionFailed, perr)
		}
		conn, err = policy.DialContext(ctx, "tcp", addr)
		if err == nil {
			done := closeConnOnDone(ctx, conn)
			var tlsConn net.Conn
			tlsConn, err = pop3StartTLS(conn, policy.TLSConfig(host, pinnedTLS))
			done()
			if err != nil {
				_ = conn.Close()
				return nil, classifyDialError(err, false)
			}
			// The greeting was read before STLS; nothing said in the clear
			// is kept.
			return &pop3Conn{conn: tlsConn, br: bufio.NewReader(tlsConn)}, nil
		}
	default:
		return nil, fmt.Errorf("%w: choose TLS, STARTTLS, or Local bridge", ErrInvalidAccount)
	}
	if err != nil {
		return nil, classifyDialError(err, localBridge)
	}
	c := &pop3Conn{conn: conn, br: bufio.NewReader(conn)}
	done := closeConnOnDone(ctx, conn)
	_, err = c.status("greeting")
	done()
	if err != nil {
		_ = conn.Close()
		return nil, classifyDialError(err, localBridge)
	}
	return c, nil
}

// pop3StartTLS reads the plain-text greeting, sends STLS and upgrades the
// connection. Any refusal fails: there is no plain-text fallback.
func pop3StartTLS(conn net.Conn, cfg *tls.Config) (net.Conn, error) {
	c := &pop3Conn{conn: conn, br: bufio.NewReader(conn)}
	if _, err := c.status("greeting"); err != nil {
		return nil, err
	}
	if err := c.send("STLS"); err != nil {
		return nil, err
	}
	if _, err := c.status("STLS"); err != nil {
		return nil, fmt.Errorf("pop3: STLS refused: %w", err)
	}
	if c.br.Buffered() > 0 {
		// Bytes after the STLS reply would be read as if they had come over
		// TLS: plain-text injection.
		return nil, errors.New("pop3: server sent data after STLS")
	}
	tlsConn := tls.Client(conn, cfg)
	if err := tlsConn.Handshake(); err != nil {
		return nil, err
	}
	return tlsConn, nil
}

func (c *pop3Conn) Close() error { return c.conn.Close() }

// watch closes the connection when ctx ends, so a blocked read returns.
func (c *pop3Conn) watch(ctx context.Context) func() { return closeConnOnDone(ctx, c.conn) }

// closeConnOnDone closes conn when ctx ends, until the returned stop runs.
// Once stop returns, conn is never closed by it, so the caller may cancel
// ctx and keep using conn. (cancelConnOnDone's stop does not wait, so a
// cancel straight after it can still close the connection.)
func closeConnOnDone(ctx context.Context, conn net.Conn) func() {
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	return func() { stop() }
}

func (c *pop3Conn) send(line string) error {
	_ = c.conn.SetWriteDeadline(time.Now().Add(pop3IdleTimeout))
	_, err := io.WriteString(c.conn, line+"\r\n")
	return err
}

// readLine reads one CRLF line of at most limit bytes, without the line end.
func (c *pop3Conn) readLine(limit int) ([]byte, error) {
	_ = c.conn.SetReadDeadline(time.Now().Add(pop3IdleTimeout))
	var line []byte
	for {
		chunk, err := c.br.ReadSlice('\n')
		if len(line)+len(chunk) > limit {
			return nil, errors.New("pop3: reply line too long")
		}
		line = append(line, chunk...)
		if err == nil {
			break
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, err
		}
	}
	return bytes.TrimRight(line, "\r\n"), nil
}

// status reads a +OK / -ERR status line and returns the text after +OK.
func (c *pop3Conn) status(cmd string) (string, error) {
	line, err := c.readLine(pop3MaxLine)
	if err != nil {
		return "", err
	}
	s := string(line)
	switch {
	case strings.HasPrefix(s, "+OK"):
		return strings.TrimSpace(s[3:]), nil
	case strings.HasPrefix(s, "-ERR"):
		return "", parsePOP3Error(cmd, s[4:])
	default:
		return "", fmt.Errorf("pop3 %s: unexpected reply %q", cmd, truncate(s, 80))
	}
}

func (c *pop3Conn) cmd(cmd string, args ...string) (string, error) {
	line := cmd
	if len(args) > 0 {
		line += " " + strings.Join(args, " ")
	}
	if err := c.send(line); err != nil {
		return "", err
	}
	return c.status(cmd)
}

// login signs in with USER and PASS. The connection is TLS or a loopback
// Local bridge, so the password never crosses the network in the clear.
func (c *pop3Conn) login(username, password string) error {
	if strings.ContainsAny(username, "\r\n") || strings.ContainsAny(password, "\r\n") {
		return fmt.Errorf("%w: the username and password cannot contain line breaks", ErrInvalidAccount)
	}
	if _, err := c.cmd("USER", username); err != nil {
		return err
	}
	if err := c.send("PASS " + password); err != nil {
		return err
	}
	_, err := c.status("PASS")
	return err
}

// readMulti reads the lines of a multi-line reply up to the terminating
// ".", undoing dot-stuffing. fn sees each line with its CRLF, a line longer
// than the read buffer in several pieces; only a line's first piece can be
// the terminator or carry a stuffed dot. fn returns an error to stop keeping
// lines, but the reply is still read to its end. lineLimit, when above zero,
// caps a whole line's length.
func (c *pop3Conn) readMulti(lineLimit int, fn func(line []byte) error) error {
	var keepErr error
	lineLen := 0 // bytes of the current line already read
	for {
		_ = c.conn.SetReadDeadline(time.Now().Add(pop3IdleTimeout))
		line, err := c.br.ReadSlice('\n')
		partial := errors.Is(err, bufio.ErrBufferFull)
		if err != nil && !partial {
			return err
		}
		if lineLen == 0 {
			if !partial {
				if trimmed := bytes.TrimRight(line, "\r\n"); len(trimmed) == 1 && trimmed[0] == '.' {
					return keepErr
				}
			}
			if len(line) > 0 && line[0] == '.' {
				line = line[1:]
			}
		}
		lineLen += len(line)
		if keepErr == nil {
			if lineLimit > 0 && lineLen > lineLimit {
				keepErr = errors.New("pop3: reply line too long")
			} else {
				keepErr = fn(line)
			}
		}
		if !partial {
			lineLen = 0
		}
	}
}

// listing returns the maildrop: every message's number and size from LIST,
// and its UIDL when the server supports UIDL. noUIDL is true when it does not.
func (c *pop3Conn) listing() (msgs []pop3Listing, noUIDL bool, err error) {
	if _, err := c.cmd("LIST"); err != nil {
		return nil, false, err
	}
	index := map[int]int{}
	err = c.readMulti(pop3MaxLine, func(line []byte) error {
		if len(msgs) >= pop3MaxListing {
			return errors.New("pop3: maildrop listing too long")
		}
		f := strings.Fields(string(line))
		if len(f) < 2 {
			return fmt.Errorf("pop3 LIST: bad line %q", truncate(string(line), 80))
		}
		n, err1 := strconv.Atoi(f[0])
		size, err2 := strconv.ParseInt(f[1], 10, 64)
		if err1 != nil || err2 != nil || n < 1 || size < 0 {
			return fmt.Errorf("pop3 LIST: bad line %q", truncate(string(line), 80))
		}
		index[n] = len(msgs)
		msgs = append(msgs, pop3Listing{Num: n, Size: size})
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	if _, err := c.cmd("UIDL"); err != nil {
		var perr *pop3Error
		if errors.As(err, &perr) {
			return msgs, true, nil
		}
		return nil, false, err
	}
	byUIDL := map[string][]int{}
	err = c.readMulti(pop3MaxLine, func(line []byte) error {
		f := strings.Fields(string(line))
		if len(f) < 2 {
			return fmt.Errorf("pop3 UIDL: bad line %q", truncate(string(line), 80))
		}
		n, err := strconv.Atoi(f[0])
		i, ok := index[n]
		if err != nil || !ok || msgs[i].UIDL != "" {
			return fmt.Errorf("pop3 UIDL: bad or repeated line %q", truncate(string(line), 80))
		}
		uidl := f[1]
		// RFC 1939: 1 to 70 printable characters.
		if len(uidl) > 70 {
			return fmt.Errorf("pop3 UIDL: invalid unique ID")
		}
		msgs[i].UIDL = uidl
		byUIDL[uidl] = append(byUIDL[uidl], i)
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	// A UIDL is meant to be unique in the maildrop. One the server repeats
	// cannot tell those messages apart, so they are matched by fingerprint.
	for _, is := range byUIDL {
		if len(is) > 1 {
			for _, i := range is {
				msgs[i].UIDL = ""
			}
		}
	}
	return msgs, false, nil
}

// top returns a message's header block (TOP n 0), capped at limit bytes.
func (c *pop3Conn) top(num int, limit int64) ([]byte, error) {
	if _, err := c.cmd("TOP", strconv.Itoa(num), "0"); err != nil {
		return nil, err
	}
	return c.readBody(limit)
}

// retr downloads a whole message, at most limit bytes. A larger message
// returns errPOP3TooLarge once its reply has been read to the end.
func (c *pop3Conn) retr(num int, limit int64) ([]byte, error) {
	if _, err := c.cmd("RETR", strconv.Itoa(num)); err != nil {
		return nil, err
	}
	return c.readBody(limit)
}

func (c *pop3Conn) readBody(limit int64) ([]byte, error) {
	var buf bytes.Buffer
	err := c.readMulti(0, func(line []byte) error {
		if int64(buf.Len()+len(line)) > limit {
			buf = bytes.Buffer{}
			return errPOP3TooLarge
		}
		buf.Write(line)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (c *pop3Conn) dele(num int) error {
	_, err := c.cmd("DELE", strconv.Itoa(num))
	return err
}

// quit ends the session. The server deletes the messages marked with DELE
// only when QUIT gets +OK (RFC 1939 §6, the UPDATE state).
func (c *pop3Conn) quit() error {
	_, err := c.cmd("QUIT")
	_ = c.conn.Close()
	return err
}

// pop3TemporaryWords mark a POP3 sign-in refusal with no response code as
// temporary, on top of the shared throttleWords.
var pop3TemporaryWords = []string{"lock", "in use"}

// isPOP3SignInRefusal reports whether a failed USER/PASS means the server
// refused the saved credentials, so retrying cannot help and the account
// pauses until the User reconnects it. [AUTH] (RFC 3206) is a refusal, and
// so is an -ERR with no code whose text does not ask to try later.
// [SYS/TEMP], [SYS/PERM], [IN-USE] and [LOGIN-DELAY] are not about the
// password, and network errors are temporary.
func isPOP3SignInRefusal(err error) bool {
	var perr *pop3Error
	if !errors.As(err, &perr) {
		return false
	}
	switch perr.Code {
	case "AUTH":
		return true
	case "":
		text := strings.ToLower(perr.Text)
		// A maildrop another session holds ("maildrop already locked",
		// "mailbox in use") is temporary too.
		for _, word := range pop3TemporaryWords {
			if strings.Contains(text, word) {
				return false
			}
		}
		for _, word := range throttleWords {
			if strings.Contains(text, word) {
				return false
			}
		}
		return true
	default:
		return false
	}
}

// pop3LoginFailed turns a failed sign-in into the error the User sees. A
// refusal pauses the account, so Outpost stops trying the password until the
// User reconnects; anything else is a connection problem worth retrying.
func (s *Service) pop3LoginFailed(ctx context.Context, workspaceID, accountID, sealed string, err error, localBridge bool) error {
	if isPOP3SignInRefusal(err) {
		if accountID != "" {
			s.pauseAccountForSignIn(ctx, workspaceID, accountID, sealed, ErrMailAuthFailed.Error())
		}
		return ErrMailAuthFailed
	}
	var perr *pop3Error
	if errors.As(err, &perr) {
		return fmt.Errorf("%w: the mail server is not accepting sign-ins right now. Outpost will try again", ErrMailConnectionFailed)
	}
	if errors.Is(err, ErrInvalidAccount) {
		return err
	}
	return classifyDialError(err, localBridge)
}

// testPOP3Connection dials, signs in, counts the maildrop and quits. It
// never downloads or deletes anything.
func (s *Service) testPOP3Connection(ctx context.Context, cfg IMAPConnectConfig) (IMAPTestResult, error) {
	c, err := s.dialPOP3(ctx, cfg)
	if err != nil {
		return IMAPTestResult{}, err
	}
	defer func() { _ = c.Close() }()
	defer c.watch(ctx)()
	if err := c.login(cfg.Username, cfg.Password); err != nil {
		return IMAPTestResult{}, s.pop3LoginFailed(ctx, cfg.WorkspaceID, "", "", err, cfg.Security == SecurityLocalBridge)
	}
	if _, err := c.cmd("STAT"); err != nil {
		return IMAPTestResult{}, fmt.Errorf("%w: %v", ErrMailConnectionFailed, err)
	}
	_ = c.quit()
	// A POP3 maildrop is one mailbox.
	return IMAPTestResult{OK: true, Mailboxes: 1, Capabilities: []string{"POP3"}}, nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// TestIncomingConnection tests an unsaved account's incoming server with the
// protocol its provider preset uses: POP3 for the POP3/SMTP preset, IMAP
// otherwise.
func (s *Service) TestIncomingConnection(ctx context.Context, provider string, cfg IMAPConnectConfig) (IMAPTestResult, error) {
	if presetProtocol(provider) == protocolPOP3 {
		if strings.TrimSpace(cfg.Username) == "" || cfg.Password == "" {
			return IMAPTestResult{}, fmt.Errorf("%w: enter the POP3 username and password", ErrInvalidAccount)
		}
		return s.testPOP3Connection(ctx, cfg)
	}
	return s.testIMAPConnection(ctx, cfg, true)
}

// testSavedIncomingConnection tests a saved account's incoming server with
// its own protocol. It never pauses the account; callers decide that.
func (s *Service) testSavedIncomingConnection(ctx context.Context, cfg IMAPConnectConfig, lookupAccountPin bool) (IMAPTestResult, error) {
	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: cfg.WorkspaceID, ID: cfg.AccountID})
	if err == nil && row.Protocol == protocolPOP3 {
		if strings.TrimSpace(cfg.Username) == "" || cfg.Password == "" {
			return IMAPTestResult{}, fmt.Errorf("%w: enter the POP3 username and password", ErrInvalidAccount)
		}
		return s.testPOP3Connection(ctx, cfg)
	}
	return s.testIMAPConnection(ctx, cfg, lookupAccountPin)
}
