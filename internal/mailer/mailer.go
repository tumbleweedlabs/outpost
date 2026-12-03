// Package mailer sends Instance-level operational emails (Admin test emails and
// storage warning notices) through the Instance's configured outbound SMTP
// relay and outbound destination policy.
//
// Usage (for callers such as storage warning notifications in #370):
//
//	m := mailer.New(mailer.Options{
//		Config:          cfgFn,
//		Store:           store,
//		Crypto:          cryptoSvc,
//		Clock:           clk,
//		Logger:          logger,
//		ProviderNetwork: providerNetwork,
//	})
//	if !m.Configured() {
//		return nil // Outbound SMTP is optional.
//	}
//	res, err := m.Send(ctx, mailer.Message{
//		To:       []string{userEmail},
//		Subject:  "Outpost storage warning",
//		TextBody: "Your Workspace has reached 85% of its storage threshold.",
//	})
//
// Send resolves the current SMTP settings (decrypting a SQLite-stored password
// under the Instance key when needed), enforces the Instance outbound policy
// (tls/starttls through outbound.Policy, local_bridge restricted to loopback),
// and returns SendResult{ServerResponse, MessageID}. Failures wrap
// ErrNotConfigured, ErrInvalidConfig, ErrDestinationBlocked, ErrAuthFailed,
// ErrConnectionFailed, or *RejectedError (carrying the server's SMTP reply).
package mailer

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"mime"
	"mime/quotedprintable"
	"net"
	netmail "net/mail"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	defaultSendTimeout = 15 * time.Second
	smtpQuitTimeout    = 5 * time.Second
	maxSMTPTextLen     = 512
)

var (
	// ErrNotConfigured indicates outbound SMTP host or From address is empty.
	ErrNotConfigured = errors.New("Outbound SMTP is not configured")
	// ErrInvalidConfig indicates invalid SMTP settings or message fields.
	ErrInvalidConfig = errors.New("Invalid outbound SMTP configuration or message")
	// ErrDestinationBlocked indicates the SMTP destination was blocked by the
	// Instance outbound policy or local_bridge loopback restriction.
	ErrDestinationBlocked = errors.New("The SMTP destination is blocked by the Instance outbound policy")
	// ErrAuthFailed indicates the SMTP server refused the configured credentials.
	ErrAuthFailed = errors.New("The SMTP server refused the sign-in. Check the SMTP username and password")
	// ErrConnectionFailed indicates a TCP, TLS, STARTTLS, timeout, or protocol failure.
	ErrConnectionFailed = errors.New("Could not connect to the SMTP server")
)

// AuthError wraps an SMTP authentication refusal with its numeric SMTP code,
// omitting the server's raw text so echoed credentials are never exposed.
type AuthError struct {
	Code int
}

func (e *AuthError) Error() string {
	if e.Code >= 500 {
		return fmt.Sprintf("%s (%d)", ErrAuthFailed.Error(), e.Code)
	}
	return fmt.Sprintf("The SMTP server returned a temporary sign-in error (%d).", e.Code)
}

func (e *AuthError) Unwrap() error {
	if e.Code >= 500 {
		return ErrAuthFailed
	}
	return ErrConnectionFailed
}

// ServerResponse returns a safe status line for display without raw auth text.
func (e *AuthError) ServerResponse() string {
	if e.Code >= 500 {
		return fmt.Sprintf("%d Authentication failed", e.Code)
	}
	return fmt.Sprintf("%d Temporary authentication error", e.Code)
}

// RejectedError indicates the SMTP server refused the message during MAIL,
// RCPT, or DATA, preserving the sanitized server reply.
type RejectedError struct {
	Stage        string
	Code         int
	EnhancedCode string
	Message      string
}

func (e *RejectedError) Error() string {
	return fmt.Sprintf("The SMTP server refused the message: %s", e.ServerResponse())
}

// Temporary reports a 4xx reply that may succeed on retry.
func (e *RejectedError) Temporary() bool { return e.Code >= 400 && e.Code < 500 }

// ServerResponse formats the sanitized SMTP status code and reply text.
func (e *RejectedError) ServerResponse() string {
	parts := []string{strconv.Itoa(e.Code)}
	if e.EnhancedCode != "" && !strings.HasPrefix(e.Message, e.EnhancedCode) {
		parts = append(parts, e.EnhancedCode)
	}
	if e.Message != "" {
		parts = append(parts, e.Message)
	}
	return strings.Join(parts, " ")
}

