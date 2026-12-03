package mail

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// SecurityTLS uses implicit TLS (typically port 993 for IMAP, 465 for SMTP).
	SecurityTLS = outbound.SecurityTLS
	// SecurityStartTLS upgrades a plain TCP socket using STARTTLS before auth.
	SecurityStartTLS = outbound.SecurityStartTLS
	// SecurityLocalBridge opens an unencrypted TCP socket strictly to loopback.
	SecurityLocalBridge = outbound.SecurityLocalBridge

	defaultIMAPTestTimeout = 15 * time.Second
)

var (
	// ErrMailAuthFailed indicates the IMAP server rejected the supplied credentials.
	ErrMailAuthFailed = errors.New("Sign-in failed. Check your username and password or app password.")
	// ErrMailDestinationBlocked indicates the outbound policy or Local bridge loopback rule refused the host.
	ErrMailDestinationBlocked = errors.New("The mail server address is blocked by the Instance outbound policy.")
	// ErrMailConnectionFailed indicates a TCP, TLS, STARTTLS, or protocol failure.
	ErrMailConnectionFailed = errors.New("Could not connect to the IMAP server.")
	// ErrInvalidAccount indicates invalid Mail Account input fields.
	ErrInvalidAccount = errors.New("Invalid Mail Account settings.")
)

// IMAPConnectConfig specifies how to dial and authenticate to an IMAP server.
// When PinnedCertPEM is set, TLS verification strictly pins to that certificate.
// When PinnedCertPEM is empty and WorkspaceID and AccountID are set, DialIMAP
// automatically loads any pinned certificate stored on that Mail Account.
type IMAPConnectConfig struct {
	WorkspaceID   string
	AccountID     string
	Host          string
	Port          int
	Security      string
	Username      string
	Password      string
	PinnedCertPEM string
	// Unilateral receives what the server sends without being asked, such
	// as EXISTS while the connection is in IDLE. Nil ignores it.
	Unilateral *imapclient.UnilateralDataHandler
	// sealed is the stored cipher Password came from, empty for credentials
	// that are not saved yet.
	sealed string
	// oauth holds the credentials of an account that signs in with an OAuth
	// token instead of Password. A token refresh updates them in place.
	oauth *AccountCredentials
}

// sealedCipher is the stored cipher the sign-in used, which a pause after a
// refused sign-in compares against. A token refresh may have replaced it.
func (c IMAPConnectConfig) sealedCipher() string {
	if c.oauth != nil {
		return c.oauth.sealed
	}
	return c.sealed
}

// IMAPTestResult summarizes a successful live IMAP connection test.
type IMAPTestResult struct {
	OK           bool     `json:"ok"`
	Mailboxes    int      `json:"mailboxes"`
	Capabilities []string `json:"capabilities"`
	// SMTP is the outgoing server's result, when the saved account has one.
	SMTP *SMTPTestResult `json:"smtp,omitempty"`
}

// DialIMAP opens a verified TLS, STARTTLS, or loopback-only Local bridge IMAP
// connection through the Instance outbound policy and returns the client along
// with the underlying net.Conn. Any custom certificate pinned to the connection
// or Mail Account is enforced strictly for this connection only.
// For saved Mail Accounts, prefer DialAccountIMAP or supply both WorkspaceID
// and AccountID (or PinnedCertPEM directly).
func (s *Service) DialIMAP(ctx context.Context, cfg IMAPConnectConfig) (*imapclient.Client, net.Conn, error) {
	return s.dialIMAP(ctx, cfg, true)
}

