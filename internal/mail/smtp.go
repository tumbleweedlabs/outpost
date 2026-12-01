package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const (
	defaultSMTPTestTimeout   = 15 * time.Second
	defaultSMTPSubmitTimeout = 2 * time.Minute
)

var (
	// ErrSMTPConnectionFailed indicates a TCP, TLS, STARTTLS, or protocol
	// failure talking to the outgoing (SMTP) server. It is temporary: a send
	// that hits it is retried.
	ErrSMTPConnectionFailed = errors.New("Could not connect to the SMTP server")
	// ErrSMTPAuthFailed indicates the SMTP server refused the credentials.
	ErrSMTPAuthFailed = errors.New("The SMTP server refused the sign-in. Check the SMTP username and password or app password.")
	// ErrSMTPNotConfigured indicates the Mail Account has no outgoing server.
	ErrSMTPNotConfigured = errors.New("This Mail Account has no outgoing (SMTP) server set up.")
	// ErrSMTPOutcomeUnknown means the connection failed after the whole
	// message was handed over but before the server answered. The server may
	// have taken it, so it is never sent again on its own.
	ErrSMTPOutcomeUnknown = errors.New("The connection to the mail server dropped just as the message was handed over, so it may have been sent. Check your Sent folder before sending it again.")
)

// smtpQuitTimeout bounds the polite QUIT after a message is accepted, so a
// server that stalls on the way out does not hold up recording the send.
const smtpQuitTimeout = 5 * time.Second

// SMTPRejectedError is the SMTP server refusing the message itself (MAIL,
// RCPT or DATA), with the reply it gave.
type SMTPRejectedError struct {
	Code    int
	Message string
}

func (e *SMTPRejectedError) Error() string {
	return fmt.Sprintf("The SMTP server refused the message: %d %s", e.Code, e.Message)
}

// Temporary reports a 4xx reply: the same message may be accepted later.
func (e *SMTPRejectedError) Temporary() bool { return e.Code < 500 }

// SMTPConnectConfig specifies how to dial and authenticate to an SMTP server.
// PinnedCertPEM, when set, is the Mail Account's pinned certificate: one pin
// covers every connection the account makes (see TLSConfigWithPinnedCert).
type SMTPConnectConfig struct {
	Host          string
	Port          int
	Security      string
	Username      string
	Password      string
	PinnedCertPEM string
	// sealed is the stored cipher Password came from, empty for credentials
	// that are not saved yet.
	sealed string
	// oauth holds the credentials of an account that signs in with an OAuth
	// token instead of Password. A token refresh updates them in place.
	oauth *AccountCredentials
}

// sealedCipher is the stored cipher the sign-in used, which a pause after a
// refused sign-in compares against. A token refresh may have replaced it.
func (c SMTPConnectConfig) sealedCipher() string {
	if c.oauth != nil {
		return c.oauth.sealed
	}
	return c.sealed
}

// SMTPTestResult summarizes a successful SMTP connection test.
type SMTPTestResult struct {
	OK bool `json:"ok"`
	// MaxMessageBytes is the server's advertised SIZE limit, 0 when unknown.
	MaxMessageBytes int `json:"max_message_bytes"`
}

// SMTPConfigForAccount loads a saved Mail Account's outgoing server settings,
// decrypted credentials and pinned certificate.
func (s *Service) SMTPConfigForAccount(ctx context.Context, workspaceID, userID, accountID string) (SMTPConnectConfig, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return SMTPConnectConfig{}, ErrAccountNotFound
	}
	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return SMTPConnectConfig{}, ErrAccountNotFound
	}
	if err != nil {
		return SMTPConnectConfig{}, err
	}
	if strings.TrimSpace(row.SmtpHost) == "" {
		return SMTPConnectConfig{}, ErrSMTPNotConfigured
	}
	creds, err := s.AccountCredentials(ctx, workspaceID, userID, accountID)
	if err != nil {
		return SMTPConnectConfig{}, err
	}
	username := row.SmtpUsername
	if username == "" {
		username = row.ImapUsername
	}
	cfg := SMTPConnectConfig{
		Host:          row.SmtpHost,
		Port:          int(row.SmtpPort),
		Security:      row.SmtpSecurity,
		Username:      username,
		Password:      creds.EffectiveSMTPPassword(),
		PinnedCertPEM: row.TlsPinnedCertPem,
		sealed:        creds.sealed,
	}
	if creds.OAuth != nil {
		cfg.oauth = &creds
	}
	return cfg, nil
}

