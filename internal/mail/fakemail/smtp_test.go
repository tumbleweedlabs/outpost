package fakemail_test

import (
	"bytes"
	"errors"
	"net"
	"strings"
	"testing"

	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func submit(t *testing.T, c *smtp.Client, user, pass string, data string) error {
	t.Helper()
	if err := c.Auth(sasl.NewPlainClient("", user, pass)); err != nil {
		return err
	}
	if err := c.Mail(user, nil); err != nil {
		return err
	}
	if err := c.Rcpt("bob@example.test", nil); err != nil {
		return err
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write([]byte(data)); err != nil {
		return err
	}
	return w.Close()
}

func TestFakeSMTPServerTransportsAuthAndFailures(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{Hostnames: []string{"smtp.example.test"}})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	if _, err := srv.AddAccount("alice@example.test", "app-pass-123"); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	const body = "Subject: hi\r\n\r\nhello\r\n"
	policy := outbound.Policy{Network: srv.ProviderNetwork(true, "smtp.example.test")}

	t.Run("STARTTLS on 587 through ProviderNetwork", func(t *testing.T) {
		conn, err := policy.DialContext(t.Context(), "tcp", "smtp.example.test:587")
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		c, err := smtp.NewClientStartTLS(conn, policy.TLSConfig("smtp.example.test", nil))
		if err != nil {
			t.Fatalf("NewClientStartTLS: %v", err)
		}
		defer func() { _ = c.Close() }()
		if err := submit(t, c, "alice@example.test", "app-pass-123", body); err != nil {
			t.Fatalf("submit: %v", err)
		}
		msgs, err := srv.WaitSMTPMessages(t.Context(), 1)
		if err != nil {
			t.Fatal(err)
		}
		got := msgs[len(msgs)-1]
		if !got.TLS || got.Username != "alice@example.test" || got.From != "alice@example.test" ||
			len(got.To) != 1 || got.To[0] != "bob@example.test" || !bytes.Equal(got.Data, []byte(body)) {
			t.Fatalf("unexpected message %+v", got)
		}
	})

	t.Run("implicit TLS on 465 through ProviderNetwork", func(t *testing.T) {
		conn, err := policy.DialTLSContext(t.Context(), "tcp", "smtp.example.test:465", nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		c := smtp.NewClient(conn)
		defer func() { _ = c.Close() }()
		before := len(srv.SMTPMessages())
		if err := submit(t, c, "alice@example.test", "app-pass-123", body); err != nil {
			t.Fatalf("submit: %v", err)
		}
		msgs, err := srv.WaitSMTPMessages(t.Context(), before+1)
		if err != nil {
			t.Fatal(err)
		}
		if !msgs[len(msgs)-1].TLS {
			t.Fatal("implicit TLS message not marked TLS")
		}
	})

	dialPlain := func(t *testing.T) *smtp.Client {
		t.Helper()
		conn, err := net.Dial("tcp", srv.SMTPPlainAddr())
		if err != nil {
			t.Fatalf("dial plain: %v", err)
		}
		c := smtp.NewClient(conn)
		t.Cleanup(func() { _ = c.Close() })
		return c
	}

	t.Run("wrong password is refused", func(t *testing.T) {
		c := dialPlain(t)
		err := c.Auth(sasl.NewPlainClient("", "alice@example.test", "nope"))
		var smtpErr *smtp.SMTPError
		if !errors.As(err, &smtpErr) || smtpErr.Code != 535 {
			t.Fatalf("Auth error = %v, want 535", err)
		}
	})

	t.Run("MAIL without AUTH is refused", func(t *testing.T) {
		c := dialPlain(t)
		if err := c.Mail("alice@example.test", nil); err == nil {
			t.Fatal("MAIL without AUTH succeeded")
		}
	})

	t.Run("queued failures fail once at their stage", func(t *testing.T) {
		srv.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 451, Message: "try later"})
		c := dialPlain(t)
		err := submit(t, c, "alice@example.test", "app-pass-123", body)
		var smtpErr *smtp.SMTPError
		if !errors.As(err, &smtpErr) || smtpErr.Code != 451 || !strings.Contains(smtpErr.Message, "try later") {
			t.Fatalf("submit error = %v, want 451", err)
		}
		before := len(srv.SMTPMessages())
		c2 := dialPlain(t)
		if err := submit(t, c2, "alice@example.test", "app-pass-123", body); err != nil {
			t.Fatalf("second submit: %v", err)
		}
		if _, err := srv.WaitSMTPMessages(t.Context(), before+1); err != nil {
			t.Fatal(err)
		}
	})
}

func TestFakeSMTPServerAcceptsWithoutLogin(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{
		EnablePlain:     true,
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	conn, err := net.Dial("tcp", srv.SMTPPlainAddr())
	if err != nil {
		t.Fatalf("dial plain: %v", err)
	}
	c := smtp.NewClient(conn)
	t.Cleanup(func() { _ = c.Close() })

	const body = "Subject: relay test\r\n\r\nhello without login\r\n"
	if err := c.SendMail("outpost@example.test", []string{"admin@example.test"}, strings.NewReader(body)); err != nil {
		t.Fatalf("SendMail without AUTH: %v", err)
	}
	msgs, err := srv.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	got := msgs[0]
	if got.Username != "" || got.From != "outpost@example.test" || len(got.To) != 1 || got.To[0] != "admin@example.test" || !bytes.Equal(got.Data, []byte(body)) {
		t.Fatalf("unexpected message %+v", got)
	}
}
