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

// TestThreadDraftBumpMigrationBackfill verifies upgrading from right before
// mail_thread_drafts_bump backfills draft_bumped_at and stored sort_at on the
// newest non-draft message per non-draft/non-hidden folder from both local
// mail_drafts and unowned remote RoleDrafts messages, preserves higher snooze
// resurfaced_at timestamps, and ignores owned remote copies and standalone drafts.
func TestThreadDraftBumpMigrationBackfill(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	previous := testutil.MigrationsBefore(t, "mail_thread_drafts_bump")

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
	draftsID := id.MustNew(id.PrefixMailFolder)
	trashID := id.MustNew(id.PrefixMailFolder)

	tBase := "2026-12-01T08:00:00.000000Z"
	tNewer := "2026-12-01T09:00:00.000000Z"
	tDraftLocal := "2026-12-01T11:00:00.000000Z"
	tDraftRemote := "2026-12-01T12:00:00.000000Z"
	tResurfaced := "2026-12-01T15:00:00.000000Z"

	execOld := func(q string, args ...any) {
		t.Helper()
		if _, err := older.Writer().ExecContext(t.Context(), q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}

	execOld(`INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at)
		VALUES (?, 'alice@example.test', 'alice', 'Alice', 'active', 'alice', ?, ?)`, userID, tBase, tBase)
	execOld(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, tBase)
	execOld(`INSERT INTO mail_accounts (id, workspace_id, name, email, provider, protocol, imap_host, imap_port, imap_security, imap_username, created_at, updated_at)
		VALUES (?, ?, 'Personal', 'alice@example.test', 'generic', 'imap', '127.0.0.1', 993, 'tls', 'alice', ?, ?)`, acctID, wsID, tBase, tBase)
	execOld(`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, role, created_at, updated_at)
		VALUES (?, ?, ?, 'INBOX', 'Inbox', 'inbox', ?, ?)`, inboxID, wsID, acctID, tBase, tBase)
	execOld(`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, role, created_at, updated_at)
		VALUES (?, ?, ?, 'Drafts', 'Drafts', 'drafts', ?, ?)`, draftsID, wsID, acctID, tBase, tBase)
	execOld(`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, role, created_at, updated_at)
		VALUES (?, ?, ?, 'Trash', 'Trash', 'trash', ?, ?)`, trashID, wsID, acctID, tBase, tBase)

	insertMsg := func(folderID string, uid int64, threadID, receivedAt, resurfacedAt, sortAt string, isDraft int64, msgIDHeader string) string {
		mid := id.MustNew(id.PrefixMessage)
		execOld(`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, subject, received_at, resurfaced_at, sort_at, is_draft, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'Subj', ?, ?, ?, ?, ?, ?)`,
			mid, wsID, acctID, folderID, uid, threadID, msgIDHeader, receivedAt, resurfacedAt, sortAt, isDraft, receivedAt, receivedAt)
		return mid
	}

	// Thread 1: two Inbox messages + local draft (should bump ONLY the newer Inbox message).
	thr1 := id.MustNew(id.PrefixThread)
	m1Old := insertMsg(inboxID, 1, thr1, tBase, "", tBase, 0, "m1-old@ex")
	m1New := insertMsg(inboxID, 2, thr1, tNewer, "", tNewer, 0, "m1-new@ex")
	m1Trash := insertMsg(trashID, 3, thr1, tNewer, "", tNewer, 0, "m1-trash@ex")
	d1 := id.MustNew(id.PrefixMailDraft)
	execOld(`INSERT INTO mail_drafts (id, workspace_id, mail_account_id, thread_id, subject, snippet, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'Re: Subj', 'Local reply', ?, ?)`, d1, wsID, acctID, thr1, tDraftLocal, tDraftLocal)

	// Thread 2: one Inbox message + unowned remote draft in RoleDrafts.
	thr2 := id.MustNew(id.PrefixThread)
	m2 := insertMsg(inboxID, 4, thr2, tBase, "", tBase, 0, "m2@ex")
	_ = insertMsg(draftsID, 5, thr2, tDraftRemote, "", tDraftRemote, 1, "m2-remote-draft@ex")

	// Thread 3: snoozed/resurfaced Inbox message (resurfaced_at > draft updated_at) + local draft.
	thr3 := id.MustNew(id.PrefixThread)
	m3 := insertMsg(inboxID, 6, thr3, tBase, tResurfaced, tResurfaced, 0, "m3@ex")
	d3 := id.MustNew(id.PrefixMailDraft)
	execOld(`INSERT INTO mail_drafts (id, workspace_id, mail_account_id, thread_id, subject, snippet, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'Re: Subj', 'Older draft', ?, ?)`, d3, wsID, acctID, thr3, tDraftLocal, tDraftLocal)

	// Thread 4: Inbox message + remote draft copy owned by an unsent Outbox entry (must NOT bump).
	thr4 := id.MustNew(id.PrefixThread)
	m4 := insertMsg(inboxID, 7, thr4, tBase, "", tBase, 0, "m4@ex")
	_ = insertMsg(draftsID, 8, thr4, tDraftRemote, "", tDraftRemote, 1, "m4-outbox-copy@ex")
	obx4 := id.MustNew(id.PrefixMailOutbox)
	execOld(`INSERT INTO mail_outbox (
		id, workspace_id, mail_account_id, draft_id, message_id_header, subject, envelope_from,
		recipients_json, raw_message, draft_json,
		remote_draft_account_id, remote_draft_folder, remote_draft_uidvalidity, remote_draft_uid, remote_draft_message_id,
		status, deliver_at, created_at, updated_at
	) VALUES (?, ?, ?, 'drf_obx4', 'sent-m4@ex', 'Re: Subj', 'alice@example.test',
		'["bob@ex"]', X'', '{}', ?, 'Drafts', 1, 8, 'm4-outbox-copy@ex', 'queued', ?, ?, ?)`,
		obx4, wsID, acctID, acctID, tDraftRemote, tDraftRemote, tDraftRemote)

	// Standalone draft with empty thread_id.
	dStandalone := id.MustNew(id.PrefixMailDraft)
	execOld(`INSERT INTO mail_drafts (id, workspace_id, mail_account_id, thread_id, subject, snippet, created_at, updated_at)
		VALUES (?, ?, ?, '', 'Standalone', 'New note', ?, ?)`, dStandalone, wsID, acctID, tDraftRemote, tDraftRemote)

	if err := older.Close(); err != nil {
		t.Fatalf("close pre-migration db: %v", err)
	}

	upgraded, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("reopen db: %v", err)
	}
	defer func() { _ = upgraded.Close() }()
	if err := upgraded.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate to latest: %v", err)
	}

	assertBump := func(msgID, wantBump, wantSort string) {
		t.Helper()
		var gotBump, gotSort string
		if err := upgraded.Reader().QueryRowContext(t.Context(),
			`SELECT draft_bumped_at, sort_at FROM mail_messages WHERE id = ?`, msgID,
		).Scan(&gotBump, &gotSort); err != nil {
			t.Fatalf("query %s: %v", msgID, err)
		}
		if gotBump != wantBump || gotSort != wantSort {
			t.Fatalf("msg %s: got (draft_bumped_at=%q, sort_at=%q), want (%q, %q)", msgID, gotBump, gotSort, wantBump, wantSort)
		}
	}

	assertBump(m1Old, "", tBase)
	assertBump(m1New, tDraftLocal, tDraftLocal)
	assertBump(m1Trash, "", tNewer)
	assertBump(m2, tDraftRemote, tDraftRemote)
	assertBump(m3, tDraftLocal, tResurfaced)
	assertBump(m4, "", tBase)
}