// TestSMTPConnection connects to an SMTP server and signs in, without sending.
func (s *Service) TestSMTPConnection(ctx context.Context, cfg SMTPConnectConfig) (SMTPTestResult, error) {
	if strings.TrimSpace(cfg.Username) == "" || (cfg.Password == "" && cfg.oauth == nil) {
		return SMTPTestResult{}, fmt.Errorf("%w: enter the SMTP username and password", ErrInvalidAccount)
	}
	if strings.TrimSpace(cfg.PinnedCertPEM) != "" && cfg.Security != SecurityLocalBridge {
		if _, err := ParsePinnedCertPEM(cfg.PinnedCertPEM); err != nil {
			return SMTPTestResult{}, err
		}
	}
	testCtx, cancel := context.WithTimeout(ctx, defaultSMTPTestTimeout)
	defer cancel()
	var res SMTPTestResult
	err := s.withSMTP(testCtx, cfg, func(c *smtp.Client) error {
		if size, ok := c.MaxMessageSize(); ok {
			res.MaxMessageBytes = size
		}
		return nil
	})
	if err != nil {
		return SMTPTestResult{}, err
	}
	res.OK = true
	return res, nil
}

// submitSMTP hands raw to the SMTP server for every recipient in rcpts. A
// refused recipient fails the whole submission, so nobody gets a partial send.
// The returned error is ErrSMTPConnectionFailed (temporary), ErrSMTPAuthFailed,
// ErrMailDestinationBlocked, ErrInvalidAccount, ErrMessageTooLarge (larger than
// the server's SIZE, refused before it is handed over), or an *SMTPRejectedError.
func (s *Service) submitSMTP(ctx context.Context, cfg SMTPConnectConfig, from string, rcpts []string, raw []byte) error {
	_, err := s.submitSMTPSized(ctx, cfg, from, rcpts, raw)
	return err
}

// submitSMTPSized is submitSMTP that also returns the largest message the
// server says it accepts (its SIZE), or 0 when it did not say.
func (s *Service) submitSMTPSized(ctx context.Context, cfg SMTPConnectConfig, from string, rcpts []string, raw []byte) (maxSize int64, err error) {
	if len(rcpts) == 0 {
		return 0, fmt.Errorf("%w: a message needs at least one recipient", ErrInvalidAccount)
	}
	submitCtx, cancel := context.WithTimeout(ctx, defaultSMTPSubmitTimeout)
	defer cancel()
	err = s.withSMTP(submitCtx, cfg, func(c *smtp.Client) error {
		if size, ok := c.MaxMessageSize(); ok {
			maxSize = int64(size)
			if size > 0 && len(raw) > size {
				return ErrMessageTooLarge
			}
		}
		opts := &smtp.MailOptions{Size: int64(len(raw))}
		if needsSMTPUTF8(from, rcpts) {
			if ok, _ := c.Extension("SMTPUTF8"); !ok {
				return &SMTPRejectedError{Code: 553, Message: "the server cannot deliver to addresses with non-ASCII characters"}
			}
			opts.UTF8 = true
		}
		if ok, _ := c.Extension("8BITMIME"); ok {
			opts.Body = smtp.Body8BitMIME
		}
		if err := c.Mail(from, opts); err != nil {
			return smtpCommandError(err)
		}
		for _, rcpt := range rcpts {
			if err := c.Rcpt(rcpt, nil); err != nil {
				return smtpCommandError(err)
			}
		}
		w, err := c.Data()
		if err != nil {
			return smtpCommandError(err)
		}
		if _, err := w.Write(raw); err != nil {
			_ = w.Close()
			return smtpCommandError(err)
		}
		if err := w.Close(); err != nil {
			var smtpErr *smtp.SMTPError
			if errors.As(err, &smtpErr) {
				return smtpCommandError(err)
			}
			// No reply to the end of the message: it may have been queued.
			return fmt.Errorf("%w (%v)", ErrSMTPOutcomeUnknown, err)
		}
		return nil
	})
	return maxSize, err
}

