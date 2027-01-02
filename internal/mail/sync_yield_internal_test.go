package mail

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func seedPlainMessages(t *testing.T, box *fakemail.Account, mailbox string, count int, baseDate time.Time, prefix string) {
	t.Helper()
	for i := range count {
		raw := fmt.Sprintf(
			"From: sender@example.test\r\nTo: alice@example.test\r\nSubject: %s %d\r\nMessage-ID: <%s-%d@example.test>\r\nDate: %s\r\nContent-Type: text/plain\r\n\r\nBody for %s %d\r\n",
			prefix, i+1, prefix, i+1,
			baseDate.Add(-time.Duration(i)*time.Minute).UTC().Format(time.RFC1123Z),
			prefix, i+1,
		)
		if _, err := box.Deliver(mailbox, []byte(raw), fakemail.WithInternalDate(baseDate.Add(-time.Duration(i)*time.Minute))); err != nil {
			t.Fatalf("Deliver(%s, %d): %v", mailbox, i+1, err)
		}
	}
}

func waitAllSyncJobsSettled(t *testing.T, env *archiveBackfillTestEnv) int {
	t.Helper()
	ch := env.chanForKind(KindSyncAccount)
	succeeded := 0
	for {
		select {
		case j := <-ch:
			if j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
				t.Fatalf("sync job %s reached unexpected status %s (err=%v)", j.ID, j.Status, j.LastError)
			}
			if j.Status == jobs.StatusSucceeded {
				succeeded++
				var pending int
				if err := env.store.Reader().QueryRowContext(
					t.Context(),
					`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status IN ('queued', 'running')`,
					env.wsID, KindSyncAccount,
				).Scan(&pending); err != nil {
					t.Fatalf("count pending sync jobs: %v", err)
				}
				if pending == 0 {
					return succeeded
				}
			}
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for sync jobs to settle (succeeded=%d): %v", succeeded, t.Context().Err())
		}
	}
}

func startIdleForWorkspace(t *testing.T, env *archiveBackfillTestEnv, box *fakemail.Account) {
	t.Helper()
	env.svc.idle.mu.Lock()
	env.svc.idle.lastSeen[env.wsID] = env.clk.Now().UTC()
	env.svc.idle.mu.Unlock()
	env.svc.idle.start()
	env.svc.idle.poke()
	if _, err := box.WaitConnections(t.Context(), func(c fakemail.ConnStats) bool {
		return c.Idling == 1
	}); err != nil {
		t.Fatalf("WaitConnections(Idling==1): %v", err)
	}
}