// TestThreadDraftSortBumpLifecycle covers stored draft_bumped_at and sort_at
// updates across draft creation, edit, second draft, discard, send, Undo Send,
// and standalone drafts staying out of Inbox lists.
func TestThreadDraftSortBumpLifecycle(t *testing.T) {
	t.Parallel()
	f := newThreadDraftFixture(t)

	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alex <alex@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Older bumped thread",
		Body:    "Original older message.",
		Headers: map[string]string{"Message-ID": "<older-root@studio.example>"},
		Date:    time.Date(2026, 12, 1, 7, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Morgan <morgan@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Newer quiet thread",
		Body:    "Newer message with no draft.",
		Headers: map[string]string{"Message-ID": "<newer-root@studio.example>"},
		Date:    time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	olderMsgID, olderThread := f.messageByHeader("older-root@studio.example")
	_, newerThread := f.messageByHeader("newer-root@studio.example")
	inboxID, _ := f.folderByRole(mail.RoleInbox)

	// Standalone draft stays strictly in Drafts view and never enters Inbox.
	f.clk.Set(time.Date(2026, 12, 1, 10, 30, 0, 0, time.UTC))
	standalone, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID: f.acctID,
		To:        []mail.MailAddress{{Address: "samira@studio.example"}},
		Subject:   "Standalone note",
		BodyHTML:  "<p>Not linked to any thread</p>",
	})
	if err != nil {
		t.Fatalf("CreateDraft(standalone): %v", err)
	}

	// Initially newerThread sorts first.
	convs, err := f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	if len(convs.Items) != 2 || convs.Items[0].ID != newerThread || convs.Items[1].ID != olderThread {
		t.Fatalf("initial order = %+v, want [%s, %s]", convs.Items, newerThread, olderThread)
	}
	if convs.Items[0].HasDraft || convs.Items[1].HasDraft {
		t.Fatalf("expected no has_draft before reply draft: %+v", convs.Items)
	}

	// 1. Create a reply draft on olderThread at 11:00 -> olderThread bumps above newerThread.
	t1 := time.Date(2026, 12, 1, 11, 0, 0, 0, time.UTC)
	f.clk.Set(t1)
	d1, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "alex@studio.example"}},
		Subject:         "Re: Older bumped thread",
		BodyHTML:        "<p>First draft snippet</p>",
		SourceMessageID: olderMsgID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft(d1): %v", err)
	}

	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after d1: %v", err)
	}
	if len(convs.Items) != 2 || convs.Items[0].ID != olderThread {
		t.Fatalf("order after d1 = %+v, want olderThread %s first", convs.Items, olderThread)
	}
	got := convs.Items[0]
	if !got.HasDraft || got.DraftCount != 1 || got.DraftID != d1.ID || got.DraftSnippet != "First draft snippet" || got.DraftUpdatedAt != d1.UpdatedAt || got.SortAt != d1.UpdatedAt {
		t.Fatalf("bumped conv = %+v, want has_draft=true count=1 id=%s snippet='First draft snippet' updated=%s", got, d1.ID, d1.UpdatedAt)
	}

	// Flat list bumps the exact same message row and carries draft metadata without leaking drf_ rows.
	msgs, err := f.svc.ListMessages(t.Context(), f.wsID, mail.ListMessagesParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListMessages after d1: %v", err)
	}
	if len(msgs.Items) != 2 || msgs.Items[0].ID != olderMsgID || !msgs.Items[0].HasDraft || msgs.Items[0].DraftID != d1.ID || msgs.Items[0].DraftSnippet != "First draft snippet" || msgs.Items[0].SortAt != d1.UpdatedAt {
		t.Fatalf("flat list after d1 = %+v", msgs.Items)
	}
	for _, m := range msgs.Items {
		if strings.HasPrefix(m.ID, "drf_") {
			t.Fatalf("ListMessages must never emit drf_ row: %+v", m)
		}
	}

	// 2. Edit d1 at 12:00 -> sort_at, draft_snippet, draft_updated_at advance.
	t2 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	f.clk.Set(t2)
	d1, err = f.svc.UpdateDraft(t.Context(), f.wsID, f.userID, d1.ID, d1.ETag, mail.DraftParams{
		AccountID: f.acctID,
		To:        []mail.MailAddress{{Address: "alex@studio.example"}},
		Subject:   "Re: Older bumped thread",
		BodyHTML:  "<p>Updated draft snippet</p>",
	})
	if err != nil {
		t.Fatalf("UpdateDraft(d1): %v", err)
	}
	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after update: %v", err)
	}
	if convs.Items[0].SortAt != d1.UpdatedAt || convs.Items[0].DraftSnippet != "Updated draft snippet" || convs.Items[0].DraftUpdatedAt != d1.UpdatedAt {
		t.Fatalf("conv after update = %+v", convs.Items[0])
	}

	// 3. Second draft on the same thread at 12:30 -> draft_count=2, newest is d2; discarding d2 falls back to d1.
	t3 := time.Date(2026, 12, 1, 12, 30, 0, 0, time.UTC)
	f.clk.Set(t3)
	d2, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "alex@studio.example"}},
		Subject:         "Fwd: Older bumped thread",
		BodyHTML:        "<p>Second draft forward</p>",
		SourceMessageID: olderMsgID,
		SourceKind:      mail.ReplyKindForward,
	})
	if err != nil {
		t.Fatalf("CreateDraft(d2): %v", err)
	}
	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after d2: %v", err)
	}
	if convs.Items[0].DraftCount != 2 || convs.Items[0].DraftID != d2.ID || convs.Items[0].SortAt != d2.UpdatedAt {
		t.Fatalf("conv with 2 drafts = %+v", convs.Items[0])
	}
	if err := f.svc.DeleteDraft(t.Context(), f.wsID, f.userID, d2.ID, d2.ETag); err != nil {
		t.Fatalf("DeleteDraft(d2): %v", err)
	}
	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after deleting d2: %v", err)
	}
	if convs.Items[0].DraftCount != 1 || convs.Items[0].DraftID != d1.ID || convs.Items[0].SortAt != d1.UpdatedAt {
		t.Fatalf("conv after deleting d2 = %+v, want fallback to d1 %s", convs.Items[0], d1.ID)
	}

	// 4. Send d1 -> bump clears immediately during Undo window; UndoSend restores bump!
	t4 := time.Date(2026, 12, 1, 13, 0, 0, 0, time.UTC)
	f.clk.Set(t4)
	outbox, created, err := f.svc.SendDraft(t.Context(), f.wsID, f.userID, d1.ID, d1.ETag, "")
	if err != nil || !created {
		t.Fatalf("SendDraft: created=%v err=%v", created, err)
	}
	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after send: %v", err)
	}
	if convs.Items[0].ID != newerThread || convs.Items[1].ID != olderThread || convs.Items[1].HasDraft {
		t.Fatalf("after SendDraft expected unbumped order [%s, %s] without draft, got %+v", newerThread, olderThread, convs.Items)
	}

	t5 := time.Date(2026, 12, 1, 13, 0, 2, 0, time.UTC)
	f.clk.Set(t5)
	restored, err := f.svc.UndoSend(t.Context(), f.wsID, f.userID, outbox.ID)
	if err != nil {
		t.Fatalf("UndoSend: %v", err)
	}
	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after UndoSend: %v", err)
	}
	if convs.Items[0].ID != olderThread || !convs.Items[0].HasDraft || convs.Items[0].SortAt != restored.UpdatedAt {
		t.Fatalf("after UndoSend expected olderThread rebomped to %s, got %+v", restored.UpdatedAt, convs.Items[0])
	}

	// 5. Discard restored draft -> order reverts and draft_bumped_at is cleared.
	if err := f.svc.DeleteDraft(t.Context(), f.wsID, f.userID, restored.ID, restored.ETag); err != nil {
		t.Fatalf("DeleteDraft(restored): %v", err)
	}
	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after final discard: %v", err)
	}
	if convs.Items[0].ID != newerThread || convs.Items[1].ID != olderThread || convs.Items[1].HasDraft {
		t.Fatalf("after final discard = %+v", convs.Items)
	}
	if gotBump := f.queryString(`SELECT draft_bumped_at FROM mail_messages WHERE id = ?`, olderMsgID); gotBump != "" {
		t.Fatalf("draft_bumped_at = %q, want empty", gotBump)
	}
	// Standalone draft is still intact in Drafts view.
	dv, err := f.svc.ListDraftsView(t.Context(), f.wsID, mail.DraftsViewParams{AccountID: f.acctID})
	if err != nil || len(dv.Items) != 1 || dv.Items[0].ID != standalone.ID {
		t.Fatalf("ListDraftsView = %+v (err=%v), want only standalone %s", dv.Items, err, standalone.ID)
	}
}

