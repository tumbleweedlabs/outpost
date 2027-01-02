package mail

import (
	"context"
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
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type gmailFolderTestEnv struct {
	t        *testing.T
	store    *db.Store
	svc      *Service
	mgr      *jobs.Manager
	fakeIMAP *fakemail.Server
	clk      *clock.FakeClock
	userID   string
	wsID     string
	syncCh   chan jobs.Job
}

func newGmailFolderTestEnv(t *testing.T, opts fakemail.Options) *gmailFolderTestEnv {
	t.Helper()
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	dataDir := t.TempDir()

	if len(opts.Hostnames) == 0 {
		opts.Hostnames = []string{"imap.example.test", "imap.gmail.com", "imap.googlemail.com"}
	}
	opts.DisableIdle = true
	fakeIMAP, err := fakemail.Start(opts)
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fakeIMAP.Close() })

	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir})
	clk := clock.NewFake(now)
	ring, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("crypto.LoadKeyRing: %v", err)
	}
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	mgr, err := jobs.NewManager(jobs.Options{
		Store:                  store,
		Clock:                  clk,
		MaintenanceConcurrency: 2,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	sseHub := sse.NewHub(sse.HubOptions{Clock: clk})
	syncCh := make(chan jobs.Job, 64)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		if j.Kind == KindSyncAccount {
			select {
			case syncCh <- j:
			default:
			}
		}
	})

	svc, err := NewService(Options{
		Config:          func() *config.Config { return &config.Config{DataDir: dataDir} },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            wsync.NewService(store, clk),
		Jobs:            mgr,
		SSE:             sseHub,
		ProviderNetwork: fakeIMAP.ProviderNetwork(true, opts.Hostnames...),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	disableMailPolling(t, mgr)
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.Shutdown(stopCtx)
		_ = svc.Close()
	})

	userID, wsID := seedArchiveUserWorkspace(t, store, crypt, now, "gmail-user@example.test", "gmailuser")
	return &gmailFolderTestEnv{
		t:        t,
		store:    store,
		svc:      svc,
		mgr:      mgr,
		fakeIMAP: fakeIMAP,
		clk:      clk,
		userID:   userID,
		wsID:     wsID,
		syncCh:   syncCh,
	}
}

func (e *gmailFolderTestEnv) addAccount(email, provider, imapHost string) (*fakemail.Account, MailAccountResource) {
	e.t.Helper()
	box, err := e.fakeIMAP.AddAccount(email, "secret")
	if err != nil {
		e.t.Fatalf("fakeIMAP.AddAccount: %v", err)
	}
	acct, err := e.svc.CreateAccount(e.t.Context(), e.wsID, e.userID, CreateAccountParams{
		Name:         "Gmail Test",
		Email:        email,
		Provider:     provider,
		IMAPHost:     imapHost,
		IMAPPort:     993,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: email,
		IMAPPassword: "secret",
	})
	if err != nil {
		e.t.Fatalf("CreateAccount: %v", err)
	}
	return box, acct
}

func (e *gmailFolderTestEnv) syncAndWait(accountID string) {
	e.t.Helper()
	if _, err := e.svc.EnqueueAccountSync(e.t.Context(), e.wsID, e.userID, accountID); err != nil {
		e.t.Fatalf("EnqueueAccountSync: %v", err)
	}
	ctx, cancel := context.WithTimeout(e.t.Context(), 45*time.Second)
	defer cancel()
	for {
		select {
		case j := <-e.syncCh:
			if j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
				var errMsg string
				if j.LastError != nil {
					errMsg = *j.LastError
				}
				e.t.Fatalf("sync job %s ended in %s: %s", j.ID, j.Status, errMsg)
			}
			if j.Status == jobs.StatusSucceeded {
				var pending int
				if err := e.store.Reader().QueryRowContext(ctx,
					`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status IN ('queued', 'running')`,
					e.wsID, KindSyncAccount,
				).Scan(&pending); err != nil {
					e.t.Fatalf("count pending sync jobs: %v", err)
				}
				if pending == 0 {
					return
				}
			}
		case <-ctx.Done():
			e.t.Fatalf("timed out waiting for sync: %v", ctx.Err())
		}
	}
}