func (s *Service) dialIMAP(ctx context.Context, cfg IMAPConnectConfig, lookupAccountPin bool) (*imapclient.Client, net.Conn, error) {
	host, port, err := validateEndpoint(cfg.Host, cfg.Port, cfg.Security)
	if err != nil {
		return nil, nil, err
	}
	pinnedPEM := strings.TrimSpace(cfg.PinnedCertPEM)
	if pinnedPEM == "" && lookupAccountPin {
		pinnedPEM, err = s.resolvePinnedCertPEM(ctx, cfg)
		if err != nil {
			return nil, nil, err
		}
	}
	if pinnedPEM != "" && cfg.Security == SecurityLocalBridge {
		return nil, nil, fmt.Errorf("%w: a pinned custom certificate requires TLS or STARTTLS security, not Local bridge", ErrInvalidAccount)
	}
	var pinnedTLS *tls.Config
	if pinnedPEM != "" {
		pinnedTLS, err = TLSConfigWithPinnedCert(host, pinnedPEM)
		if err != nil {
			return nil, nil, err
		}
	}

	addr := net.JoinHostPort(host, strconv.Itoa(port))
	var clientOpts *imapclient.Options
	if cfg.Unilateral != nil {
		clientOpts = &imapclient.Options{UnilateralDataHandler: cfg.Unilateral}
	}

	switch cfg.Security {
	case SecurityTLS:
		conn, err := s.DialTLSContext(ctx, "tcp", addr, pinnedTLS)
		if err != nil {
			return nil, nil, classifyDialError(err, false)
		}
		wire := newIMAPWire(conn, nil, "")
		client := imapclient.New(wire, clientOpts)
		if err := waitGreetingWithContext(ctx, wire, client); err != nil {
			_ = client.Close()
			return nil, nil, classifyDialError(err, false)
		}
		return client, wire, nil

	case SecurityStartTLS:
		policy, err := s.OutboundPolicy(ctx)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: %v", ErrMailConnectionFailed, err)
		}
		conn, err := policy.DialContext(ctx, "tcp", addr)
		if err != nil {
			return nil, nil, classifyDialError(err, false)
		}
		if deadline, ok := ctx.Deadline(); ok {
			_ = conn.SetDeadline(deadline)
		}
		done := cancelConnOnDone(ctx, conn)
		wire, err := startTLSWire(conn, policy.TLSConfig(host, pinnedTLS))
		done()
		if err != nil {
			_ = conn.Close()
			return nil, nil, classifyDialError(err, false)
		}
		_ = conn.SetDeadline(time.Time{})
		client := imapclient.New(wire, clientOpts)
		if err := waitGreetingWithContext(ctx, wire, client); err != nil {
			_ = client.Close()
			return nil, nil, classifyDialError(err, false)
		}
		return client, wire, nil

	case SecurityLocalBridge:
		conn, err := s.DialLocalBridge(ctx, "tcp", addr)
		if err != nil {
			return nil, nil, classifyDialError(err, true)
		}
		wire := newIMAPWire(conn, nil, "")
		client := imapclient.New(wire, clientOpts)
		if err := waitGreetingWithContext(ctx, wire, client); err != nil {
			_ = client.Close()
			return nil, nil, classifyDialError(err, true)
		}
		return client, wire, nil

	default:
		return nil, nil, fmt.Errorf("%w: choose TLS, STARTTLS, or Local bridge", ErrInvalidAccount)
	}
}

func (s *Service) resolvePinnedCertPEM(ctx context.Context, cfg IMAPConnectConfig) (string, error) {
	if cfg.AccountID == "" {
		return "", nil
	}
	if cfg.WorkspaceID == "" {
		return "", fmt.Errorf("%w: workspace ID is required when dialing by Mail Account ID", ErrInvalidAccount)
	}
	if s.store == nil {
		return "", fmt.Errorf("%w: mail account store unavailable to load pinned certificate", ErrMailConnectionFailed)
	}
	if !id.IsValid(id.PrefixMailAccount, cfg.AccountID) {
		return "", ErrAccountNotFound
	}
	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: cfg.WorkspaceID,
		ID:          cfg.AccountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrAccountNotFound
	}
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(row.TlsPinnedCertPem), nil
}