// TestThreadDraftRemoteSyncAndExpungeBump verifies that syncing an unowned
// remote IMAP draft bumps its Inbox conversation (without inflating
// message_count), promoting it keeps the bump, and remotely expunging a remote
// draft clears draft_bumped_at and restores sort_at.
func TestThreadDraftRemoteSyncAndExpungeBump(t *testing.T) {
	t.Parallel()
	f := newThreadDraftFixture(t)

	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alex <alex@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Old remote draft thread",
		Body:    "Please reply when ready.",
		Headers: map[string]string{"Message-ID": "<remote-bump-root@studio.example>"},
		Date:    time.Date(2026, 12, 1, 6, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Middle message",
		Body:    "No draft here.",
		Headers: map[string]string{"Message-ID": "<remote-bump-mid@studio.example>"},
		Date:    time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	rootMsgID, rootThread := f.messageByHeader("remote-bump-root@studio.example")
	_, midThread := f.messageByHeader("remote-bump-mid@studio.example")
	inboxID, _ := f.folderByRole(mail.RoleInbox)

	// Deliver an unowned remote reply draft on another device at 11:00.
	remoteTime := time.Date(2026, 12, 1, 11, 0, 0, 0, time.UTC)
	remoteUID, err := f.box.DeliverMessage("Drafts", fakemail.SeedMessage{
		From:    "alice@example.test",
		To:      []string{"alex@studio.example"},
		Subject: "Re: Old remote draft thread",
		Body:    "Written from phone draft.",
		Headers: map[string]string{
			"Message-ID":  "<phone-draft-1@phone.example>",
			"In-Reply-To": "<remote-bump-root@studio.example>",
			"References":  "<remote-bump-root@studio.example>",
		},
		Date:  remoteTime,
		Flags: []imap.Flag{imap.FlagDraft, imap.FlagSeen},
	})
	if err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	remoteMsgID, _ := f.messageByHeader("phone-draft-1@phone.example")
	convs, err := f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after remote draft sync: %v", err)
	}
	if len(convs.Items) != 2 || convs.Items[0].ID != rootThread {
		t.Fatalf("expected rootThread %s bumped first, got %+v", rootThread, convs.Items)
	}
	if !convs.Items[0].HasDraft || convs.Items[0].DraftCount != 1 || convs.Items[0].DraftID != remoteMsgID || convs.Items[0].MessageCount != 1 {
		t.Fatalf("bumped remote draft conv = %+v (want message_count=1, draft_id=%s)", convs.Items[0], remoteMsgID)
	}

	// Expunge the remote draft on the IMAP server -> delta sync clears draft_bumped_at and restores sort_at.
	if err := f.box.SetFlags("Drafts", []imap.UID{remoteUID}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
		t.Fatalf("SetFlags(\\Deleted): %v", err)
	}
	if err := f.box.Expunge("Drafts", remoteUID); err != nil {
		t.Fatalf("Expunge: %v", err)
	}
	f.syncNow()

	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after remote expunge: %v", err)
	}
	if len(convs.Items) != 2 || convs.Items[0].ID != midThread || convs.Items[1].ID != rootThread || convs.Items[1].HasDraft {
		t.Fatalf("after remote expunge = %+v, want [%s, %s] without draft", convs.Items, midThread, rootThread)
	}
	if gotBump := f.queryString(`SELECT draft_bumped_at FROM mail_messages WHERE id = ?`, rootMsgID); gotBump != "" {
		t.Fatalf("draft_bumped_at after remote expunge = %q, want empty", gotBump)
	}

	// Opening a remote draft without editing preserves its original timestamp
	// so merely inspecting it does not artificially bump an older thread.
	oldRemoteTime := time.Date(2026, 12, 1, 7, 0, 0, 0, time.UTC)
	if _, err := f.box.DeliverMessage("Drafts", fakemail.SeedMessage{
		From:    "alice@example.test",
		To:      []string{"alex@studio.example"},
		Subject: "Re: Old remote draft thread",
		Body:    "Older phone draft not edited yet.",
		Headers: map[string]string{
			"Message-ID":  "<phone-draft-2@phone.example>",
			"In-Reply-To": "<remote-bump-root@studio.example>",
			"References":  "<remote-bump-root@studio.example>",
		},
		Date:  oldRemoteTime,
		Flags: []imap.Flag{imap.FlagDraft, imap.FlagSeen},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()
	oldRemoteMsgID, _ := f.messageByHeader("phone-draft-2@phone.example")
	f.clk.Set(time.Date(2026, 12, 1, 14, 0, 0, 0, time.UTC))
	adopted, err := f.svc.OpenRemoteDraft(t.Context(), f.wsID, f.userID, oldRemoteMsgID)
	if err != nil {
		t.Fatalf("OpenRemoteDraft(oldRemoteMsgID): %v", err)
	}
	wantAdoptedAt := db.FormatTime(oldRemoteTime)
	if adopted.UpdatedAt != wantAdoptedAt {
		t.Fatalf("adopted.UpdatedAt = %q, want original remote time %q", adopted.UpdatedAt, wantAdoptedAt)
	}
	convs, err = f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{FolderID: inboxID})
	if err != nil {
		t.Fatalf("ListConversations after unedited adopt: %v", err)
	}
	// midThread (08:00) must still sort ahead of rootThread (draft from 07:00).
	if len(convs.Items) != 2 || convs.Items[0].ID != midThread || convs.Items[1].ID != rootThread || !convs.Items[1].HasDraft {
		t.Fatalf("after unedited adopt = %+v, want midThread first and rootThread second with has_draft=true", convs.Items)
	}
}