// withSMTP dials, signs in, runs fn and says QUIT. The whole exchange is
// bounded by ctx: the connection closes when ctx ends.
func (s *Service) withSMTP(ctx context.Context, cfg SMTPConnectConfig, fn func(*smtp.Client) error) error {
	localBridge := cfg.Security == SecurityLocalBridge
	c, conn, err := s.dialSMTP(ctx, cfg)
	if err != nil {
		return err
	}
	defer func() { _ = c.Close() }()
	if deadline, ok := ctx.Deadline(); ok {
		// go-smtp sets its own per-command deadlines; keep them inside ctx.
		remaining := time.Until(deadline)
		c.CommandTimeout, c.SubmissionTimeout = remaining, remaining
		_ = conn.SetDeadline(deadline)
	}
	stop := cancelConnOnDone(ctx, conn)
	defer stop()

	if cfg.Security != SecurityStartTLS { // STARTTLS already said EHLO
		if err := c.Hello("localhost"); err != nil {
			return smtpSessionError(ctx, err, localBridge)
		}
	}
	if err := s.smtpSignIn(ctx, c, cfg); err != nil {
		return smtpSessionError(ctx, err, localBridge)
	}
	if err := fn(c); err != nil {
		var rejected *SMTPRejectedError
		if errors.As(err, &rejected) || errors.Is(err, ErrSMTPOutcomeUnknown) || errors.Is(err, ErrMessageTooLarge) {
			return err
		}
		return smtpSessionError(ctx, err, localBridge)
	}
	_ = conn.SetDeadline(time.Now().Add(smtpQuitTimeout))
	_ = c.Quit()
	return nil
}

func (s *Service) dialSMTP(ctx context.Context, cfg SMTPConnectConfig) (*smtp.Client, net.Conn, error) {
	host, port, err := validateEndpoint(cfg.Host, cfg.Port, cfg.Security)
	if err != nil {
		return nil, nil, err
	}
	pinnedPEM := strings.TrimSpace(cfg.PinnedCertPEM)
	if cfg.Security == SecurityLocalBridge {
		// A Local bridge is plain TCP on loopback: there is no certificate to
		// pin. The account's pin covers its TLS connections only.
		pinnedPEM = ""
	}
	pinnedTLS, err := TLSConfigWithPinnedCert(host, pinnedPEM)
	if err != nil {
		return nil, nil, err
	}
	addr := net.JoinHostPort(host, strconv.Itoa(port))

	switch cfg.Security {
	case SecurityTLS:
		conn, err := s.DialTLSContext(ctx, "tcp", addr, pinnedTLS)
		if err != nil {
			return nil, nil, smtpDialError(err, false)
		}
		return smtp.NewClient(conn), conn, nil

	case SecurityStartTLS:
		policy, err := s.OutboundPolicy(ctx)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: %v", ErrSMTPConnectionFailed, err)
		}
		conn, err := policy.DialContext(ctx, "tcp", addr)
		if err != nil {
			return nil, nil, smtpDialError(err, false)
		}
		if deadline, ok := ctx.Deadline(); ok {
			_ = conn.SetDeadline(deadline)
		}
		done := cancelConnOnDone(ctx, conn)
		// NewClientStartTLS refuses to continue when the server does not
		// offer STARTTLS, so a downgrade to plain text cannot happen here.
		c, err := smtp.NewClientStartTLS(conn, policy.TLSConfig(host, pinnedTLS))
		done()
		if err != nil {
			_ = conn.Close()
			return nil, nil, smtpDialError(err, false)
		}
		return c, conn, nil

	case SecurityLocalBridge:
		conn, err := s.DialLocalBridge(ctx, "tcp", addr)
		if err != nil {
			return nil, nil, smtpDialError(err, true)
		}
		return smtp.NewClient(conn), conn, nil

	default:
		return nil, nil, fmt.Errorf("%w: choose TLS, STARTTLS, or Local bridge for the SMTP server", ErrInvalidAccount)
	}
}

