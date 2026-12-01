package fakemail

import (
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
)

// SMTPMessage is one message the fake SMTP server accepted.
type SMTPMessage struct {
	// Username is the account that authenticated the submission.
	Username string
	From     string
	To       []string
	// Data is the exact bytes received after DATA, with CRLF line endings.
	Data []byte
	// TLS reports whether the session was encrypted (implicit TLS or STARTTLS).
	TLS bool
}

// SMTPFailure makes the fake SMTP server reject submissions, for retry tests.
type SMTPFailure struct {
	// Stage is "mail", "rcpt" or "data": the command that fails. "drop" takes
	// the message, then cuts the connection before replying, as a server that
	// queued it and lost the link would.
	Stage   string
	Code    int
	Message string
}

// smtpState holds the fake SMTP listeners and what they received. It shares
// the Server's accounts (for AUTH) and certificate (for TLS and STARTTLS).
type smtpState struct {
	servers []*smtp.Server

	mu       sync.Mutex
	received []SMTPMessage
	changed  chan struct{}
	failures []SMTPFailure

	plainAddr    string
	startTLSAddr string
	tlsAddr      string
}

// SMTPPlainAddr returns the host:port of the plain SMTP listener (Local bridge).
func (s *Server) SMTPPlainAddr() string { return s.smtp.plainAddr }

// SMTPStartTLSAddr returns the host:port of the SMTP STARTTLS listener.
func (s *Server) SMTPStartTLSAddr() string { return s.smtp.startTLSAddr }

// SMTPTLSAddr returns the host:port of the implicit TLS SMTP listener.
func (s *Server) SMTPTLSAddr() string { return s.smtp.tlsAddr }

// SMTPMessages returns a copy of every message accepted so far, oldest first.
func (s *Server) SMTPMessages() []SMTPMessage {
	s.smtp.mu.Lock()
	defer s.smtp.mu.Unlock()
	out := make([]SMTPMessage, len(s.smtp.received))
	for i, m := range s.smtp.received {
		m.To = append([]string(nil), m.To...)
		m.Data = bytes.Clone(m.Data)
		out[i] = m
	}
	return out
}

// WaitSMTPMessages blocks until at least n messages were accepted or ctx ends.
func (s *Server) WaitSMTPMessages(ctx context.Context, n int) ([]SMTPMessage, error) {
	for {
		s.smtp.mu.Lock()
		count := len(s.smtp.received)
		changed := s.smtp.changed
		s.smtp.mu.Unlock()
		if count >= n {
			return s.SMTPMessages(), nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return nil, fmt.Errorf("fakemail: waiting for %d SMTP messages, have %d: %w", n, count, ctx.Err())
		}
	}
}

// FailSMTP queues failures: each submission takes the next one off the queue
// and fails at its stage with its code. Codes 4xx are temporary, 5xx permanent.
func (s *Server) FailSMTP(failures ...SMTPFailure) {
	s.smtp.mu.Lock()
	defer s.smtp.mu.Unlock()
	s.smtp.failures = append(s.smtp.failures, failures...)
}

func (s *Server) startSMTP() error {
	s.smtp.changed = make(chan struct{})
	listen := func(mode listenerMode, addr *string) error {
		bind := s.opts.ListenAddr
		if host, _, err := net.SplitHostPort(bind); err == nil {
			bind = net.JoinHostPort(host, "0")
		}
		if mode == modePlain && s.opts.SMTPListenAddr != "" {
			bind = s.opts.SMTPListenAddr
		}
		ln, err := net.Listen("tcp", bind)
		if err != nil {
			return err
		}
		*addr = ln.Addr().String()
		srv := smtp.NewServer(smtp.BackendFunc(func(c *smtp.Conn) (smtp.Session, error) {
			return &smtpSession{server: s, conn: c}, nil
		}))
		srv.Domain = "mail.example.test"
		srv.MaxMessageBytes = 50 << 20
		if s.opts.SMTPMaxMessageBytes > 0 {
			srv.MaxMessageBytes = s.opts.SMTPMaxMessageBytes
		}
		srv.MaxRecipients = 500
		srv.ReadTimeout = time.Minute
		srv.WriteTimeout = time.Minute
		srv.ErrorLog = discardLogger{}
		switch mode {
		case modePlain:
			srv.AllowInsecureAuth = true
		case modeStartTLS:
			srv.TLSConfig = s.tlsCfg.Clone()
		case modeImplicitTLS:
			ln = tls.NewListener(ln, s.tlsCfg.Clone())
		}
		s.smtp.servers = append(s.smtp.servers, srv)
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			_ = srv.Serve(ln)
		}()
		return nil
	}
	if s.opts.EnablePlain {
		if err := listen(modePlain, &s.smtp.plainAddr); err != nil {
			return fmt.Errorf("fakemail: listen smtp plain: %w", err)
		}
	}
	if s.opts.EnableStartTLS {
		if err := listen(modeStartTLS, &s.smtp.startTLSAddr); err != nil {
			return fmt.Errorf("fakemail: listen smtp starttls: %w", err)
		}
	}
	if s.opts.EnableTLS {
		if err := listen(modeImplicitTLS, &s.smtp.tlsAddr); err != nil {
			return fmt.Errorf("fakemail: listen smtp tls: %w", err)
		}
	}
	return nil
}

