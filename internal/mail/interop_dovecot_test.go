//go:build interop

package mail_test

import (
	"context"
	"errors"
	"slices"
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
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil/mailinterop"
)

// TestInteropMailProtocolConnections checks IMAP, SMTP, and POP3 dialing,
// TLS/STARTTLS/STLS negotiation, certificate pinning, capability discovery, and
// authentication error handling directly against real Dovecot and Mailpit
// containers.
func TestInteropMailProtocolConnections(t *testing.T) {
	t.Parallel()

	const (
		alice    = "alice@example.test"
		password = "interop-proto-secret"
	)
	stack := mailinterop.StartStack(t, map[string]string{alice: password}, true)

	svc, err := mail.NewService(mail.Options{
		ProviderNetwork: stack.ProviderNetwork(true),
	})
	if err != nil {
		t.Fatalf("mail.NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	// Service with untrusted roots so pinned-certificate checks prove pinning
	// actually verifies the server leaf/CA without relying on RootCAs.
	untrustedSvc, err := mail.NewService(mail.Options{
		ProviderNetwork: stack.ProviderNetwork(false),
	})
	if err != nil {
		t.Fatalf("mail.NewService (untrusted): %v", err)
	}
	t.Cleanup(func() { _ = untrustedSvc.Close() })

	t.Run("IMAP TLS, STARTTLS, capabilities, pinning and auth failure", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			port     int
			security string
		}{
			{"implicit TLS", 993, mail.SecurityTLS},
			{"STARTTLS", 143, mail.SecurityStartTLS},
		} {
			res, err := svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
				Host:     mailinterop.DefaultIMAPHost,
				Port:     tc.port,
				Security: tc.security,
				Username: alice,
				Password: password,
			})
			if err != nil {
				t.Fatalf("IMAP %s: %v", tc.name, err)
			}
			if !res.OK || res.Mailboxes < 6 {
				t.Fatalf("IMAP %s result = %+v, want OK with >= 6 mailboxes (INBOX + 5 special-use)", tc.name, res)
			}
			for _, capName := range []string{"IDLE", "UIDPLUS", "MOVE", "SPECIAL-USE", "CONDSTORE", "QRESYNC"} {
				if !slices.Contains(res.Capabilities, capName) {
					t.Fatalf("IMAP %s capabilities %v missing %s", tc.name, res.Capabilities, capName)
				}
			}
		}

		// Pinned certificate succeeds even when ProviderNetwork.RootCAs is empty.
		res, err := untrustedSvc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host:          mailinterop.DefaultIMAPHost,
			Port:          993,
			Security:      mail.SecurityTLS,
			Username:      alice,
			Password:      password,
			PinnedCertPEM: string(stack.Cert.CertPEM),
		})
		if err != nil || !res.OK {
			t.Fatalf("IMAP pinned cert = (%+v, %v), want OK", res, err)
		}

		// Wrong password maps cleanly to ErrMailAuthFailed.
		_, err = svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host:     mailinterop.DefaultIMAPHost,
			Port:     993,
			Security: mail.SecurityTLS,
			Username: alice,
			Password: "wrong-password",
		})
		if !errors.Is(err, mail.ErrMailAuthFailed) {
			t.Fatalf("IMAP wrong password error = %v, want ErrMailAuthFailed", err)
		}
	})

	t.Run("SMTP STARTTLS, pinning and auth failure", func(t *testing.T) {
		res, err := svc.TestSMTPConnection(t.Context(), mail.SMTPConnectConfig{
			Host:     mailinterop.DefaultSMTPHost,
			Port:     587,
			Security: mail.SecurityStartTLS,
			Username: alice,
			Password: password,
		})
		if err != nil || !res.OK {
			t.Fatalf("SMTP STARTTLS = (%+v, %v), want OK", res, err)
		}
		if res.MaxMessageBytes <= 0 {
			t.Fatalf("SMTP MaxMessageBytes = %d, want > 0 from Mailpit SIZE", res.MaxMessageBytes)
		}

		res, err = untrustedSvc.TestSMTPConnection(t.Context(), mail.SMTPConnectConfig{
			Host:          mailinterop.DefaultSMTPHost,
			Port:          587,
			Security:      mail.SecurityStartTLS,
			Username:      alice,
			Password:      password,
			PinnedCertPEM: string(stack.Cert.CertPEM),
		})
		if err != nil || !res.OK {
			t.Fatalf("SMTP pinned cert = (%+v, %v), want OK", res, err)
		}

		_, err = svc.TestSMTPConnection(t.Context(), mail.SMTPConnectConfig{
			Host:     mailinterop.DefaultSMTPHost,
			Port:     587,
			Security: mail.SecurityStartTLS,
			Username: alice,
			Password: "wrong-password",
		})
		if !errors.Is(err, mail.ErrSMTPAuthFailed) {
			t.Fatalf("SMTP wrong password error = %v, want ErrSMTPAuthFailed", err)
		}
	})

	t.Run("POP3 TLS, STLS, pinning and auth failure", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			port     int
			security string
		}{
			{"implicit TLS", 995, mail.SecurityTLS},
			{"STLS", 110, mail.SecurityStartTLS},
		} {
			res, err := svc.TestIncomingConnection(t.Context(), "pop3", mail.IMAPConnectConfig{
				Host:     mailinterop.DefaultPOP3Host,
				Port:     tc.port,
				Security: tc.security,
				Username: alice,
				Password: password,
			})
			if err != nil || !res.OK {
				t.Fatalf("POP3 %s = (%+v, %v), want OK", tc.name, res, err)
			}
		}

		res, err := untrustedSvc.TestIncomingConnection(t.Context(), "pop3", mail.IMAPConnectConfig{
			Host:          mailinterop.DefaultPOP3Host,
			Port:          995,
			Security:      mail.SecurityTLS,
			Username:      alice,
			Password:      password,
			PinnedCertPEM: string(stack.Cert.CertPEM),
		})
		if err != nil || !res.OK {
			t.Fatalf("POP3 pinned cert = (%+v, %v), want OK", res, err)
		}

		_, err = svc.TestIncomingConnection(t.Context(), "pop3", mail.IMAPConnectConfig{
			Host:     mailinterop.DefaultPOP3Host,
			Port:     995,
			Security: mail.SecurityTLS,
			Username: alice,
			Password: "wrong-password",
		})
		if !errors.Is(err, mail.ErrMailAuthFailed) {
			t.Fatalf("POP3 wrong password error = %v, want ErrMailAuthFailed", err)
		}
	})
}

