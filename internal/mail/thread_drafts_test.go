package mail_test

import (
	"context"
	"encoding/json"
	"net"
	"slices"
	"strconv"
	"strings"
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
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

type threadDraftFixture struct {
	t          *testing.T
	store      *db.Store
	svc        *mail.Service
	sync       *wsync.Service
	jobs       *jobs.Manager
	jobUpdates chan jobs.Job
	clk        *clock.FakeClock
	fake       *fakemail.Server
	box        *fakemail.Account
	userID     string
	wsID       string
	acctID     string
}

func splitHostPort(t *testing.T, addr string) (string, int) {
	t.Helper()
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatalf("SplitHostPort(%q): %v", addr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatalf("parse port %q: %v", portStr, err)
	}
	return host, port
}

func newThreadDraftFixture(t *testing.T) *threadDraftFixture {
	t.Helper()
	dir := t.TempDir()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate db: %v", err)
	}

	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto service: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)

	syncSvc := wsync.NewService(store, clk)
	jobsMgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("jobs manager: %v", err)
	}
	jobUpdates := make(chan jobs.Job, 64)
	jobsMgr.SetOnJobUpdated(func(j jobs.Job) {
		select {
		case jobUpdates <- j:
		default:
		}
	})

	fake, err := fakemail.Start(fakemail.Options{
		EnablePlain: true,
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("start fakemail: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	box, err := fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("add fakemail account: %v", err)
	}
	for _, mb := range []struct {
		name string
		attr imap.MailboxAttr
	}{
		{"Drafts", imap.MailboxAttrDrafts},
		{"Sent", imap.MailboxAttrSent},
		{"Archive", imap.MailboxAttrArchive},
	} {
		if err := box.CreateMailbox(mb.name, mb.attr); err != nil {
			t.Fatalf("CreateMailbox(%s): %v", mb.name, err)
		}
	}

	svc, err := mail.NewService(mail.Options{
		Config:          func() *config.Config { return &config.Config{DataDir: dir} },
		Store:           store,
		Crypto:          cryptoSvc,
		Clock:           clk,
		Sync:            syncSvc,
		Jobs:            jobsMgr,
		ProviderNetwork: fake.ProviderNetwork(true, "127.0.0.1"),
	})
	if err != nil {
		t.Fatalf("mail service: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	if err := svc.RegisterJobs(jobsMgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := jobsMgr.Start(t.Context()); err != nil {
		t.Fatalf("jobsMgr.Start: %v", err)
	}
	t.Cleanup(func() { _ = jobsMgr.Shutdown(context.Background()) })

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:          userID,
			Email:       "alice@example.test",
			Username:    "alice",
			DisplayName: "Alice",
			Status:      "active",
			StorageSlug: "alice",
			CreatedAt:   now,
			UpdatedAt:   now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: now,
		}); err != nil {
			return err
		}
		return cryptoSvc.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seed user/workspace: %v", err)
	}

	imapHost, imapPort := splitHostPort(t, fake.PlainAddr())
	smtpHost, smtpPort := splitHostPort(t, fake.SMTPPlainAddr())
	acct, err := svc.CreateAccount(t.Context(), wsID, userID, mail.CreateAccountParams{
		Name:         "Personal",
		Email:        "alice@example.test",
		Provider:     mail.ProviderGeneric,
		IMAPHost:     imapHost,
		IMAPPort:     imapPort,
		IMAPSecurity: mail.SecurityLocalBridge,
		IMAPUsername: "alice@example.test",
		IMAPPassword: "secret",
		SMTPHost:     smtpHost,
		SMTPPort:     smtpPort,
		SMTPSecurity: mail.SecurityLocalBridge,
		SMTPUsername: "alice@example.test",
		SMTPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("create mail account: %v", err)
	}

	return &threadDraftFixture{
		t:          t,
		store:      store,
		svc:        svc,
		sync:       syncSvc,
		jobs:       jobsMgr,
		jobUpdates: jobUpdates,
		clk:        clk,
		fake:       fake,
		box:        box,
		userID:     userID,
		wsID:       wsID,
		acctID:     acct.ID,
	}
}

func (f *threadDraftFixture) syncNow() {
	f.t.Helper()
	job, err := f.svc.EnqueueAccountSync(f.t.Context(), f.wsID, f.userID, f.acctID)
	if err != nil {
		f.t.Fatalf("EnqueueAccountSync: %v", err)
	}
	for {
		cur, err := f.jobs.GetJobForWorkspace(f.t.Context(), job.ID, f.wsID)
		if err != nil {
			f.t.Fatalf("GetJobForWorkspace(%s): %v", job.ID, err)
		}
		if cur.Status == jobs.StatusSucceeded {
			return
		}
		if cur.Status == jobs.StatusFailed || cur.Status == jobs.StatusCancelled {
			lastErr := ""
			if cur.LastError != nil {
				lastErr = *cur.LastError
			}
			f.t.Fatalf("sync job %s ended with status %s: %s", job.ID, cur.Status, lastErr)
		}
		select {
		case <-f.t.Context().Done():
			f.t.Fatalf("timed out waiting for sync job %s: %v", job.ID, f.t.Context().Err())
		case <-f.jobUpdates:
		}
	}
}