func (e *gmailFolderTestEnv) listFoldersByIMAPName(accountID string) map[string]MailFolderResource {
	e.t.Helper()
	items, err := e.svc.ListFolders(e.t.Context(), e.wsID, accountID)
	if err != nil {
		e.t.Fatalf("ListFolders: %v", err)
	}
	out := make(map[string]MailFolderResource, len(items))
	for _, f := range items {
		out[f.IMAPName] = f
	}
	return out
}

func seedGmailMailboxes(t *testing.T, box *fakemail.Account, now time.Time) {
	t.Helper()
	mailboxes := []struct {
		name  string
		attrs []imap.MailboxAttr
		seed  bool
	}{
		{"[Gmail]", []imap.MailboxAttr{imap.MailboxAttrNoSelect, imap.MailboxAttrHasChildren}, false},
		{"[Gmail]/All Mail", []imap.MailboxAttr{imap.MailboxAttrAll}, true},
		{"[Gmail]/Drafts", []imap.MailboxAttr{imap.MailboxAttrDrafts}, true},
		{"[Gmail]/Important", []imap.MailboxAttr{imap.MailboxAttrImportant}, true},
		{"[Gmail]/Sent Mail", []imap.MailboxAttr{imap.MailboxAttrSent}, true},
		{"[Gmail]/Spam", []imap.MailboxAttr{imap.MailboxAttrJunk}, true},
		{"[Gmail]/Starred", []imap.MailboxAttr{imap.MailboxAttrFlagged}, true},
		{"[Gmail]/Trash", []imap.MailboxAttr{imap.MailboxAttrTrash}, true},
		{"Events", nil, true},
		{"Events/2026", nil, true},
		{"INBOX/TW Labs", nil, true},
	}
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "sender@example.test",
		To:      []string{box.Username()},
		Subject: "Inbox hello",
		Body:    "Hello from inbox",
		Date:    now,
		Flags:   []imap.Flag{imap.FlagFlagged},
	}); err != nil {
		t.Fatalf("DeliverMessage(INBOX): %v", err)
	}
	for _, mb := range mailboxes {
		if err := box.CreateMailbox(mb.name, mb.attrs...); err != nil {
			t.Fatalf("CreateMailbox(%q): %v", mb.name, err)
		}
		if mb.seed {
			if _, err := box.DeliverMessage(mb.name, fakemail.SeedMessage{
				From:    "sender@example.test",
				To:      []string{box.Username()},
				Subject: "Msg in " + mb.name,
				Body:    "Body in " + mb.name,
				Date:    now,
			}); err != nil {
				t.Fatalf("DeliverMessage(%q): %v", mb.name, err)
			}
		}
	}
}