// Options configures an Instance outbound email Sender.
type Options struct {
	Config          func() *config.Config
	Store           *db.Store
	Crypto          *crypto.Service
	Clock           clock.Clock
	Logger          *slog.Logger
	ProviderNetwork outbound.Network
	Timeout         time.Duration
}

// Message is one plain-text Instance email to deliver.
type Message struct {
	To       []string
	Subject  string
	TextBody string
}

// SendResult reports what the SMTP server answered when it accepted a message.
type SendResult struct {
	ServerResponse string
	MessageID      string
}

// Sender delivers Instance operational emails using the active Config snapshot.
type Sender struct {
	config          func() *config.Config
	store           *db.Store
	crypto          *crypto.Service
	clock           clock.Clock
	logger          *slog.Logger
	providerNetwork outbound.Network
	timeout         time.Duration
}

// New constructs a Sender bound to the Instance collaborators in opts.
func New(opts Options) *Sender {
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = defaultSendTimeout
	}
	return &Sender{
		config:          opts.Config,
		store:           opts.Store,
		crypto:          opts.Crypto,
		clock:           clk,
		logger:          logger,
		providerNetwork: opts.ProviderNetwork,
		timeout:         timeout,
	}
}

// Configured reports whether outbound SMTP has both a host and From address.
func (s *Sender) Configured() bool {
	if s == nil || s.config == nil {
		return false
	}
	cfg := s.config()
	return cfg != nil && cfg.SMTP.Configured()
}

// SendTestEmail composes and sends a short verification email to toEmail.
func (s *Sender) SendTestEmail(ctx context.Context, toEmail string) (SendResult, error) {
	instanceName := "Outpost"
	if s != nil && s.config != nil {
		if cfg := s.config(); cfg != nil && strings.TrimSpace(cfg.InstanceName) != "" {
			instanceName = strings.TrimSpace(cfg.InstanceName)
		}
	}
	now := s.clock.Now().UTC().Format(time.RFC3339)
	body := fmt.Sprintf(
		"This is a test email from %s.\n\nIf you received this message, your Instance outbound SMTP settings are working.\n\nSent at: %s\n",
		instanceName,
		now,
	)
	return s.Send(ctx, Message{
		To:       []string{toEmail},
		Subject:  fmt.Sprintf("%s outbound SMTP test email", instanceName),
		TextBody: body,
	})
}

// Send delivers msg through the Instance's currently configured outbound SMTP
// server and returns the server's reply line.
func (s *Sender) Send(ctx context.Context, msg Message) (SendResult, error) {
	if s == nil || s.config == nil {
		return SendResult{}, ErrNotConfigured
	}
	cfg := s.config()
	if cfg == nil || !cfg.SMTP.Configured() {
		return SendResult{}, ErrNotConfigured
	}
	smtpCfg, err := s.effectiveSMTPConfig(ctx, cfg)
	if err != nil {
		return SendResult{}, err
	}
	if smtpCfg.Password != "" && smtpCfg.Username == "" {
		return SendResult{}, fmt.Errorf("%w: SMTP password requires a username", ErrInvalidConfig)
	}

	rcpts, err := normalizeRecipients(msg.To)
	if err != nil {
		return SendResult{}, err
	}
	fromAddr, err := config.ValidateSMTPFromAddress(smtpCfg.FromAddress)
	if err != nil {
		return SendResult{}, fmt.Errorf("%w: invalid From address: %v", ErrInvalidConfig, err)
	}

	raw, msgID, err := buildPlainTextMessage(cfg.InstanceName, fromAddr, rcpts, msg.Subject, msg.TextBody, s.clock.Now())
	if err != nil {
		return SendResult{}, err
	}

	sendCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()

	serverResp, err := s.submit(sendCtx, smtpCfg, fromAddr, rcpts, raw)
	if err != nil {
		return SendResult{}, err
	}
	return SendResult{
		ServerResponse: serverResp,
		MessageID:      msgID,
	}, nil
}

func (s *Sender) effectiveSMTPConfig(ctx context.Context, cfg *config.Config) (config.SMTPSettings, error) {
	out := cfg.SMTP
	if out.Password == "" {
		return out, nil
	}
	setting, _ := cfg.Setting(config.SMTPPasswordKey)
	if setting.Source != config.SourceDB {
		return out, nil
	}
	if s.crypto == nil {
		return config.SMTPSettings{}, fmt.Errorf("%w: crypto service unavailable to decrypt SMTP password", ErrInvalidConfig)
	}
	plain, err := s.crypto.DecryptForInstance(ctx, config.SMTPPasswordRecordID, config.SMTPPasswordKey, out.Password)
	if err != nil {
		return config.SMTPSettings{}, fmt.Errorf("decrypt SMTP password: %w", err)
	}
	out.Password = string(plain)
	return out, nil
}

