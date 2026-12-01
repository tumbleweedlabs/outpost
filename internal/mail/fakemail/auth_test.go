package fakemail_test

import (
	"errors"
	"net"
	"testing"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestFakeAccountPasswordChangeAndLoginFailures(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{EnablePlain: true})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	acct, err := srv.AddAccount("alice@example.test", "old-pass")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	login := func(password string) error {
		t.Helper()
		conn, err := net.Dial("tcp", srv.PlainAddr())
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		client := imapclient.New(conn, nil)
		defer func() { _ = client.Close() }()
		return client.Login("alice@example.test", password).Wait()
	}

	if err := login("old-pass"); err != nil {
		t.Fatalf("Login(old) = %v, want nil", err)
	}
	acct.SetPassword("new-pass")
	var imapErr *imap.Error
	if err := login("old-pass"); !errors.As(err, &imapErr) || imapErr.Code != imap.ResponseCodeAuthenticationFailed {
		t.Fatalf("Login(old) after SetPassword = %v, want NO [AUTHENTICATIONFAILED]", err)
	}
	if err := login("new-pass"); err != nil {
		t.Fatalf("Login(new) = %v, want nil", err)
	}
	// The backend still serves the mailbox after the change.
	if _, err := acct.Deliver("INBOX", []byte("Subject: hi\r\n\r\nbody\r\n")); err != nil {
		t.Fatalf("Deliver: %v", err)
	}

	acct.FailLogins(&imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeUnavailable, Text: "try later"})
	if err := login("new-pass"); !errors.As(err, &imapErr) || imapErr.Code != imap.ResponseCodeUnavailable {
		t.Fatalf("Login during FailLogins = %v, want NO [UNAVAILABLE]", err)
	}
	acct.FailLogins(nil)
	if err := login("new-pass"); err != nil {
		t.Fatalf("Login after FailLogins(nil) = %v, want nil", err)
	}
	if got := acct.LoginAttempts(); got != 5 {
		t.Fatalf("LoginAttempts = %d, want 5", got)
	}
}
