package mail

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestIMAPNewMailArrivalSignal(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{DisableIdle: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Archive"); err != nil {
		t.Fatal(err)
	}

	// Seed initial messages before first sync.
	initialUID, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Initial inbox mail",
		Body:    "Already present on first sync.",
		Headers: map[string]string{"Message-ID": "<initial-1@studio.example>"},
	})
	if err != nil {
		t.Fatal(err)
	}
	archUID, err := box.DeliverMessage("Archive", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Archived older mail",
		Body:    "Will be moved remotely into INBOX later.",
		Headers: map[string]string{"Message-ID": "<archived-old@studio.example>"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = archUID

	f := newThreadFixture(t)
	dataDir := t.TempDir()
	f.svc.config = func() *config.Config { return &config.Config{DataDir: dataDir} }
	f.svc.providerNetwork = fake.ProviderNetwork(true, "imap.example.test")
	acctID := f.account(f.ws)
	f.exec(`UPDATE mail_accounts SET email = ?, imap_host = ?, imap_port = ?, imap_security = ?, imap_username = ? WHERE id = ?`,
		"alice@example.test", "imap.example.test", 993, SecurityTLS, "alice@example.test", acctID)
	// Add a Sending Identity alias for Alice to verify self-sent filtering on aliases.
	if _, err := f.store.WriteQueries().CreateMailIdentity(t.Context(), sqlcgen.CreateMailIdentityParams{
		ID: id.MustNew(id.PrefixSendingIdentity), WorkspaceID: f.ws, MailAccountID: acctID,
		Email: "alias@example.test", DisplayName: "Alice Alias",
		CreatedAt: "2026-11-30T12:00:00.000000Z", UpdatedAt: "2026-11-30T12:00:00.000000Z",
	}); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var got []NewMailArrival
	f.svc.onNewMail = func(_ context.Context, arrivals []NewMailArrival) {
		mu.Lock()
		got = append(got, arrivals...)
		mu.Unlock()
	}
	takeSubjects := func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := make([]string, len(got))
		for i, a := range got {
			out[i] = a.Subject
		}
		got = nil
		return out
	}

	syncOnce := func() {
		t.Helper()
		acct, err := f.store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: f.ws, ID: acctID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.svc.runSyncAccountIMAP(t.Context(), acct, AccountCredentials{IMAPPassword: "secret"}); err != nil {
			t.Fatalf("runSyncAccountIMAP: %v", err)
		}
	}

	// 1. Initial sync emits zero arrivals.
	syncOnce()
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("initial sync emitted arrivals %v, want none", subs)
	}

	// 2. Real new unread mail in INBOX emits one arrival; non-qualifying items do not.
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "Brand new message",
		Body:    "Should trigger arrival signal.",
		Headers: map[string]string{"Message-ID": "<brand-new@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "Already seen message",
		Body:    "Arrives with Seen flag.",
		Flags:   []imap.Flag{imap.FlagSeen},
		Headers: map[string]string{"Message-ID": "<already-seen@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "Draft in inbox",
		Body:    "Arrives with Draft flag.",
		Flags:   []imap.Flag{imap.FlagDraft},
		Headers: map[string]string{"Message-ID": "<draft-in-inbox@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Self sent primary",
		Body:    "Sent by primary address.",
		Headers: map[string]string{"Message-ID": "<self-primary@example.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alice Alias <alias@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Self sent alias",
		Body:    "Sent by alias identity.",
		Headers: map[string]string{"Message-ID": "<self-alias@example.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box.DeliverMessage("Archive", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "New in Archive",
		Body:    "Not in Inbox.",
		Headers: map[string]string{"Message-ID": "<archive-new@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	// Simulate another client moving an older archived message into INBOX (same Message-ID).
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Archived older mail",
		Body:    "Will be moved remotely into INBOX later.",
		Headers: map[string]string{"Message-ID": "<archived-old@studio.example>"},
	}); err != nil {
		t.Fatal(err)
	}

	syncOnce()
	if subs := takeSubjects(); !slices.Equal(subs, []string{"Brand new message"}) {
		t.Fatalf("incremental sync arrivals = %v, want [Brand new message]", subs)
	}

	// 3. Marking an existing message read then unread remotely emits zero arrivals.
	if err := box.SetFlags("INBOX", []imap.UID{initialUID}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
		t.Fatal(err)
	}
	syncOnce()
	if err := box.SetFlags("INBOX", []imap.UID{initialUID}, imap.StoreFlagsDel, imap.FlagSeen); err != nil {
		t.Fatal(err)
	}
	syncOnce()
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("flag toggle emitted arrivals %v, want none", subs)
	}

	// 4. Account excluded from All Inboxes emits zero arrivals.
	f.exec(`UPDATE mail_accounts SET include_in_all_inboxes = 0 WHERE id = ?`, acctID)
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "Excluded account arrival",
		Body:    "Account is excluded from All Inboxes.",
		Headers: map[string]string{"Message-ID": "<excluded-acct@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	syncOnce()
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("excluded account emitted arrivals %v, want none", subs)
	}

	// 5. Re-including the account and resetting UIDVALIDITY emits zero arrivals.
	f.exec(`UPDATE mail_accounts SET include_in_all_inboxes = 1 WHERE id = ?`, acctID)
	f.exec(`UPDATE mail_folders SET uidvalidity = uidvalidity + 999 WHERE mail_account_id = ? AND role = 'inbox'`, acctID)
	syncOnce()
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("UIDVALIDITY reset emitted arrivals %v, want none", subs)
	}

	// 6. Remote move of an older message after its source row was already expunged
	//    (no twin row in DB, but INTERNALDATE is older than the Inbox floor) emits zero arrivals.
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Old message moved after expunge",
		Body:    "Arrived last week and moved to INBOX after Archive expunged it.",
		Date:    time.Now().UTC().Add(-48 * time.Hour),
		Headers: map[string]string{"Message-ID": "<old-moved-after-expunge@studio.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	syncOnce()
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("older moved message emitted arrivals %v, want none", subs)
	}

	// 7. Gmail [Gmail]/All Mail holding a copy of a brand-new message before
	//    INBOX syncs must NOT suppress the INBOX arrival.
	if err := box.CreateMailbox("[Gmail]/All Mail"); err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE mail_accounts SET provider = 'gmail' WHERE id = ?`, acctID)
	syncOnce()
	takeSubjects()
	if _, err := box.DeliverMessage("[Gmail]/All Mail", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "Gmail race arrival",
		Body:    "Synced into All Mail before INBOX.",
		Headers: map[string]string{"Message-ID": "<gmail-all-mail-race@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	syncOnce()
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("All Mail sync emitted arrivals %v, want none", subs)
	}
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Ada <ada@external.example>",
		To:      []string{"alice@example.test"},
		Subject: "Gmail race arrival",
		Body:    "Synced into All Mail before INBOX.",
		Headers: map[string]string{"Message-ID": "<gmail-all-mail-race@external.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	syncOnce()
	if subs := takeSubjects(); !slices.Equal(subs, []string{"Gmail race arrival"}) {
		t.Fatalf("Gmail INBOX arrival with All Mail twin = %v, want [Gmail race arrival]", subs)
	}
}

func TestPOP3NewMailArrivalSignal(t *testing.T) {
	t.Parallel()

	h := newPOP3Harness(t, pop3HarnessOptions{})
	var mu sync.Mutex
	var got []NewMailArrival
	h.svc.onNewMail = func(_ context.Context, arrivals []NewMailArrival) {
		mu.Lock()
		got = append(got, arrivals...)
		mu.Unlock()
	}
	takeSubjects := func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := make([]string, len(got))
		for i, a := range got {
			out[i] = a.Subject
		}
		got = nil
		return out
	}

	// Seed two initial messages before first POP3 sync.
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
		Subject: "POP3 initial 1", Body: "First initial message.",
		Headers: map[string]string{"Message-ID": "<pop3-init-1@studio.example>"},
	})
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
		Subject: "POP3 initial 2", Body: "Second initial message.",
		Headers: map[string]string{"Message-ID": "<pop3-init-2@studio.example>"},
	})

	// 1. Initial POP3 sync emits zero arrivals.
	if _, err := h.sync(); err != nil {
		t.Fatalf("initial POP3 sync: %v", err)
	}
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("initial POP3 sync emitted arrivals %v, want none", subs)
	}

	// 2. Re-sync with keep retention and no new mail emits zero arrivals.
	if _, err := h.sync(); err != nil {
		t.Fatalf("repeat POP3 sync: %v", err)
	}
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("repeat POP3 sync emitted arrivals %v, want none", subs)
	}

	// 3. New external mail emits arrival; self-sent mail does not.
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Alice <alice@example.test>", To: []string{"alice@example.test"},
		Subject: "POP3 self sent", Body: "Sent by Alice.",
		Headers: map[string]string{"Message-ID": "<pop3-self@example.test>"},
	})
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Ada <ada@external.example>", To: []string{"alice@example.test"},
		Subject: "POP3 real arrival", Body: "Genuinely new POP3 mail.",
		Headers: map[string]string{"Message-ID": "<pop3-new@external.example>"},
	})
	if _, err := h.sync(); err != nil {
		t.Fatalf("incremental POP3 sync: %v", err)
	}
	if subs := takeSubjects(); !slices.Equal(subs, []string{"POP3 real arrival"}) {
		t.Fatalf("incremental POP3 sync arrivals = %v, want [POP3 real arrival]", subs)
	}

	// 4. Account excluded from All Inboxes emits zero arrivals.
	if _, err := h.store.Writer().ExecContext(t.Context(), `UPDATE mail_accounts SET include_in_all_inboxes = 0 WHERE id = ?`, h.acctID); err != nil {
		t.Fatal(err)
	}
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Ada <ada@external.example>", To: []string{"alice@example.test"},
		Subject: "POP3 excluded account", Body: "Should not notify.",
		Headers: map[string]string{"Message-ID": "<pop3-excl@external.example>"},
	})
	if _, err := h.sync(); err != nil {
		t.Fatalf("excluded POP3 sync: %v", err)
	}
	if subs := takeSubjects(); len(subs) != 0 {
		t.Fatalf("excluded POP3 account emitted arrivals %v, want none", subs)
	}
}