func TestIMAPSyncYieldsMidInitialBatchesForCreateFolderAndResumesCleanly(t *testing.T) {
	t.Parallel()

	env := newArchiveBackfillTestEnv(t, 2, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "yield-init@example.test", "secret")

	// Seed 120 INBOX messages (3 batches of 50+50+20) and a second folder Projects (10 messages).
	const (
		inboxTotal    = 120
		projectsTotal = 10
	)
	seedPlainMessages(t, box, "INBOX", inboxTotal, env.now, "init-inbox")
	if err := box.CreateMailbox("Projects"); err != nil {
		t.Fatalf("CreateMailbox(Projects): %v", err)
	}
	seedPlainMessages(t, box, "Projects", projectsTotal, env.now, "init-proj")

	env.start()
	// Keep an IDLE connection open alongside sync + interactive folder creation
	// so we prove the account never exceeds ADR-0005's 2-connection cap.
	startIdleForWorkspace(t, env, box)
	box.ResetMaxConnections()

	interactiveQueued := make(chan struct{}, 1)
	setTestCommandSlotWaitHook(env.svc, func(accountID string, prio commandSlotPriority) {
		if accountID == acct.ID && prio == commandSlotPriorityInteractive {
			select {
			case interactiveQueued <- struct{}{}:
			default:
			}
		}
	})

	var (
		mu                         sync.Mutex
		inboxHeaderFetches         int
		projectsHeaderFetches      int
		inboxHeaderFetchesAtCreate int
		sawLogoutBeforeCreate      bool
		sawLogout                  bool
		sawCreate                  bool
		triggerOnce                sync.Once
		createRes                  MailFolderResource
		createErr                  error
		createDone                 = make(chan struct{})
	)

	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		isHeaderFetch := cmd == "FETCH" && strings.Contains(strings.ToUpper(args), "HEADER")
		var shouldTrigger bool
		mu.Lock()
		switch {
		case isHeaderFetch && strings.EqualFold(mailbox, "INBOX"):
			inboxHeaderFetches++
			if inboxHeaderFetches == 1 {
				shouldTrigger = true
			}
		case isHeaderFetch && mailbox == "Projects":
			projectsHeaderFetches++
		case cmd == "LOGOUT":
			sawLogout = true
		case cmd == "CREATE" && strings.Contains(args, "Urgent"):
			sawCreate = true
			inboxHeaderFetchesAtCreate = inboxHeaderFetches
			sawLogoutBeforeCreate = sawLogout
		}
		mu.Unlock()

		if shouldTrigger {
			triggerOnce.Do(func() {
				go func() {
					defer close(createDone)
					createRes, createErr = env.svc.CreateFolder(t.Context(), env.wsID, env.userID, CreateFolderParams{
						AccountID: acct.ID,
						Name:      "Urgent",
					})
				}()
				<-interactiveQueued
			})
		}
	})

	if _, err := env.svc.EnqueueAccountSync(t.Context(), env.wsID, env.userID, acct.ID); err != nil {
		t.Fatalf("EnqueueAccountSync: %v", err)
	}

	// Interactive CreateFolder must complete promptly after batch 1 yields.
	<-createDone
	if createErr != nil {
		t.Fatalf("CreateFolder(Urgent) failed: %v", createErr)
	}
	if createRes.DisplayName != "Urgent" {
		t.Fatalf("CreateFolder DisplayName = %q, want %q", createRes.DisplayName, "Urgent")
	}

	// Wait for the yielded sync and its automatic resume run to complete.
	succeeded := waitAllSyncJobsSettled(t, env)
	if succeeded < 2 {
		t.Fatalf("sync runs = %d, want >= 2 (yield + resume)", succeeded)
	}

	mu.Lock()
	gotCreate := sawCreate
	gotFetchesAtCreate := inboxHeaderFetchesAtCreate
	gotLogoutBeforeCreate := sawLogoutBeforeCreate
	gotInboxHeaderFetches := inboxHeaderFetches
	gotProjectsHeaderFetches := projectsHeaderFetches
	mu.Unlock()

	if !gotCreate {
		t.Fatal("expected IMAP CREATE Urgent command on server")
	}
	if gotFetchesAtCreate != 1 {
		t.Fatalf("INBOX header fetch batches before CREATE = %d, want 1 (sync must yield after batch 1 instead of running all 3 batches)", gotFetchesAtCreate)
	}
	if !gotLogoutBeforeCreate {
		t.Fatal("expected yielded sync to LOGOUT cleanly before CREATE ran")
	}
	if gotInboxHeaderFetches != 3 {
		t.Fatalf("total INBOX header fetch batches = %d, want 3 (no duplicate work on resume)", gotInboxHeaderFetches)
	}
	if gotProjectsHeaderFetches != 1 {
		t.Fatalf("total Projects header fetch batches = %d, want 1", gotProjectsHeaderFetches)
	}

	// Verify account stayed healthy (never errored) and every message & folder synced.
	var state, lastErr string
	if err := env.store.Reader().QueryRowContext(t.Context(), `SELECT state, last_error FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&state, &lastErr); err != nil {
		t.Fatalf("read account state: %v", err)
	}
	if state != "ready" || lastErr != "" {
		t.Fatalf("account state=%q last_error=%q, want ready / empty", state, lastErr)
	}

	var inboxCount, projectsCount int
	if err := env.store.Reader().QueryRowContext(t.Context(), `
		SELECT COUNT(*) FROM mail_messages m
		JOIN mail_folders f ON f.id = m.folder_id
		WHERE m.workspace_id = ? AND m.mail_account_id = ? AND UPPER(f.imap_name) = 'INBOX'
	`, env.wsID, acct.ID).Scan(&inboxCount); err != nil {
		t.Fatalf("count INBOX messages: %v", err)
	}
	if inboxCount != inboxTotal {
		t.Fatalf("INBOX synced messages = %d, want %d", inboxCount, inboxTotal)
	}
	if err := env.store.Reader().QueryRowContext(t.Context(), `
		SELECT COUNT(*) FROM mail_messages m
		JOIN mail_folders f ON f.id = m.folder_id
		WHERE m.workspace_id = ? AND m.mail_account_id = ? AND f.imap_name = 'Projects'
	`, env.wsID, acct.ID).Scan(&projectsCount); err != nil {
		t.Fatalf("count Projects messages: %v", err)
	}
	if projectsCount != projectsTotal {
		t.Fatalf("Projects synced messages = %d, want %d", projectsCount, projectsTotal)
	}

	// ADR-0005: at most 2 concurrent IMAP connections (1 IDLE + 1 command).
	if stats := box.Connections(); stats.MaxOpen > 2 {
		t.Fatalf("MaxOpen IMAP connections = %d, want <= 2 (1 IDLE + 1 command)", stats.MaxOpen)
	}
}

func TestIMAPSyncYieldsMidIncrementalBatchesForBodyOpenAndResumesCleanly(t *testing.T) {
	t.Parallel()

	env := newArchiveBackfillTestEnv(t, 2, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "yield-inc@example.test", "secret")

	// Set a 30-day local-copy window and seed one old message (header-only, no cached body).
	window := "30d"
	if _, err := env.svc.UpdateAccount(t.Context(), env.wsID, env.userID, acct.ID, UpdateAccountParams{
		LocalCopyWindow: &window,
	}); err != nil {
		t.Fatalf("UpdateAccount(30d): %v", err)
	}
	oldDate := env.now.Add(-60 * 24 * time.Hour)
	seedPlainMessages(t, box, "INBOX", 1, oldDate, "old-uncached")

	env.start()
	env.syncAccountNow(env.wsID, env.userID, acct.ID)

	var oldMsgID string
	var bodyFetched int
	if err := env.store.Reader().QueryRowContext(
		t.Context(),
		`SELECT id, body_fetched FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ?`,
		env.wsID, acct.ID,
	).Scan(&oldMsgID, &bodyFetched); err != nil {
		t.Fatalf("load old message: %v", err)
	}
	if bodyFetched != 0 {
		t.Fatalf("expected old message outside 7d window to be header-only, got body_fetched=%d", bodyFetched)
	}

	// Now deliver 110 new messages (3 incremental batches in syncFolderChanges: 50+50+10).
	const newCount = 110
	seedPlainMessages(t, box, "INBOX", newCount, env.now, "inc-new")

	interactiveQueued := make(chan struct{}, 1)
	setTestCommandSlotWaitHook(env.svc, func(accountID string, prio commandSlotPriority) {
		if accountID == acct.ID && prio == commandSlotPriorityInteractive {
			select {
			case interactiveQueued <- struct{}{}:
			default:
			}
		}
	})

	var (
		mu                   sync.Mutex
		headerFetches        int
		fetchesAtBodyOpen    int
		sawBodyOpenFetch     bool
		triggerOnce          sync.Once
		bodyOpenErr          error
		bodyOpenDone         = make(chan struct{})
	)

	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		if cmd != "FETCH" || !strings.EqualFold(mailbox, "INBOX") {
			return
		}
		upper := strings.ToUpper(args)
		isHeaderFetch := strings.Contains(upper, "HEADER")
		isSingleUID1Body := strings.HasPrefix(strings.TrimSpace(args), "1 ") && strings.Contains(upper, "BODY.PEEK[]")

		var shouldTrigger bool
		mu.Lock()
		if isHeaderFetch {
			headerFetches++
			if headerFetches == 1 {
				shouldTrigger = true
			}
		} else if isSingleUID1Body {
			sawBodyOpenFetch = true
			fetchesAtBodyOpen = headerFetches
		}
		mu.Unlock()

		if shouldTrigger {
			triggerOnce.Do(func() {
				go func() {
					defer close(bodyOpenDone)
					_, bodyOpenErr = env.svc.EnsureMessageBody(t.Context(), env.wsID, oldMsgID)
				}()
				<-interactiveQueued
			})
		}
	})

	if _, err := env.svc.EnqueueAccountSync(t.Context(), env.wsID, env.userID, acct.ID); err != nil {
		t.Fatalf("EnqueueAccountSync: %v", err)
	}

	<-bodyOpenDone
	if bodyOpenErr != nil {
		t.Fatalf("EnsureMessageBody failed: %v", bodyOpenErr)
	}

	succeeded := waitAllSyncJobsSettled(t, env)
	if succeeded < 2 {
		t.Fatalf("incremental sync runs = %d, want >= 2", succeeded)
	}

	mu.Lock()
	gotBodyOpen := sawBodyOpenFetch
	gotFetchesAtOpen := fetchesAtBodyOpen
	gotTotalHeaderFetches := headerFetches
	mu.Unlock()

	if !gotBodyOpen {
		t.Fatal("expected on-demand BODY.PEEK[] fetch for UID 1")
	}
	if gotFetchesAtOpen != 1 {
		t.Fatalf("incremental header batches before on-demand body open = %d, want 1", gotFetchesAtOpen)
	}
	if gotTotalHeaderFetches != 3 {
		t.Fatalf("total incremental header batches = %d, want 3 (no duplicate fetches on resume)", gotTotalHeaderFetches)
	}

	var totalMsgs int
	if err := env.store.Reader().QueryRowContext(
		t.Context(),
		`SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ?`,
		env.wsID, acct.ID,
	).Scan(&totalMsgs); err != nil {
		t.Fatalf("count messages: %v", err)
	}
	if totalMsgs != 1+newCount {
		t.Fatalf("total messages = %d, want %d", totalMsgs, 1+newCount)
	}
	if err := env.store.Reader().QueryRowContext(
		t.Context(),
		`SELECT body_fetched FROM mail_messages WHERE id = ?`,
		oldMsgID,
	).Scan(&bodyFetched); err != nil {
		t.Fatalf("check old message body_fetched: %v", err)
	}
	if bodyFetched != 1 {
		t.Fatalf("old message body_fetched = %d, want 1", bodyFetched)
	}
}

func TestIMAPSyncYieldsBetweenFoldersAndInPrefetchWindowBodies(t *testing.T) {
	t.Parallel()

	t.Run("yields between folders for RenameFolder", func(t *testing.T) {
		t.Parallel()

		env := newArchiveBackfillTestEnv(t, 2, false)
		box, acct := env.createAndSyncAccount(env.wsID, env.userID, "yield-folders@example.test", "secret")

		if err := box.CreateMailbox("Alpha"); err != nil {
			t.Fatal(err)
		}
		if err := box.CreateMailbox("OldName"); err != nil {
			t.Fatal(err)
		}
		env.start()
		// Initial sync registers INBOX, Alpha, and OldName.
		env.syncAccountNow(env.wsID, env.userID, acct.ID)

		var oldFolderID string
		if err := env.store.Reader().QueryRowContext(
			t.Context(),
			`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND imap_name = 'OldName'`,
			env.wsID, acct.ID,
		).Scan(&oldFolderID); err != nil {
			t.Fatalf("find OldName folder: %v", err)
		}

		// Deliver new messages to both INBOX and Alpha so sync needs both folders.
		seedPlainMessages(t, box, "INBOX", 3, env.now, "folder-inbox")
		seedPlainMessages(t, box, "Alpha", 4, env.now, "folder-alpha")

		interactiveQueued := make(chan struct{}, 1)
		setTestCommandSlotWaitHook(env.svc, func(accountID string, prio commandSlotPriority) {
			if accountID == acct.ID && prio == commandSlotPriorityInteractive {
				select {
				case interactiveQueued <- struct{}{}:
				default:
				}
			}
		})

		var (
			mu                  sync.Mutex
			alphaSelectedBefore bool
			sawRename           bool
			alphaSelected       bool
			triggerOnce         sync.Once
			renameErr           error
			renameDone          = make(chan struct{})
		)
		env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
			var shouldTrigger bool
			mu.Lock()
			switch {
			case cmd == "FETCH" && strings.EqualFold(mailbox, "INBOX") && strings.Contains(strings.ToUpper(args), "HEADER"):
				shouldTrigger = true
			case cmd == "SELECT" && strings.Contains(args, "Alpha"):
				alphaSelected = true
			case cmd == "RENAME":
				sawRename = true
				alphaSelectedBefore = alphaSelected
			}
			mu.Unlock()

			if shouldTrigger {
				triggerOnce.Do(func() {
					go func() {
						defer close(renameDone)
						_, renameErr = env.svc.RenameFolder(t.Context(), env.wsID, env.userID, oldFolderID, "NewName")
					}()
					<-interactiveQueued
				})
			}
		})

		if _, err := env.svc.EnqueueAccountSync(t.Context(), env.wsID, env.userID, acct.ID); err != nil {
			t.Fatalf("EnqueueAccountSync: %v", err)
		}

		<-renameDone
		if renameErr != nil {
			t.Fatalf("RenameFolder failed: %v", renameErr)
		}
		if succeeded := waitAllSyncJobsSettled(t, env); succeeded < 2 {
			t.Fatalf("folder-yield sync runs = %d, want >= 2", succeeded)
		}

		mu.Lock()
		gotRename := sawRename
		gotAlphaBefore := alphaSelectedBefore
		gotAlpha := alphaSelected
		mu.Unlock()

		if !gotRename {
			t.Fatal("expected IMAP RENAME command on server")
		}
		if gotAlphaBefore {
			t.Fatal("sync selected Alpha before yielding to queued RenameFolder")
		}
		if !gotAlpha {
			t.Fatal("resumed sync never selected Alpha")
		}

		var alphaCount int
		if err := env.store.Reader().QueryRowContext(t.Context(), `
			SELECT COUNT(*) FROM mail_messages m
			JOIN mail_folders f ON f.id = m.folder_id
			WHERE m.workspace_id = ? AND m.mail_account_id = ? AND f.imap_name = 'Alpha'
		`, env.wsID, acct.ID).Scan(&alphaCount); err != nil {
			t.Fatal(err)
		}
		if alphaCount != 4 {
			t.Fatalf("Alpha synced messages = %d, want 4", alphaCount)
		}
	})

	t.Run("yields mid-prefetchWindowBodies for DeleteFolder", func(t *testing.T) {
		t.Parallel()

		env := newArchiveBackfillTestEnv(t, 2, false)
		box, acct := env.createAndSyncAccount(env.wsID, env.userID, "yield-prefetch@example.test", "secret")

		window30d := "30d"
		if _, err := env.svc.UpdateAccount(t.Context(), env.wsID, env.userID, acct.ID, UpdateAccountParams{
			LocalCopyWindow: &window30d,
		}); err != nil {
			t.Fatal(err)
		}
		if err := box.CreateMailbox("Scratch"); err != nil {
			t.Fatal(err)
		}
		// Seed 65 old messages (outside 30d window -> header-only on initial sync).
		// When we widen the window to "all", prefetchWindowBodies needs 2 batches (50 + 15).
		const prefetchTotal = 65
		oldDate := env.now.Add(-60 * 24 * time.Hour)
		seedPlainMessages(t, box, "INBOX", prefetchTotal, oldDate, "prefetch-msg")

		env.start()
		env.syncAccountNow(env.wsID, env.userID, acct.ID)

		var scratchFolderID string
		if err := env.store.Reader().QueryRowContext(
			t.Context(),
			`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND imap_name = 'Scratch'`,
			env.wsID, acct.ID,
		).Scan(&scratchFolderID); err != nil {
			t.Fatalf("find Scratch folder: %v", err)
		}

		// Confirm none of the 65 old messages have bodies yet.
		var fetchedBefore int
		if err := env.store.Reader().QueryRowContext(
			t.Context(),
			`SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? AND body_fetched = 1`,
			env.wsID, acct.ID,
		).Scan(&fetchedBefore); err != nil {
			t.Fatal(err)
		}
		if fetchedBefore != 0 {
			t.Fatalf("body_fetched before widen = %d, want 0", fetchedBefore)
		}

		interactiveQueued := make(chan struct{}, 1)
		setTestCommandSlotWaitHook(env.svc, func(accountID string, prio commandSlotPriority) {
			if accountID == acct.ID && prio == commandSlotPriorityInteractive {
				select {
				case interactiveQueued <- struct{}{}:
				default:
				}
			}
		})

		var (
			mu                  sync.Mutex
			bodyBatchFetches    int
			batchesAtDelete     int
			sawDelete           bool
			triggerOnce         sync.Once
			deleteErr           error
			deleteDone          = make(chan struct{})
		)
		env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
			upper := strings.ToUpper(args)
			isBodyFetch := cmd == "FETCH" && strings.EqualFold(mailbox, "INBOX") && strings.Contains(upper, "BODY.PEEK[]")
			var shouldTrigger bool
			mu.Lock()
			switch {
			case isBodyFetch:
				bodyBatchFetches++
				if bodyBatchFetches == 1 {
					shouldTrigger = true
				}
			case cmd == "DELETE":
				sawDelete = true
				batchesAtDelete = bodyBatchFetches
			}
			mu.Unlock()

			if shouldTrigger {
				triggerOnce.Do(func() {
					go func() {
						defer close(deleteDone)
						deleteErr = env.svc.DeleteFolder(t.Context(), env.wsID, env.userID, scratchFolderID)
					}()
					<-interactiveQueued
				})
			}
		})

		// Widening local_copy_window enqueues a sync that runs prefetchWindowBodies.
		windowAll := "all"
		if _, err := env.svc.UpdateAccount(t.Context(), env.wsID, env.userID, acct.ID, UpdateAccountParams{
			LocalCopyWindow: &windowAll,
		}); err != nil {
			t.Fatalf("UpdateAccount(all): %v", err)
		}

		<-deleteDone
		if deleteErr != nil {
			t.Fatalf("DeleteFolder(Scratch) failed: %v", deleteErr)
		}
		if succeeded := waitAllSyncJobsSettled(t, env); succeeded < 2 {
			t.Fatalf("prefetch-yield sync runs = %d, want >= 2", succeeded)
		}

		mu.Lock()
		gotDelete := sawDelete
		gotBatchesAtDelete := batchesAtDelete
		gotTotalBodyBatches := bodyBatchFetches
		mu.Unlock()

		if !gotDelete {
			t.Fatal("expected IMAP DELETE command on server")
		}
		if gotBatchesAtDelete != 1 {
			t.Fatalf("prefetch body batches before DeleteFolder = %d, want 1", gotBatchesAtDelete)
		}
		if gotTotalBodyBatches != 2 {
			t.Fatalf("total prefetch body batches = %d, want 2 (no duplicate body fetches)", gotTotalBodyBatches)
		}

		var fetchedAfter int
		if err := env.store.Reader().QueryRowContext(
			t.Context(),
			`SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? AND body_fetched = 1`,
			env.wsID, acct.ID,
		).Scan(&fetchedAfter); err != nil {
			t.Fatal(err)
		}
		if fetchedAfter != prefetchTotal {
			t.Fatalf("body_fetched after resume = %d, want %d", fetchedAfter, prefetchTotal)
		}
	})
}

func TestIMAPSyncInteractiveWaiterCancelsBeforeHandoffNoLeakOrDeadlock(t *testing.T) {
	t.Parallel()

	env := newArchiveBackfillTestEnv(t, 2, false)
	box, acct := env.createAndSyncAccount(env.wsID, env.userID, "yield-cancel@example.test", "secret")

	const totalMsgs = 120
	seedPlainMessages(t, box, "INBOX", totalMsgs, env.now, "cancel-msg")

	env.start()
	startIdleForWorkspace(t, env, box)
	box.ResetMaxConnections()

	interactiveQueued := make(chan struct{}, 1)
	setTestCommandSlotWaitHook(env.svc, func(accountID string, prio commandSlotPriority) {
		if accountID == acct.ID && prio == commandSlotPriorityInteractive {
			select {
			case interactiveQueued <- struct{}{}:
			default:
			}
		}
	})

	var (
		triggerOnce sync.Once
		canceledErr atomic.Value
		cancelDone  = make(chan struct{})
	)
	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		if cmd != "FETCH" || !strings.EqualFold(mailbox, "INBOX") || !strings.Contains(strings.ToUpper(args), "HEADER") {
			return
		}
		triggerOnce.Do(func() {
			ctx, cancel := context.WithCancel(t.Context())
			go func() {
				defer close(cancelDone)
				_, err := env.svc.CreateFolder(ctx, env.wsID, env.userID, CreateFolderParams{
					AccountID: acct.ID,
					Name:      "ShouldNotCreate",
				})
				if err != nil {
					canceledErr.Store(err)
				}
			}()
			// Wait until the interactive caller is queued behind sync, then
			// cancel it BEFORE sync finishes batch 1 / releases the slot.
			<-interactiveQueued
			cancel()
			<-cancelDone
		})
	})

	if _, err := env.svc.EnqueueAccountSync(t.Context(), env.wsID, env.userID, acct.ID); err != nil {
		t.Fatalf("EnqueueAccountSync: %v", err)
	}

	waitAllSyncJobsSettled(t, env)

	errVal, _ := canceledErr.Load().(error)
	if !errors.Is(errVal, context.Canceled) {
		t.Fatalf("canceled CreateFolder err = %v, want context.Canceled", errVal)
	}

	var synced int
	if err := env.store.Reader().QueryRowContext(
		t.Context(),
		`SELECT COUNT(*) FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ?`,
		env.wsID, acct.ID,
	).Scan(&synced); err != nil {
		t.Fatal(err)
	}
	if synced != totalMsgs {
		t.Fatalf("synced messages = %d, want %d", synced, totalMsgs)
	}

	// Prove the command slot was not leaked: a fresh interactive call succeeds immediately.
	created, err := env.svc.CreateFolder(t.Context(), env.wsID, env.userID, CreateFolderParams{
		AccountID: acct.ID,
		Name:      "PostCancel",
	})
	if err != nil {
		t.Fatalf("PostCancel CreateFolder failed: %v", err)
	}
	if created.DisplayName != "PostCancel" {
		t.Fatalf("PostCancel DisplayName = %q, want %q", created.DisplayName, "PostCancel")
	}

	if stats := box.Connections(); stats.MaxOpen > 2 {
		t.Fatalf("MaxOpen IMAP connections = %d, want <= 2", stats.MaxOpen)
	}
}