// IMAPConfigForAccount loads the stored IMAP connection settings, decrypted
// credentials, and pinned certificate (if any) for accountID in workspaceID.
func (s *Service) IMAPConfigForAccount(ctx context.Context, workspaceID, userID, accountID string) (IMAPConnectConfig, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return IMAPConnectConfig{}, ErrAccountNotFound
	}
	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: workspaceID,
		ID:          accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return IMAPConnectConfig{}, ErrAccountNotFound
	}
	if err != nil {
		return IMAPConnectConfig{}, err
	}
	creds, err := s.AccountCredentials(ctx, workspaceID, userID, accountID)
	if err != nil {
		return IMAPConnectConfig{}, err
	}
	cfg := IMAPConnectConfig{
		WorkspaceID:   workspaceID,
		AccountID:     accountID,
		Host:          row.ImapHost,
		Port:          int(row.ImapPort),
		Security:      row.ImapSecurity,
		Username:      row.ImapUsername,
		Password:      creds.IMAPPassword,
		PinnedCertPEM: row.TlsPinnedCertPem,
		sealed:        creds.sealed,
	}
	if creds.OAuth != nil {
		cfg.oauth = &creds
	}
	return cfg, nil
}

// DialAccountIMAP loads a saved Mail Account's connection settings and pinned
// certificate and opens an IMAP connection through Service.DialIMAP.
func (s *Service) DialAccountIMAP(ctx context.Context, workspaceID, userID, accountID string) (*imapclient.Client, net.Conn, IMAPConnectConfig, error) {
	cfg, err := s.IMAPConfigForAccount(ctx, workspaceID, userID, accountID)
	if err != nil {
		return nil, nil, IMAPConnectConfig{}, err
	}
	client, conn, err := s.dialIMAP(ctx, cfg, false)
	if err != nil {
		return nil, nil, IMAPConnectConfig{}, err
	}
	return client, conn, cfg, nil
}

// TestSavedAccountConnection runs a live IMAP connection test using a saved
// Mail Account's stored settings, credentials, and pinned certificate.
func (s *Service) TestSavedAccountConnection(ctx context.Context, workspaceID, userID, accountID string) (IMAPTestResult, error) {
	// Use the account's one command connection slot so testing a saved account
	// never opens a third IMAP connection beside IDLE and sync. The
	// credentials load inside it, so a pause or refresh by the connection
	// that held the slot is seen.
	var res IMAPTestResult
	var cfg IMAPConnectConfig
	err := s.withAccountCommandSlot(ctx, workspaceID, accountID, func(ctx context.Context) error {
		var err error
		if cfg, err = s.IMAPConfigForAccount(ctx, workspaceID, userID, accountID); err != nil {
			return err
		}
		res, err = s.testSavedIncomingConnection(ctx, cfg, false)
		return err
	})
	if errors.Is(err, ErrMailAuthFailed) {
		// The saved password was refused: pause the account as a sync would,
		// so it shows Reconnect instead of retrying.
		s.pauseAccountForSignIn(ctx, workspaceID, accountID, cfg.sealedCipher(), ErrMailAuthFailed.Error())
	}
	if err != nil {
		return res, err
	}
	// The outgoing server is checked too, so a wrong SMTP password shows up
	// here instead of on the first send.
	smtpCfg, err := s.SMTPConfigForAccount(ctx, workspaceID, userID, accountID)
	if errors.Is(err, ErrSMTPNotConfigured) {
		return res, nil
	}
	if err != nil {
		return IMAPTestResult{}, err
	}
	var smtpRes SMTPTestResult
	err = s.withAccountOp(ctx, workspaceID, accountID, func(ctx context.Context) error {
		var err error
		smtpRes, err = s.TestSMTPConnection(ctx, smtpCfg)
		return err
	})
	if isPermanentSignInRejection(err) {
		s.pauseAccountForSignIn(ctx, workspaceID, accountID, smtpCfg.sealedCipher(), ErrSMTPAuthFailed.Error())
	}
	if err != nil {
		return IMAPTestResult{}, err
	}
	s.recordSMTPMaxMessageBytes(ctx, workspaceID, accountID, int64(smtpRes.MaxMessageBytes))
	res.SMTP = &smtpRes
	return res, nil
}

// TestIMAPConnection connects to an IMAP server, signs in with the supplied
// credentials, lists mailboxes, and logs out without persisting anything.
func (s *Service) TestIMAPConnection(ctx context.Context, cfg IMAPConnectConfig) (IMAPTestResult, error) {
	return s.testIMAPConnection(ctx, cfg, true)
}

