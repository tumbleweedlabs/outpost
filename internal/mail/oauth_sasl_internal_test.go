package mail

import (
	"errors"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

// The fake servers check OAUTHBEARER and XOAUTH2 framing strictly, so these
// sign-ins pass only when Outpost frames each mechanism as the providers
// expect, and answers a refused token's error challenge correctly.
func TestOAuthSignInFramingAgainstFakeServers(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		mechs []string
		want  string // the mechanism Outpost should pick
	}{
		{"OAUTHBEARER", []string{fakemail.MechOAuthBearer}, saslOAuthBearer},
		{"XOAUTH2", []string{fakemail.MechXOAuth2}, saslXOAuth2},
		{"both prefers OAUTHBEARER", []string{fakemail.MechXOAuth2, fakemail.MechOAuthBearer}, saslOAuthBearer},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake, err := fakemail.Start(fakemail.Options{
				Hostnames:       []string{"imap.example.test", "smtp.example.test"},
				OAuthMechanisms: tc.mechs,
			})
			if err != nil {
				t.Fatalf("fakemail.Start: %v", err)
			}
			t.Cleanup(func() { _ = fake.Close() })
			acct, err := fake.AddAccount("alice@example.test", "unused-password")
			if err != nil {
				t.Fatal(err)
			}
			acct.SetAccessToken("access-1")
			svc, err := NewService(Options{ProviderNetwork: fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test")})
			if err != nil {
				t.Fatal(err)
			}

			imapCfg := func(token string) IMAPConnectConfig {
				return IMAPConnectConfig{
					Host: "imap.example.test", Port: 993, Security: SecurityTLS, Username: "alice@example.test",
					oauth: &AccountCredentials{OAuth: &OAuthToken{AccessToken: token}},
				}
			}
			smtpCfg := func(token string) SMTPConnectConfig {
				return SMTPConnectConfig{
					Host: "smtp.example.test", Port: 587, Security: SecurityStartTLS, Username: "alice@example.test",
					oauth: &AccountCredentials{OAuth: &OAuthToken{AccessToken: token}},
				}
			}

			if res, err := svc.TestIMAPConnection(t.Context(), imapCfg("access-1")); err != nil || !res.OK {
				t.Fatalf("IMAP sign-in with the right token = %+v, %v", res, err)
			}
			if res, err := svc.TestSMTPConnection(t.Context(), smtpCfg("access-1")); err != nil || !res.OK {
				t.Fatalf("SMTP sign-in with the right token = %+v, %v", res, err)
			}

			// A refused token is an ordinary refused sign-in, not a broken connection.
			if _, err := svc.TestIMAPConnection(t.Context(), imapCfg("stale")); !errors.Is(err, ErrMailAuthFailed) {
				t.Fatalf("IMAP sign-in with a refused token = %v, want ErrMailAuthFailed", err)
			}
			if _, err := svc.TestSMTPConnection(t.Context(), smtpCfg("stale")); !errors.Is(err, ErrSMTPAuthFailed) {
				t.Fatalf("SMTP sign-in with a refused token = %v, want ErrSMTPAuthFailed", err)
			}

			if got := acct.OAuthTokensSeen(); !slices.Equal(got, []string{"access-1", "access-1", "stale", "stale"}) {
				t.Fatalf("tokens the server saw = %q", got)
			}
			if errs := fake.SASLFramingErrors(); len(errs) > 0 {
				t.Fatalf("the server saw badly framed sign-ins: %q", errs)
			}
			if acct.LoginAttempts() != 2 || acct.SMTPAuthAttempts() != 2 {
				t.Fatalf("attempts IMAP=%d SMTP=%d, want 2 each", acct.LoginAttempts(), acct.SMTPAuthAttempts())
			}
		})
	}

	t.Run("server without OAuth", func(t *testing.T) {
		t.Parallel()
		fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
		if err != nil {
			t.Fatalf("fakemail.Start: %v", err)
		}
		t.Cleanup(func() { _ = fake.Close() })
		if _, err := fake.AddAccount("alice@example.test", "pw"); err != nil {
			t.Fatal(err)
		}
		svc, err := NewService(Options{ProviderNetwork: fake.ProviderNetwork(true, "imap.example.test")})
		if err != nil {
			t.Fatal(err)
		}
		_, err = svc.TestIMAPConnection(t.Context(), IMAPConnectConfig{
			Host: "imap.example.test", Port: 993, Security: SecurityTLS, Username: "alice@example.test",
			oauth: &AccountCredentials{OAuth: &OAuthToken{AccessToken: "access-1"}},
		})
		if !errors.Is(err, ErrMailConnectionFailed) || errors.Is(err, ErrMailAuthFailed) {
			t.Fatalf("sign-in on a server without OAuth = %v, want a connection error", err)
		}
	})
}

func TestOAuthBearerEscapesTheUser(t *testing.T) {
	t.Parallel()
	_, ir, err := newOAuthSASLClient(saslOAuthBearer, "a,b=c@example.test", "tok", "", 0).Start()
	if err != nil {
		t.Fatal(err)
	}
	if want := "n,a=a=2Cb=3Dc@example.test,\x01auth=Bearer tok\x01\x01"; string(ir) != want {
		t.Fatalf("initial response = %q, want %q", ir, want)
	}
}