func (s *Sender) outboundPolicy(ctx context.Context) (outbound.Policy, error) {
	policy := outbound.Policy{Network: s.providerNetwork}
	if s.store == nil {
		return policy, nil
	}
	row, err := s.store.Queries().GetSyncProviderSettings(ctx)
	if err != nil {
		return outbound.Policy{}, err
	}
	if strings.TrimSpace(row.PrivateOriginsJson) != "" {
		if err := json.Unmarshal([]byte(row.PrivateOriginsJson), &policy.PrivateOrigins); err != nil {
			return outbound.Policy{}, err
		}
	}
	return policy, nil
}

func (s *Sender) dial(ctx context.Context, cfg config.SMTPSettings) (*smtp.Client, net.Conn, error) {
	host, port, err := config.ValidateSMTPEndpoint(cfg.Host, cfg.Port, cfg.Security)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: %v", ErrDestinationBlocked, err)
	}
	addr := net.JoinHostPort(host, strconv.Itoa(port))

	switch cfg.Security {
	case config.SMTPSecurityTLS:
		policy, err := s.outboundPolicy(ctx)
		if err != nil {
			return nil, nil, fmt.Errorf("load outbound policy: %w", err)
		}
		conn, err := policy.DialTLSContext(ctx, "tcp", addr, nil)
		if err != nil {
			return nil, nil, classifyDialError(err, false)
		}
		return smtp.NewClient(conn), conn, nil

	case config.SMTPSecurityStartTLS:
		policy, err := s.outboundPolicy(ctx)
		if err != nil {
			return nil, nil, fmt.Errorf("load outbound policy: %w", err)
		}
		conn, err := policy.DialContext(ctx, "tcp", addr)
		if err != nil {
			return nil, nil, classifyDialError(err, false)
		}
		if deadline, ok := ctx.Deadline(); ok {
			_ = conn.SetDeadline(deadline)
		}
		stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
		c, err := smtp.NewClientStartTLS(conn, policy.TLSConfig(host, nil))
		stop()
		if err != nil {
			_ = conn.Close()
			var smtpErr *smtp.SMTPError
			if errors.As(err, &smtpErr) {
				return nil, nil, smtpErrorToRejected("starttls", smtpErr)
			}
			return nil, nil, classifyDialError(err, false)
		}
		return c, conn, nil

	case config.SMTPSecurityLocalBridge:
		policy := outbound.Policy{Network: s.providerNetwork}
		conn, err := policy.DialLocalBridge(ctx, "tcp", addr)
		if err != nil {
			return nil, nil, classifyDialError(err, true)
		}
		return smtp.NewClient(conn), conn, nil

	default:
		return nil, nil, fmt.Errorf("%w: unsupported security mode %q", ErrInvalidConfig, cfg.Security)
	}
}