// TestThreadDraftSnoozePreservation verifies that snooze resurfaced_at and
// draft_bumped_at compose cleanly via MAX(received_at, resurfaced_at, draft_bumped_at).
func TestThreadDraftSnoozePreservation(t *testing.T) {
	t.Parallel()
	f := newThreadDraftFixture(t)

	if err := f.box.CreateMailbox("Snoozed", ""); err != nil {
		t.Fatalf("CreateMailbox(Snoozed): %v", err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alex <alex@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Snoozed + draft thread",
		Body:    "Wake me up later.",
		Headers: map[string]string{"Message-ID": "<snooze-draft-root@studio.example>"},
		Date:    time.Date(2026, 12, 1, 7, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	rootMsgID, rootThread := f.messageByHeader("snooze-draft-root@studio.example")
	snoozeWake := time.Date(2026, 12, 1, 14, 0, 0, 0, time.UTC)
	f.clk.Set(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	if _, err := f.svc.Snooze(t.Context(), f.wsID, f.userID, mail.SnoozeParams{
		ConversationIDs: []string{rootThread},
		WakeAt:          snoozeWake,
	}); err != nil {
		t.Fatalf("Snooze: %v", err)
	}
	// Wait for the snooze move job to settle before waking.
	snoozedID, _ := f.folderByRole(mail.RoleSnoozed)
	snoozeNowStr := db.FormatTime(f.clk.Now())
	for {
		var curFolder string
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id FROM mail_messages WHERE id = ? AND uidvalidity > 0`, rootMsgID,
		).Scan(&curFolder); err == nil && curFolder == snoozedID {
			break
		}
		var failedErr string
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT COALESCE(last_error, '') FROM jobs WHERE workspace_id = ? AND kind = ? AND (status = 'failed' OR (status = 'queued' AND attempts > 0 AND run_at > ?)) LIMIT 1`,
			f.wsID, mail.KindMoveMessages, snoozeNowStr,
		).Scan(&failedErr); err == nil {
			t.Fatalf("snooze move job failed: %s", failedErr)
		}
		select {
		case <-t.Context().Done():
			t.Fatal("timed out waiting for snooze move to settle")
		case <-f.jobUpdates:
		}
	}
	// Advance the fake clock to snoozeWake (14:00) and let the scheduled
	// mail.wake_snooze job wake the thread instead of racing it with a manual
	// Unsnooze call. Scheduled wake moves the message back to Inbox unread and
	// stamps resurfaced_at = 14:00, sort_at = 14:00.
	f.clk.Set(snoozeWake)
	inboxID, _ := f.folderByRole(mail.RoleInbox)
	resurfacedStr := db.FormatTime(snoozeWake)
	for {
		var curFolder, gotResurfaced, gotSort string
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id, resurfaced_at, sort_at FROM mail_messages WHERE id = ? AND uidvalidity > 0`, rootMsgID,
		).Scan(&curFolder, &gotResurfaced, &gotSort); err == nil &&
			curFolder == inboxID && gotResurfaced == resurfacedStr && gotSort == resurfacedStr {
			break
		}
		var failedKind, failedErr string
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT kind, COALESCE(last_error, '') FROM jobs WHERE workspace_id = ? AND kind IN (?, ?) AND (status = 'failed' OR (status = 'queued' AND attempts > 0 AND run_at > ?)) LIMIT 1`,
			f.wsID, mail.KindWakeSnooze, mail.KindMoveMessages, resurfacedStr,
		).Scan(&failedKind, &failedErr); err == nil {
			t.Fatalf("%s job failed: %s", failedKind, failedErr)
		}
		select {
		case <-t.Context().Done():
			t.Fatal("timed out waiting for scheduled snooze wake to settle")
		case <-f.jobUpdates:
		}
	}

	// 1. Draft edited earlier than resurfaced_at (13:00 < 14:00): sort_at stays 14:00.
	f.clk.Set(time.Date(2026, 12, 1, 13, 0, 0, 0, time.UTC))
	d, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "alex@studio.example"}},
		Subject:         "Re: Snoozed + draft thread",
		BodyHTML:        "<p>Earlier than wake</p>",
		SourceMessageID: rootMsgID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft: %v", err)
	}
	if gotSort := f.queryString(`SELECT sort_at FROM mail_messages WHERE id = ?`, rootMsgID); gotSort != resurfacedStr {
		t.Fatalf("sort_at with draft < resurfaced = %q, want %q", gotSort, resurfacedStr)
	}

	// 2. Draft edited later than resurfaced_at (15:00 > 14:00): sort_at advances to 15:00.
	laterDraft := time.Date(2026, 12, 1, 15, 0, 0, 0, time.UTC)
	f.clk.Set(laterDraft)
	d, err = f.svc.UpdateDraft(t.Context(), f.wsID, f.userID, d.ID, d.ETag, mail.DraftParams{
		AccountID: f.acctID,
		To:        []mail.MailAddress{{Address: "alex@studio.example"}},
		Subject:   "Re: Snoozed + draft thread",
		BodyHTML:  "<p>Later than wake</p>",
	})
	if err != nil {
		t.Fatalf("UpdateDraft: %v", err)
	}
	if gotSort := f.queryString(`SELECT sort_at FROM mail_messages WHERE id = ?`, rootMsgID); gotSort != d.UpdatedAt {
		t.Fatalf("sort_at with draft > resurfaced = %q, want %q", gotSort, d.UpdatedAt)
	}

	// 3. Discard draft -> sort_at returns to resurfaced_at (14:00), NOT received_at (07:00).
	if err := f.svc.DeleteDraft(t.Context(), f.wsID, f.userID, d.ID, d.ETag); err != nil {
		t.Fatalf("DeleteDraft: %v", err)
	}
	if gotSort := f.queryString(`SELECT sort_at FROM mail_messages WHERE id = ?`, rootMsgID); gotSort != resurfacedStr {
		t.Fatalf("sort_at after discard = %q, want preserved resurfaced_at %q", gotSort, resurfacedStr)
	}
}