func TestGmailSyncSkipsVirtualFoldersAndPrunesStaleRows(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name              string
		provider          string
		imapHost          string
		disableListStatus bool
	}{
		{name: "ProviderGmail with LIST-STATUS", provider: ProviderGmail, imapHost: "imap.example.test"},
		{name: "ProviderGeneric on imap.gmail.com without LIST-STATUS", provider: ProviderGeneric, imapHost: "imap.gmail.com", disableListStatus: true},
		{name: "ProviderGeneric on imap.googlemail.com", provider: ProviderGeneric, imapHost: "imap.googlemail.com"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := newGmailFolderTestEnv(t, fakemail.Options{DisableListStatus: tc.disableListStatus})
			box, acct := env.addAccount("alice@gmail.test", tc.provider, tc.imapHost)
			seedGmailMailboxes(t, box, env.clk.Now())

			// Pre-seed previously synced [Gmail], [Gmail]/Starred, and [Gmail]/Important rows
			// (with stale messages inside Starred/Important) to verify sync prunes them cleanly.
			nowStr := db.FormatTime(env.clk.Now().UTC())
			staleFolderIDs := make(map[string]string)
			err := env.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
				for _, sf := range []struct {
					name       string
					selectable bool
				}{
					{"[Gmail]", false},
					{"[Gmail]/Starred", true},
					{"[Gmail]/Important", true},
				} {
					fid, err := id.New(id.PrefixMailFolder)
					if err != nil {
						return err
					}
					row, err := q.UpsertMailFolderFromList(ctx, sqlcgen.UpsertMailFolderFromListParams{
						ID:            fid,
						WorkspaceID:   env.wsID,
						MailAccountID: acct.ID,
						ImapName:      sf.name,
						DisplayName:   folderLeafName(sf.name, "/"),
						Delimiter:     "/",
						Selectable:    sf.selectable,
						CreatedAt:     nowStr,
						UpdatedAt:     nowStr,
					})
					if err != nil {
						return err
					}
					staleFolderIDs[sf.name] = row.ID
				}
				return nil
			})
			if err != nil {
				t.Fatalf("seed stale folders: %v", err)
			}
			for _, sfName := range []string{"[Gmail]/Starred", "[Gmail]/Important"} {
				mid, err := id.New(id.PrefixMessage)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := env.store.Writer().ExecContext(t.Context(), `
					INSERT INTO mail_messages (
						id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
						subject, snippet, from_address, received_at, flags_json, created_at, updated_at
					) VALUES (?, ?, ?, ?, 1, 99, 'Stale duplicate', 'Stale', 'sender@example.test', ?, '[]', ?, ?)
				`, mid, env.wsID, acct.ID, staleFolderIDs[sfName], nowStr, nowStr, nowStr); err != nil {
					t.Fatalf("seed stale message in %s: %v", sfName, err)
				}
			}

			var (
				cmdMu    sync.Mutex
				commands []string
			)
			env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
				if cmd == "SELECT" || cmd == "STATUS" {
					cmdMu.Lock()
					commands = append(commands, cmd+" "+args)
					cmdMu.Unlock()
				}
			})

			env.syncAndWait(acct.ID)

			// Verify neither Starred nor Important was ever touched with SELECT or STATUS.
			cmdMu.Lock()
			gotCmds := slices.Clone(commands)
			cmdMu.Unlock()
			for _, c := range gotCmds {
				if strings.Contains(c, "Starred") || strings.Contains(c, "Important") {
					t.Errorf("unexpected IMAP command for Gmail virtual folder: %s", c)
				}
			}

			folders := env.listFoldersByIMAPName(acct.ID)
			for _, dropped := range []string{"[Gmail]", "[Gmail]/Starred", "[Gmail]/Important"} {
				if _, ok := folders[dropped]; ok {
					t.Errorf("folder %q still present after sync", dropped)
				}
			}

			// Verify stale duplicate messages were cascaded away when folders were pruned.
			for _, sfName := range []string{"[Gmail]/Starred", "[Gmail]/Important"} {
				var count int
				if err := env.store.Reader().QueryRowContext(t.Context(),
					`SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ? AND folder_id = ?`,
					env.wsID, staleFolderIDs[sfName],
				).Scan(&count); err != nil {
					t.Fatalf("count stale messages for %s: %v", sfName, err)
				}
				if count != 0 {
					t.Errorf("stale messages remaining for pruned %s = %d, want 0", sfName, count)
				}
			}

			// Verify all real Gmail role folders and custom labels (including legacy INBOX/TW Labs) synced cleanly.
			wantRoles := map[string]string{
				"INBOX":             RoleInbox,
				"[Gmail]/All Mail":  RoleArchive,
				"[Gmail]/Drafts":    RoleDrafts,
				"[Gmail]/Sent Mail": RoleSent,
				"[Gmail]/Spam":      RoleSpam,
				"[Gmail]/Trash":     RoleTrash,
				"Events":            "",
				"Events/2026":       "",
				"INBOX/TW Labs":     "",
			}
			for name, wantRole := range wantRoles {
				f, ok := folders[name]
				if !ok {
					t.Fatalf("expected folder %q to be synced, got %v", name, folders)
				}
				if f.Role != wantRole {
					t.Errorf("folder %q role = %q, want %q", name, f.Role, wantRole)
				}
				if f.TotalCount != 1 {
					t.Errorf("folder %q total_count = %d, want 1", name, f.TotalCount)
				}
			}
			// Legacy INBOX/TW Labs must remain untouched on the IMAP server as well.
			serverBoxes, err := box.MailboxNames()
			if err != nil {
				t.Fatalf("MailboxNames: %v", err)
			}
			if !slices.Contains(serverBoxes, "INBOX/TW Labs") {
				t.Errorf("legacy INBOX/TW Labs missing from server mailboxes: %v", serverBoxes)
			}
		})
	}
}