func (s *Sender) submit(ctx context.Context, cfg config.SMTPSettings, from string, rcpts []string, raw []byte) (string, error) {
	localBridge := cfg.Security == config.SMTPSecurityLocalBridge
	c, conn, err := s.dial(ctx, cfg)
	if err != nil {
		return "", err
	}
	defer func() { _ = c.Close() }()

	if deadline, ok := ctx.Deadline(); ok {
		remaining := time.Until(deadline)
		c.CommandTimeout = remaining
		c.SubmissionTimeout = remaining
		_ = conn.SetDeadline(deadline)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	if cfg.Security != config.SMTPSecurityStartTLS {
		if err := c.Hello("localhost"); err != nil {
			return "", classifySessionError(ctx, err, localBridge)
		}
	}
	if err := authenticate(c, cfg); err != nil {
		return "", classifySessionError(ctx, err, localBridge)
	}

	if size, ok := c.MaxMessageSize(); ok && size > 0 && len(raw) > size {
		return "", &RejectedError{
			Stage:   "mail",
			Code:    552,
			Message: fmt.Sprintf("message size %d exceeds server limit %d", len(raw), size),
		}
	}

	opts := &smtp.MailOptions{Size: int64(len(raw))}
	if needsSMTPUTF8(from, rcpts) {
		if ok, _ := c.Extension("SMTPUTF8"); !ok {
			return "", &RejectedError{
				Stage:   "mail",
				Code:    553,
				Message: "server does not support SMTPUTF8 addresses",
			}
		}
		opts.UTF8 = true
	}
	if ok, _ := c.Extension("8BITMIME"); ok {
		opts.Body = smtp.Body8BitMIME
	}

	if err := c.Mail(from, opts); err != nil {
		return "", classifyCommandError(ctx, "mail", err, localBridge)
	}
	for _, rcpt := range rcpts {
		if err := c.Rcpt(rcpt, nil); err != nil {
			return "", classifyCommandError(ctx, "rcpt", err, localBridge)
		}
	}
	w, err := c.Data()
	if err != nil {
		return "", classifyCommandError(ctx, "data", err, localBridge)
	}
	if _, err := w.Write(raw); err != nil {
		_ = w.Close()
		return "", classifyCommandError(ctx, "data", err, localBridge)
	}
	resp, err := w.CloseWithResponse()
	if err != nil {
		return "", classifyCommandError(ctx, "data", err, localBridge)
	}

	_ = conn.SetDeadline(time.Now().Add(smtpQuitTimeout))
	_ = c.Quit()

	// go-smtp only returns a DataResponse on a 250 completion reply and does
	// not expose a separate status-code field on DataResponse.
	statusText := ""
	if resp != nil {
		statusText = sanitizeSMTPText(resp.StatusText)
	}
	if statusText == "" {
		return "250 Ok", nil
	}
	return "250 " + statusText, nil
}

func authenticate(c *smtp.Client, cfg config.SMTPSettings) error {
	username := strings.TrimSpace(cfg.Username)
	if username == "" && cfg.Password == "" {
		return nil
	}
	if _, isTLS := c.TLSConnectionState(); !isTLS && cfg.Security != config.SMTPSecurityLocalBridge {
		return fmt.Errorf("%w: refusing to send the password without TLS", ErrConnectionFailed)
	}
	var mech sasl.Client
	switch {
	case c.SupportsAuth(sasl.Plain):
		mech = sasl.NewPlainClient("", username, cfg.Password)
	case c.SupportsAuth(sasl.Login):
		mech = sasl.NewLoginClient(username, cfg.Password)
	default:
		return fmt.Errorf("%w: the server offers no supported sign-in method (PLAIN or LOGIN)", ErrConnectionFailed)
	}
	if err := c.Auth(mech); err != nil {
		var smtpErr *smtp.SMTPError
		if errors.As(err, &smtpErr) {
			return &AuthError{Code: smtpErr.Code}
		}
		return err
	}
	return nil
}

func smtpErrorToRejected(stage string, smtpErr *smtp.SMTPError) *RejectedError {
	enhanced := ""
	if smtpErr.EnhancedCode != smtp.EnhancedCodeNotSet && smtpErr.EnhancedCode != (smtp.EnhancedCode{}) {
		enhanced = fmt.Sprintf("%d.%d.%d", smtpErr.EnhancedCode[0], smtpErr.EnhancedCode[1], smtpErr.EnhancedCode[2])
	}
	return &RejectedError{
		Stage:        stage,
		Code:         smtpErr.Code,
		EnhancedCode: enhanced,
		Message:      sanitizeSMTPText(smtpErr.Message),
	}
}

func classifyCommandError(ctx context.Context, stage string, err error, localBridge bool) error {
	var smtpErr *smtp.SMTPError
	if errors.As(err, &smtpErr) {
		return smtpErrorToRejected(stage, smtpErr)
	}
	return classifySessionError(ctx, err, localBridge)
}

func classifySessionError(ctx context.Context, err error, localBridge bool) error {
	var authErr *AuthError
	if errors.As(err, &authErr) {
		return authErr
	}
	var rejected *RejectedError
	if errors.As(err, &rejected) {
		return rejected
	}
	if errors.Is(err, ErrAuthFailed) || errors.Is(err, ErrConnectionFailed) || errors.Is(err, ErrDestinationBlocked) {
		return err
	}
	if ctx.Err() != nil {
		return fmt.Errorf("%w: connection timed out", ErrConnectionFailed)
	}
	var smtpErr *smtp.SMTPError
	if errors.As(err, &smtpErr) {
		return smtpErrorToRejected("session", smtpErr)
	}
	return classifyDialError(err, localBridge)
}

func classifyDialError(err error, localBridge bool) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, outbound.ErrDestination) {
		if localBridge {
			return fmt.Errorf("%w: local_bridge only allows loopback addresses (127.0.0.1, ::1, or localhost)", ErrDestinationBlocked)
		}
		return ErrDestinationBlocked
	}
	var unknownAuth x509.UnknownAuthorityError
	var hostErr x509.HostnameError
	var certInvalid x509.CertificateInvalidError
	if errors.As(err, &unknownAuth) || errors.As(err, &hostErr) || errors.As(err, &certInvalid) {
		return fmt.Errorf("%w: TLS certificate verification failed", ErrConnectionFailed)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%w: connection timed out", ErrConnectionFailed)
	}
	if localBridge {
		return fmt.Errorf("%w: could not connect to the local relay; check that it is running and check the host and port", ErrConnectionFailed)
	}
	return fmt.Errorf("%w: check the SMTP host, port, and security mode", ErrConnectionFailed)
}