func (s *Server) closeSMTP() {
	for _, srv := range s.smtp.servers {
		_ = srv.Close()
	}
}

func (s *Server) takeSMTPFailure(stage string) error {
	s.smtp.mu.Lock()
	defer s.smtp.mu.Unlock()
	if len(s.smtp.failures) == 0 || s.smtp.failures[0].Stage != stage {
		return nil
	}
	f := s.smtp.failures[0]
	s.smtp.failures = s.smtp.failures[1:]
	return &smtp.SMTPError{Code: f.Code, EnhancedCode: smtp.EnhancedCodeNotSet, Message: f.Message}
}

func (s *Server) recordSMTP(m SMTPMessage) {
	s.smtp.mu.Lock()
	defer s.smtp.mu.Unlock()
	s.smtp.received = append(s.smtp.received, m)
	close(s.smtp.changed)
	s.smtp.changed = make(chan struct{})
}

type smtpSession struct {
	server   *Server
	conn     *smtp.Conn
	username string
	from     string
	to       []string
}

func (s *smtpSession) AuthMechanisms() []string { return []string{sasl.Plain} }

func (s *smtpSession) Auth(mech string) (sasl.Server, error) {
	if mech != sasl.Plain {
		return nil, smtp.ErrAuthUnknownMechanism
	}
	return sasl.NewPlainServer(func(_, username, password string) error {
		acct := s.server.Account(username)
		if acct == nil || acct.Password() != password {
			return smtp.ErrAuthFailed
		}
		s.username = username
		return nil
	}), nil
}

func (s *smtpSession) Mail(from string, _ *smtp.MailOptions) error {
	if s.username == "" {
		return smtp.ErrAuthRequired
	}
	if err := s.server.takeSMTPFailure("mail"); err != nil {
		return err
	}
	s.from = from
	return nil
}

func (s *smtpSession) Rcpt(to string, _ *smtp.RcptOptions) error {
	if err := s.server.takeSMTPFailure("rcpt"); err != nil {
		return err
	}
	s.to = append(s.to, to)
	return nil
}

func (s *smtpSession) Data(r io.Reader) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	if err := s.server.takeSMTPFailure("data"); err != nil {
		return err
	}
	_, isTLS := s.conn.TLSConnectionState()
	s.server.recordSMTP(SMTPMessage{
		Username: s.username,
		From:     s.from,
		To:       append([]string(nil), s.to...),
		Data:     data,
		TLS:      isTLS,
	})
	if s.server.takeSMTPFailure("drop") != nil {
		_ = s.conn.Conn().Close()
	}
	return nil
}

func (s *smtpSession) Reset() {
	s.from = ""
	s.to = nil
}

func (s *smtpSession) Logout() error { return nil }

type discardLogger struct{}

func (discardLogger) Printf(string, ...interface{}) {}
func (discardLogger) Println(...interface{})        {}

var _ smtp.AuthSession = (*smtpSession)(nil)

// StoredMessage is one message in a fake mailbox, as Account.Messages reads it.
type StoredMessage struct {
	UID   imap.UID
	Flags []imap.Flag
	Raw   []byte
}

// Messages returns every message in mailbox with its flags and exact bytes,
// without setting \Seen. Send tests use it to check the copy saved to Sent.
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
	if sel.NumMessages == 0 {
		return nil, nil
	}
	var all imap.SeqSet
	all.AddRange(1, 0)
	section := &imap.FetchItemBodySection{Peek: true}
	msgs, err := client.Fetch(all, &imap.FetchOptions{UID: true, Flags: true, BodySection: []*imap.FetchItemBodySection{section}}).Collect()
	if err != nil {
		return nil, err
	}
	out := make([]StoredMessage, len(msgs))
	for i, m := range msgs {
		out[i] = StoredMessage{UID: m.UID, Flags: append([]imap.Flag(nil), m.Flags...), Raw: bytes.Clone(m.FindBodySection(section))}
	}
	return out, nil
}