func TestNonGmailSyncPreservesFlaggedAndImportantFolders(t *testing.T) {
	t.Parallel()
	env := newGmailFolderTestEnv(t, fakemail.Options{})
	box, acct := env.addAccount("alice@example.test", ProviderGeneric, "imap.example.test")
	if err := box.CreateMailbox("Starred", imap.MailboxAttrFlagged); err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Important", imap.MailboxAttrImportant); err != nil {
		t.Fatal(err)
	}
	env.syncAndWait(acct.ID)

	folders := env.listFoldersByIMAPName(acct.ID)
	if _, ok := folders["Starred"]; !ok {
		t.Errorf("non-Gmail Starred folder was unexpectedly dropped")
	}
	if _, ok := folders["Important"]; !ok {
		t.Errorf("non-Gmail Important folder was unexpectedly dropped")
	}
}

func TestGmailCreateFolderUnderInboxAndCustomParent(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		provider string
		imapHost string
	}{
		{name: "ProviderGmail", provider: ProviderGmail, imapHost: "imap.example.test"},
		{name: "ProviderGeneric on imap.gmail.com", provider: ProviderGeneric, imapHost: "imap.gmail.com"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := newGmailFolderTestEnv(t, fakemail.Options{})
			box, acct := env.addAccount("create@gmail.test", tc.provider, tc.imapHost)
			seedGmailMailboxes(t, box, env.clk.Now())
			env.syncAndWait(acct.ID)

			folders := env.listFoldersByIMAPName(acct.ID)
			inbox := folders["INBOX"]
			events := folders["Events"]

			var (
				cmdMu      sync.Mutex
				createArgs []string
			)
			env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
				if cmd == "CREATE" {
					cmdMu.Lock()
					createArgs = append(createArgs, args)
					cmdMu.Unlock()
				}
			})

			// Creating inside Inbox on Gmail creates a clean top-level label without INBOX/ prefix.
			created, err := env.svc.CreateFolder(t.Context(), env.wsID, env.userID, CreateFolderParams{
				AccountID:      acct.ID,
				Name:           "Receipts",
				ParentFolderID: inbox.ID,
			})
			if err != nil {
				t.Fatalf("CreateFolder(Receipts under Inbox): %v", err)
			}
			if created.IMAPName != "Receipts" || created.DisplayName != "Receipts" || created.ParentID != "" {
				t.Fatalf("created = %+v, want top-level Receipts without INBOX/ prefix", created)
			}

			// Duplicate creation inside Inbox detects existing top-level label cleanly.
			if _, err := env.svc.CreateFolder(t.Context(), env.wsID, env.userID, CreateFolderParams{
				AccountID:      acct.ID,
				Name:           "Receipts",
				ParentFolderID: inbox.ID,
			}); !errors.Is(err, ErrFolderExists) {
				t.Fatalf("duplicate CreateFolder(Receipts under Inbox) err = %v, want ErrFolderExists", err)
			}
			if _, err := env.svc.CreateFolder(t.Context(), env.wsID, env.userID, CreateFolderParams{
				AccountID:      acct.ID,
				Name:           "INBOX",
				ParentFolderID: inbox.ID,
			}); !errors.Is(err, ErrFolderExists) {
				t.Fatalf("CreateFolder(INBOX under Inbox) err = %v, want ErrFolderExists", err)
			}

			// Creating inside a custom Gmail label still nests under <Parent>/<Name>.
			nested, err := env.svc.CreateFolder(t.Context(), env.wsID, env.userID, CreateFolderParams{
				AccountID:      acct.ID,
				Name:           "Q3",
				ParentFolderID: events.ID,
			})
			if err != nil {
				t.Fatalf("CreateFolder(Q3 under Events): %v", err)
			}
			if nested.IMAPName != "Events/Q3" || nested.DisplayName != "Q3" || nested.ParentID != events.ID {
				t.Fatalf("nested = %+v, want Events/Q3 under Events (%s)", nested, events.ID)
			}

			serverBoxes, err := box.MailboxNames()
			if err != nil {
				t.Fatalf("MailboxNames: %v", err)
			}
			if !slices.Contains(serverBoxes, "Receipts") || slices.Contains(serverBoxes, "INBOX/Receipts") {
				t.Fatalf("server mailboxes = %v, want Receipts and no INBOX/Receipts", serverBoxes)
			}
			if !slices.Contains(serverBoxes, "Events/Q3") {
				t.Fatalf("server mailboxes = %v, want Events/Q3", serverBoxes)
			}

			cmdMu.Lock()
			gotCreateArgs := slices.Clone(createArgs)
			cmdMu.Unlock()
			for _, arg := range gotCreateArgs {
				if strings.Contains(arg, "INBOX/Receipts") {
					t.Errorf("unexpected INBOX/ prefix sent on Gmail CREATE: %s", arg)
				}
			}

			// Follow-up sync preserves both created folders under the same IDs.
			env.syncAndWait(acct.ID)
			after := env.listFoldersByIMAPName(acct.ID)
			if after["Receipts"].ID != created.ID {
				t.Errorf("after sync Receipts ID = %s, want %s", after["Receipts"].ID, created.ID)
			}
			if after["Events/Q3"].ID != nested.ID {
				t.Errorf("after sync Events/Q3 ID = %s, want %s", after["Events/Q3"].ID, nested.ID)
			}
		})
	}
}

