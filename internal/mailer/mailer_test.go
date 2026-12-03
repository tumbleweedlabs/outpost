package mailer_test

import (
	"errors"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
)

func TestSenderSecurityModesAndNoAuthRelay(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:       []string{"smtp.example.test"},
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	if _, err := fake.AddAccount("mailer@example.test", "relay-secret"); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	plainHost, plainPortRaw, _ := net.SplitHostPort(fake.SMTPPlainAddr())
	plainPort, _ := strconv.Atoi(plainPortRaw)

	cases := []struct {
		name     string
		env      map[string]string
		wantTLS  bool
		wantUser string
	}{
		{
			name: "STARTTLS with auth",
			env: map[string]string{
				"OUTPOST_SMTP_HOST":         "smtp.example.test",
				"OUTPOST_SMTP_PORT":         "587",
				"OUTPOST_SMTP_SECURITY":     "starttls",
				"OUTPOST_SMTP_USERNAME":     "mailer@example.test",
				"OUTPOST_SMTP_PASSWORD":     "relay-secret",
				"OUTPOST_SMTP_FROM_ADDRESS": "outpost@example.test",
			},
			wantTLS:  true,
			wantUser: "mailer@example.test",
		},
		{
			name: "implicit TLS with auth",
			env: map[string]string{
				"OUTPOST_SMTP_HOST":         "smtp.example.test",
				"OUTPOST_SMTP_PORT":         "465",
				"OUTPOST_SMTP_SECURITY":     "tls",
				"OUTPOST_SMTP_USERNAME":     "mailer@example.test",
				"OUTPOST_SMTP_PASSWORD":     "relay-secret",
				"OUTPOST_SMTP_FROM_ADDRESS": "outpost@example.test",
			},
			wantTLS:  true,
			wantUser: "mailer@example.test",
		},
		{
			name: "local_bridge without login",
			env: map[string]string{
				"OUTPOST_SMTP_HOST":         plainHost,
				"OUTPOST_SMTP_PORT":         strconv.Itoa(plainPort),
				"OUTPOST_SMTP_SECURITY":     "local_bridge",
				"OUTPOST_SMTP_FROM_ADDRESS": "outpost@example.test",
			},
			wantTLS:  false,
			wantUser: "",
		},
	}

	fixedClock := clock.NewFake(time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC))

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, err := config.Resolve(config.Input{Env: tc.env})
			if err != nil {
				t.Fatalf("config.Resolve: %v", err)
			}
			sender := mailer.New(mailer.Options{
				Config:          func() *config.Config { return cfg },
				Clock:           fixedClock,
				ProviderNetwork: fake.ProviderNetwork(true, "smtp.example.test"),
			})
			if !sender.Configured() {
				t.Fatal("expected sender.Configured() == true")
			}

			before := len(fake.SMTPMessages())
			res, err := sender.SendTestEmail(t.Context(), "admin@example.test")
			if err != nil {
				t.Fatalf("SendTestEmail: %v", err)
			}
			if !strings.HasPrefix(res.ServerResponse, "250") || res.MessageID == "" {
				t.Fatalf("unexpected SendResult: %+v", res)
			}

			msgs, err := fake.WaitSMTPMessages(t.Context(), before+1)
			if err != nil {
				t.Fatal(err)
			}
			got := msgs[len(msgs)-1]
			if got.TLS != tc.wantTLS || got.Username != tc.wantUser || got.From != "outpost@example.test" ||
				len(got.To) != 1 || got.To[0] != "admin@example.test" {
				t.Fatalf("unexpected received SMTPMessage: %+v", got)
			}
			raw := string(got.Data)
			if !strings.Contains(raw, "Subject: Outpost outbound SMTP test email") ||
				!strings.Contains(raw, "Auto-Submitted: auto-generated") ||
				!strings.Contains(raw, "2026-12-02T12:00:00Z") {
				t.Fatalf("unexpected raw message:\n%s", raw)
			}
		})
	}
}