func (f *threadDraftFixture) exec(query string, args ...any) {
	f.t.Helper()
	if _, err := f.store.Writer().ExecContext(f.t.Context(), query, args...); err != nil {
		f.t.Fatalf("%s: %v", query, err)
	}
}

func (f *threadDraftFixture) queryString(query string, args ...any) string {
	f.t.Helper()
	var out string
	if err := f.store.Reader().QueryRowContext(f.t.Context(), query, args...).Scan(&out); err != nil {
		f.t.Fatalf("%s: %v", query, err)
	}
	return out
}

func (f *threadDraftFixture) messageByHeader(msgIDHeader string) (msgID, threadID string) {
	f.t.Helper()
	if err := f.store.Reader().QueryRowContext(
		f.t.Context(),
		`SELECT id, thread_id FROM mail_messages WHERE workspace_id = ? AND message_id_header = ? LIMIT 1`,
		f.wsID, msgIDHeader,
	).Scan(&msgID, &threadID); err != nil {
		f.t.Fatalf("find message %q: %v", msgIDHeader, err)
	}
	return msgID, threadID
}

func (f *threadDraftFixture) folderByRole(role string) (folderID, imapName string) {
	f.t.Helper()
	if err := f.store.Reader().QueryRowContext(
		f.t.Context(),
		`SELECT id, imap_name FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND role = ? LIMIT 1`,
		f.wsID, f.acctID, role,
	).Scan(&folderID, &imapName); err != nil {
		f.t.Fatalf("find folder role %q: %v", role, err)
	}
	return folderID, imapName
}

