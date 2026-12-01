package fakemail_test

import (
	"bytes"
	"crypto/tls"
	"net"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func TestFakeIMAPServerTransportsAndAuth(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{
		Hostnames: []string{"imap.example.test"},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	acct, err := srv.AddAccount("alice@example.test", "app-pass-123")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	if err := acct.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatalf("CreateMailbox(Archive): %v", err)
	}

	t.Run("plain local bridge accepts login", func(t *testing.T) {
		conn, err := net.Dial("tcp", srv.PlainAddr())
		if err != nil {
			t.Fatalf("dial plain: %v", err)
		}
		client := imapclient.New(conn, nil)
		defer func() { _ = client.Close() }()

		if err := client.Login("alice@example.test", "app-pass-123").Wait(); err != nil {
			t.Fatalf("Login: %v", err)
		}
		boxes, err := client.List("", "*", nil).Collect()
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		if len(boxes) < 2 {
			t.Fatalf("expected at least 2 mailboxes (INBOX + Archive), got %d", len(boxes))
		}
		if err := client.Logout().Wait(); err != nil {
			t.Fatalf("Logout: %v", err)
		}
	})

	t.Run("wrong password fails login", func(t *testing.T) {
		conn, err := net.Dial("tcp", srv.PlainAddr())
		if err != nil {
			t.Fatalf("dial plain: %v", err)
		}
		client := imapclient.New(conn, nil)
		defer func() { _ = client.Close() }()

		if err := client.Login("alice@example.test", "wrong-password").Wait(); err == nil {
			t.Fatal("expected Login with wrong password to fail")
		}
	})

	t.Run("implicit TLS through ProviderNetwork verifies certificate", func(t *testing.T) {
		policy := outbound.Policy{Network: srv.ProviderNetwork(true, "imap.example.test")}
		conn, err := policy.DialTLSContext(t.Context(), "tcp", "imap.example.test:993", nil)
		if err != nil {
			t.Fatalf("DialTLSContext: %v", err)
		}
		client := imapclient.New(conn, nil)
		defer func() { _ = client.Close() }()

		if err := client.Login("alice@example.test", "app-pass-123").Wait(); err != nil {
			t.Fatalf("Login over TLS: %v", err)
		}
		_ = client.Logout().Wait()

		// Without trusting the server CA, TLS handshake fails.
		untrusted := outbound.Policy{Network: srv.ProviderNetwork(false, "imap.example.test")}
		if _, err := untrusted.DialTLSContext(t.Context(), "tcp", "imap.example.test:993", nil); err == nil {
			t.Fatal("expected untrusted TLS cert to be rejected")
		}
	})

	t.Run("STARTTLS through ProviderNetwork upgrades and enforces TLS before login", func(t *testing.T) {
		policy := outbound.Policy{Network: srv.ProviderNetwork(true, "imap.example.test")}

		// Plain LOGIN without STARTTLS must be rejected.
		rawConn, err := policy.DialContext(t.Context(), "tcp", "imap.example.test:143")
		if err != nil {
			t.Fatalf("DialContext for plain check: %v", err)
		}
		plainClient := imapclient.New(rawConn, nil)
		if err := plainClient.Login("alice@example.test", "app-pass-123").Wait(); err == nil {
			_ = plainClient.Close()
			t.Fatal("expected LOGIN without STARTTLS to be rejected")
		}
		_ = plainClient.Close()

		// STARTTLS upgrade succeeds with verified certificate.
		conn, err := policy.DialContext(t.Context(), "tcp", "imap.example.test:143")
		if err != nil {
			t.Fatalf("DialContext for STARTTLS: %v", err)
		}
		client, err := imapclient.NewStartTLS(conn, &imapclient.Options{
			TLSConfig: policy.TLSConfig("imap.example.test", &tls.Config{}),
		})
		if err != nil {
			_ = conn.Close()
			t.Fatalf("NewStartTLS: %v", err)
		}
		defer func() { _ = client.Close() }()

		if err := client.Login("alice@example.test", "app-pass-123").Wait(); err != nil {
			t.Fatalf("Login after STARTTLS: %v", err)
		}
		_ = client.Logout().Wait()
	})
}

func TestFakeIMAPServerSeedAndExternalMutations(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{EnablePlain: true})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	acct, err := srv.AddAccount("bob@example.test", "secret-pass")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	uid1, err := acct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "sender@example.test",
		To:      []string{"bob@example.test"},
		Subject: "Welcome to Outpost",
		Body:    "Hello from another device.",
		Date:    time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("DeliverMessage 1: %v", err)
	}
	uid2, err := acct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "sender@example.test",
		To:      []string{"bob@example.test"},
		Subject: "Second message",
		Body:    "To be expunged.",
		Date:    time.Date(2026, 11, 30, 13, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("DeliverMessage 2: %v", err)
	}

	// Mutate flags and expunge "from another device".
	if err := acct.SetFlags("INBOX", []imap.UID{uid1}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
		t.Fatalf("SetFlags(Flagged): %v", err)
	}
	if err := acct.SetFlags("INBOX", []imap.UID{uid2}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
		t.Fatalf("SetFlags(Deleted): %v", err)
	}
	if err := acct.Expunge("INBOX"); err != nil {
		t.Fatalf("Expunge: %v", err)
	}

	// Verify via real IMAP client that only uid1 remains with \Flagged and expected body.
	conn, err := net.Dial("tcp", srv.PlainAddr())
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	client := imapclient.New(conn, nil)
	defer func() { _ = client.Close() }()

	if err := client.Login("bob@example.test", "secret-pass").Wait(); err != nil {
		t.Fatalf("Login: %v", err)
	}
	sel, err := client.Select("INBOX", nil).Wait()
	if err != nil {
		t.Fatalf("Select INBOX: %v", err)
	}
	if sel.NumMessages != 1 {
		t.Fatalf("INBOX NumMessages = %d, want 1", sel.NumMessages)
	}

	var seqSet imap.SeqSet
	seqSet.AddNum(1)
	msgs, err := client.Fetch(seqSet, &imap.FetchOptions{
		UID:      true,
		Flags:    true,
		Envelope: true,
		BodySection: []*imap.FetchItemBodySection{
			{Peek: true},
		},
	}).Collect()
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if len(msgs) != 1 {
		t.Fatalf("fetched %d messages, want 1", len(msgs))
	}
	if msgs[0].UID != uid1 {
		t.Fatalf("fetched UID = %d, want %d", msgs[0].UID, uid1)
	}
	if msgs[0].Envelope == nil || msgs[0].Envelope.Subject != "Welcome to Outpost" {
		t.Fatalf("fetched subject = %+v, want Welcome to Outpost", msgs[0].Envelope)
	}
	hasFlagged := false
	for _, f := range msgs[0].Flags {
		if f == imap.FlagFlagged {
			hasFlagged = true
		}
	}
	if !hasFlagged {
		t.Fatalf("expected \\Flagged on message, got %v", msgs[0].Flags)
	}
	body := msgs[0].FindBodySection(&imap.FetchItemBodySection{Peek: true})
	if !bytes.Contains(body, []byte("Hello from another device.")) {
		t.Fatalf("unexpected body: %q", string(body))
	}
}
