package fakemail_test

import (
	"net"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestAccountBulkSeedDistributedAndThreaded(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{
		EnablePlain: true,
		DisableSMTP: true,
		DisablePOP3: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	acct, err := srv.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	anchor := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
	res, err := acct.BulkSeed(fakemail.BulkSeedOptions{
		Count:    120,
		Seed:     42,
		Now:      anchor,
		SpanDays: 180,
	})
	if err != nil {
		t.Fatalf("BulkSeed: %v", err)
	}
	if res.Count != 120 {
		t.Fatalf("res.Count = %d, want 120", res.Count)
	}
	if res.Threads <= 0 || res.Threads >= res.Count {
		t.Fatalf("expected multi-message threads, got %d threads for %d messages", res.Threads, res.Count)
	}

	totalAcrossBoxes := 0
	for _, n := range res.Mailboxes {
		totalAcrossBoxes += n
	}
	if totalAcrossBoxes != 120 {
		t.Fatalf("sum(res.Mailboxes) = %d, want 120 (%v)", totalAcrossBoxes, res.Mailboxes)
	}
	for _, wantBox := range []string{"INBOX", "Sent", "Archive", "Projects", "Trash"} {
		if res.Mailboxes[wantBox] == 0 {
			t.Errorf("expected messages in %s, got map %v", wantBox, res.Mailboxes)
		}
	}

	// Verify actual IMAP counts and that threading headers (Message-ID, In-Reply-To, References) exist.
	conn, err := net.Dial("tcp", srv.PlainAddr())
	if err != nil {
		t.Fatalf("dial IMAP: %v", err)
	}
	client := imapclient.New(conn, nil)
	defer func() { _ = client.Close() }()
	if err := client.Login("alice@example.test", "secret").Wait(); err != nil {
		t.Fatalf("Login: %v", err)
	}

	imapTotal := uint32(0)
	for box, wantCount := range res.Mailboxes {
		sel, err := client.Select(box, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			t.Fatalf("Select %s: %v", box, err)
		}
		if int(sel.NumMessages) != wantCount {
			t.Fatalf("IMAP %s NumMessages = %d, want %d", box, sel.NumMessages, wantCount)
		}
		imapTotal += sel.NumMessages
	}
	if imapTotal != 120 {
		t.Fatalf("total IMAP messages = %d, want 120", imapTotal)
	}
	_ = client.Logout().Wait()

	inboxMsgs, err := acct.Messages("INBOX")
	if err != nil {
		t.Fatalf("Messages(INBOX): %v", err)
	}
	var sawReply, sawMessageID, sawSeen, sawUnseen bool
	seenMsgIDs := make(map[string]struct{}, len(inboxMsgs))
	for _, m := range inboxMsgs {
		raw := string(m.Raw)
		if m.MessageID != "" {
			sawMessageID = true
			if _, dup := seenMsgIDs[m.MessageID]; dup {
				t.Fatalf("duplicate Message-ID %q", m.MessageID)
			}
			seenMsgIDs[m.MessageID] = struct{}{}
		}
		if strings.Contains(raw, "\r\nIn-Reply-To: ") && strings.Contains(raw, "\r\nReferences: ") {
			sawReply = true
		}
		isSeen := false
		for _, f := range m.Flags {
			if f == imap.FlagSeen {
				isSeen = true
			}
		}
		if isSeen {
			sawSeen = true
		} else {
			sawUnseen = true
		}
	}
	if !sawMessageID {
		t.Error("expected generated messages to carry Message-ID headers")
	}
	if !sawReply {
		t.Error("expected generated messages to include threaded replies with In-Reply-To and References")
	}
	if !sawSeen || !sawUnseen {
		t.Errorf("expected both seen and unseen messages (sawSeen=%v, sawUnseen=%v)", sawSeen, sawUnseen)
	}

	// Second BulkSeed call with the same Seed produces distinct Message-IDs.
	res2, err := acct.BulkSeed(fakemail.BulkSeedOptions{
		Count:   10,
		Mailbox: "INBOX",
		Seed:    42,
		Now:     anchor,
	})
	if err != nil {
		t.Fatalf("second BulkSeed: %v", err)
	}
	if res2.Count != 10 || res2.Mailboxes["INBOX"] != 10 {
		t.Fatalf("second BulkSeed result = %+v", res2)
	}
	afterMsgs, err := acct.Messages("INBOX")
	if err != nil {
		t.Fatalf("Messages(INBOX) after second seed: %v", err)
	}
	if len(afterMsgs) != len(inboxMsgs)+10 {
		t.Fatalf("INBOX count = %d, want %d", len(afterMsgs), len(inboxMsgs)+10)
	}
	allIDs := make(map[string]struct{}, len(afterMsgs))
	for _, m := range afterMsgs {
		if _, dup := allIDs[m.MessageID]; dup {
			t.Fatalf("duplicate Message-ID %q across sequential BulkSeed calls", m.MessageID)
		}
		allIDs[m.MessageID] = struct{}{}
	}
}

func TestAccountBulkSeedEdgeCases(t *testing.T) {
	t.Parallel()

	srv, err := fakemail.Start(fakemail.Options{EnablePlain: true, DisableSMTP: true, DisablePOP3: true})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	acct, err := srv.AddAccount("bob@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	if _, err := acct.BulkSeed(fakemail.BulkSeedOptions{Count: -1}); err == nil {
		t.Fatal("expected error for negative count")
	}

	zero, err := acct.BulkSeed(fakemail.BulkSeedOptions{Count: 0})
	if err != nil {
		t.Fatalf("BulkSeed(0): %v", err)
	}
	if zero.Count != 0 || zero.Threads != 0 || len(zero.Mailboxes) != 0 {
		t.Fatalf("BulkSeed(0) = %+v, want empty", zero)
	}

	custom, err := acct.BulkSeed(fakemail.BulkSeedOptions{
		Count:   5,
		Mailbox: "CustomFolder",
	})
	if err != nil {
		t.Fatalf("BulkSeed custom mailbox: %v", err)
	}
	if custom.Count != 5 || custom.Mailboxes["CustomFolder"] != 5 {
		t.Fatalf("custom result = %+v", custom)
	}
	msgs, err := acct.Messages("CustomFolder")
	if err != nil || len(msgs) != 5 {
		t.Fatalf("Messages(CustomFolder) = %d, %v", len(msgs), err)
	}

	// Non-INBOX mailbox names are matched case-sensitively: having "Archive"
	// must not prevent creating and delivering into "archive".
	if err := acct.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatalf("CreateMailbox(Archive): %v", err)
	}
	lower, err := acct.BulkSeed(fakemail.BulkSeedOptions{
		Count:   3,
		Mailbox: "archive",
	})
	if err != nil {
		t.Fatalf("BulkSeed lowercase archive: %v", err)
	}
	if lower.Mailboxes["archive"] != 3 {
		t.Fatalf("lowercase archive result = %+v", lower)
	}

	// Determinism: two fresh accounts seeded with the same Seed and Now get
	// identical Message-IDs regardless of prior BulkSeed calls in the process.
	anchor := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
	a1, err := srv.AddAccount("det1@example.test", "pw")
	if err != nil {
		t.Fatal(err)
	}
	a2, err := srv.AddAccount("det2@example.test", "pw")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a1.BulkSeed(fakemail.BulkSeedOptions{Count: 6, Mailbox: "INBOX", Seed: 99, Now: anchor}); err != nil {
		t.Fatal(err)
	}
	if _, err := a2.BulkSeed(fakemail.BulkSeedOptions{Count: 6, Mailbox: "INBOX", Seed: 99, Now: anchor}); err != nil {
		t.Fatal(err)
	}
	m1, err := a1.Messages("INBOX")
	if err != nil {
		t.Fatal(err)
	}
	m2, err := a2.Messages("INBOX")
	if err != nil {
		t.Fatal(err)
	}
	if len(m1) != len(m2) {
		t.Fatalf("deterministic counts differ: %d vs %d", len(m1), len(m2))
	}
	for i := range m1 {
		if m1[i].MessageID != m2[i].MessageID {
			t.Fatalf("msg %d Message-ID mismatch: %q vs %q", i, m1[i].MessageID, m2[i].MessageID)
		}
	}
}