// TestThreadDraftKeysetPaginationUnifiedAndFlat verifies All Inboxes unified
// merging, Pinned-first ordering, keyset cursor stability across pages, and
// flat-list has_draft attachment without drf_ cursor corruption or duplicate
// draft styling on older messages in the same thread.
func TestThreadDraftKeysetPaginationUnifiedAndFlat(t *testing.T) {
	t.Parallel()
	f := newThreadDraftFixture(t)

	// Add a second Mail Account to test All Inboxes cross-account merge.
	box2, err := f.fake.AddAccount("work@example.test", "secret2")
	if err != nil {
		t.Fatalf("add second fakemail account: %v", err)
	}
	if err := box2.CreateMailbox("Drafts", imap.MailboxAttrDrafts); err != nil {
		t.Fatal(err)
	}
	imapHost, imapPort := splitHostPort(t, f.fake.PlainAddr())
	smtpHost, smtpPort := splitHostPort(t, f.fake.SMTPPlainAddr())
	acct2, err := f.svc.CreateAccount(t.Context(), f.wsID, f.userID, mail.CreateAccountParams{
		Name:         "Work",
		Email:        "work@example.test",
		Provider:     mail.ProviderGeneric,
		IMAPHost:     imapHost,
		IMAPPort:     imapPort,
		IMAPSecurity: mail.SecurityLocalBridge,
		IMAPUsername: "work@example.test",
		IMAPPassword: "secret2",
		SMTPHost:     smtpHost,
		SMTPPort:     smtpPort,
		SMTPSecurity: mail.SecurityLocalBridge,
		SMTPUsername: "work@example.test",
		SMTPPassword: "secret2",
	})
	if err != nil {
		t.Fatalf("CreateAccount(work): %v", err)
	}

	syncAccount := func(acctID string) {
		t.Helper()
		job, err := f.svc.EnqueueAccountSync(t.Context(), f.wsID, f.userID, acctID)
		if err != nil {
			t.Fatalf("EnqueueAccountSync(%s): %v", acctID, err)
		}
		for {
			cur, err := f.jobs.GetJobForWorkspace(t.Context(), job.ID, f.wsID)
			if err != nil {
				t.Fatalf("GetJobForWorkspace: %v", err)
			}
			if cur.Status == jobs.StatusSucceeded {
				return
			}
			if cur.Status == jobs.StatusFailed || cur.Status == jobs.StatusCancelled {
				t.Fatalf("sync job failed: %v", cur.LastError)
			}
			select {
			case <-t.Context().Done():
				t.Fatal("timed out waiting for sync")
			case <-f.jobUpdates:
			}
		}
	}

	// Account 1: pinned thread (06:00), multi-message thread (07:00 + 07:30 -> bumped at 13:00), normal thread (09:00).
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Pin <pin@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Pinned thread",
		Body:    "Pinned.",
		Headers: map[string]string{"Message-ID": "<u-pin@ex>"},
		Date:    time.Date(2026, 12, 1, 6, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alex <alex@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Multi thread",
		Body:    "First msg.",
		Headers: map[string]string{"Message-ID": "<u-multi-1@ex>"},
		Date:    time.Date(2026, 12, 1, 7, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alex <alex@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Re: Multi thread",
		Body:    "Second msg.",
		Headers: map[string]string{
			"Message-ID":  "<u-multi-2@ex>",
			"In-Reply-To": "<u-multi-1@ex>",
			"References":  "<u-multi-1@ex>",
		},
		Date: time.Date(2026, 12, 1, 7, 30, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Quiet <quiet@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Quiet personal",
		Body:    "Normal.",
		Headers: map[string]string{"Message-ID": "<u-quiet-1@ex>"},
		Date:    time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	// Account 2: old thread (06:30 -> bumped at 12:00), normal thread (10:00).
	if _, err := box2.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Boss <boss@work.example>",
		To:      []string{"work@example.test"},
		Subject: "Work bumped thread",
		Body:    "Need update.",
		Headers: map[string]string{"Message-ID": "<u-work-old@ex>"},
		Date:    time.Date(2026, 12, 1, 6, 30, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := box2.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Teammate <team@work.example>",
		To:      []string{"work@example.test"},
		Subject: "Work recent",
		Body:    "Recent work.",
		Headers: map[string]string{"Message-ID": "<u-work-new@ex>"},
		Date:    time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}

	syncAccount(f.acctID)
	syncAccount(acct2.ID)

	pinMsgID, pinThread := f.messageByHeader("u-pin@ex")
	multi1ID, multiThread := f.messageByHeader("u-multi-1@ex")
	multi2ID, _ := f.messageByHeader("u-multi-2@ex")
	quiet1ID, quiet1Thread := f.messageByHeader("u-quiet-1@ex")
	workOldID, workOldThread := f.messageByHeader("u-work-old@ex")
	workNewID, workNewThread := f.messageByHeader("u-work-new@ex")

	// Pin pinThread.
	f.clk.Set(time.Date(2026, 12, 1, 11, 0, 0, 0, time.UTC))
	if _, err := f.svc.ActOnMessages(t.Context(), f.wsID, f.userID, mail.MessageActionParams{
		Action:          mail.ActionPin,
		ConversationIDs: []string{pinThread},
		View:            mail.ViewAllInboxes,
	}); err != nil {
		t.Fatalf("pin: %v", err)
	}

	// Bump workOldThread at 12:00 and multiThread at 13:00.
	f.clk.Set(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	dWork, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       acct2.ID,
		To:              []mail.MailAddress{{Address: "boss@work.example"}},
		Subject:         "Re: Work bumped thread",
		BodyHTML:        "<p>Work status draft</p>",
		SourceMessageID: workOldID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft(work): %v", err)
	}
	f.clk.Set(time.Date(2026, 12, 1, 13, 0, 0, 0, time.UTC))
	dMulti, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "alex@studio.example"}},
		Subject:         "Re: Multi thread",
		BodyHTML:        "<p>Multi reply draft</p>",
		SourceMessageID: multi2ID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft(multi): %v", err)
	}

	// Page through unified All Inboxes conversations 2 at a time.
	var pagedConvs []mail.MailConversationSummary
	cursor := ""
	for range 10 {
		page, err := f.svc.ListConversations(t.Context(), f.wsID, mail.ListConversationsParams{
			View:   mail.ViewAllInboxes,
			Cursor: cursor,
			Limit:  2,
		})
		if err != nil {
			t.Fatalf("ListConversations(cursor=%q): %v", cursor, err)
		}
		pagedConvs = append(pagedConvs, page.Items...)
		if !page.HasMore {
			break
		}
		cursor = *page.NextCursor
	}
	wantConvOrder := []string{pinThread, multiThread, workOldThread, workNewThread, quiet1Thread}
	gotConvOrder := make([]string, len(pagedConvs))
	for i, c := range pagedConvs {
		gotConvOrder[i] = c.ID
	}
	if !slices.Equal(gotConvOrder, wantConvOrder) {
		t.Fatalf("All Inboxes paged conversations = %v, want %v", gotConvOrder, wantConvOrder)
	}
	if !pagedConvs[1].HasDraft || pagedConvs[1].DraftID != dMulti.ID || pagedConvs[1].MessageCount != 2 {
		t.Fatalf("multiThread conv = %+v", pagedConvs[1])
	}
	if !pagedConvs[2].HasDraft || pagedConvs[2].DraftID != dWork.ID {
		t.Fatalf("workOldThread conv = %+v", pagedConvs[2])
	}

	// Page through unified All Inboxes flat messages 2 at a time (pinned first).
	var pagedMsgs []mail.MailMessageSummary
	cursor = ""
	for range 10 {
		page, err := f.svc.ListMessages(t.Context(), f.wsID, mail.ListMessagesParams{
			View:   mail.ViewAllInboxes,
			Cursor: cursor,
			Limit:  2,
		})
		if err != nil {
			t.Fatalf("ListMessages(cursor=%q): %v", cursor, err)
		}
		pagedMsgs = append(pagedMsgs, page.Items...)
		if !page.HasMore {
			break
		}
		cursor = *page.NextCursor
	}
	wantMsgOrder := []string{pinMsgID, multi2ID, workOldID, workNewID, quiet1ID, multi1ID}
	gotMsgOrder := make([]string, len(pagedMsgs))
	for i, m := range pagedMsgs {
		gotMsgOrder[i] = m.ID
		if strings.HasPrefix(m.ID, "drf_") {
			t.Fatalf("drf_ leaked into ListMessages: %+v", m)
		}
	}
	if !slices.Equal(gotMsgOrder, wantMsgOrder) {
		t.Fatalf("All Inboxes paged flat messages = %v, want %v", gotMsgOrder, wantMsgOrder)
	}
	// Only multi2ID (newest in thread) carries has_draft; multi1ID stays plain at 07:00!
	if !pagedMsgs[1].HasDraft || pagedMsgs[1].DraftID != dMulti.ID || pagedMsgs[1].DraftSnippet != "Multi reply draft" {
		t.Fatalf("multi2ID flat row = %+v, want has_draft=true", pagedMsgs[1])
	}
	if pagedMsgs[5].HasDraft {
		t.Fatalf("older message multi1ID must NOT carry has_draft: %+v", pagedMsgs[5])
	}

	// GetMessage on multi2ID also returns has_draft metadata for flat-mode reader.
	detail, err := f.svc.GetMessage(t.Context(), f.wsID, multi2ID)
	if err != nil {
		t.Fatalf("GetMessage(multi2ID): %v", err)
	}
	if !detail.HasDraft || detail.DraftID != dMulti.ID || detail.DraftSnippet != "Multi reply draft" {
		t.Fatalf("GetMessage(multi2ID) = %+v, want has_draft=true", detail)
	}
}

