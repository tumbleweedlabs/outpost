package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type rulesSyncIMAPFixture struct {
	t      *testing.T
	store  *db.Store
	jobs   *jobs.Manager
	clk    *clock.FakeClock
	svc    *Service
	fake   *fakemail.Server
	box    *fakemail.Account
	userID string
	wsID   string
	acctID string

	mu  sync.Mutex
	got []NewMailArrival
}

func newRulesSyncIMAPFixture(t *testing.T, seed func(box *fakemail.Account)) *rulesSyncIMAPFixture {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{
		DisableIdle: true,
		Hostnames:   []string{"imap.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	box, err := fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	for _, mbox := range []string{"Archive", "Trash", "Receipts"} {
		if err := box.CreateMailbox(mbox); err != nil {
			t.Fatalf("CreateMailbox(%s): %v", mbox, err)
		}
	}
	if seed != nil {
		seed(box)
	}

	dataDir := t.TempDir()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(t.Context()); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}
	ring, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 12, 9, 15, 0, 0, 0, time.UTC))
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	syncSvc := wsync.NewService(store, clk)

	f := &rulesSyncIMAPFixture{
		t:     t,
		store: store,
		jobs:  mgr,
		clk:   clk,
		fake:  fake,
		box:   box,
	}

	svc, err := NewService(Options{
		Store:           store,
		Crypto:          crypt,
		Jobs:            mgr,
		Sync:            syncSvc,
		Clock:           clk,
		Config:          func() *config.Config { return &config.Config{DataDir: dataDir} },
		ProviderNetwork: fake.ProviderNetwork(true, "imap.example.test"),
		OnNewMail: func(_ context.Context, arrivals []NewMailArrival) {
			f.mu.Lock()
			f.got = append(f.got, arrivals...)
			f.mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	f.svc = svc

	f.userID = id.MustNew(id.PrefixUser)
	f.wsID = "wks_" + strings.TrimPrefix(f.userID, "usr_")
	now := db.FormatTime(clk.Now().UTC())
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: f.userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice", StorageSlug: "alice",
			Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: f.wsID, UserID: f.userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, f.userID)
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	acct, err := svc.CreateAccount(t.Context(), f.wsID, f.userID, CreateAccountParams{
		Name:         "Alice",
		Email:        "alice@example.test",
		IMAPHost:     "imap.example.test",
		IMAPPort:     993,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test",
		IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	f.acctID = acct.ID

	// Add an alias Sending Identity to verify own-address echo filtering.
	if _, err := store.WriteQueries().CreateMailIdentity(t.Context(), sqlcgen.CreateMailIdentityParams{
		ID:            id.MustNew(id.PrefixSendingIdentity),
		WorkspaceID:   f.wsID,
		MailAccountID: f.acctID,
		Email:         "alias@example.test",
		DisplayName:   "Alice Alias",
		CreatedAt:     now,
		UpdatedAt:     now,
	}); err != nil {
		t.Fatalf("CreateMailIdentity: %v", err)
	}

	return f
}

func (f *rulesSyncIMAPFixture) exec(query string, args ...any) {
	f.t.Helper()
	if _, err := f.store.Writer().ExecContext(f.t.Context(), query, args...); err != nil {
		f.t.Fatalf("%s: %v", query, err)
	}
}

func (f *rulesSyncIMAPFixture) syncOnce() {
	f.t.Helper()
	acct, err := f.store.Queries().GetMailAccountForSync(f.t.Context(), sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: f.wsID, ID: f.acctID,
	})
	if err != nil {
		f.t.Fatalf("GetMailAccountForSync: %v", err)
	}
	if _, err := f.svc.runSyncAccountIMAP(f.t.Context(), acct, AccountCredentials{IMAPPassword: "secret"}); err != nil {
		f.t.Fatalf("runSyncAccountIMAP: %v", err)
	}
}

func (f *rulesSyncIMAPFixture) takeArrivals() []NewMailArrival {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := slices.Clone(f.got)
	f.got = nil
	return out
}

func (f *rulesSyncIMAPFixture) takeArrivalSubjects() []string {
	arrivals := f.takeArrivals()
	out := make([]string, len(arrivals))
	for i, a := range arrivals {
		out[i] = a.Subject
	}
	return out
}

func (f *rulesSyncIMAPFixture) foldersByName() map[string]sqlcgen.MailFolder {
	f.t.Helper()
	rows, err := f.store.Queries().ListMailFoldersForAccount(f.t.Context(), sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID:   f.wsID,
		MailAccountID: f.acctID,
	})
	if err != nil {
		f.t.Fatalf("ListMailFoldersForAccount: %v", err)
	}
	out := make(map[string]sqlcgen.MailFolder, len(rows))
	for _, r := range rows {
		out[r.ImapName] = r
	}
	return out
}

func (f *rulesSyncIMAPFixture) messageBySubject(subject string) sqlcgen.MailMessage {
	f.t.Helper()
	var msgID string
	if err := f.store.Reader().QueryRowContext(f.t.Context(),
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = ? ORDER BY created_at DESC LIMIT 1`,
		f.wsID, subject).Scan(&msgID); err != nil {
		f.t.Fatalf("find message %q: %v", subject, err)
	}
	msg, err := f.store.Queries().GetMailMessage(f.t.Context(), sqlcgen.GetMailMessageParams{
		WorkspaceID: f.wsID, ID: msgID,
	})
	if err != nil {
		f.t.Fatalf("GetMailMessage(%s): %v", msgID, err)
	}
	return msg
}

func (f *rulesSyncIMAPFixture) mustGetRule(ruleID string) sqlcgen.MailRule {
	f.t.Helper()
	row, err := f.store.Queries().GetMailRule(f.t.Context(), sqlcgen.GetMailRuleParams{
		WorkspaceID: f.wsID, ID: ruleID,
	})
	if err != nil {
		f.t.Fatalf("GetMailRule(%s): %v", ruleID, err)
	}
	return row
}

func TestRulesSyncIMAPEligibilityAndSuppression(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.UTC)
	f := newRulesSyncIMAPFixture(t, func(box *fakemail.Account) {
		// Seed initial Inbox and Archive messages before initial sync.
		if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "Alerts <alerts@vendor.test>",
			To:      []string{"alice@example.test"},
			Subject: "Initial auto-archive candidate",
			Body:    "Present before initial sync.",
			Date:    now.Add(-2 * time.Hour),
			Headers: map[string]string{"Message-ID": "<init-inbox-1@vendor.test>"},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := box.DeliverMessage("Archive", fakemail.SeedMessage{
			From:    "Alerts <alerts@vendor.test>",
			To:      []string{"alice@example.test"},
			Subject: "Already in Archive",
			Body:    "Archived before incremental sync.",
			Date:    now.Add(-3 * time.Hour),
			Headers: map[string]string{"Message-ID": "<known-in-archive@vendor.test>"},
		}); err != nil {
			t.Fatal(err)
		}
	})

	// Create an enabled rule BEFORE initial sync so we prove initial sync is excluded.
	archiveRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Archive vendor alerts",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldFrom, Operator: RuleOpContains, Value: "alerts@vendor.test"}},
		Actions:    []MailRuleAction{{Type: RuleActionArchive}},
	})
	if err != nil {
		t.Fatalf("CreateRule archive: %v", err)
	}

	// 1. Initial mailbox sync: rules MUST NOT execute and zero notifications fire.
	f.syncOnce()
	folders := f.foldersByName()
	if got := f.takeArrivalSubjects(); len(got) != 0 {
		t.Fatalf("initial sync emitted arrivals %v, want none", got)
	}
	if msg := f.messageBySubject("Initial auto-archive candidate"); msg.FolderID != folders["INBOX"].ID {
		t.Fatalf("initial sync message moved to %s, want INBOX %s", msg.FolderID, folders["INBOX"].ID)
	}
	if r := f.mustGetRule(archiveRule.ID); r.MatchCount != 0 || r.LastMatchedAt.Valid {
		t.Fatalf("initial sync mutated rule stats: count=%d last=%v", r.MatchCount, r.LastMatchedAt)
	}

	// 2. UIDVALIDITY full resync: rules MUST NOT execute on re-downloaded Inbox messages.
	f.exec(`UPDATE mail_folders SET uidvalidity = uidvalidity + 500 WHERE id = ?`, folders["INBOX"].ID)
	f.syncOnce()
	if got := f.takeArrivalSubjects(); len(got) != 0 {
		t.Fatalf("UIDVALIDITY resync emitted arrivals %v, want none", got)
	}
	if msg := f.messageBySubject("Initial auto-archive candidate"); msg.FolderID != folders["INBOX"].ID {
		t.Fatalf("UIDVALIDITY resync moved message to %s, want INBOX %s", msg.FolderID, folders["INBOX"].ID)
	}
	if r := f.mustGetRule(archiveRule.ID); r.MatchCount != 0 {
		t.Fatalf("UIDVALIDITY resync incremented match_count to %d, want 0", r.MatchCount)
	}

	// 3. Remote search ingestion: hydrating a matching message via SearchRemote MUST NOT execute rules.
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alerts <alerts@vendor.test>",
		To:      []string{"alice@example.test"},
		Subject: "Remote search hydrated alert",
		Body:    "UniqueTokenRemoteSearch991",
		Date:    now.Add(-90 * time.Minute),
		Headers: map[string]string{"Message-ID": "<remote-search-1@vendor.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	remoteRes, err := f.svc.SearchRemote(t.Context(), f.wsID, RemoteSearchParams{
		Query: "UniqueTokenRemoteSearch991",
	})
	if err != nil {
		t.Fatalf("SearchRemote: %v", err)
	}
	if remoteRes.Hydrated != 1 {
		t.Fatalf("SearchRemote hydrated = %d, want 1", remoteRes.Hydrated)
	}
	if msg := f.messageBySubject("Remote search hydrated alert"); msg.FolderID != folders["INBOX"].ID {
		t.Fatalf("SearchRemote message moved to %s, want INBOX %s", msg.FolderID, folders["INBOX"].ID)
	}
	if r := f.mustGetRule(archiveRule.ID); r.MatchCount != 0 {
		t.Fatalf("SearchRemote incremented match_count to %d, want 0", r.MatchCount)
	}
	if got := f.takeArrivalSubjects(); len(got) != 0 {
		t.Fatalf("SearchRemote emitted arrivals %v, want none", got)
	}
	// Subsequent incremental sync sees the already-stored UID (version > 1 on upsert if fetched,
	// or already present in local) and must NOT run rules on the hydrated message.
	f.syncOnce()
	if msg := f.messageBySubject("Remote search hydrated alert"); msg.FolderID != folders["INBOX"].ID {
		t.Fatalf("sync after SearchRemote moved hydrated message to %s, want INBOX", msg.FolderID)
	}
	if r := f.mustGetRule(archiveRule.ID); r.MatchCount != 0 {
		t.Fatalf("sync after SearchRemote incremented match_count to %d, want 0", r.MatchCount)
	}

	// Add rules covering all actions and conditions (including body matching).
	markReadRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Mark read digests",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "mark-read-tag"}},
		Actions:    []MailRuleAction{{Type: RuleActionMarkRead}},
	})
	if err != nil {
		t.Fatal(err)
	}
	trashRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Trash spam token",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldBody, Operator: RuleOpContains, Value: "trash-body-secret"}},
		Actions:    []MailRuleAction{{Type: RuleActionTrash}},
	})
	if err != nil {
		t.Fatal(err)
	}
	starRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Star VIP",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "star-only-tag"}},
		Actions:    []MailRuleAction{{Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatal(err)
	}
	pinRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Pin important",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "pin-only-tag"}},
		Actions:    []MailRuleAction{{Type: RuleActionPin}},
	})
	if err != nil {
		t.Fatal(err)
	}
	moveReceiptsRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:          "Move receipts",
		MailAccountID: f.acctID,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "receipt-move-tag"}},
		Actions:       []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: folders["Receipts"].ID}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Disabled rule must never run automatically.
	disabledRule, err := f.svc.CreateRule(t.Context(), f.wsID, f.userID, CreateMailRuleParams{
		Name:       "Disabled trash",
		Enabled:    boolPtrExec(false),
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "unmatched-plain"}},
		Actions:    []MailRuleAction{{Type: RuleActionTrash}},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 4. Incremental Inbox sync: test exclusions (draft, own primary, own alias,
	//    cross-folder duplicate, non-Inbox folder) AND inclusions (already-read,
	//    old-dated late delivery bypassing arrivalFloorSkew & LocalCopyWindow)
	//    AND notification suppression vs non-suppression.
	f.exec(`UPDATE mail_accounts SET local_copy_window = '30d' WHERE id = ?`, f.acctID)

	deliveries := []struct {
		box string
		msg fakemail.SeedMessage
	}{
		// Excluded: draft in INBOX
		{"INBOX", fakemail.SeedMessage{
			From: "Alerts <alerts@vendor.test>", To: []string{"alice@example.test"},
			Subject: "Draft alert", Body: "Draft copy.", Date: now,
			Flags: []imap.Flag{imap.FlagDraft}, Headers: map[string]string{"Message-ID": "<excl-draft@vendor.test>"},
		}},
		// Excluded: own primary address echo (matches star-only-tag)
		{"INBOX", fakemail.SeedMessage{
			From: "Alice <alice@example.test>", To: []string{"alice@example.test"},
			Subject: "Self primary star-only-tag", Body: "Echo.", Date: now,
			Headers: map[string]string{"Message-ID": "<excl-self-primary@example.test>"},
		}},
		// Excluded: own alias Sending Identity echo (matches star-only-tag)
		{"INBOX", fakemail.SeedMessage{
			From: "Alice Alias <alias@example.test>", To: []string{"alice@example.test"},
			Subject: "Self alias star-only-tag", Body: "Alias echo.", Date: now,
			Headers: map[string]string{"Message-ID": "<excl-self-alias@example.test>"},
		}},
		// Excluded: message already known in Archive (moved/copied back into INBOX)
		{"INBOX", fakemail.SeedMessage{
			From: "Alerts <alerts@vendor.test>", To: []string{"alice@example.test"},
			Subject: "Already in Archive copied to INBOX", Body: "Duplicate from Archive.", Date: now,
			Headers: map[string]string{"Message-ID": "<known-in-archive@vendor.test>"},
		}},
		// Excluded: arrival directly into Archive (non-Inbox)
		{"Archive", fakemail.SeedMessage{
			From: "VIP <vip@external.test>", To: []string{"alice@example.test"},
			Subject: "Direct archive star-only-tag", Body: "Not in Inbox.", Date: now,
			Headers: map[string]string{"Message-ID": "<excl-non-inbox@external.test>"},
		}},
		// Included (rulesEligible=true, notifyEligible=false): already \Seen on another device
		{"INBOX", fakemail.SeedMessage{
			From: "VIP <vip@external.test>", To: []string{"alice@example.test"},
			Subject: "Already seen star-only-tag", Body: "Read on phone.", Date: now,
			Flags: []imap.Flag{imap.FlagSeen}, Headers: map[string]string{"Message-ID": "<incl-seen@external.test>"},
		}},
		// Included (rulesEligible=true, notifyEligible=false): late-delivered old date
		// (> arrivalFloorSkew AND > 30d LocalCopyWindow!) matching a BODY rule!
		{"INBOX", fakemail.SeedMessage{
			From: "Promo <promo@external.test>", To: []string{"alice@example.test"},
			Subject: "Old late-delivered body match", Body: "Contains trash-body-secret inside old body.",
			Date:    now.AddDate(0, 0, -45),
			Headers: map[string]string{"Message-ID": "<incl-old-body@external.test>"},
		}},
		// Suppressed notification: archive
		{"INBOX", fakemail.SeedMessage{
			From: "Alerts <alerts@vendor.test>", To: []string{"alice@example.test"},
			Subject: "Fresh vendor alert", Body: "Auto-archived.", Date: now,
			Headers: map[string]string{"Message-ID": "<suppress-archive@vendor.test>"},
		}},
		// Suppressed notification: mark_read
		{"INBOX", fakemail.SeedMessage{
			From: "Digest <digest@external.test>", To: []string{"alice@example.test"},
			Subject: "Daily mark-read-tag", Body: "Auto-marked read.", Date: now,
			Headers: map[string]string{"Message-ID": "<suppress-read@external.test>"},
		}},
		// Suppressed notification: trash (via body condition)
		{"INBOX", fakemail.SeedMessage{
			From: "Ads <ads@external.test>", To: []string{"alice@example.test"},
			Subject: "Buy stuff", Body: "Contains trash-body-secret right here.", Date: now,
			Headers: map[string]string{"Message-ID": "<suppress-trash@external.test>"},
		}},
		// Non-suppressed notification: star only
		{"INBOX", fakemail.SeedMessage{
			From: "VIP <vip@external.test>", To: []string{"alice@example.test"},
			Subject: "Fresh star-only-tag", Body: "Starred and notifies.", Date: now,
			Headers: map[string]string{"Message-ID": "<notify-star@external.test>"},
		}},
		// Non-suppressed notification: pin only
		{"INBOX", fakemail.SeedMessage{
			From: "Lead <lead@external.test>", To: []string{"alice@example.test"},
			Subject: "Fresh pin-only-tag", Body: "Pinned and notifies.", Date: now,
			Headers: map[string]string{"Message-ID": "<notify-pin@external.test>"},
		}},
		// Non-suppressed notification: move_to_folder (custom Receipts without mark_read)
		{"INBOX", fakemail.SeedMessage{
			From: "Store <store@external.test>", To: []string{"alice@example.test"},
			Subject: "Fresh receipt-move-tag", Body: "Moved to Receipts and notifies.", Date: now,
			Headers: map[string]string{"Message-ID": "<notify-move@external.test>"},
		}},
		// Non-suppressed notification: unmatched (disabled rule must not touch it)
		{"INBOX", fakemail.SeedMessage{
			From: "Friend <friend@external.test>", To: []string{"alice@example.test"},
			Subject: "Fresh unmatched-plain", Body: "Ordinary mail.", Date: now,
			Headers: map[string]string{"Message-ID": "<notify-plain@external.test>"},
		}},
	}
	for _, d := range deliveries {
		if _, err := f.box.DeliverMessage(d.box, d.msg); err != nil {
			t.Fatalf("deliver %s: %v", d.msg.Subject, err)
		}
	}

	f.syncOnce()

	// Verify exclusions stayed untouched in their folders.
	if m := f.messageBySubject("Draft alert"); m.FolderID != folders["INBOX"].ID {
		t.Fatalf("draft alert moved to %s, want INBOX", m.FolderID)
	}
	if m := f.messageBySubject("Self primary star-only-tag"); m.IsFlagged != 0 {
		t.Fatal("own primary address echo was starred by rule")
	}
	if m := f.messageBySubject("Self alias star-only-tag"); m.IsFlagged != 0 {
		t.Fatal("own alias identity echo was starred by rule")
	}
	if m := f.messageBySubject("Already in Archive copied to INBOX"); m.FolderID != folders["INBOX"].ID {
		t.Fatalf("cross-folder duplicate moved to %s, want INBOX", m.FolderID)
	}
	if m := f.messageBySubject("Direct archive star-only-tag"); m.IsFlagged != 0 {
		t.Fatal("non-Inbox Archive arrival was starred by rule")
	}

	// Verify inclusions WERE processed by rules.
	if m := f.messageBySubject("Already seen star-only-tag"); m.IsFlagged != 1 || m.IsRead != 1 {
		t.Fatalf("already-seen arrival = flagged:%d read:%d, want flagged=1 read=1", m.IsFlagged, m.IsRead)
	}
	if m := f.messageBySubject("Old late-delivered body match"); m.FolderID != folders["Trash"].ID || m.BodyFetched != 1 {
		t.Fatalf("old late-delivered body match = folder:%s bodyFetched:%d, want Trash(%s) bodyFetched=1",
			m.FolderID, m.BodyFetched, folders["Trash"].ID)
	}
	if m := f.messageBySubject("Fresh vendor alert"); m.FolderID != folders["Archive"].ID {
		t.Fatalf("Fresh vendor alert folder = %s, want Archive %s", m.FolderID, folders["Archive"].ID)
	}
	if m := f.messageBySubject("Daily mark-read-tag"); m.FolderID != folders["INBOX"].ID || m.IsRead != 1 {
		t.Fatalf("Daily mark-read-tag = folder:%s read:%d, want INBOX read=1", m.FolderID, m.IsRead)
	}
	if m := f.messageBySubject("Buy stuff"); m.FolderID != folders["Trash"].ID {
		t.Fatalf("Buy stuff folder = %s, want Trash %s", m.FolderID, folders["Trash"].ID)
	}
	if m := f.messageBySubject("Fresh star-only-tag"); m.FolderID != folders["INBOX"].ID || m.IsFlagged != 1 || m.IsRead != 0 {
		t.Fatalf("Fresh star-only-tag = folder:%s flagged:%d read:%d", m.FolderID, m.IsFlagged, m.IsRead)
	}
	if m := f.messageBySubject("Fresh pin-only-tag"); m.FolderID != folders["INBOX"].ID || m.PinnedAt == "" || m.IsRead != 0 {
		t.Fatalf("Fresh pin-only-tag = folder:%s pinned:%q read:%d", m.FolderID, m.PinnedAt, m.IsRead)
	}
	if m := f.messageBySubject("Fresh receipt-move-tag"); m.FolderID != folders["Receipts"].ID || m.IsRead != 0 {
		t.Fatalf("Fresh receipt-move-tag = folder:%s read:%d, want Receipts read=0", m.FolderID, m.IsRead)
	}
	if m := f.messageBySubject("Fresh unmatched-plain"); m.FolderID != folders["INBOX"].ID || m.IsRead != 0 || m.IsFlagged != 0 {
		t.Fatalf("Fresh unmatched-plain = folder:%s read:%d flagged:%d", m.FolderID, m.IsRead, m.IsFlagged)
	}

	// Verify notification suppression: ONLY star-only, pin-only, move_to_folder (Receipts), and unmatched notified!
	// Also verify custom move_to_folder arrival carries the destination FolderID (Receipts), not INBOX.
	wantNotified := []string{
		"Fresh star-only-tag",
		"Fresh pin-only-tag",
		"Fresh receipt-move-tag",
		"Fresh unmatched-plain",
	}
	gotArrivals := f.takeArrivals()
	gotSubjects := make([]string, len(gotArrivals))
	for i, a := range gotArrivals {
		gotSubjects[i] = a.Subject
		if a.Subject == "Fresh receipt-move-tag" && a.FolderID != folders["Receipts"].ID {
			t.Fatalf("moved arrival FolderID = %q, want Receipts %q", a.FolderID, folders["Receipts"].ID)
		}
	}
	if !slices.Equal(gotSubjects, wantNotified) {
		t.Fatalf("IMAP notified arrivals = %v, want %v", gotSubjects, wantNotified)
	}

	// Verify match_count & last_matched_at for every rule.
	for _, tc := range []struct {
		name string
		id   string
		want int64
	}{
		{"archive", archiveRule.ID, 1},
		{"mark_read", markReadRule.ID, 1},
		{"trash", trashRule.ID, 2}, // Buy stuff + Old late-delivered body match
		{"star", starRule.ID, 2},   // Already seen + Fresh star-only
		{"pin", pinRule.ID, 1},
		{"move_receipts", moveReceiptsRule.ID, 1},
		{"disabled", disabledRule.ID, 0},
	} {
		r := f.mustGetRule(tc.id)
		if r.MatchCount != tc.want {
			t.Fatalf("rule %s match_count = %d, want %d", tc.name, r.MatchCount, tc.want)
		}
		if tc.want > 0 && !r.LastMatchedAt.Valid {
			t.Fatalf("rule %s missing last_matched_at", tc.name)
		}
		if tc.want == 0 && r.LastMatchedAt.Valid {
			t.Fatalf("rule %s should not have last_matched_at", tc.name)
		}
	}

	// 5. IncludeInAllInboxes == false: rules MUST STILL execute, while notifications stay off!
	f.exec(`UPDATE mail_accounts SET include_in_all_inboxes = 0 WHERE id = ?`, f.acctID)
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "VIP <vip@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Excluded account star-only-tag",
		Body:    "Account excluded from All Inboxes.",
		Date:    now.Add(time.Minute),
		Headers: map[string]string{"Message-ID": "<excl-allinboxes-star@external.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncOnce()
	if m := f.messageBySubject("Excluded account star-only-tag"); m.IsFlagged != 1 {
		t.Fatal("IncludeInAllInboxes=false arrival was NOT processed by star rule")
	}
	if r := f.mustGetRule(starRule.ID); r.MatchCount != 3 {
		t.Fatalf("starRule match_count after IncludeInAllInboxes=false = %d, want 3", r.MatchCount)
	}
	if got := f.takeArrivalSubjects(); len(got) != 0 {
		t.Fatalf("IncludeInAllInboxes=false emitted arrivals %v, want none", got)
	}

	// 6. Gmail [Gmail]/All Mail twin MUST NOT exclude an INBOX arrival from rulesEligible.
	f.exec(`UPDATE mail_accounts SET include_in_all_inboxes = 1, provider = 'gmail' WHERE id = ?`, f.acctID)
	if err := f.box.CreateMailbox("[Gmail]/All Mail"); err != nil {
		t.Fatal(err)
	}
	f.syncOnce()
	f.takeArrivalSubjects()
	if _, err := f.box.DeliverMessage("[Gmail]/All Mail", fakemail.SeedMessage{
		From:    "VIP <vip@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Gmail twin star-only-tag",
		Body:    "All Mail synced first.",
		Date:    now.Add(2 * time.Minute),
		Headers: map[string]string{"Message-ID": "<gmail-twin-star@external.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncOnce()
	f.takeArrivalSubjects()
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "VIP <vip@external.test>",
		To:      []string{"alice@example.test"},
		Subject: "Gmail twin star-only-tag",
		Body:    "All Mail synced first.",
		Date:    now.Add(2 * time.Minute),
		Headers: map[string]string{"Message-ID": "<gmail-twin-star@external.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncOnce()
	if got := f.takeArrivalSubjects(); !slices.Equal(got, []string{"Gmail twin star-only-tag"}) {
		t.Fatalf("Gmail twin arrival notifications = %v, want [Gmail twin star-only-tag]", got)
	}
	if r := f.mustGetRule(starRule.ID); r.MatchCount != 4 {
		t.Fatalf("starRule match_count after Gmail All Mail twin = %d, want 4", r.MatchCount)
	}

	// 7. Combined arrival + remote flag change in the SAME incremental sync (M1):
	//    applyFolderDelta must defer its item.changed until after rules archive
	//    the arrival so no SSE event fires while the arrival is still unread in INBOX.
	initMsg := f.messageBySubject("Initial auto-archive candidate")
	if err := f.box.SetFlags("INBOX", []imap.UID{imap.UID(initMsg.Uid)}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
		t.Fatalf("SetFlags on initial msg: %v", err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alerts <alerts@vendor.test>",
		To:      []string{"alice@example.test"},
		Subject: "Combined delta and archive arrival",
		Body:    "Arrives alongside a remote flag change.",
		Date:    now.Add(2*time.Minute + 30*time.Second),
		Headers: map[string]string{"Message-ID": "<combined-delta-archive@vendor.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	var preRuleNotified bool
	var mailChangeEvents int
	unsub := f.svc.syncSvc.Subscribe(func(ch wsync.Change) {
		if ch.WorkspaceID != f.wsID || ch.Pillar != "mail" {
			return
		}
		mailChangeEvents++
		var folderID string
		err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id FROM mail_messages WHERE workspace_id = ? AND subject = ?`,
			f.wsID, "Combined delta and archive arrival").Scan(&folderID)
		if err == nil && folderID == folders["INBOX"].ID {
			preRuleNotified = true
		}
	})
	f.syncOnce()
	unsub()
	if mailChangeEvents == 0 {
		t.Fatal("expected at least one mail sync change event after combined delta + rule sync")
	}
	if preRuleNotified {
		t.Fatal("mail item.changed fired while archived arrival was still in INBOX")
	}
	if m := f.messageBySubject("Combined delta and archive arrival"); m.FolderID != folders["Archive"].ID {
		t.Fatalf("combined arrival folder = %s, want Archive", m.FolderID)
	}
	if got := f.takeArrivalSubjects(); len(got) != 0 {
		t.Fatalf("combined archived arrival emitted notifications %v, want none", got)
	}

	// 8. Direct guard checks for commitMessageBatch:
	//    (a) uidValidityChanged=true with incrementalSync=true & evaluateRules=true stays ineligible.
	//    (b) re-committing an existing UID (resumed sync) sees version > 1 and is not re-evaluated.
	guardRes, err := f.svc.commitMessageBatch(t.Context(), f.wsID, f.acctID, folders["INBOX"].ID, true, true, true, time.Time{}, []stagedMessage{{
		uid:             999001,
		uidValidity:     folders["INBOX"].Uidvalidity + 77,
		envelopeSubject: "UIDVALIDITY direct guard",
		envelopeFrom:    []MailAddress{{Name: "Alerts", Address: "alerts@vendor.test"}},
		receivedAt:      db.FormatTime(now.Add(4 * time.Minute)),
		sentAt:          now.Add(4 * time.Minute).Format(time.RFC3339),
		sizeBytes:       64,
		parsed:          ParsedMIME{MessageID: "<uidv-direct-guard@vendor.test>"},
	}})
	if err != nil {
		t.Fatalf("commitMessageBatch uidValidityChanged guard: %v", err)
	}
	if len(guardRes.ruleEligible) != 0 || len(guardRes.arrivals) != 0 {
		t.Fatalf("uidValidityChanged=true returned ruleEligible=%d arrivals=%d, want 0/0",
			len(guardRes.ruleEligible), len(guardRes.arrivals))
	}
	recommitMsg := f.messageBySubject("Initial auto-archive candidate")
	recommitRes, err := f.svc.commitMessageBatch(t.Context(), f.wsID, f.acctID, folders["INBOX"].ID, false, true, true, time.Time{}, []stagedMessage{{
		uid:             recommitMsg.Uid,
		uidValidity:     recommitMsg.Uidvalidity,
		envelopeSubject: recommitMsg.Subject,
		envelopeFrom:    []MailAddress{{Name: "Alerts", Address: "alerts@vendor.test"}},
		receivedAt:      recommitMsg.ReceivedAt,
		sentAt:          recommitMsg.SentAt,
		sizeBytes:       recommitMsg.SizeBytes,
		parsed:          ParsedMIME{MessageID: recommitMsg.MessageIDHeader},
	}})
	if err != nil {
		t.Fatalf("commitMessageBatch recommit existing UID: %v", err)
	}
	if len(recommitRes.ruleEligible) != 0 || len(recommitRes.arrivals) != 0 {
		t.Fatalf("re-committed existing UID returned ruleEligible=%d arrivals=%d, want 0/0",
			len(recommitRes.ruleEligible), len(recommitRes.arrivals))
	}

	// 9. Atomic rule execution inside commitMessageBatch:
	//    (a) Concurrent readers never observe an un-ruled arrival sitting unread
	//        in INBOX before rules archive/suppress it in the same commit.
	//    (b) A cancelled context aborts the batch cleanly without leaving an
	//        unprocessed arrival committed.
	var sawRowBeforeRules bool
	var readerChecked bool
	f.svc.beforeExecArrivalRules = func(_ string, _ []string) error {
		readerChecked = true
		var folderID string
		qerr := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id FROM mail_messages WHERE workspace_id = ? AND subject = ?`,
			f.wsID, "Atomic rule arrival").Scan(&folderID)
		if !errors.Is(qerr, sql.ErrNoRows) {
			sawRowBeforeRules = true
		}
		return nil
	}
	atomicRes, err := f.svc.commitMessageBatch(t.Context(), f.wsID, f.acctID, folders["INBOX"].ID, false, true, true, time.Time{}, []stagedMessage{{
		uid:             999002,
		uidValidity:     folders["INBOX"].Uidvalidity,
		envelopeSubject: "Atomic rule arrival",
		envelopeFrom:    []MailAddress{{Name: "Alerts", Address: "alerts@vendor.test"}},
		receivedAt:      db.FormatTime(now.Add(5 * time.Minute)),
		sentAt:          now.Add(5 * time.Minute).Format(time.RFC3339),
		sizeBytes:       64,
		parsed:          ParsedMIME{MessageID: "<atomic-rule-arrival@vendor.test>"},
	}})
	f.svc.beforeExecArrivalRules = nil
	if err != nil || len(atomicRes.ruleEligible) != 1 || len(atomicRes.arrivals) != 0 {
		t.Fatalf("commitMessageBatch atomic rule test = (%+v, %v), want 1 ruleEligible and 0 unsuppressed arrivals", atomicRes, err)
	}
	if !readerChecked {
		t.Fatal("beforeExecArrivalRules hook did not run inside commitMessageBatch")
	}
	if sawRowBeforeRules {
		t.Fatal("concurrent reader observed newly arrived message in INBOX before rules finished")
	}
	if m := f.messageBySubject("Atomic rule arrival"); m.FolderID != folders["Archive"].ID {
		t.Fatalf("atomic-rule-arrival folder = %s, want Archive", m.FolderID)
	}

	// (b) Cancelling ctx inside the arrival rules savepoint fails savepoint
	//     rollback with ErrSavepointFailed and aborts the outer WriteTx cleanly
	//     so no unprocessed arrival is left committed.
	cancelledCtx, cancelNow := context.WithCancel(t.Context())
	defer cancelNow()
	f.svc.beforeExecArrivalRules = func(_ string, _ []string) error {
		cancelNow()
		return errors.New("cancelled during arrival rules")
	}
	_, cancelErr := f.svc.commitMessageBatch(cancelledCtx, f.wsID, f.acctID, folders["INBOX"].ID, false, true, true, time.Time{}, []stagedMessage{{
		uid:             999003,
		uidValidity:     folders["INBOX"].Uidvalidity,
		envelopeSubject: "Cancelled batch arrival",
		envelopeFrom:    []MailAddress{{Name: "Alerts", Address: "alerts@vendor.test"}},
		receivedAt:      db.FormatTime(now.Add(6 * time.Minute)),
		sentAt:          now.Add(6 * time.Minute).Format(time.RFC3339),
		sizeBytes:       64,
		parsed:          ParsedMIME{MessageID: "<cancelled-batch-arrival@vendor.test>"},
	}})
	f.svc.beforeExecArrivalRules = nil
	if !errors.Is(cancelErr, db.ErrSavepointFailed) {
		t.Fatalf("mid-savepoint cancelled commitMessageBatch err = %v, want ErrSavepointFailed", cancelErr)
	}
	var cancelledCount int
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ? AND subject = ?`,
		f.wsID, "Cancelled batch arrival").Scan(&cancelledCount); err != nil {
		t.Fatal(err)
	}
	if cancelledCount != 0 {
		t.Fatalf("cancelled batch left %d committed rows, want 0", cancelledCount)
	}

	// 10. Rule execution error isolation: a failure inside the arrival rules
	//     savepoint MUST roll back cleanly without failing or aborting sync.
	f.svc.beforeExecArrivalRules = func(_ string, _ []string) error {
		return errors.New("injected rule engine failure")
	}
	t.Cleanup(func() { f.svc.beforeExecArrivalRules = nil })
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alerts <alerts@vendor.test>",
		To:      []string{"alice@example.test"},
		Subject: "Survived rule failure",
		Body:    "Must still commit and notify.",
		Date:    now.Add(3 * time.Minute),
		Headers: map[string]string{"Message-ID": "<rule-error-isolation@vendor.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncOnce()
	if m := f.messageBySubject("Survived rule failure"); m.FolderID != folders["INBOX"].ID {
		t.Fatalf("message after rule failure = %s, want INBOX", m.FolderID)
	}
	if got := f.takeArrivalSubjects(); !slices.Equal(got, []string{"Survived rule failure"}) {
		t.Fatalf("arrivals after rule failure = %v, want [Survived rule failure]", got)
	}

	// Also verify savepoint failure (e.g. calling outside WriteTx) surfaces ErrSavepointFailed.
	f.svc.beforeExecArrivalRules = nil
	if _, err := f.svc.executeArrivalRulesSavepoint(t.Context(), f.wsID, []string{initMsg.ID}); !errors.Is(err, db.ErrSavepointFailed) {
		t.Fatalf("executeArrivalRulesSavepoint outside WriteTx = %v, want ErrSavepointFailed", err)
	}

	// 11. CONDSTORE mod-sequence fidelity for rule-enqueued flag write-backs:
	//     Because arrival rules now run inside commitMessageBatch (before
	//     applyFolderDelta advances mail_folders.highest_modseq), the new
	//     message's own fetched MODSEQ must be stored first so the queued
	//     mail.store_flags job carries BaseModSeq >= the message's server
	//     MODSEQ and UID STORE (UNCHANGEDSINCE) persists \Flagged without
	//     rolling back.
	inboxBefore, err := f.store.Queries().GetMailFolder(t.Context(), sqlcgen.GetMailFolderParams{
		WorkspaceID: f.wsID,
		ID:          folders["INBOX"].ID,
	})
	if err != nil {
		t.Fatalf("GetMailFolder(INBOX): %v", err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Boss <boss@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "CONDSTORE star-only-tag",
		Body:    "Rule stars this message on arrival.",
		Date:    now.Add(7 * time.Minute),
		Headers: map[string]string{"Message-ID": "<condstore-rule-modseq@example.test>"},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncOnce()
	modseqMsg := f.messageBySubject("CONDSTORE star-only-tag")
	if modseqMsg.IsFlagged != 1 {
		t.Fatalf("CONDSTORE arrival IsFlagged = %d, want 1", modseqMsg.IsFlagged)
	}
	if modseqMsg.Modseq <= inboxBefore.HighestModseq {
		t.Fatalf("CONDSTORE arrival Modseq = %d, want > prior folder HighestModseq (%d)",
			modseqMsg.Modseq, inboxBefore.HighestModseq)
	}
	rows, err := f.store.Reader().QueryContext(t.Context(),
		`SELECT id, payload_json FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued' ORDER BY created_at DESC`,
		f.wsID, KindStoreFlags)
	if err != nil {
		t.Fatalf("query store_flags jobs: %v", err)
	}
	var targetJobID string
	var targetPayload string
	var matchedItem *storeFlagsItem
	for rows.Next() {
		var jid, raw string
		if err := rows.Scan(&jid, &raw); err != nil {
			_ = rows.Close()
			t.Fatal(err)
		}
		var pl storeFlagsPayload
		if err := json.Unmarshal([]byte(raw), &pl); err != nil {
			_ = rows.Close()
			t.Fatal(err)
		}
		for i := range pl.Items {
			if pl.Items[i].MessageID == modseqMsg.ID {
				itemCopy := pl.Items[i]
				matchedItem = &itemCopy
				targetJobID = jid
				targetPayload = raw
				break
			}
		}
		if matchedItem != nil {
			break
		}
	}
	_ = rows.Close()
	if matchedItem == nil {
		t.Fatalf("expected queued %s job item for message %s", KindStoreFlags, modseqMsg.ID)
	}
	if matchedItem.BaseModSeq < modseqMsg.Modseq {
		t.Fatalf("store_flags BaseModSeq = %d, want >= message Modseq %d (prior folder HighestModseq %d)",
			matchedItem.BaseModSeq, modseqMsg.Modseq, inboxBefore.HighestModseq)
	}
	if err := f.svc.runStoreFlagsJob(t.Context(), jobs.RunContext{
		Job: jobs.Job{
			ID:          targetJobID,
			WorkspaceID: f.wsID,
			Kind:        KindStoreFlags,
			Payload:     json.RawMessage(targetPayload),
		},
	}); err != nil {
		t.Fatalf("runStoreFlagsJob: %v", err)
	}
	serverFlags, err := f.box.MessageFlags("INBOX", imap.UID(modseqMsg.Uid))
	if err != nil {
		t.Fatalf("fakemail MessageFlags: %v", err)
	}
	if !slices.Contains(serverFlags, imap.FlagFlagged) {
		t.Fatalf("fakemail server flags after store_flags = %v, want \\Flagged", serverFlags)
	}
	if after := f.messageBySubject("CONDSTORE star-only-tag"); after.IsFlagged != 1 {
		t.Fatalf("local IsFlagged after store_flags = %d, want 1 (must not roll back)", after.IsFlagged)
	}
}

func TestRulesSyncPOP3EligibilitySuppressionAndErrorIsolation(t *testing.T) {
	t.Parallel()

	h := newPOP3Harness(t, pop3HarnessOptions{})
	var mu sync.Mutex
	var got []NewMailArrival
	h.svc.onNewMail = func(_ context.Context, arrivals []NewMailArrival) {
		mu.Lock()
		got = append(got, arrivals...)
		mu.Unlock()
	}
	takeArrivals := func() []NewMailArrival {
		mu.Lock()
		defer mu.Unlock()
		out := slices.Clone(got)
		got = nil
		return out
	}
	takeArrivalSubjects := func() []string {
		arrivals := takeArrivals()
		out := make([]string, len(arrivals))
		for i, a := range arrivals {
			out[i] = a.Subject
		}
		return out
	}

	// Create a custom POP3 folder ("Receipts") alongside standard local folders.
	receiptsFolder, err := h.svc.CreateFolder(t.Context(), h.ws, h.userID, CreateFolderParams{
		AccountID: h.acctID,
		Name:      "Receipts",
	})
	if err != nil {
		t.Fatalf("CreateFolder Receipts: %v", err)
	}

	// Add an alias Sending Identity on this POP3 account.
	now := db.FormatTime(h.clk.Now().UTC())
	if _, err := h.store.WriteQueries().CreateMailIdentity(t.Context(), sqlcgen.CreateMailIdentityParams{
		ID:            id.MustNew(id.PrefixSendingIdentity),
		WorkspaceID:   h.ws,
		MailAccountID: h.acctID,
		Email:         "alice-pop-alias@example.test",
		DisplayName:   "Alice POP Alias",
		CreatedAt:     now,
		UpdatedAt:     now,
	}); err != nil {
		t.Fatalf("CreateMailIdentity: %v", err)
	}

	// Create enabled rules BEFORE initial POP3 sync.
	archiveRule, err := h.svc.CreateRule(t.Context(), h.ws, h.userID, CreateMailRuleParams{
		Name:       "POP3 archive vendor",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldFrom, Operator: RuleOpContains, Value: "alerts@vendor.test"}},
		Actions:    []MailRuleAction{{Type: RuleActionArchive}},
	})
	if err != nil {
		t.Fatal(err)
	}
	readRule, err := h.svc.CreateRule(t.Context(), h.ws, h.userID, CreateMailRuleParams{
		Name:       "POP3 mark read",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "pop-read"}},
		Actions:    []MailRuleAction{{Type: RuleActionMarkRead}},
	})
	if err != nil {
		t.Fatal(err)
	}
	trashRule, err := h.svc.CreateRule(t.Context(), h.ws, h.userID, CreateMailRuleParams{
		Name:       "POP3 trash body",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldBody, Operator: RuleOpContains, Value: "pop-trash-token"}},
		Actions:    []MailRuleAction{{Type: RuleActionTrash}},
	})
	if err != nil {
		t.Fatal(err)
	}
	starRule, err := h.svc.CreateRule(t.Context(), h.ws, h.userID, CreateMailRuleParams{
		Name:       "POP3 star",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "pop-star"}},
		Actions:    []MailRuleAction{{Type: RuleActionStar}},
	})
	if err != nil {
		t.Fatal(err)
	}
	pinRule, err := h.svc.CreateRule(t.Context(), h.ws, h.userID, CreateMailRuleParams{
		Name:       "POP3 pin",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "pop-pin"}},
		Actions:    []MailRuleAction{{Type: RuleActionPin}},
	})
	if err != nil {
		t.Fatal(err)
	}
	moveRule, err := h.svc.CreateRule(t.Context(), h.ws, h.userID, CreateMailRuleParams{
		Name:          "POP3 move receipts",
		MailAccountID: h.acctID,
		MatchMode:     RuleMatchAll,
		Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "pop-receipt"}},
		Actions:       []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: receiptsFolder.ID}},
	})
	if err != nil {
		t.Fatal(err)
	}

	msgBySubject := func(subject string) sqlcgen.MailMessage {
		t.Helper()
		var msgID string
		if err := h.store.Reader().QueryRowContext(t.Context(),
			`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = ? ORDER BY created_at DESC LIMIT 1`,
			h.ws, subject).Scan(&msgID); err != nil {
			t.Fatalf("find POP3 msg %q: %v", subject, err)
		}
		m, err := h.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{
			WorkspaceID: h.ws, ID: msgID,
		})
		if err != nil {
			t.Fatalf("GetMailMessage(%s): %v", msgID, err)
		}
		return m
	}
	folderByRole := func(role string) sqlcgen.MailFolder {
		t.Helper()
		f, err := localFolderByRole(t.Context(), h.store.Queries(), h.ws, h.acctID, role)
		if err != nil {
			t.Fatalf("localFolderByRole(%s): %v", role, err)
		}
		return f
	}
	ruleCount := func(ruleID string) int64 {
		t.Helper()
		r, err := h.store.Queries().GetMailRule(t.Context(), sqlcgen.GetMailRuleParams{
			WorkspaceID: h.ws, ID: ruleID,
		})
		if err != nil {
			t.Fatalf("GetMailRule(%s): %v", ruleID, err)
		}
		return r.MatchCount
	}

	// 1. Initial POP3 sync: rules MUST NOT execute on initial backfill.
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Alerts <alerts@vendor.test>", To: []string{"alice@example.test"},
		Subject: "POP3 initial matching alert", Body: "Already on server.",
		Headers: map[string]string{"Message-ID": "<pop3-init-rule@vendor.test>"},
	})
	if _, err := h.sync(); err != nil {
		t.Fatalf("initial POP3 sync: %v", err)
	}
	inbox := folderByRole(RoleInbox)
	archive := folderByRole(RoleArchive)
	trash := folderByRole(RoleTrash)
	if m := msgBySubject("POP3 initial matching alert"); m.FolderID != inbox.ID {
		t.Fatalf("initial POP3 message moved to %s, want INBOX %s", m.FolderID, inbox.ID)
	}
	if ruleCount(archiveRule.ID) != 0 {
		t.Fatalf("initial POP3 sync incremented archiveRule match_count")
	}
	if got := takeArrivalSubjects(); len(got) != 0 {
		t.Fatalf("initial POP3 sync emitted arrivals %v, want none", got)
	}

	// Move the initial message to Archive so we can also test cross-folder duplicate exclusion.
	initMsg := msgBySubject("POP3 initial matching alert")
	if _, err := h.store.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET folder_id = ? WHERE id = ?`, archive.ID, initMsg.ID); err != nil {
		t.Fatal(err)
	}

	// 2. Incremental POP3 sync: exclusions, suppression, and non-suppression.
	for _, spec := range []fakemail.SeedMessage{
		// Excluded: own primary echo
		{
			From: "Alice <alice@example.test>", To: []string{"alice@example.test"},
			Subject: "POP3 self pop-star", Body: "Self sent.",
			Headers: map[string]string{"Message-ID": "<pop3-self-1@example.test>"},
		},
		// Excluded: own alias echo
		{
			From: "Alice Alias <alice-pop-alias@example.test>", To: []string{"alice@example.test"},
			Subject: "POP3 alias pop-star", Body: "Alias sent.",
			Headers: map[string]string{"Message-ID": "<pop3-self-2@example.test>"},
		},
		// Excluded: duplicate Message-ID already in Archive
		{
			From: "Alerts <alerts@vendor.test>", To: []string{"alice@example.test"},
			Subject: "POP3 duplicate of archived", Body: "Already in Archive.",
			Headers: map[string]string{"Message-ID": "<pop3-init-rule@vendor.test>"},
		},
		// Suppressed: archive
		{
			From: "Alerts <alerts@vendor.test>", To: []string{"alice@example.test"},
			Subject: "POP3 fresh archive", Body: "Archive me.",
			Headers: map[string]string{"Message-ID": "<pop3-archive@vendor.test>"},
		},
		// Suppressed: mark_read
		{
			From: "News <news@external.test>", To: []string{"alice@example.test"},
			Subject: "POP3 pop-read notice", Body: "Mark read.",
			Headers: map[string]string{"Message-ID": "<pop3-read@external.test>"},
		},
		// Suppressed: trash (body condition)
		{
			From: "Ads <ads@external.test>", To: []string{"alice@example.test"},
			Subject: "POP3 junk", Body: "Body contains pop-trash-token.",
			Headers: map[string]string{"Message-ID": "<pop3-trash@external.test>"},
		},
		// Not suppressed: star only
		{
			From: "VIP <vip@external.test>", To: []string{"alice@example.test"},
			Subject: "POP3 pop-star item", Body: "Star me.",
			Headers: map[string]string{"Message-ID": "<pop3-star@external.test>"},
		},
		// Not suppressed: pin only
		{
			From: "Lead <lead@external.test>", To: []string{"alice@example.test"},
			Subject: "POP3 pop-pin item", Body: "Pin me.",
			Headers: map[string]string{"Message-ID": "<pop3-pin@external.test>"},
		},
		// Not suppressed: move_to_folder (Receipts without mark_read)
		{
			From: "Store <store@external.test>", To: []string{"alice@example.test"},
			Subject: "POP3 pop-receipt item", Body: "File receipt.",
			Headers: map[string]string{"Message-ID": "<pop3-receipt@external.test>"},
		},
		// Not suppressed: unmatched
		{
			From: "Friend <friend@external.test>", To: []string{"alice@example.test"},
			Subject: "POP3 plain arrival", Body: "Plain message.",
			Headers: map[string]string{"Message-ID": "<pop3-plain@external.test>"},
		},
	} {
		h.box.DeliverPOP3Message(spec)
	}

	if _, err := h.sync(); err != nil {
		t.Fatalf("incremental POP3 sync: %v", err)
	}

	if m := msgBySubject("POP3 self pop-star"); m.IsFlagged != 0 {
		t.Fatal("POP3 self echo was starred")
	}
	if m := msgBySubject("POP3 alias pop-star"); m.IsFlagged != 0 {
		t.Fatal("POP3 alias echo was starred")
	}
	if m := msgBySubject("POP3 duplicate of archived"); m.FolderID != inbox.ID {
		t.Fatalf("POP3 duplicate moved to %s, want INBOX", m.FolderID)
	}
	if m := msgBySubject("POP3 fresh archive"); m.FolderID != archive.ID {
		t.Fatalf("POP3 fresh archive folder = %s, want Archive", m.FolderID)
	}
	if m := msgBySubject("POP3 pop-read notice"); m.FolderID != inbox.ID || m.IsRead != 1 {
		t.Fatalf("POP3 pop-read = folder:%s read:%d", m.FolderID, m.IsRead)
	}
	if m := msgBySubject("POP3 junk"); m.FolderID != trash.ID {
		t.Fatalf("POP3 junk folder = %s, want Trash", m.FolderID)
	}
	if m := msgBySubject("POP3 pop-star item"); m.FolderID != inbox.ID || m.IsFlagged != 1 || m.IsRead != 0 {
		t.Fatalf("POP3 pop-star = folder:%s flagged:%d read:%d", m.FolderID, m.IsFlagged, m.IsRead)
	}
	if m := msgBySubject("POP3 pop-pin item"); m.FolderID != inbox.ID || m.PinnedAt == "" || m.IsRead != 0 {
		t.Fatalf("POP3 pop-pin = folder:%s pinned:%q read:%d", m.FolderID, m.PinnedAt, m.IsRead)
	}
	if m := msgBySubject("POP3 pop-receipt item"); m.FolderID != receiptsFolder.ID || m.IsRead != 0 {
		t.Fatalf("POP3 pop-receipt = folder:%s read:%d, want Receipts", m.FolderID, m.IsRead)
	}

	wantPOP3Notified := []string{
		"POP3 pop-star item",
		"POP3 pop-pin item",
		"POP3 pop-receipt item",
		"POP3 plain arrival",
	}
	pop3Arrivals := takeArrivals()
	pop3Subjects := make([]string, len(pop3Arrivals))
	for i, a := range pop3Arrivals {
		pop3Subjects[i] = a.Subject
		if a.Subject == "POP3 pop-receipt item" && a.FolderID != receiptsFolder.ID {
			t.Fatalf("POP3 moved arrival FolderID = %q, want Receipts %q", a.FolderID, receiptsFolder.ID)
		}
	}
	if !slices.Equal(pop3Subjects, wantPOP3Notified) {
		t.Fatalf("POP3 notified arrivals = %v, want %v", pop3Subjects, wantPOP3Notified)
	}
	for _, tc := range []struct {
		name string
		id   string
		want int64
	}{
		{"archive", archiveRule.ID, 1},
		{"read", readRule.ID, 1},
		{"trash", trashRule.ID, 1},
		{"star", starRule.ID, 1},
		{"pin", pinRule.ID, 1},
		{"move", moveRule.ID, 1},
	} {
		if got := ruleCount(tc.id); got != tc.want {
			t.Fatalf("POP3 rule %s match_count = %d, want %d", tc.name, got, tc.want)
		}
	}

	// POP3 local triage must never enqueue IMAP jobs.
	var imapJobCount int
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind IN (?, ?)`,
		h.ws, KindMoveMessages, KindStoreFlags).Scan(&imapJobCount); err != nil {
		t.Fatal(err)
	}
	if imapJobCount != 0 {
		t.Fatalf("POP3 rules enqueued %d IMAP jobs, want 0", imapJobCount)
	}

	// 3. IncludeInAllInboxes == false: POP3 rules MUST STILL execute, notifications stay off!
	if _, err := h.store.Writer().ExecContext(t.Context(),
		`UPDATE mail_accounts SET include_in_all_inboxes = 0 WHERE id = ?`, h.acctID); err != nil {
		t.Fatal(err)
	}
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "VIP <vip@external.test>", To: []string{"alice@example.test"},
		Subject: "POP3 excluded acct pop-star", Body: "Excluded from All Inboxes.",
		Headers: map[string]string{"Message-ID": "<pop3-excl-star@external.test>"},
	})
	if _, err := h.sync(); err != nil {
		t.Fatalf("excluded POP3 sync: %v", err)
	}
	if m := msgBySubject("POP3 excluded acct pop-star"); m.IsFlagged != 1 {
		t.Fatal("POP3 IncludeInAllInboxes=false arrival was NOT starred by rule")
	}
	if ruleCount(starRule.ID) != 2 {
		t.Fatalf("POP3 starRule match_count = %d, want 2", ruleCount(starRule.ID))
	}
	if got := takeArrivalSubjects(); len(got) != 0 {
		t.Fatalf("POP3 IncludeInAllInboxes=false emitted arrivals %v, want none", got)
	}

	// 4. Atomic visibility & error isolation on POP3 arrivals.
	if _, err := h.store.Writer().ExecContext(t.Context(),
		`UPDATE mail_accounts SET include_in_all_inboxes = 1 WHERE id = ?`, h.acctID); err != nil {
		t.Fatal(err)
	}
	var sawPOP3BeforeRules bool
	var pop3ReaderChecked bool
	h.svc.beforeExecArrivalRules = func(_ string, _ []string) error {
		pop3ReaderChecked = true
		var folderID string
		qerr := h.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id FROM mail_messages WHERE workspace_id = ? AND subject = ?`,
			h.ws, "POP3 atomic archive").Scan(&folderID)
		if !errors.Is(qerr, sql.ErrNoRows) {
			sawPOP3BeforeRules = true
		}
		return nil
	}
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Alerts <alerts@vendor.test>", To: []string{"alice@example.test"},
		Subject: "POP3 atomic archive", Body: "Never visible unread in INBOX.",
		Headers: map[string]string{"Message-ID": "<pop3-atomic-archive@vendor.test>"},
	})
	if _, err := h.sync(); err != nil {
		t.Fatalf("POP3 atomic sync failed: %v", err)
	}
	h.svc.beforeExecArrivalRules = nil
	if !pop3ReaderChecked {
		t.Fatal("POP3 beforeExecArrivalRules hook did not run")
	}
	if sawPOP3BeforeRules {
		t.Fatal("concurrent reader observed POP3 arrival in INBOX before rules finished")
	}
	if m := msgBySubject("POP3 atomic archive"); m.FolderID != archive.ID {
		t.Fatalf("POP3 atomic archive folder = %s, want Archive", m.FolderID)
	}
	if got := takeArrivalSubjects(); len(got) != 0 {
		t.Fatalf("POP3 atomic archive emitted arrivals %v, want none", got)
	}

	h.svc.beforeExecArrivalRules = func(_ string, _ []string) error {
		return errors.New("injected POP3 rule failure")
	}
	t.Cleanup(func() { h.svc.beforeExecArrivalRules = nil })
	h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "Alerts <alerts@vendor.test>", To: []string{"alice@example.test"},
		Subject: "POP3 survived rule error", Body: "Still committed.",
		Headers: map[string]string{"Message-ID": "<pop3-rule-err@vendor.test>"},
	})
	if _, err := h.sync(); err != nil {
		t.Fatalf("POP3 sync failed when rule engine errored: %v", err)
	}
	if m := msgBySubject("POP3 survived rule error"); m.FolderID != inbox.ID {
		t.Fatalf("POP3 message after rule error = %s, want INBOX", m.FolderID)
	}
	if got := takeArrivalSubjects(); !slices.Equal(got, []string{"POP3 survived rule error"}) {
		t.Fatalf("POP3 arrivals after rule error = %v, want [POP3 survived rule error]", got)
	}
}