// TestThreadDraftsMigrationBackfill verifies upgrading from right before
// mail_thread_drafts_id backfills thread_id for reply, forward, in_reply_to,
// references_json, and aliased-thread drafts while leaving standalone drafts empty.
func TestThreadDraftsMigrationBackfill(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	previous := testutil.MigrationsBefore(t, "mail_thread_drafts_id")

	older, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir, MigrationsFS: previous})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate pre-migration db: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	acctID := id.MustNew(id.PrefixMailAccount)
	inboxID := id.MustNew(id.PrefixMailFolder)
	draftsFolderID := id.MustNew(id.PrefixMailFolder)
	threadA := id.MustNew(id.PrefixThread)
	threadOld := id.MustNew(id.PrefixThread)
	threadCanonical := id.MustNew(id.PrefixThread)
	msgA1 := id.MustNew(id.PrefixMessage)
	msgA2 := id.MustNew(id.PrefixMessage)
	msgAliased := id.MustNew(id.PrefixMessage)
	msgCanonical := id.MustNew(id.PrefixMessage)
	now := db.FormatTime(time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC))

	execOld := func(q string, args ...any) {
		t.Helper()
		if _, err := older.Writer().ExecContext(t.Context(), q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}

	execOld(`INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at)
		VALUES (?, 'alice@example.test', 'alice', 'Alice', 'active', 'alice', ?, ?)`, userID, now, now)
	execOld(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now)
	execOld(`INSERT INTO mail_accounts (id, workspace_id, name, email, imap_host, imap_port, imap_security, imap_username, created_at, updated_at)
		VALUES (?, ?, 'Personal', 'alice@example.test', 'imap.example.test', 993, 'tls', 'alice', ?, ?)`, acctID, wsID, now, now)
	execOld(`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, role, detected_role, uidvalidity, created_at, updated_at)
		VALUES (?, ?, ?, 'INBOX', 'Inbox', 'inbox', 'inbox', 1, ?, ?)`, inboxID, wsID, acctID, now, now)
	execOld(`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, role, detected_role, uidvalidity, created_at, updated_at)
		VALUES (?, ?, ?, 'Drafts', 'Drafts', 'drafts', 'drafts', 1, ?, ?)`, draftsFolderID, wsID, acctID, now, now)

	// Conversation A: two messages.
	execOld(`INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, in_reply_to, references_json, thread_id, subject, from_name, from_address, received_at, is_read, created_at, updated_at)
		VALUES (?, ?, ?, ?, 1, 1, 'a1@studio.example', '', '[]', ?, 'Ridge trip', 'Sam', 'sam@studio.example', '2026-12-01T08:00:00.000000Z', 1, ?, ?)`,
		msgA1, wsID, acctID, inboxID, threadA, now, now)
	execOld(`INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, in_reply_to, references_json, thread_id, subject, from_name, from_address, received_at, is_read, created_at, updated_at)
		VALUES (?, ?, ?, ?, 1, 2, 'a2@studio.example', 'a1@studio.example', '["a1@studio.example"]', ?, 'Re: Ridge trip', 'Sam', 'sam@studio.example', '2026-12-01T08:30:00.000000Z', 1, ?, ?)`,
		msgA2, wsID, acctID, inboxID, threadA, now, now)
	execOld(`INSERT INTO mail_message_refs (message_id, workspace_id, mail_account_id, ref) VALUES (?, ?, ?, 'a1@studio.example')`, msgA1, wsID, acctID)
	execOld(`INSERT INTO mail_message_refs (message_id, workspace_id, mail_account_id, ref) VALUES (?, ?, ?, 'a2@studio.example')`, msgA2, wsID, acctID)
	execOld(`INSERT INTO mail_message_refs (message_id, workspace_id, mail_account_id, ref) VALUES (?, ?, ?, 'a1@studio.example')`, msgA2, wsID, acctID)

	// Aliased thread: threadOld -> threadCanonical.
	execOld(`INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, in_reply_to, references_json, thread_id, subject, from_name, from_address, received_at, is_read, created_at, updated_at)
		VALUES (?, ?, ?, ?, 1, 3, 'old@studio.example', '', '[]', ?, 'Merged thread', 'Sam', 'sam@studio.example', '2026-12-01T08:40:00.000000Z', 1, ?, ?)`,
		msgAliased, wsID, acctID, inboxID, threadOld, now, now)
	execOld(`INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, in_reply_to, references_json, thread_id, subject, from_name, from_address, received_at, is_read, created_at, updated_at)
		VALUES (?, ?, ?, ?, 1, 4, 'canon@studio.example', '', '[]', ?, 'Merged thread', 'Sam', 'sam@studio.example', '2026-12-01T08:45:00.000000Z', 1, ?, ?)`,
		msgCanonical, wsID, acctID, inboxID, threadCanonical, now, now)
	execOld(`INSERT INTO mail_thread_aliases (workspace_id, old_thread_id, mail_account_id, thread_id)
		VALUES (?, ?, ?, ?)`, wsID, threadOld, acctID, threadCanonical)

	drfSourceReply := id.MustNew(id.PrefixMailDraft)
	drfSourceForward := id.MustNew(id.PrefixMailDraft)
	drfInReplyTo := id.MustNew(id.PrefixMailDraft)
	drfReferences := id.MustNew(id.PrefixMailDraft)
	drfAliased := id.MustNew(id.PrefixMailDraft)
	drfStandalone := id.MustNew(id.PrefixMailDraft)

	insertDraft := func(did, subject, snippet, inReplyTo, refsJSON, srcMsgID, srcKind, updatedAt string) {
		execOld(`INSERT INTO mail_drafts (
			id, workspace_id, mail_account_id, to_json, cc_json, bcc_json, subject, body_html,
			body_text, snippet, in_reply_to, references_json, source_message_id, source_kind, quote_html,
			version, created_at, updated_at
		) VALUES (?, ?, ?, '[{"address":"sam@studio.example"}]', '[]', '[]', ?, '<p>body</p>', 'body', ?, ?, ?, ?, ?, '', 1, ?, ?)`,
			did, wsID, acctID, subject, snippet, inReplyTo, refsJSON, srcMsgID, srcKind, now, updatedAt)
	}

	insertDraft(drfSourceReply, "Re: Ridge trip", "reply via source", "a1@studio.example", `["a1@studio.example"]`, msgA1, "reply", "2026-12-01T09:01:00.000000Z")
	insertDraft(drfSourceForward, "Fwd: Ridge trip", "forward via source", "", `[]`, msgA1, "forward", "2026-12-01T09:02:00.000000Z")
	insertDraft(drfInReplyTo, "Re: Ridge trip", "reply via in_reply_to", "<a2@studio.example>", `[]`, "", "", "2026-12-01T09:03:00.000000Z")
	insertDraft(drfReferences, "Re: Ridge trip", "reply via references", "", `["<a1@studio.example>", "<deleted-parent@studio.example>"]`, "", "", "2026-12-01T09:04:00.000000Z")
	insertDraft(drfAliased, "Re: Merged thread", "aliased draft", "", `[]`, msgAliased, "reply", "2026-12-01T09:05:00.000000Z")
	insertDraft(drfStandalone, "New standalone note", "standalone", "", `[]`, "", "", "2026-12-01T09:06:00.000000Z")

	if err := older.Close(); err != nil {
		t.Fatalf("close pre-migration db: %v", err)
	}

	// Upgrade to current schema (applies mail_thread_drafts_id).
	upgraded, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	t.Cleanup(func() { _ = upgraded.Close() })
	if err := upgraded.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	checkThreadID := func(draftID, want string) {
		t.Helper()
		var got string
		if err := upgraded.Reader().QueryRowContext(t.Context(), `SELECT thread_id FROM mail_drafts WHERE id = ?`, draftID).Scan(&got); err != nil {
			t.Fatalf("read draft %s: %v", draftID, err)
		}
		if got != want {
			t.Fatalf("draft %s thread_id = %q, want %q", draftID, got, want)
		}
	}

	checkThreadID(drfSourceReply, threadA)
	checkThreadID(drfSourceForward, threadA)
	checkThreadID(drfInReplyTo, threadA)
	checkThreadID(drfReferences, threadA)
	checkThreadID(drfAliased, threadCanonical)
	checkThreadID(drfStandalone, "")

	svc, err := mail.NewService(mail.Options{Store: upgraded, Clock: clock.NewFake(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))})
	if err != nil {
		t.Fatalf("mail service: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	conv, err := svc.GetConversation(t.Context(), wsID, threadA, false)
	if err != nil {
		t.Fatalf("GetConversation(threadA): %v", err)
	}
	if len(conv.Drafts) != 4 {
		t.Fatalf("GetConversation(threadA) returned %d drafts (%+v), want 4", len(conv.Drafts), conv.Drafts)
	}
	// Ordered newest first.
	wantOrder := []string{drfReferences, drfInReplyTo, drfSourceForward, drfSourceReply}
	gotOrder := []string{conv.Drafts[0].ID, conv.Drafts[1].ID, conv.Drafts[2].ID, conv.Drafts[3].ID}
	if !slices.Equal(gotOrder, wantOrder) {
		t.Fatalf("draft order = %v, want %v", gotOrder, wantOrder)
	}
}

// TestThreadDraftsLifecycleAndSSE covers CreateDraft (reply, forward,
// standalone), OpenRemoteDraft (reply vs standalone), SendDraft/UndoSend,
// DiscardDrafts, GetConversation.drafts[]/messages[], and SSE change events.
func TestThreadDraftsLifecycleAndSSE(t *testing.T) {
	t.Parallel()
	f := newThreadDraftFixture(t)

	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira Chen <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Ridge trip plan",
		Body:    "Shall we take the north ridge on Saturday?",
		Headers: map[string]string{"Message-ID": "<trip-1@studio.example>"},
		Date:    time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	// Remote IMAP reply draft created on another device.
	if _, err := f.box.DeliverMessage("Drafts", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"samira@studio.example"},
		Subject: "Re: Ridge trip plan",
		Body:    "Started this reply on my phone.",
		Headers: map[string]string{
			"Message-ID":  "<remote-reply-draft@phone.example>",
			"In-Reply-To": "<trip-1@studio.example>",
			"References":  "<trip-1@studio.example>",
		},
		Date:  time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
		Flags: []imap.Flag{imap.FlagDraft, imap.FlagSeen},
	}); err != nil {
		t.Fatal(err)
	}
	// Standalone remote IMAP draft (must NOT appear in the conversation).
	if _, err := f.box.DeliverMessage("Drafts", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"bob@studio.example"},
		Subject: "Standalone phone draft",
		Body:    "Unrelated draft.",
		Headers: map[string]string{"Message-ID": "<remote-standalone@phone.example>"},
		Date:    time.Date(2026, 12, 1, 9, 5, 0, 0, time.UTC),
		Flags:   []imap.Flag{imap.FlagDraft, imap.FlagSeen},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	tripMsgID, threadID := f.messageByHeader("trip-1@studio.example")
	remoteReplyMsgID, _ := f.messageByHeader("remote-reply-draft@phone.example")
	remoteStandaloneMsgID, remoteStandaloneThreadID := f.messageByHeader("remote-standalone@phone.example")

	// ListConversations message_count excludes draft copies in RoleDrafts.
	inboxFolderID, _ := f.folderByRole(mail.RoleInbox)
	convPage, err := f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{
		AccountID: f.acctID,
		FolderID:  inboxFolderID,
	})
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	if len(convPage.Items) != 1 || convPage.Items[0].MessageCount != 1 {
		t.Fatalf("ListConversations = %+v, want 1 conversation with MessageCount=1 (excluding draft)", convPage.Items)
	}

	// A draft-only conversation (e.g. opened from All Mail) still opens cleanly with drafts[].
	draftOnlyConv, err := f.svc.GetConversation(t.Context(), f.wsID, remoteStandaloneThreadID, false)
	if err != nil {
		t.Fatalf("GetConversation(draft-only): %v", err)
	}
	if len(draftOnlyConv.Messages) != 0 || len(draftOnlyConv.Drafts) != 1 || draftOnlyConv.Drafts[0].ID != remoteStandaloneMsgID {
		t.Fatalf("draftOnlyConv = %+v, want 0 messages and 1 draft %s", draftOnlyConv, remoteStandaloneMsgID)
	}

	// GetConversation excludes draft messages from messages[] and returns the
	// remote reply draft in drafts[] (never the standalone remote draft).
	conv, err := f.svc.GetConversation(t.Context(), f.wsID, threadID, false)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}
	if len(conv.Messages) != 1 || conv.Messages[0].ID != tripMsgID {
		t.Fatalf("conv.Messages = %+v, want only %s", conv.Messages, tripMsgID)
	}
	if len(conv.Drafts) != 1 || conv.Drafts[0].ID != remoteReplyMsgID || conv.Drafts[0].Kind != "message" {
		t.Fatalf("conv.Drafts = %+v, want only remote reply draft %s", conv.Drafts, remoteReplyMsgID)
	}

	// Capture change log cursor before draft mutations to assert SSE invalidation.
	sinceRes, err := f.sync.ListChanges(t.Context(), wsync.ListParams{WorkspaceID: f.wsID, Pillars: []string{"mail"}, Limit: 200})
	if err != nil {
		t.Fatalf("ListChanges: %v", err)
	}
	seq := sinceRes.LatestSeq

	// Create a local reply draft and a local forward draft and a standalone draft.
	f.clk.Advance(time.Minute)
	replyDraft, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Name: "Samira Chen", Address: "samira@studio.example"}},
		Cc:              []mail.MailAddress{{Address: "trail@studio.example"}},
		Subject:         "Re: Ridge trip plan",
		BodyHTML:        "<p>I will bring the extra stove.</p>",
		SourceMessageID: tripMsgID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft(reply): %v", err)
	}
	if replyDraft.ThreadID != threadID {
		t.Fatalf("replyDraft.ThreadID = %q, want %q", replyDraft.ThreadID, threadID)
	}

	f.clk.Advance(time.Minute)
	fwdDraft, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "alex@studio.example"}},
		Subject:         "Fwd: Ridge trip plan",
		BodyHTML:        "<p>Want to join?</p>",
		SourceMessageID: tripMsgID,
		SourceKind:      mail.ReplyKindForward,
	})
	if err != nil {
		t.Fatalf("CreateDraft(forward): %v", err)
	}
	if fwdDraft.ThreadID != threadID {
		t.Fatalf("fwdDraft.ThreadID = %q, want %q", fwdDraft.ThreadID, threadID)
	}

	f.clk.Advance(time.Minute)
	standaloneDraft, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID: f.acctID,
		To:        []mail.MailAddress{{Address: "someone@studio.example"}},
		Subject:   "Unrelated new message",
		BodyHTML:  "<p>Not in any thread.</p>",
	})
	if err != nil {
		t.Fatalf("CreateDraft(standalone): %v", err)
	}
	if standaloneDraft.ThreadID != "" {
		t.Fatalf("standaloneDraft.ThreadID = %q, want empty", standaloneDraft.ThreadID)
	}

	conv, err = f.svc.GetConversation(t.Context(), f.wsID, threadID, false)
	if err != nil {
		t.Fatalf("GetConversation after local drafts: %v", err)
	}
	if len(conv.Drafts) != 3 {
		t.Fatalf("conv.Drafts len = %d (%+v), want 3", len(conv.Drafts), conv.Drafts)
	}
	// Newest first: fwdDraft, replyDraft, remoteReplyMsgID.
	if conv.Drafts[0].ID != fwdDraft.ID || conv.Drafts[0].SourceKind != "forward" ||
		conv.Drafts[1].ID != replyDraft.ID || conv.Drafts[1].SourceKind != "reply" || len(conv.Drafts[1].Cc) != 1 ||
		conv.Drafts[2].ID != remoteReplyMsgID || conv.Drafts[2].Kind != "message" {
		t.Fatalf("unexpected conv.Drafts: %+v", conv.Drafts)
	}

	// OpenRemoteDraft on the remote reply links thread_id + source_message_id and removes the msg_ row.
	f.clk.Advance(time.Minute)
	promotedReply, err := f.svc.OpenRemoteDraft(t.Context(), f.wsID, f.userID, remoteReplyMsgID)
	if err != nil {
		t.Fatalf("OpenRemoteDraft(reply): %v", err)
	}
	if promotedReply.ThreadID != threadID || promotedReply.SourceMessageID != tripMsgID || promotedReply.SourceKind != mail.ReplyKindReply {
		t.Fatalf("promotedReply = %+v, want thread=%s source=%s kind=reply", promotedReply, threadID, tripMsgID)
	}

	// OpenRemoteDraft on a standalone remote draft keeps thread_id empty.
	promotedStandalone, err := f.svc.OpenRemoteDraft(t.Context(), f.wsID, f.userID, remoteStandaloneMsgID)
	if err != nil {
		t.Fatalf("OpenRemoteDraft(standalone): %v", err)
	}
	if promotedStandalone.ThreadID != "" {
		t.Fatalf("promotedStandalone.ThreadID = %q, want empty", promotedStandalone.ThreadID)
	}

	// When the direct parent message is not stored and only a sibling shares its
	// ref in mail_message_refs, OpenRemoteDraft links thread_id without pointing
	// source_message_id at the sibling.
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira Chen <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Missing parent sibling",
		Body:    "Sibling reply to an absent parent.",
		Headers: map[string]string{
			"Message-ID":  "<sibling-1@studio.example>",
			"In-Reply-To": "<absent-parent@studio.example>",
			"References":  "<absent-parent@studio.example>",
		},
		Date: time.Date(2026, 12, 1, 9, 10, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("Drafts", fakemail.SeedMessage{
		From:    "Alice <alice@example.test>",
		To:      []string{"samira@studio.example"},
		Subject: "Re: Missing parent sibling",
		Body:    "Draft replying to absent parent.",
		Headers: map[string]string{
			"Message-ID":  "<draft-absent-parent@phone.example>",
			"In-Reply-To": "<absent-parent@studio.example>",
			"References":  "<absent-parent@studio.example>",
		},
		Date:  time.Date(2026, 12, 1, 9, 11, 0, 0, time.UTC),
		Flags: []imap.Flag{imap.FlagDraft, imap.FlagSeen},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()
	_, siblingThreadID := f.messageByHeader("sibling-1@studio.example")
	absentParentDraftMsgID, _ := f.messageByHeader("draft-absent-parent@phone.example")
	promotedAbsentParent, err := f.svc.OpenRemoteDraft(t.Context(), f.wsID, f.userID, absentParentDraftMsgID)
	if err != nil {
		t.Fatalf("OpenRemoteDraft(absent parent): %v", err)
	}
	if promotedAbsentParent.ThreadID != siblingThreadID || promotedAbsentParent.SourceMessageID != "" || promotedAbsentParent.SourceKind != "" {
		t.Fatalf("promotedAbsentParent = %+v, want thread=%s and empty source_message_id/source_kind", promotedAbsentParent, siblingThreadID)
	}

	// SendDraft removes the draft from the conversation; UndoSend restores it with thread_id intact.
	outbox, _, err := f.svc.SendDraft(t.Context(), f.wsID, f.userID, replyDraft.ID, replyDraft.ETag, "")
	if err != nil {
		t.Fatalf("SendDraft: %v", err)
	}
	conv, err = f.svc.GetConversation(t.Context(), f.wsID, threadID, false)
	if err != nil {
		t.Fatalf("GetConversation after send: %v", err)
	}
	for _, d := range conv.Drafts {
		if d.ID == replyDraft.ID {
			t.Fatalf("sent draft %s still present in conv.Drafts", replyDraft.ID)
		}
	}

	restored, err := f.svc.UndoSend(t.Context(), f.wsID, f.userID, outbox.ID)
	if err != nil {
		t.Fatalf("UndoSend: %v", err)
	}
	if restored.ThreadID != threadID {
		t.Fatalf("restored.ThreadID = %q, want %q", restored.ThreadID, threadID)
	}

	// DiscardDrafts removes the draft and emits SSE invalidation with parent_id = threadID.
	if _, err := f.svc.DiscardDrafts(t.Context(), f.wsID, f.userID, mail.DiscardDraftsParams{
		DraftIDs: []string{restored.ID},
	}); err != nil {
		t.Fatalf("DiscardDrafts: %v", err)
	}

	changes, err := f.sync.ListChanges(t.Context(), wsync.ListParams{
		WorkspaceID: f.wsID,
		Since:       seq,
		Pillars:     []string{"mail"},
		Limit:       200,
	})
	if err != nil {
		t.Fatalf("ListChanges after mutations: %v", err)
	}
	var sawUpsert, sawDelete bool
	for _, ch := range changes.Items {
		if ch.ResourceType == "mail_draft" && ch.ResourceID == replyDraft.ID && ch.ParentID != nil && *ch.ParentID == threadID {
			if ch.Op == wsync.OpUpsert {
				sawUpsert = true
			}
			if ch.Op == wsync.OpDelete {
				sawDelete = true
			}
		}
	}
	if !sawUpsert || !sawDelete {
		t.Fatalf("expected mail_draft upsert and delete SSE changes with parent_id=%s, got upsert=%v delete=%v", threadID, sawUpsert, sawDelete)
	}
}

// TestThreadDraftsRepointOnMerge verifies that merging two conversations
// repoints mail_drafts.thread_id inside threadMessagesTx AND that alias
// resolution on read works as defense-in-depth.
func TestThreadDraftsRepointOnMerge(t *testing.T) {
	t.Parallel()
	f := newThreadDraftFixture(t)

	// Two messages that initially form two separate threads because the bridge
	// message between them has not arrived yet.
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Merge root",
		Body:    "Root message.",
		Headers: map[string]string{"Message-ID": "<root@merge.example>"},
		Date:    time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Re: Merge root",
		Body:    "Child reply before bridge.",
		Headers: map[string]string{
			"Message-ID":  "<child@merge.example>",
			"In-Reply-To": "<bridge@merge.example>",
		},
		Date: time.Date(2026, 12, 1, 8, 10, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	_, rootThread := f.messageByHeader("root@merge.example")
	childMsgID, childThread := f.messageByHeader("child@merge.example")
	if rootThread == childThread {
		t.Fatalf("expected distinct threads before bridge arrives, both got %s", rootThread)
	}

	// Create a reply draft on the child thread before the merge happens.
	draft, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "samira@studio.example"}},
		Subject:         "Re: Merge root",
		BodyHTML:        "<p>Draft saved before thread merge.</p>",
		SourceMessageID: childMsgID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft: %v", err)
	}
	if draft.ThreadID != childThread {
		t.Fatalf("draft.ThreadID before merge = %q, want %q", draft.ThreadID, childThread)
	}

	// Bridge message arrives and merges childThread into rootThread (oldest keeps ID).
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Re: Merge root",
		Body:    "Bridge message.",
		Headers: map[string]string{
			"Message-ID":  "<bridge@merge.example>",
			"In-Reply-To": "<root@merge.example>",
			"References":  "<root@merge.example>",
		},
		Date: time.Date(2026, 12, 1, 8, 5, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	_, mergedThread := f.messageByHeader("child@merge.example")
	if mergedThread != rootThread {
		t.Fatalf("merged thread = %q, want %q", mergedThread, rootThread)
	}

	// mail_drafts.thread_id must have been repointed directly during the merge.
	gotStoredThread := f.queryString(`SELECT thread_id FROM mail_drafts WHERE id = ?`, draft.ID)
	if gotStoredThread != rootThread {
		t.Fatalf("mail_drafts.thread_id after merge = %q, want %q", gotStoredThread, rootThread)
	}

	// Both canonical and aliased thread IDs return the merged conversation with the draft.
	for _, queryThreadID := range []string{rootThread, childThread} {
		conv, err := f.svc.GetConversation(t.Context(), f.wsID, queryThreadID, false)
		if err != nil {
			t.Fatalf("GetConversation(%s): %v", queryThreadID, err)
		}
		if conv.ID != rootThread || len(conv.Drafts) != 1 || conv.Drafts[0].ID != draft.ID {
			t.Fatalf("GetConversation(%s) = id:%s drafts:%+v, want id:%s draft:%s", queryThreadID, conv.ID, conv.Drafts, rootThread, draft.ID)
		}
	}

	// Defense-in-depth: even if a draft row still holds the stale old thread ID,
	// GetConversation resolves it through mail_thread_aliases on read.
	f.exec(`UPDATE mail_drafts SET thread_id = ? WHERE id = ?`, childThread, draft.ID)
	conv, err := f.svc.GetConversation(t.Context(), f.wsID, rootThread, false)
	if err != nil {
		t.Fatalf("GetConversation(defense-in-depth): %v", err)
	}
	if len(conv.Drafts) != 1 || conv.Drafts[0].ID != draft.ID {
		t.Fatalf("defense-in-depth conv.Drafts = %+v, want draft %s", conv.Drafts, draft.ID)
	}
}

// TestThreadDraftsIMAPDeduplication verifies that IMAP-synced copies of Outpost
// drafts in RoleDrafts (matched by remote UID, remote_message_id,
// pending_sync_message_id, unsent mail_outbox, or mail_draft_remote_deletes)
// never duplicate in GetConversation.drafts[] while unowned remote drafts still
// appear in both GetConversation.drafts[] and ListDraftsView.
func TestThreadDraftsIMAPDeduplication(t *testing.T) {
	t.Parallel()
	f := newThreadDraftFixture(t)

	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Dedup thread",
		Body:    "Let's confirm the gear list.",
		Headers: map[string]string{"Message-ID": "<dedup-root@studio.example>"},
		Date:    time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	rootMsgID, threadID := f.messageByHeader("dedup-root@studio.example")
	draftsFolderID, draftsIMAPName := f.folderByRole(mail.RoleDrafts)
	now := db.FormatTime(f.clk.Now())

	// 1. Local Outpost draft with synced remote UID coordinates.
	dSynced, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "samira@studio.example"}},
		Subject:         "Re: Dedup thread",
		BodyHTML:        "<p>Synced reply draft</p>",
		SourceMessageID: rootMsgID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft(dSynced): %v", err)
	}
	f.exec(`UPDATE mail_drafts
		SET synced_version = 1, remote_account_id = ?, remote_folder_name = ?, remote_uidvalidity = 77, remote_uid = 101, remote_message_id = 'outpost-synced-1@example.test'
		WHERE id = ?`, f.acctID, draftsIMAPName, dSynced.ID)

	// 2. Local Outpost draft synced to a server without UIDPLUS (remote_uid = 0, matched by remote_message_id)
	//    AND also having a pending_sync_message_id for its next version in flight.
	dNoUIDPlus, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "samira@studio.example"}},
		Subject:         "Re: Dedup thread",
		BodyHTML:        "<p>No-UIDPLUS + pending draft</p>",
		SourceMessageID: rootMsgID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft(dNoUIDPlus): %v", err)
	}
	f.exec(`UPDATE mail_drafts
		SET synced_version = 1, remote_account_id = ?, remote_folder_name = ?, remote_uidvalidity = 77, remote_uid = 0,
		    remote_message_id = 'outpost-nouid-2@example.test', pending_sync_version = 2, pending_sync_message_id = 'outpost-pending-3@example.test'
		WHERE id = ?`, f.acctID, draftsIMAPName, dNoUIDPlus.ID)

	// Insert matching IMAP copies into mail_messages (RoleDrafts) for all 5 owned states + 1 unowned remote draft.
	insertDraftMsg := func(uid int64, msgIDHeader, snippet string) string {
		mid := id.MustNew(id.PrefixMessage)
		f.exec(`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
			message_id_header, in_reply_to, references_json, thread_id,
			subject, snippet, to_json, cc_json, from_name, from_address,
			received_at, is_read, is_draft, created_at, updated_at
		) VALUES (?, ?, ?, ?, 77, ?, ?, 'dedup-root@studio.example', '["dedup-root@studio.example"]', ?,
			'Re: Dedup thread', ?, '[{"address":"samira@studio.example"}]', '[]', 'Alice', 'alice@example.test',
			?, 1, 1, ?, ?)`,
			mid, f.wsID, f.acctID, draftsFolderID, uid, msgIDHeader, threadID, snippet, now, now, now)
		return mid
	}

	// Owned via (remote_account_id, remote_folder_name, remote_uidvalidity, remote_uid).
	insertDraftMsg(101, "outpost-synced-1@example.test", "dup synced uid")
	// Owned via remote_message_id (remote_uid = 0).
	insertDraftMsg(102, "outpost-nouid-2@example.test", "dup remote msg id")
	// Owned via pending_sync_message_id.
	insertDraftMsg(103, "outpost-pending-3@example.test", "dup pending sync")
	// Owned via unsent mail_outbox entry.
	insertDraftMsg(104, "outbox-held-4@example.test", "dup outbox held")
	outboxID := id.MustNew(id.PrefixMailOutbox)
	f.exec(`INSERT INTO mail_outbox (
		id, workspace_id, mail_account_id, draft_id, message_id_header, subject, envelope_from,
		recipients_json, raw_message, draft_json,
		remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity, remote_draft_uid, remote_draft_message_id,
		status, deliver_at, created_at, updated_at
	) VALUES (?, ?, ?, 'drf_held', 'sent-4@example.test', 'Re: Dedup thread', 'alice@example.test',
		'["samira@studio.example"]', X'', '{}',
		?, ?, 77, 104, 'outbox-held-4@example.test',
		'queued', ?, ?, ?)`, outboxID, f.wsID, f.acctID, f.acctID, draftsIMAPName, now, now, now)
	// Owned via pending mail_draft_remote_deletes entry.
	insertDraftMsg(105, "remote-delete-5@example.test", "dup remote delete")
	f.exec(`INSERT INTO mail_draft_remote_deletes (
		workspace_id, mail_account_id, folder_name, uidvalidity, uid, message_id_header, created_at
	) VALUES (?, ?, ?, 77, 105, 'remote-delete-5@example.test', ?)`, f.wsID, f.acctID, draftsIMAPName, now)

	// Unowned remote draft created on another device (MUST appear once).
	unownedRemoteID := insertDraftMsg(106, "other-device-6@phone.example", "Draft from another device")

	// Draft copy sitting in Archive with is_draft=1 (e.g. Gmail All Mail) MUST be
	// excluded from GetConversation.Messages too.
	archiveFolderID, _ := f.folderByRole(mail.RoleArchive)
	archiveDraftID := id.MustNew(id.PrefixMessage)
	f.exec(`INSERT INTO mail_messages (
		id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, in_reply_to, references_json, thread_id,
		subject, snippet, to_json, cc_json, from_name, from_address,
		received_at, is_read, is_draft, created_at, updated_at
	) VALUES (?, ?, ?, ?, 77, 201, 'other-device-6@phone.example', 'dedup-root@studio.example', '["dedup-root@studio.example"]', ?,
		'Re: Dedup thread', 'Archive draft copy', '[{"address":"samira@studio.example"}]', '[]', 'Alice', 'alice@example.test',
		?, 1, 1, ?, ?)`,
		archiveDraftID, f.wsID, f.acctID, archiveFolderID, threadID, now, now, now)

	conv, err := f.svc.GetConversation(t.Context(), f.wsID, threadID, false)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}
	if len(conv.Messages) != 1 || conv.Messages[0].ID != rootMsgID {
		t.Fatalf("conv.Messages = %+v, want only non-draft root message %s", conv.Messages, rootMsgID)
	}

	gotDraftIDs := make([]string, len(conv.Drafts))
	for i, d := range conv.Drafts {
		gotDraftIDs[i] = d.ID
	}
	slices.Sort(gotDraftIDs)
	wantDraftIDs := []string{dSynced.ID, dNoUIDPlus.ID, unownedRemoteID}
	slices.Sort(wantDraftIDs)
	if !slices.Equal(gotDraftIDs, wantDraftIDs) {
		raw, _ := json.Marshal(conv.Drafts)
		t.Fatalf("conv.Drafts IDs = %v (full: %s), want %v", gotDraftIDs, raw, wantDraftIDs)
	}

	// Drafts folder view continues listing the exact same deduplicated set.
	draftsPage, err := f.svc.ListDraftsView(t.Context(), f.wsID, mail.DraftsViewParams{AccountID: f.acctID})
	if err != nil {
		t.Fatalf("ListDraftsView: %v", err)
	}
	gotViewIDs := make([]string, len(draftsPage.Items))
	for i, it := range draftsPage.Items {
		gotViewIDs[i] = it.ID
	}
	slices.Sort(gotViewIDs)
	if !slices.Equal(gotViewIDs, wantDraftIDs) {
		t.Fatalf("ListDraftsView IDs = %v, want %v", gotViewIDs, wantDraftIDs)
	}
}