// TestInteropDovecotTaskLinkMove verifies Story 65 against a real Dovecot IMAP
// server: an external IMAP folder move (INBOX -> Archive -> Trash -> expunge)
// creates a new msg_ ID on sync, yet email<->task links and reverse lookups
// survive via Workspace + Message-ID, heal via ResolveTaskLinkTx, detect
// "in_trash" on Trash-role folders, and preserve the subject/sender/date
// snapshot when expunged.
func TestInteropDovecotTaskLinkMove(t *testing.T) {
	t.Parallel()

	const (
		alice    = "alice@example.test"
		password = "interop-task-link-secret"
		msgID    = "dovecot-task-link-42@example.test"
	)
	stack := mailinterop.StartStack(t, map[string]string{alice: password}, false)
	d := stack.Dovecot

	rawMsg := []byte("From: Dana <dana@example.test>\r\n" +
		"To: " + alice + "\r\n" +
		"Subject: Quarterly Tax Filing\r\n" +
		"Date: Thu, 03 Dec 2026 10:00:00 +0000\r\n" +
		"Message-ID: <" + msgID + ">\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\n" +
		"Please submit the quarterly tax forms.\r\n")
	uidInbox := d.AppendMessage(t, alice, "INBOX", rawMsg, time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC))

	dir := t.TempDir()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(t.Context()); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}

	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.RealClock{}
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(clk.Now().UTC())
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: alice, Username: "alice", DisplayName: "Alice",
			Status: "active", StorageSlug: "alice", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		if err := crypt.EnsureUserDEKTx(ctx, q, userID); err != nil {
			return err
		}
		_, err := tasks.ProvisionNewTx(ctx, q, clk, workspaceID)
		return err
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	jobUpdates := make(chan jobs.Job, 64)
	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		select {
		case jobUpdates <- j:
		default:
		}
	})

	syncSvc := wsync.NewService(store, clk)
	mailSvc, err := mail.NewService(mail.Options{
		Config:          func() *config.Config { return &config.Config{DataDir: dir} },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Jobs:            mgr,
		Sync:            syncSvc,
		ProviderNetwork: stack.ProviderNetwork(true),
	})
	if err != nil {
		t.Fatalf("mail.NewService: %v", err)
	}
	t.Cleanup(func() { _ = mailSvc.Close() })
	if err := mailSvc.RegisterJobs(mgr); err != nil {
		t.Fatalf("mailSvc.RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	tasksSvc, err := tasks.NewService(tasks.Options{
		Store:  store,
		Crypto: crypt,
		Clock:  clk,
	})
	if err != nil {
		t.Fatalf("tasks.NewService: %v", err)
	}

	acct, err := mailSvc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:         "Dovecot Interop",
		Email:        alice,
		IMAPHost:     mailinterop.DefaultIMAPHost,
		IMAPPort:     993,
		IMAPSecurity: mail.SecurityTLS,
		IMAPUsername: alice,
		IMAPPassword: password,
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	runSync := func() {
		t.Helper()
		job, err := mailSvc.EnqueueAccountSync(t.Context(), workspaceID, userID, acct.ID)
		if err != nil {
			t.Fatalf("EnqueueAccountSync: %v", err)
		}
		for {
			cur, err := mgr.GetJob(t.Context(), job.ID)
			if err != nil {
				t.Fatalf("GetJob(%s): %v", job.ID, err)
			}
			switch cur.Status {
			case jobs.StatusSucceeded:
				return
			case jobs.StatusFailed, jobs.StatusCancelled:
				errMsg := ""
				if cur.LastError != nil {
					errMsg = *cur.LastError
				}
				t.Fatalf("mail sync job %s ended with status %s: %s", job.ID, cur.Status, errMsg)
			}
			select {
			case <-jobUpdates:
			case <-t.Context().Done():
				t.Fatalf("context cancelled waiting for mail sync job %s", job.ID)
			}
		}
	}

	lookupMessageByHeader := func() (id string, folderRole string, ok bool) {
		t.Helper()
		var rows []sqlcgen.FindTaskLinkMailMessagesByMessageIDRow
		if err := store.ReadTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			var qErr error
			rows, qErr = q.FindTaskLinkMailMessagesByMessageID(ctx, sqlcgen.FindTaskLinkMailMessagesByMessageIDParams{
				WorkspaceID:     workspaceID,
				MessageIDHeader: msgID,
			})
			return qErr
		}); err != nil {
			t.Fatalf("FindTaskLinkMailMessagesByMessageID: %v", err)
		}
		if len(rows) == 0 {
			return "", "", false
		}
		return rows[0].ID, rows[0].FolderRole, true
	}

	// 1. Initial sync brings the email into INBOX.
	runSync()
	msgInboxID, role, ok := lookupMessageByHeader()
	if !ok || role != "inbox" {
		t.Fatalf("initial synced message = (%q, %q, %v), want live in inbox", msgInboxID, role, ok)
	}

	// 2. Link a Task to the synced email.
	var taskRes tasks.TaskResource
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var cErr error
		taskRes, cErr = tasksSvc.CreateTaskTx(ctx, q, workspaceID, tasks.CreateTaskParams{
			Title: "Submit quarterly taxes",
			Links: []tasks.TaskLinkInput{{Kind: tasks.LinkKindEmail, TargetID: msgInboxID}},
		})
		return cErr
	}); err != nil {
		t.Fatalf("CreateTaskTx: %v", err)
	}

	// 3. External IMAP client moves the email from INBOX to Archive on real Dovecot.
	extIMAP := d.DialIMAP(t, alice)
	defer func() { _ = extIMAP.Logout().Wait(); _ = extIMAP.Close() }()
	if _, err := extIMAP.Select("INBOX", nil).Wait(); err != nil {
		t.Fatalf("extIMAP Select INBOX: %v", err)
	}
	var moveSet imap.UIDSet
	moveSet.AddNum(uidInbox)
	if _, err := extIMAP.Move(moveSet, "Archive").Wait(); err != nil {
		t.Fatalf("extIMAP UID MOVE INBOX -> Archive: %v", err)
	}

	// 4. Re-sync: INBOX copy disappears and a new Archive msg_ ID appears with the same Message-ID.
	runSync()
	msgArchiveID, role, ok := lookupMessageByHeader()
	if !ok || role != "archive" || msgArchiveID == msgInboxID {
		t.Fatalf("post-move synced message = (%q, %q, %v), want new msg_ ID != %q in archive", msgArchiveID, role, ok, msgInboxID)
	}

	gotTask, err := tasksSvc.GetTask(t.Context(), workspaceID, taskRes.ID)
	if err != nil {
		t.Fatalf("GetTask after external move: %v", err)
	}
	if len(gotTask.Links) != 1 || gotTask.Links[0].Status != tasks.LinkStatusLive || gotTask.Links[0].TargetID != msgArchiveID {
		t.Fatalf("task link after Dovecot move = %+v, want live -> %s", gotTask.Links, msgArchiveID)
	}

	linked, err := tasksSvc.ListLinkedTasks(t.Context(), workspaceID, tasks.LinkKindEmail, msgArchiveID)
	if err != nil {
		t.Fatalf("ListLinkedTasks after Dovecot move: %v", err)
	}
	if len(linked.Items) != 1 || linked.Items[0].ID != taskRes.ID {
		t.Fatalf("reverse lookup on moved Dovecot email = %+v, want [%s]", linked.Items, taskRes.ID)
	}

	var healed tasks.ResolveTaskLinkResult
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var rErr error
		healed, rErr = tasksSvc.ResolveTaskLinkTx(ctx, q, workspaceID, taskRes.ID, tasks.ResolveTaskLinkParams{
			Kind:     tasks.LinkKindEmail,
			TargetID: msgInboxID,
		})
		return rErr
	}); err != nil {
		t.Fatalf("ResolveTaskLinkTx: %v", err)
	}
	if !healed.Healed || healed.Link.Status != tasks.LinkStatusLive || healed.Link.TargetID != msgArchiveID {
		t.Fatalf("ResolveTaskLinkTx = %+v, want healed -> %s", healed, msgArchiveID)
	}

	// 5. External move Archive -> Trash -> sync reports "in_trash".
	archiveMsgs := d.Messages(t, alice, "Archive")
	if len(archiveMsgs) != 1 {
		t.Fatalf("expected 1 message in Dovecot Archive, got %+v", archiveMsgs)
	}
	if _, err := extIMAP.Select("Archive", nil).Wait(); err != nil {
		t.Fatalf("extIMAP Select Archive: %v", err)
	}
	var trashSet imap.UIDSet
	trashSet.AddNum(archiveMsgs[0].UID)
	if _, err := extIMAP.Move(trashSet, "Trash").Wait(); err != nil {
		t.Fatalf("extIMAP UID MOVE Archive -> Trash: %v", err)
	}
	runSync()

	gotTask, err = tasksSvc.GetTask(t.Context(), workspaceID, taskRes.ID)
	if err != nil {
		t.Fatalf("GetTask after Trash move: %v", err)
	}
	if len(gotTask.Links) != 1 || gotTask.Links[0].Status != tasks.LinkStatusInTrash {
		t.Fatalf("task link after Dovecot Trash move = %+v, want in_trash", gotTask.Links)
	}

	// 6. External expunge from Trash -> sync reports "deleted" with preserved snapshot.
	trashMsgs := d.Messages(t, alice, "Trash")
	if len(trashMsgs) != 1 {
		t.Fatalf("expected 1 message in Dovecot Trash, got %+v", trashMsgs)
	}
	d.Expunge(t, alice, "Trash", trashMsgs[0].UID)
	runSync()

	gotTask, err = tasksSvc.GetTask(t.Context(), workspaceID, taskRes.ID)
	if err != nil {
		t.Fatalf("GetTask after expunge: %v", err)
	}
	if len(gotTask.Links) != 1 || gotTask.Links[0].Status != tasks.LinkStatusDeleted ||
		gotTask.Links[0].Title != "Quarterly Tax Filing" ||
		gotTask.Links[0].Sender == nil || *gotTask.Links[0].Sender != "Dana" ||
		gotTask.Links[0].Date == nil || *gotTask.Links[0].Date == "" {
		t.Fatalf("task link after Dovecot expunge = %+v, want deleted with Quarterly Tax Filing / Dana snapshot", gotTask.Links)
	}
}