func normalizeRecipients(to []string) ([]string, error) {
	if len(to) == 0 {
		return nil, fmt.Errorf("%w: at least one recipient is required", ErrInvalidConfig)
	}
	seen := make(map[string]struct{}, len(to))
	out := make([]string, 0, len(to))
	for _, raw := range to {
		addr, err := config.ValidateSMTPFromAddress(raw)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid recipient %q", ErrInvalidConfig, raw)
		}
		key := strings.ToLower(addr)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, addr)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: at least one recipient is required", ErrInvalidConfig)
	}
	return out, nil
}

func buildPlainTextMessage(instanceName, fromAddr string, to []string, subject, body string, now time.Time) ([]byte, string, error) {
	_, domain, _ := strings.Cut(fromAddr, "@")
	if domain == "" {
		domain = "localhost"
	}
	var randBytes [12]byte
	if _, err := rand.Read(randBytes[:]); err != nil {
		return nil, "", fmt.Errorf("generate message id: %w", err)
	}
	msgID := fmt.Sprintf("<outpost-%s@%s>", hex.EncodeToString(randBytes[:]), domain)

	fromHeader := (&netmail.Address{
		Name:    cleanHeaderText(instanceName),
		Address: fromAddr,
	}).String()
	toHeaders := make([]string, len(to))
	for i, addr := range to {
		toHeaders[i] = (&netmail.Address{Address: addr}).String()
	}
	cleanSubj := cleanHeaderText(subject)
	if cleanSubj == "" {
		cleanSubj = "Outpost notification"
	}
	encodedSubj := mime.QEncoding.Encode("utf-8", cleanSubj)

	var buf bytes.Buffer
	fmt.Fprintf(&buf, "From: %s\r\n", fromHeader)
	fmt.Fprintf(&buf, "To: %s\r\n", strings.Join(toHeaders, ", "))
	fmt.Fprintf(&buf, "Subject: %s\r\n", encodedSubj)
	fmt.Fprintf(&buf, "Date: %s\r\n", now.UTC().Format(time.RFC1123Z))
	fmt.Fprintf(&buf, "Message-ID: %s\r\n", msgID)
	buf.WriteString("Auto-Submitted: auto-generated\r\n")
	buf.WriteString("MIME-Version: 1.0\r\n")
	buf.WriteString("Content-Type: text/plain; charset=utf-8\r\n")
	buf.WriteString("Content-Transfer-Encoding: quoted-printable\r\n")
	buf.WriteString("\r\n")

	normalizedBody := strings.ReplaceAll(body, "\r\n", "\n")
	normalizedBody = strings.ReplaceAll(normalizedBody, "\r", "\n")
	normalizedBody = strings.ReplaceAll(normalizedBody, "\n", "\r\n")
	if !strings.HasSuffix(normalizedBody, "\r\n") {
		normalizedBody += "\r\n"
	}

	qpw := quotedprintable.NewWriter(&buf)
	if _, err := qpw.Write([]byte(normalizedBody)); err != nil {
		return nil, "", fmt.Errorf("encode message body: %w", err)
	}
	if err := qpw.Close(); err != nil {
		return nil, "", fmt.Errorf("close message body encoder: %w", err)
	}
	return buf.Bytes(), msgID, nil
}

func cleanHeaderText(s string) string {
	cleaned := strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
	return strings.TrimSpace(cleaned)
}

func sanitizeSMTPText(s string) string {
	cleaned := cleanHeaderText(s)
	if len(cleaned) > maxSMTPTextLen {
		cleaned = cleaned[:maxSMTPTextLen]
	}
	return cleaned
}

func needsSMTPUTF8(from string, rcpts []string) bool {
	nonASCII := func(s string) bool {
		return slices.ContainsFunc([]byte(s), func(b byte) bool { return b >= 0x80 })
	}
	return nonASCII(from) || slices.ContainsFunc(rcpts, nonASCII)
}