func smtpAuth(c *smtp.Client, cfg SMTPConnectConfig) error {
	username := strings.TrimSpace(cfg.Username)
	if username == "" && cfg.Password == "" {
		return nil
	}
	if _, isTLS := c.TLSConnectionState(); !isTLS && cfg.Security != SecurityLocalBridge {
		return fmt.Errorf("%w: refusing to send the password without TLS", ErrSMTPConnectionFailed)
	}
	var mech sasl.Client
	switch {
	case c.SupportsAuth(sasl.Plain):
		mech = sasl.NewPlainClient("", username, cfg.Password)
	case c.SupportsAuth(sasl.Login):
		mech = sasl.NewLoginClient(username, cfg.Password)
	default:
		return fmt.Errorf("%w: the server offers no supported sign-in method (PLAIN or LOGIN)", ErrSMTPConnectionFailed)
	}
	if err := c.Auth(mech); err != nil {
		var smtpErr *smtp.SMTPError
		if errors.As(err, &smtpErr) && smtpErr.Code >= 500 {
			return &smtpAuthError{code: smtpErr.Code}
		}
		if errors.As(err, &smtpErr) {
			// The reply to a sign-in is left out: a server may echo what it
			// was sent.
			return fmt.Errorf("%w: the server replied %d to the sign-in", ErrSMTPConnectionFailed, smtpErr.Code)
		}
		return err
	}
	return nil
}

// smtpCommandError turns a reply to MAIL, RCPT or DATA into an
// *SMTPRejectedError, and anything else (a dropped connection) into a
// temporary connection failure.
func smtpCommandError(err error) error {
	var smtpErr *smtp.SMTPError
	if errors.As(err, &smtpErr) {
		return &SMTPRejectedError{Code: smtpErr.Code, Message: smtpErr.Message}
	}
	return err
}

func smtpSessionError(ctx context.Context, err error, localBridge bool) error {
	switch {
	case errors.Is(err, ErrSMTPAuthFailed), errors.Is(err, ErrSMTPConnectionFailed):
		return err
	case ctx.Err() != nil:
		return fmt.Errorf("%w: connection timed out", ErrSMTPConnectionFailed)
	}
	var smtpErr *smtp.SMTPError
	if errors.As(err, &smtpErr) {
		return fmt.Errorf("%w: the server replied %d %s", ErrSMTPConnectionFailed, smtpErr.Code, smtpErr.Message)
	}
	return smtpDialError(err, localBridge)
}

// smtpDialError classifies like classifyDialError, naming the SMTP server.
func smtpDialError(err error, localBridge bool) error {
	classified := classifyDialError(err, localBridge)
	if errors.Is(classified, ErrMailConnectionFailed) {
		detail := strings.TrimPrefix(classified.Error(), ErrMailConnectionFailed.Error())
		return fmt.Errorf("%w%s", ErrSMTPConnectionFailed, detail)
	}
	return classified
}

func needsSMTPUTF8(from string, rcpts []string) bool {
	nonASCII := func(s string) bool {
		return slices.ContainsFunc([]byte(s), func(b byte) bool { return b >= 0x80 })
	}
	return nonASCII(from) || slices.ContainsFunc(rcpts, nonASCII)
}