func TestSenderReportsRefusalsAuthAndPolicyErrors(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames: []string{"smtp.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	if _, err := fake.AddAccount("mailer@example.test", "relay-secret"); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	t.Run("unconfigured returns ErrNotConfigured", func(t *testing.T) {
		cfg, err := config.Resolve(config.Input{})
		if err != nil {
			t.Fatal(err)
		}
		sender := mailer.New(mailer.Options{Config: func() *config.Config { return cfg }})
		if sender.Configured() {
			t.Fatal("expected Configured() == false")
		}
		_, err = sender.SendTestEmail(t.Context(), "admin@example.test")
		if !errors.Is(err, mailer.ErrNotConfigured) {
			t.Fatalf("err = %v, want ErrNotConfigured", err)
		}
	})

	t.Run("RCPT 550 refusal preserves server reply", func(t *testing.T) {
		cfg, err := config.Resolve(config.Input{Env: map[string]string{
			"OUTPOST_SMTP_HOST":         "smtp.example.test",
			"OUTPOST_SMTP_PORT":         "587",
			"OUTPOST_SMTP_SECURITY":     "starttls",
			"OUTPOST_SMTP_USERNAME":     "mailer@example.test",
			"OUTPOST_SMTP_PASSWORD":     "relay-secret",
			"OUTPOST_SMTP_FROM_ADDRESS": "outpost@example.test",
		}})
		if err != nil {
			t.Fatal(err)
		}
		sender := mailer.New(mailer.Options{
			Config:          func() *config.Config { return cfg },
			ProviderNetwork: fake.ProviderNetwork(true, "smtp.example.test"),
		})
		fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "recipient rejected"})
		_, err = sender.SendTestEmail(t.Context(), "admin@example.test")
		var rejected *mailer.RejectedError
		if !errors.As(err, &rejected) || rejected.Code != 550 ||
			!strings.HasPrefix(rejected.ServerResponse(), "550 ") ||
			!strings.Contains(rejected.ServerResponse(), "recipient rejected") {
			t.Fatalf("err = %v, want RejectedError 550", err)
		}
		if rejected.Temporary() {
			t.Fatal("550 refusal should not be temporary")
		}
	})

	t.Run("wrong password returns ErrAuthFailed without leaking secret", func(t *testing.T) {
		cfg, err := config.Resolve(config.Input{Env: map[string]string{
			"OUTPOST_SMTP_HOST":         "smtp.example.test",
			"OUTPOST_SMTP_PORT":         "587",
			"OUTPOST_SMTP_SECURITY":     "starttls",
			"OUTPOST_SMTP_USERNAME":     "mailer@example.test",
			"OUTPOST_SMTP_PASSWORD":     "wrong-secret-xyz",
			"OUTPOST_SMTP_FROM_ADDRESS": "outpost@example.test",
		}})
		if err != nil {
			t.Fatal(err)
		}
		sender := mailer.New(mailer.Options{
			Config:          func() *config.Config { return cfg },
			ProviderNetwork: fake.ProviderNetwork(true, "smtp.example.test"),
		})
		_, err = sender.SendTestEmail(t.Context(), "admin@example.test")
		if !errors.Is(err, mailer.ErrAuthFailed) {
			t.Fatalf("err = %v, want ErrAuthFailed", err)
		}
		var authErr *mailer.AuthError
		if !errors.As(err, &authErr) || authErr.Code != 535 {
			t.Fatalf("expected AuthError 535, got %v", err)
		}
		if strings.Contains(err.Error(), "wrong-secret-xyz") {
			t.Fatal("error message leaked password")
		}
	})

	t.Run("untrusted TLS certificate fails verification", func(t *testing.T) {
		cfg, err := config.Resolve(config.Input{Env: map[string]string{
			"OUTPOST_SMTP_HOST":         "smtp.example.test",
			"OUTPOST_SMTP_PORT":         "465",
			"OUTPOST_SMTP_SECURITY":     "tls",
			"OUTPOST_SMTP_USERNAME":     "mailer@example.test",
			"OUTPOST_SMTP_PASSWORD":     "relay-secret",
			"OUTPOST_SMTP_FROM_ADDRESS": "outpost@example.test",
		}})
		if err != nil {
			t.Fatal(err)
		}
		sender := mailer.New(mailer.Options{
			Config:          func() *config.Config { return cfg },
			ProviderNetwork: fake.ProviderNetwork(false, "smtp.example.test"),
		})
		_, err = sender.SendTestEmail(t.Context(), "admin@example.test")
		if !errors.Is(err, mailer.ErrConnectionFailed) || !strings.Contains(err.Error(), "TLS certificate") {
			t.Fatalf("err = %v, want TLS certificate verification failure", err)
		}
	})
}