func (s *Service) testIMAPConnection(ctx context.Context, cfg IMAPConnectConfig, lookupAccountPin bool) (IMAPTestResult, error) {
	username := strings.TrimSpace(cfg.Username)
	if username == "" || (cfg.Password == "" && cfg.oauth == nil) {
		return IMAPTestResult{}, fmt.Errorf("%w: enter the IMAP username and password", ErrInvalidAccount)
	}
	if _, _, err := validateEndpoint(cfg.Host, cfg.Port, cfg.Security); err != nil {
		return IMAPTestResult{}, err
	}
	if strings.TrimSpace(cfg.PinnedCertPEM) != "" {
		if cfg.Security == SecurityLocalBridge {
			return IMAPTestResult{}, fmt.Errorf("%w: a pinned custom certificate requires TLS or STARTTLS security, not Local bridge", ErrInvalidAccount)
		}
		if _, err := ParsePinnedCertPEM(cfg.PinnedCertPEM); err != nil {
			return IMAPTestResult{}, err
		}
	}

	testCtx, cancel := context.WithTimeout(ctx, defaultIMAPTestTimeout)
	defer cancel()

	client, conn, err := s.dialIMAP(testCtx, cfg, lookupAccountPin)
	if err != nil {
		return IMAPTestResult{}, err
	}
	defer func() { _ = client.Close() }()

	if deadline, ok := testCtx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stopWatch := cancelConnOnDone(testCtx, conn)
	defer stopWatch()

	creds := cfg.oauth
	if creds == nil {
		creds = &AccountCredentials{IMAPPassword: cfg.Password}
	}
	if err := s.imapLogin(testCtx, client, username, creds); err != nil {
		return IMAPTestResult{}, classifyLoginError(err, cfg.Security == SecurityLocalBridge)
	}

	mailboxes, err := client.List("", "*", nil).Collect()
	if err != nil {
		return IMAPTestResult{}, fmt.Errorf("%w: could not list mailboxes", ErrMailConnectionFailed)
	}

	capSet := client.Caps()
	caps := make([]string, 0, len(capSet))
	for c := range capSet {
		caps = append(caps, string(c))
	}
	slices.Sort(caps)

	logoutAndCloseIMAP(client, conn, 5*time.Second)

	return IMAPTestResult{
		OK:           true,
		Mailboxes:    len(mailboxes),
		Capabilities: caps,
	}, nil
}

func waitGreetingWithContext(ctx context.Context, conn net.Conn, client *imapclient.Client) error {
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
		defer func() { _ = conn.SetDeadline(time.Time{}) }()
	}
	stopWatch := cancelConnOnDone(ctx, conn)
	defer stopWatch()
	return client.WaitGreeting()
}

// cancelConnOnDone closes conn when ctx ends, so a blocked read or write
// returns, until the returned stop runs. Once stop returns, conn is never
// closed by it: callers stop the watch and then cancel ctx, and go on using
// conn.
func cancelConnOnDone(ctx context.Context, conn net.Conn) func() {
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	return func() { stop() }
}

func classifyDialError(err error, localBridge bool) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, outbound.ErrDestination) {
		if localBridge {
			return fmt.Errorf("%w: Local bridge only allows loopback addresses (127.0.0.1, ::1, or localhost)", ErrMailDestinationBlocked)
		}
		return ErrMailDestinationBlocked
	}
	if errors.Is(err, errPinnedCertMismatch) {
		return fmt.Errorf("%w: TLS certificate verification failed: server certificate does not match the pinned custom certificate", ErrMailConnectionFailed)
	}
	var unknownAuth x509.UnknownAuthorityError
	var hostErr x509.HostnameError
	var certInvalid x509.CertificateInvalidError
	if errors.As(err, &unknownAuth) || errors.As(err, &hostErr) || errors.As(err, &certInvalid) {
		return fmt.Errorf("%w: TLS certificate verification failed", ErrMailConnectionFailed)
	}
	if localBridge {
		return fmt.Errorf("%w: could not connect to the local bridge; check that it is running and check the host and port", ErrMailConnectionFailed)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%w: connection timed out", ErrMailConnectionFailed)
	}
	return fmt.Errorf("%w: check the server host, port, and security mode", ErrMailConnectionFailed)
}
