package mail

import (
	"errors"
	"strings"
	"testing"
)

// TestOAuthAccountRefusesLocalBridge shows an account that signs in with an
// OAuth token cannot use Local bridge on either server: the token opens the
// whole mailbox, so it only travels over TLS.
func TestOAuthAccountRefusesLocalBridge(t *testing.T) {
	t.Parallel()
	base := CreateAccountParams{
		Name: "Work", Email: "alice@example.test", Provider: ProviderMicrosoft365,
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		SMTPHost: "smtp.example.test", SMTPPort: 587, SMTPSecurity: SecurityStartTLS,
		OAuthGrantID: "sog_grant",
	}
	if _, _, err := normalizeCreateAccount(base); err != nil {
		t.Fatalf("OAuth account over TLS: %v", err)
	}
	for name, edit := range map[string]func(*CreateAccountParams){
		"incoming": func(p *CreateAccountParams) {
			p.IMAPHost, p.IMAPPort, p.IMAPSecurity = "127.0.0.1", 1143, SecurityLocalBridge
		},
		"outgoing": func(p *CreateAccountParams) {
			p.SMTPHost, p.SMTPPort, p.SMTPSecurity = "127.0.0.1", 1025, SecurityLocalBridge
		},
	} {
		in := base
		edit(&in)
		if _, _, err := normalizeCreateAccount(in); !errors.Is(err, ErrInvalidAccount) {
			t.Fatalf("OAuth account with Local bridge %s: err = %v, want ErrInvalidAccount", name, err)
		} else if !strings.Contains(err.Error(), "needs TLS or STARTTLS") {
			t.Fatalf("OAuth account with Local bridge %s refused for another reason: %v", name, err)
		}
	}
}

// TestAccountRefusesControlCharactersInHost shows a mail server host with a
// control character is refused as invalid settings, the same check the
// Instance SMTP settings use.
func TestAccountRefusesControlCharactersInHost(t *testing.T) {
	t.Parallel()
	in := CreateAccountParams{
		Name: "Work", Email: "alice@example.test", Provider: ProviderGeneric,
		IMAPHost: "imap.example.test\x00", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		SMTPHost: "smtp.example.test", SMTPPort: 587, SMTPSecurity: SecurityStartTLS,
	}
	if _, _, err := normalizeCreateAccount(in); !errors.Is(err, ErrInvalidAccount) {
		t.Fatalf("host with a control character: err = %v, want ErrInvalidAccount", err)
	}
}
