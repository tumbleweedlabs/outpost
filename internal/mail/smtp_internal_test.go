package mail

import (
	"bytes"
	"encoding/pem"
	"errors"
	"net"
	"strconv"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func newSMTPTestService(t *testing.T) (*Service, *fakemail.Server) {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"smtp.example.test", "other.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	if _, err := fake.AddAccount("alice@example.test", "app-pass"); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	svc, err := NewService(Options{ProviderNetwork: fake.ProviderNetwork(true, "smtp.example.test", "other.example.test")})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	return svc, fake
}

func TestSMTPConnectionTestAndSubmit(t *testing.T) {
	t.Parallel()
	svc, fake := newSMTPTestService(t)
	bridgeHost, bridgePortRaw, _ := net.SplitHostPort(fake.SMTPPlainAddr())
	bridgePort, _ := strconv.Atoi(bridgePortRaw)

	for _, tc := range []struct {
		name string
		cfg  SMTPConnectConfig
	}{
		{"STARTTLS", SMTPConnectConfig{Host: "smtp.example.test", Port: 587, Security: SecurityStartTLS}},
		{"TLS", SMTPConnectConfig{Host: "smtp.example.test", Port: 465, Security: SecurityTLS}},
		{"Local bridge", SMTPConnectConfig{Host: bridgeHost, Port: bridgePort, Security: SecurityLocalBridge}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := tc.cfg
			cfg.Username, cfg.Password = "alice@example.test", "app-pass"
			res, err := svc.TestSMTPConnection(t.Context(), cfg)
			if err != nil || !res.OK {
				t.Fatalf("TestSMTPConnection = %+v, %v", res, err)
			}
			before := len(fake.SMTPMessages())
			raw := []byte("Subject: " + tc.name + "\r\n\r\nbody\r\n")
			if err := svc.submitSMTP(t.Context(), cfg, "alice@example.test", []string{"bob@example.test", "carol@example.test"}, raw); err != nil {
				t.Fatalf("submitSMTP: %v", err)
			}
			msgs, err := fake.WaitSMTPMessages(t.Context(), before+1)
			if err != nil {
				t.Fatal(err)
			}
			got := msgs[len(msgs)-1]
			if !bytes.Equal(got.Data, raw) || len(got.To) != 2 || got.From != "alice@example.test" {
				t.Fatalf("fake received %+v", got)
			}
			if wantTLS := tc.cfg.Security != SecurityLocalBridge; got.TLS != wantTLS {
				t.Fatalf("TLS = %v, want %v", got.TLS, wantTLS)
			}
		})
	}

	t.Run("wrong password", func(t *testing.T) {
		_, err := svc.TestSMTPConnection(t.Context(), SMTPConnectConfig{
			Host: "smtp.example.test", Port: 587, Security: SecurityStartTLS, Username: "alice@example.test", Password: "nope",
		})
		if !errors.Is(err, ErrSMTPAuthFailed) {
			t.Fatalf("err = %v, want ErrSMTPAuthFailed", err)
		}
	})

	t.Run("untrusted certificate", func(t *testing.T) {
		untrusting, err := NewService(Options{ProviderNetwork: fake.ProviderNetwork(false, "smtp.example.test")})
		if err != nil {
			t.Fatal(err)
		}
		_, err = untrusting.TestSMTPConnection(t.Context(), SMTPConnectConfig{
			Host: "smtp.example.test", Port: 465, Security: SecurityTLS, Username: "alice@example.test", Password: "app-pass",
		})
		if !errors.Is(err, ErrSMTPConnectionFailed) {
			t.Fatalf("err = %v, want ErrSMTPConnectionFailed", err)
		}
	})

	t.Run("pinned certificate is trusted without the system roots", func(t *testing.T) {
		untrusting, err := NewService(Options{ProviderNetwork: fake.ProviderNetwork(false, "smtp.example.test")})
		if err != nil {
			t.Fatal(err)
		}
		pin := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: fake.Certificate().Raw}))
		res, err := untrusting.TestSMTPConnection(t.Context(), SMTPConnectConfig{
			Host: "smtp.example.test", Port: 587, Security: SecurityStartTLS, Username: "alice@example.test", Password: "app-pass",
			PinnedCertPEM: pin,
		})
		if err != nil || !res.OK {
			t.Fatalf("pinned STARTTLS = %+v, %v", res, err)
		}
	})

	t.Run("pinned certificate that does not match is refused", func(t *testing.T) {
		other, err := fakemail.Start(fakemail.Options{Hostnames: []string{"smtp.example.test"}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = other.Close() })
		pin := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: other.Certificate().Raw}))
		_, err = svc.TestSMTPConnection(t.Context(), SMTPConnectConfig{
			Host: "smtp.example.test", Port: 465, Security: SecurityTLS, Username: "alice@example.test", Password: "app-pass",
			PinnedCertPEM: pin,
		})
		if !errors.Is(err, ErrSMTPConnectionFailed) {
			t.Fatalf("err = %v, want ErrSMTPConnectionFailed", err)
		}
	})

	t.Run("Local bridge refuses a public host", func(t *testing.T) {
		_, err := svc.TestSMTPConnection(t.Context(), SMTPConnectConfig{
			Host: "smtp.example.test", Port: 25, Security: SecurityLocalBridge, Username: "alice@example.test", Password: "app-pass",
		})
		if !errors.Is(err, ErrMailDestinationBlocked) {
			t.Fatalf("err = %v, want ErrMailDestinationBlocked", err)
		}
	})

	t.Run("rejections say whether they are temporary", func(t *testing.T) {
		cfg := SMTPConnectConfig{Host: "smtp.example.test", Port: 587, Security: SecurityStartTLS, Username: "alice@example.test", Password: "app-pass"}
		raw := []byte("Subject: x\r\n\r\nx\r\n")

		fake.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 451, Message: "greylisted"})
		err := svc.submitSMTP(t.Context(), cfg, "alice@example.test", []string{"bob@example.test"}, raw)
		var rejected *SMTPRejectedError
		if !errors.As(err, &rejected) || !rejected.Temporary() || rejected.Code != 451 {
			t.Fatalf("451: err = %v", err)
		}

		fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "no such user"})
		err = svc.submitSMTP(t.Context(), cfg, "alice@example.test", []string{"bob@example.test"}, raw)
		if !errors.As(err, &rejected) || rejected.Temporary() || rejected.Code != 550 {
			t.Fatalf("550: err = %v", err)
		}
	})
}
