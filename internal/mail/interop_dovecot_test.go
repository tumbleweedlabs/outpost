//go:build interop

package mail_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/testutil/mailinterop"
)

// TestInteropMailProtocolConnections checks IMAP, SMTP, and POP3 dialing,
// TLS/STARTTLS/STLS negotiation, certificate pinning, capability discovery, and
// authentication error handling directly against real Dovecot and Mailpit
// containers.
func TestInteropMailProtocolConnections(t *testing.T) {
	t.Parallel()

	const (
		alice    = "alice@example.test"
		password = "interop-proto-secret"
	)
	stack := mailinterop.StartStack(t, map[string]string{alice: password}, true)

	svc, err := mail.NewService(mail.Options{
		ProviderNetwork: stack.ProviderNetwork(true),
	})
	if err != nil {
		t.Fatalf("mail.NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	// Service with untrusted roots so pinned-certificate checks prove pinning
	// actually verifies the server leaf/CA without relying on RootCAs.
	untrustedSvc, err := mail.NewService(mail.Options{
		ProviderNetwork: stack.ProviderNetwork(false),
	})
	if err != nil {
		t.Fatalf("mail.NewService (untrusted): %v", err)
	}
	t.Cleanup(func() { _ = untrustedSvc.Close() })

	t.Run("IMAP TLS, STARTTLS, capabilities, pinning and auth failure", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			port     int
			security string
		}{
			{"implicit TLS", 993, mail.SecurityTLS},
			{"STARTTLS", 143, mail.SecurityStartTLS},
		} {
			res, err := svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
				Host:     mailinterop.DefaultIMAPHost,
				Port:     tc.port,
				Security: tc.security,
				Username: alice,
				Password: password,
			})
			if err != nil {
				t.Fatalf("IMAP %s: %v", tc.name, err)
			}
			if !res.OK || res.Mailboxes < 6 {
				t.Fatalf("IMAP %s result = %+v, want OK with >= 6 mailboxes (INBOX + 5 special-use)", tc.name, res)
			}
			for _, capName := range []string{"IDLE", "UIDPLUS", "MOVE", "SPECIAL-USE", "CONDSTORE", "QRESYNC"} {
				if !slices.Contains(res.Capabilities, capName) {
					t.Fatalf("IMAP %s capabilities %v missing %s", tc.name, res.Capabilities, capName)
				}
			}
		}

		// Pinned certificate succeeds even when ProviderNetwork.RootCAs is empty.
		res, err := untrustedSvc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host:          mailinterop.DefaultIMAPHost,
			Port:          993,
			Security:      mail.SecurityTLS,
			Username:      alice,
			Password:      password,
			PinnedCertPEM: string(stack.Cert.CertPEM),
		})
		if err != nil || !res.OK {
			t.Fatalf("IMAP pinned cert = (%+v, %v), want OK", res, err)
		}

		// Wrong password maps cleanly to ErrMailAuthFailed.
		_, err = svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host:     mailinterop.DefaultIMAPHost,
			Port:     993,
			Security: mail.SecurityTLS,
			Username: alice,
			Password: "wrong-password",
		})
		if !errors.Is(err, mail.ErrMailAuthFailed) {
			t.Fatalf("IMAP wrong password error = %v, want ErrMailAuthFailed", err)
		}
	})

	t.Run("SMTP STARTTLS, pinning and auth failure", func(t *testing.T) {
		res, err := svc.TestSMTPConnection(t.Context(), mail.SMTPConnectConfig{
			Host:     mailinterop.DefaultSMTPHost,
			Port:     587,
			Security: mail.SecurityStartTLS,
			Username: alice,
			Password: password,
		})
		if err != nil || !res.OK {
			t.Fatalf("SMTP STARTTLS = (%+v, %v), want OK", res, err)
		}
		if res.MaxMessageBytes <= 0 {
			t.Fatalf("SMTP MaxMessageBytes = %d, want > 0 from Mailpit SIZE", res.MaxMessageBytes)
		}

		res, err = untrustedSvc.TestSMTPConnection(t.Context(), mail.SMTPConnectConfig{
			Host:          mailinterop.DefaultSMTPHost,
			Port:          587,
			Security:      mail.SecurityStartTLS,
			Username:      alice,
			Password:      password,
			PinnedCertPEM: string(stack.Cert.CertPEM),
		})
		if err != nil || !res.OK {
			t.Fatalf("SMTP pinned cert = (%+v, %v), want OK", res, err)
		}

		_, err = svc.TestSMTPConnection(t.Context(), mail.SMTPConnectConfig{
			Host:     mailinterop.DefaultSMTPHost,
			Port:     587,
			Security: mail.SecurityStartTLS,
			Username: alice,
			Password: "wrong-password",
		})
		if !errors.Is(err, mail.ErrSMTPAuthFailed) {
			t.Fatalf("SMTP wrong password error = %v, want ErrSMTPAuthFailed", err)
		}
	})

	t.Run("POP3 TLS, STLS, pinning and auth failure", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			port     int
			security string
		}{
			{"implicit TLS", 995, mail.SecurityTLS},
			{"STLS", 110, mail.SecurityStartTLS},
		} {
			res, err := svc.TestIncomingConnection(t.Context(), "pop3", mail.IMAPConnectConfig{
				Host:     mailinterop.DefaultPOP3Host,
				Port:     tc.port,
				Security: tc.security,
				Username: alice,
				Password: password,
			})
			if err != nil || !res.OK {
				t.Fatalf("POP3 %s = (%+v, %v), want OK", tc.name, res, err)
			}
		}

		res, err := untrustedSvc.TestIncomingConnection(t.Context(), "pop3", mail.IMAPConnectConfig{
			Host:          mailinterop.DefaultPOP3Host,
			Port:          995,
			Security:      mail.SecurityTLS,
			Username:      alice,
			Password:      password,
			PinnedCertPEM: string(stack.Cert.CertPEM),
		})
		if err != nil || !res.OK {
			t.Fatalf("POP3 pinned cert = (%+v, %v), want OK", res, err)
		}

		_, err = svc.TestIncomingConnection(t.Context(), "pop3", mail.IMAPConnectConfig{
			Host:     mailinterop.DefaultPOP3Host,
			Port:     995,
			Security: mail.SecurityTLS,
			Username: alice,
			Password: "wrong-password",
		})
		if !errors.Is(err, mail.ErrMailAuthFailed) {
			t.Fatalf("POP3 wrong password error = %v, want ErrMailAuthFailed", err)
		}
	})
}