// TestThreadDraftTriageSafety verifies that archiving, starring, moving, and
// trashing a conversation operates on real messages only and leaves both local
// Outpost drafts and unowned remote IMAP drafts intact in Drafts.
func TestThreadDraftTriageSafety(t *testing.T) {
	t.Parallel()
	f := newThreadDraftFixture(t)

	if err := f.box.CreateMailbox("Trash", imap.MailboxAttrTrash); err != nil {
		t.Fatal(err)
	}
	if err := f.box.CreateMailbox("Projects", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: "Triage safe thread",
		Body:    "Real message body.",
		Headers: map[string]string{"Message-ID": "<triage-safe-root@studio.example>"},
		Date:    time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.box.DeliverMessage("Drafts", fakemail.SeedMessage{
		From:    "alice@example.test",
		To:      []string{"samira@studio.example"},
		Subject: "Re: Triage safe thread",
		Body:    "Remote unsent draft.",
		Headers: map[string]string{
			"Message-ID":  "<triage-safe-remote-draft@phone.example>",
			"In-Reply-To": "<triage-safe-root@studio.example>",
			"References":  "<triage-safe-root@studio.example>",
		},
		Date:  time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
		Flags: []imap.Flag{imap.FlagDraft, imap.FlagSeen},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()

	rootMsgID, threadID := f.messageByHeader("triage-safe-root@studio.example")
	remoteDraftID, _ := f.messageByHeader("triage-safe-remote-draft@phone.example")
	draftsFolderID, _ := f.folderByRole(mail.RoleDrafts)
	inboxID, _ := f.folderByRole(mail.RoleInbox)
	archiveID, _ := f.folderByRole(mail.RoleArchive)
	trashID, _ := f.folderByRole(mail.RoleTrash)
	var projectsID string
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND imap_name = 'Projects'`,
		f.wsID, f.acctID,
	).Scan(&projectsID); err != nil {
		t.Fatalf("find Projects folder: %v", err)
	}

	localDraft, err := f.svc.CreateDraft(t.Context(), f.wsID, f.userID, mail.DraftParams{
		AccountID:       f.acctID,
		To:              []mail.MailAddress{{Address: "samira@studio.example"}},
		Subject:         "Re: Triage safe thread",
		BodyHTML:        "<p>Local unsent draft</p>",
		SourceMessageID: rootMsgID,
		SourceKind:      mail.ReplyKindReply,
	})
	if err != nil {
		t.Fatalf("CreateDraft: %v", err)
	}

	assertDraftsIntact := func(step string) {
		t.Helper()
		if _, err := f.svc.GetDraft(t.Context(), f.wsID, localDraft.ID); err != nil {
			t.Fatalf("%s: local draft missing: %v", step, err)
		}
		var folderID string
		var flagged int64
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id, is_flagged FROM mail_messages WHERE id = ?`, remoteDraftID,
		).Scan(&folderID, &flagged); err != nil {
			t.Fatalf("%s: remote draft missing: %v", step, err)
		}
		if folderID != draftsFolderID {
			t.Fatalf("%s: remote draft moved to folder %s, want Drafts %s", step, folderID, draftsFolderID)
		}
		if flagged != 0 {
			t.Fatalf("%s: remote draft was unexpectedly starred", step)
		}
	}

	// Star conversation.
	if _, err := f.svc.ActOnMessages(t.Context(), f.wsID, f.userID, mail.MessageActionParams{
		Action:          mail.ActionFlag,
		ConversationIDs: []string{threadID},
		FolderID:        inboxID,
	}); err != nil {
		t.Fatalf("flag: %v", err)
	}
	assertDraftsIntact("flag")

	// Archive conversation.
	if _, err := f.svc.ActOnMessages(t.Context(), f.wsID, f.userID, mail.MessageActionParams{
		Action:          mail.ActionArchive,
		ConversationIDs: []string{threadID},
		FolderID:        inboxID,
	}); err != nil {
		t.Fatalf("archive: %v", err)
	}
	assertDraftsIntact("archive")

	// Wait for archive move placeholder to settle before next move.
	var rootFolder string
	for {
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id FROM mail_messages WHERE id = ? AND uidvalidity > 0`, rootMsgID,
		).Scan(&rootFolder); err == nil && rootFolder == archiveID {
			break
		}
		select {
		case <-t.Context().Done():
			t.Fatal("timed out waiting for archive settle")
		case <-f.jobUpdates:
		}
	}

	// Move conversation to Projects.
	if _, err := f.svc.ActOnMessages(t.Context(), f.wsID, f.userID, mail.MessageActionParams{
		Action:              mail.ActionMove,
		ConversationIDs:     []string{threadID},
		FolderID:            archiveID,
		DestinationFolderID: projectsID,
	}); err != nil {
		t.Fatalf("move: %v", err)
	}
	assertDraftsIntact("move")

	for {
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id FROM mail_messages WHERE id = ? AND uidvalidity > 0`, rootMsgID,
		).Scan(&rootFolder); err == nil && rootFolder == projectsID {
			break
		}
		select {
		case <-t.Context().Done():
			t.Fatal("timed out waiting for move settle")
		case <-f.jobUpdates:
		}
	}

	// Trash conversation.
	if _, err := f.svc.ActOnMessages(t.Context(), f.wsID, f.userID, mail.MessageActionParams{
		Action:          mail.ActionTrash,
		ConversationIDs: []string{threadID},
		FolderID:        projectsID,
	}); err != nil {
		t.Fatalf("trash: %v", err)
	}
	assertDraftsIntact("trash")

	for {
		if err := f.store.Reader().QueryRowContext(t.Context(),
			`SELECT folder_id FROM mail_messages WHERE id = ? AND uidvalidity > 0`, rootMsgID,
		).Scan(&rootFolder); err == nil && rootFolder == trashID {
			break
		}
		select {
		case <-t.Context().Done():
			t.Fatal("timed out waiting for trash settle")
		case <-f.jobUpdates:
		}
	}
	// Trashed root message clears draft_bumped_at while drafts stay safe in Drafts.
	if gotBump := f.queryString(`SELECT draft_bumped_at FROM mail_messages WHERE id = ?`, rootMsgID); gotBump != "" {
		t.Fatalf("trashed message draft_bumped_at = %q, want empty", gotBump)
	}
	assertDraftsIntact("after-trash-settle")

	// A draft message sitting directly in Trash remains actionable via Trash
	// conversation triage (e.g. Delete forever) without touching Drafts.
	if _, err := f.box.DeliverMessage("Trash", fakemail.SeedMessage{
		From:    "alice@example.test",
		To:      []string{"samira@studio.example"},
		Subject: "Trashed draft copy",
		Body:    "Old discarded draft in Trash.",
		Headers: map[string]string{"Message-ID": "<trashed-draft-only@phone.example>"},
		Date:    time.Date(2026, 12, 1, 7, 30, 0, 0, time.UTC),
		Flags:   []imap.Flag{imap.FlagDraft, imap.FlagSeen},
	}); err != nil {
		t.Fatal(err)
	}
	f.syncNow()
	trashedDraftID, trashedDraftThread := f.messageByHeader("trashed-draft-only@phone.example")
	if _, err := f.svc.ActOnMessages(t.Context(), f.wsID, f.userID, mail.MessageActionParams{
		Action:          mail.ActionDelete,
		ConversationIDs: []string{trashedDraftThread},
		FolderID:        trashID,
	}); err != nil {
		t.Fatalf("delete trashed draft conversation: %v", err)
	}
	var remaining int
	if err := f.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM mail_messages WHERE id = ?`, trashedDraftID,
	).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("trashed draft %s still present after Delete forever", trashedDraftID)
	}
	assertDraftsIntact("after-delete-trashed-draft")
}