func TestGmailCreateFolderRejectsNonInboxProtectedRoles(t *testing.T) {
	t.Parallel()
	env := newGmailFolderTestEnv(t, fakemail.Options{})
	box, acct := env.addAccount("protected@gmail.test", ProviderGmail, "imap.example.test")
	seedGmailMailboxes(t, box, env.clk.Now())
	if err := box.CreateMailbox("Snoozed", imap.MailboxAttr(`\Snoozed`)); err != nil {
		t.Fatal(err)
	}
	env.syncAndWait(acct.ID)

	folders := env.listFoldersByIMAPName(acct.ID)

	var (
		cmdMu       sync.Mutex
		createCount int
	)
	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		if cmd == "CREATE" {
			cmdMu.Lock()
			createCount++
			cmdMu.Unlock()
		}
	})

	protectedNames := []string{
		"[Gmail]/Sent Mail",
		"[Gmail]/Drafts",
		"[Gmail]/All Mail",
		"[Gmail]/Spam",
		"[Gmail]/Trash",
		"Snoozed",
	}
	for _, name := range protectedNames {
		parent, ok := folders[name]
		if !ok {
			t.Fatalf("missing expected role folder %q in %v", name, folders)
		}
		_, err := env.svc.CreateFolder(t.Context(), env.wsID, env.userID, CreateFolderParams{
			AccountID:      acct.ID,
			Name:           "Sub",
			ParentFolderID: parent.ID,
		})
		if !errors.Is(err, ErrFolderProtected) {
			t.Errorf("CreateFolder under %q err = %v, want ErrFolderProtected", name, err)
		}
		if err != nil && strings.Contains(err.Error(), "renamed, moved or deleted") {
			t.Errorf("CreateFolder under %q err message %q should describe creation restriction, not rename/delete", name, err.Error())
		}
	}

	cmdMu.Lock()
	gotCreates := createCount
	cmdMu.Unlock()
	if gotCreates != 0 {
		t.Errorf("IMAP CREATE was sent %d times for protected Gmail parents, want 0", gotCreates)
	}
}

func TestNonGmailCreateFolderUnderInboxKeepsInboxPrefix(t *testing.T) {
	t.Parallel()
	env := newGmailFolderTestEnv(t, fakemail.Options{})
	box, acct := env.addAccount("nongmail@example.test", ProviderGeneric, "imap.example.test")
	env.syncAndWait(acct.ID)

	inbox := env.listFoldersByIMAPName(acct.ID)["INBOX"]
	created, err := env.svc.CreateFolder(t.Context(), env.wsID, env.userID, CreateFolderParams{
		AccountID:      acct.ID,
		Name:           "Receipts",
		ParentFolderID: inbox.ID,
	})
	if err != nil {
		t.Fatalf("CreateFolder(Receipts under Inbox): %v", err)
	}
	if created.IMAPName != "INBOX/Receipts" || created.ParentID != inbox.ID {
		t.Fatalf("created = %+v, want INBOX/Receipts under Inbox (%s)", created, inbox.ID)
	}
	serverBoxes, err := box.MailboxNames()
	if err != nil {
		t.Fatalf("MailboxNames: %v", err)
	}
	if !slices.Contains(serverBoxes, "INBOX/Receipts") {
		t.Fatalf("server mailboxes = %v, want INBOX/Receipts", serverBoxes)
	}
}
