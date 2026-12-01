package fakemail_test

import (
	"net"
	"testing"

	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestFakeIMAPConnectionStatsAndIdle(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}, EnablePlain: true})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	acct, err := srv.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	exists := make(chan uint32, 4)
	dial := func(handler *imapclient.UnilateralDataHandler) *imapclient.Client {
		t.Helper()
		conn, err := net.Dial("tcp", srv.PlainAddr())
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		c := imapclient.New(conn, &imapclient.Options{UnilateralDataHandler: handler})
		t.Cleanup(func() { _ = c.Close() })
		if err := c.Login("alice@example.test", "pw").Wait(); err != nil {
			t.Fatalf("Login: %v", err)
		}
		return c
	}

	first := dial(&imapclient.UnilateralDataHandler{Mailbox: func(d *imapclient.UnilateralDataMailbox) {
		if d.NumMessages != nil {
			exists <- *d.NumMessages
		}
	}})
	second := dial(nil)
	stats, err := acct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Open == 2 })
	if err != nil {
		t.Fatalf("wait for two open connections: %v", err)
	}
	if stats.MaxOpen != 2 {
		t.Fatalf("MaxOpen = %d, want 2", stats.MaxOpen)
	}

	if _, err := first.Select("INBOX", nil).Wait(); err != nil {
		t.Fatalf("Select: %v", err)
	}
	idle, err := first.Idle()
	if err != nil {
		t.Fatalf("Idle: %v", err)
	}
	if _, err := acct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 && s.IdleStarts == 1 }); err != nil {
		t.Fatalf("wait for IDLE: %v", err)
	}

	// New mail reaches the idling connection as EXISTS.
	if _, err := acct.DeliverMessage("INBOX", fakemail.SeedMessage{From: "a@example.test", Subject: "Hi", Body: "x"}); err != nil {
		t.Fatalf("DeliverMessage: %v", err)
	}
	select {
	case n := <-exists:
		if n != 1 {
			t.Fatalf("EXISTS = %d, want 1", n)
		}
	case <-t.Context().Done():
		t.Fatal("no EXISTS while idling")
	}

	// Ending the idle and closing the other connection updates the counts.
	if err := idle.Close(); err != nil {
		t.Fatalf("idle close: %v", err)
	}
	if err := idle.Wait(); err != nil {
		t.Fatalf("idle wait: %v", err)
	}
	if err := second.Logout().Wait(); err != nil {
		t.Fatalf("Logout: %v", err)
	}
	stats, err = acct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Open == 1 && s.Idling == 0 })
	if err != nil {
		t.Fatalf("wait for one open connection: %v", err)
	}
	if stats.MaxOpen != 2 || stats.IdleStarts != 1 {
		t.Fatalf("stats = %+v, want MaxOpen 2 and IdleStarts 1", stats)
	}

	// DropIdle cuts every idling connection, as a server restart would.
	if _, err := first.Select("INBOX", nil).Wait(); err != nil {
		t.Fatalf("Select again: %v", err)
	}
	if _, err := first.Idle(); err != nil {
		t.Fatalf("Idle again: %v", err)
	}
	if _, err := acct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("wait for second IDLE: %v", err)
	}
	if n := acct.DropIdle(); n != 1 {
		t.Fatalf("DropIdle = %d, want 1", n)
	}
	if _, err := acct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Open == 0 && s.Idling == 0 }); err != nil {
		t.Fatalf("wait for the dropped connection to close: %v", err)
	}
	select {
	case <-first.Closed():
	case <-t.Context().Done():
		t.Fatal("client never saw the dropped connection")
	}
}
