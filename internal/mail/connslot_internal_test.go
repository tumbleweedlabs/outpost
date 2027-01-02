package mail

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func setTestCommandSlotWaitHook(s *Service, fn func(accountID string, priority commandSlotPriority)) {
	s.onCommandSlotWait.Store(&fn)
}

func TestCommandSlotSerializesPerAccountAndAllowsParallelAccounts(t *testing.T) {
	t.Parallel()

	s, err := NewService(Options{})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	// Hold account A's slot and verify a second waiter blocks until released.
	releaseA1, err := s.acquireCommandSlot(t.Context(), "mac_a")
	if err != nil {
		t.Fatalf("acquireCommandSlot(mac_a): %v", err)
	}

	// Account B is independent and acquires immediately while A is held.
	releaseB, err := s.acquireCommandSlot(t.Context(), "mac_b")
	if err != nil {
		t.Fatalf("acquireCommandSlot(mac_b): %v", err)
	}
	releaseB()

	// A canceled waiter returns ctx.Err() without stealing the slot.
	cancelCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.acquireCommandSlot(cancelCtx, "mac_a"); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled acquire err = %v, want context.Canceled", err)
	}

	// Queue several waiters on mac_a and verify only one holds the slot at once.
	const waiters = 6
	var active atomic.Int32
	var maxActive atomic.Int32
	var doneCount atomic.Int32
	var wg sync.WaitGroup
	started := make(chan struct{}, waiters)

	for range waiters {
		wg.Add(1)
		go func() {
			defer wg.Done()
			started <- struct{}{}
			err := s.withCommandSlot(t.Context(), "mac_a", func() error {
				cur := active.Add(1)
				for {
					prev := maxActive.Load()
					if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
						break
					}
				}
				doneCount.Add(1)
				active.Add(-1)
				return nil
			})
			if err != nil {
				t.Errorf("withCommandSlot: %v", err)
			}
		}()
	}

	for range waiters {
		<-started
	}
	// None of the waiters should have entered while releaseA1 is still held.
	if got := doneCount.Load(); got != 0 {
		t.Fatalf("waiter ran while slot was held: doneCount = %d", got)
	}

	releaseA1()
	wg.Wait()

	if got := maxActive.Load(); got != 1 {
		t.Fatalf("max concurrent holders on mac_a = %d, want 1", got)
	}
	if got := doneCount.Load(); got != waiters {
		t.Fatalf("completed waiters = %d, want %d", got, waiters)
	}
}

func TestCommandSlotPriorityPreemptionForWaitingCallers(t *testing.T) {
	t.Parallel()

	f := newThreadFixture(t)
	ring, err := crypto.LoadKeyRing("", "", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	crypt, err := crypto.NewService(f.store, ring, f.svc.clock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(crypt.Close)
	f.svc.crypto = crypt

	var userID string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatal(err)
	}

	acct := f.account(f.ws)
	cipher, err := f.svc.SealAccountCredentials(t.Context(), userID, acct, AccountCredentials{IMAPPassword: "secret"})
	if err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE mail_accounts SET credential_cipher = ?, state = 'ready' WHERE id = ?`, cipher, acct)

	inboxID := f.folder(f.ws, acct, "INBOX", "inbox")
	f.folder(f.ws, acct, "Sent", "sent")
	msgIDs := f.insert(f.ws, acct, inboxID, seedMsg{subject: "Open me"})

	acctRow, err := f.store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: f.ws,
		ID:          acct,
	})
	if err != nil {
		t.Fatal(err)
	}
	msgRow, err := f.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{
		WorkspaceID: f.ws,
		ID:          msgIDs[0],
	})
	if err != nil {
		t.Fatal(err)
	}
	creds, err := f.svc.AccountCredentials(t.Context(), acctRow.WorkspaceID, acctRow.UserID, acctRow.ID)
	if err != nil {
		t.Fatal(err)
	}

	type callerKey struct{}
	errDialStop := errors.New("test dial stop")

	var (
		orderMu sync.Mutex
		order   []string
	)
	record := func(name string) {
		orderMu.Lock()
		order = append(order, name)
		orderMu.Unlock()
	}

	f.svc.providerNetwork = outbound.Network{
		LookupIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		},
		Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
			if name, ok := ctx.Value(callerKey{}).(string); ok {
				record(name)
			}
			return nil, errDialStop
		},
	}

	lowQueued := make(chan struct{}, 2)
	bgQueued := make(chan struct{}, 8)
	interactiveQueued := make(chan struct{}, 8)
	setTestCommandSlotWaitHook(f.svc, func(accountID string, priority commandSlotPriority) {
		if accountID != acct {
			return
		}
		switch priority {
		case commandSlotPriorityLow:
			lowQueued <- struct{}{}
		case commandSlotPriorityBackgroundSync:
			bgQueued <- struct{}{}
		case commandSlotPriorityInteractive:
			interactiveQueued <- struct{}{}
		}
	})

	// Hold the account's command slot so all subsequent callers queue.
	releaseHolder, err := f.svc.acquireCommandSlot(t.Context(), acct)
	if err != nil {
		t.Fatalf("initial acquireCommandSlot: %v", err)
	}
	defer releaseHolder()

	var wg sync.WaitGroup

	// Queue the Tier-3 (Low) archive backfill caller FIRST.
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, slot, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acct)
		if err != nil {
			t.Errorf("acquireLowPriorityDialSlot: %v", err)
			return
		}
		defer slot.Release()
		if slot.ShouldYield() {
			t.Errorf("ShouldYield = true after all higher-priority waiters finished")
		}
		record("archive-backfill")
	}()
	<-lowQueued

	if f.svc.commandSlotFor(acct).hasHigherPriorityWaiter(commandSlotPriorityLow) {
		t.Fatal("low-priority waiter must not mark a higher-priority waiter as queued")
	}

	// Queue Tier-2 (BackgroundSync) production callers SECOND: IMAP sync,
	// flag/move write-back (openTriageSession), draft sync (dialDraftIMAP),
	// and Outbox Sent copy (saveSentCopy).
	backgroundCallers := []struct {
		name string
		run  func(context.Context)
	}{
		{
			name: "sync",
			run: func(ctx context.Context) {
				_, _ = f.svc.runSyncAccountIMAP(ctx, acctRow, creds)
			},
		},
		{
			name: "flag-writeback",
			run: func(ctx context.Context) {
				_, _, closeFn, _ := f.svc.openTriageSession(ctx, f.ws, acct)
				if closeFn != nil {
					closeFn()
				}
			},
		},
		{
			name: "draft-sync",
			run: func(ctx context.Context) {
				_, cleanup, _ := f.svc.dialDraftIMAP(ctx, acctRow)
				if cleanup != nil {
					cleanup()
				}
			},
		},
		{
			name: "send",
			run: func(ctx context.Context) {
				_, _ = f.svc.saveSentCopy(ctx, acctRow, sqlcgen.MailOutbox{
					RawMessage: []byte("Subject: Test\r\n\r\nBody\r\n"),
				})
			},
		},
	}

	for _, c := range backgroundCallers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c.run(context.WithValue(t.Context(), callerKey{}, c.name))
		}()
		<-bgQueued
	}

	if !f.svc.commandSlotFor(acct).hasHigherPriorityWaiter(commandSlotPriorityLow) {
		t.Fatal("hasHigherPriorityWaiter(low) = false while background callers are queued")
	}
	if f.svc.commandSlotFor(acct).hasHigherPriorityWaiter(commandSlotPriorityBackgroundSync) {
		t.Fatal("hasHigherPriorityWaiter(background) = true before any interactive caller queued")
	}

	// Queue Tier-1 (Interactive) production callers LAST: folder management
	// (withFolderSession — CreateFolder/RenameFolder/DeleteFolder), on-demand
	// body/part open (downloadMessageBody), remote search
	// (openRemoteSearchConnection), OAuth check (withCommandSlot), and
	// reconnect / connection test (withAccountCommandSlot).
	interactiveCallers := []struct {
		name string
		run  func(context.Context)
	}{
		{
			name: "folder-manage",
			run: func(ctx context.Context) {
				_ = f.svc.withFolderSession(ctx, f.ws, acct, func(context.Context, *triageSession) error {
					return nil
				})
			},
		},
		{
			name: "open",
			run: func(ctx context.Context) {
				_, _ = f.svc.downloadMessageBody(ctx, msgRow)
			},
		},
		{
			name: "remote-search",
			run: func(ctx context.Context) {
				c, _ := f.svc.openRemoteSearchConnection(ctx, acctRow)
				if c != nil {
					c.close()
				}
			},
		},
		{
			name: "oauth-check",
			run: func(ctx context.Context) {
				if err := f.svc.withCommandSlot(ctx, acct, func() error {
					record("oauth-check")
					return nil
				}); err != nil {
					t.Errorf("oauth-check: %v", err)
				}
			},
		},
		{
			name: "reconnect",
			run: func(ctx context.Context) {
				if err := f.svc.withAccountCommandSlot(ctx, f.ws, acct, func(context.Context) error {
					record("reconnect")
					return nil
				}); err != nil {
					t.Errorf("reconnect: %v", err)
				}
			},
		},
	}

	for _, c := range interactiveCallers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c.run(context.WithValue(t.Context(), callerKey{}, c.name))
		}()
		<-interactiveQueued
	}

	if !f.svc.commandSlotFor(acct).hasHigherPriorityWaiter(commandSlotPriorityBackgroundSync) {
		t.Fatal("hasHigherPriorityWaiter(background) = false while interactive callers are queued")
	}

	releaseHolder()
	wg.Wait()

	want := []string{
		"folder-manage", "open", "remote-search", "oauth-check", "reconnect",
		"sync", "flag-writeback", "draft-sync", "send",
		"archive-backfill",
	}
	if len(order) != len(want) {
		t.Fatalf("acquisition order = %v, want %v", order, want)
	}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("acquisition order = %v, want %v", order, want)
		}
	}
}

func TestCommandSlotLowPriorityYieldsBetweenSlicesAndDoesNotStarve(t *testing.T) {
	t.Parallel()

	f := newThreadFixture(t)
	acctA := f.account(f.ws)
	acctB := f.account(f.ws)

	lowQueuedA := make(chan struct{}, 2)
	setTestCommandSlotWaitHook(f.svc, func(accountID string, priority commandSlotPriority) {
		if accountID == acctA && priority == commandSlotPriorityLow {
			lowQueuedA <- struct{}{}
		}
	})

	// Low-priority backfill acquires account A and runs consecutive slices (and
	// releases + re-acquires) without yielding or starving when no higher-
	// priority waiter is present.
	_, slotA, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acctA)
	if err != nil {
		t.Fatalf("acquireLowPriorityDialSlot(acctA, slice 1): %v", err)
	}
	if slotA.ShouldYield() {
		slotA.Release()
		t.Fatal("ShouldYield = true on slice 1 with no higher-priority waiter")
	}
	slotA.Release()

	_, slotA, err = f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acctA)
	if err != nil {
		t.Fatalf("acquireLowPriorityDialSlot(acctA, slice 2): %v", err)
	}
	defer slotA.Release()
	if slotA.ShouldYield() {
		t.Fatal("ShouldYield = true on slice 2 with no higher-priority waiter")
	}

	// Hold account B at low priority too, to prove per-account yield isolation.
	_, slotB, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acctB)
	if err != nil {
		t.Fatalf("acquireLowPriorityDialSlot(acctB): %v", err)
	}
	defer slotB.Release()

	yieldChA := slotA.YieldCh()
	select {
	case <-yieldChA:
		t.Fatal("YieldCh closed before any normal-priority waiter queued")
	default:
	}

	// Queue a BackgroundSync caller on account A (e.g., background account sync)
	// and verify low-priority backfill yields to it.
	bgAcquiredA := make(chan struct{})
	releaseBgA := make(chan struct{})
	bgDoneA := make(chan error, 1)
	go func() {
		_, bgSlot, err := f.svc.acquireBackgroundDialSlot(t.Context(), f.ws, acctA)
		if err != nil {
			bgDoneA <- err
			return
		}
		close(bgAcquiredA)
		<-releaseBgA
		bgSlot.Release()
		bgDoneA <- nil
	}()

	// The BackgroundSync caller records itself before blocking, closing YieldCh.
	<-yieldChA
	if !slotA.ShouldYield() {
		t.Fatal("slotA.ShouldYield = false after BackgroundSync caller queued on acctA")
	}
	if slotB.ShouldYield() {
		t.Fatal("slotB.ShouldYield = true when waiter is queued only on acctA")
	}

	// Low-priority caller yields immediately between slices.
	slotA.Release()
	<-bgAcquiredA

	// Low-priority caller queues for its next slice while BackgroundSync holds
	// the slot, then resumes cleanly once BackgroundSync finishes.
	resumed := make(chan struct{})
	lowResumeDone := make(chan error, 1)
	go func() {
		_, slot, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acctA)
		if err != nil {
			lowResumeDone <- err
			return
		}
		defer slot.Release()
		if slot.ShouldYield() {
			lowResumeDone <- errors.New("ShouldYield was true after BackgroundSync caller finished")
			return
		}
		close(resumed)
		lowResumeDone <- nil
	}()
	<-lowQueuedA

	select {
	case <-resumed:
		t.Fatal("low-priority caller resumed while BackgroundSync caller still held the slot")
	default:
	}

	close(releaseBgA)
	if err := <-bgDoneA; err != nil {
		t.Fatalf("BackgroundSync caller on acctA: %v", err)
	}
	<-resumed
	if err := <-lowResumeDone; err != nil {
		t.Fatalf("low-priority resume on acctA: %v", err)
	}

	// Verify low-priority backfill also yields to Interactive callers.
	_, slotA2, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acctA)
	if err != nil {
		t.Fatalf("acquireLowPriorityDialSlot(acctA, interactive check): %v", err)
	}
	defer slotA2.Release()

	yieldChA2 := slotA2.YieldCh()
	interactiveAcquired := make(chan struct{})
	interactiveDone := make(chan error, 1)
	go func() {
		_, rel, err := f.svc.acquireInteractiveDialSlot(t.Context(), f.ws, acctA)
		if err != nil {
			interactiveDone <- err
			return
		}
		close(interactiveAcquired)
		rel()
		interactiveDone <- nil
	}()
	<-yieldChA2
	if !slotA2.ShouldYield() {
		t.Fatal("slotA2.ShouldYield = false after Interactive caller queued on acctA")
	}
	slotA2.Release()
	<-interactiveAcquired
	if err := <-interactiveDone; err != nil {
		t.Fatalf("Interactive caller on acctA: %v", err)
	}
}

func TestCommandSlotYieldResetsOnNormalWaiterCancelAndIgnoresLowWaiters(t *testing.T) {
	t.Parallel()

	s, err := NewService(Options{})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	const acct = "mac_yield_cancel"
	highQueued := make(chan struct{}, 4)
	lowQueued := make(chan struct{}, 2)
	setTestCommandSlotWaitHook(s, func(accountID string, priority commandSlotPriority) {
		if accountID != acct {
			return
		}
		if priority == commandSlotPriorityLow {
			lowQueued <- struct{}{}
			return
		}
		highQueued <- struct{}{}
	})

	releaseLow1, err := s.acquireCommandSlotWithPriority(t.Context(), acct, commandSlotPriorityLow)
	if err != nil {
		t.Fatalf("acquireCommandSlotWithPriority(low, 1): %v", err)
	}
	slot1 := &heldCommandSlot{slot: s.commandSlotFor(acct), priority: commandSlotPriorityLow, release: releaseLow1}
	defer slot1.Release()

	// A pre-canceled normal caller must fail immediately without triggering yield.
	preCanceled, cancelPre := context.WithCancel(t.Context())
	cancelPre()
	if _, err := s.acquireCommandSlot(preCanceled, acct); !errors.Is(err, context.Canceled) {
		t.Fatalf("pre-canceled acquireCommandSlot err = %v, want context.Canceled", err)
	}
	if slot1.ShouldYield() {
		t.Fatal("ShouldYield = true after pre-canceled normal caller")
	}

	// A second low-priority caller waiting behind the first must not trigger yield.
	low2Acquired := make(chan struct{})
	low2Done := make(chan error, 1)
	go func() {
		release, err := s.acquireCommandSlotWithPriority(t.Context(), acct, commandSlotPriorityLow)
		if err != nil {
			low2Done <- err
			return
		}
		close(low2Acquired)
		release()
		low2Done <- nil
	}()
	<-lowQueued
	if slot1.ShouldYield() {
		t.Fatal("ShouldYield = true when only another low-priority caller is waiting")
	}

	// Queue two normal waiters, then cancel them one by one.
	yieldCh1 := slot1.YieldCh()

	ctx1, cancel1 := context.WithCancel(t.Context())
	err1 := make(chan error, 1)
	go func() {
		_, err := s.acquireCommandSlot(ctx1, acct)
		err1 <- err
	}()
	<-highQueued
	<-yieldCh1

	ctx2, cancel2 := context.WithCancel(t.Context())
	err2 := make(chan error, 1)
	go func() {
		_, err := s.acquireCommandSlot(ctx2, acct)
		err2 <- err
	}()
	<-highQueued

	// Canceling the first normal waiter leaves the second waiting: must still yield.
	cancel1()
	if err := <-err1; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled normal waiter 1 err = %v, want context.Canceled", err)
	}
	if !slot1.ShouldYield() {
		t.Fatal("ShouldYield = false while second normal waiter is still queued")
	}

	// Canceling the last normal waiter clears ShouldYield and resets YieldCh.
	cancel2()
	if err := <-err2; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled normal waiter 2 err = %v, want context.Canceled", err)
	}
	if slot1.ShouldYield() {
		t.Fatal("ShouldYield = true after all normal waiters canceled")
	}
	yieldCh2 := slot1.YieldCh()
	select {
	case <-yieldCh2:
		t.Fatal("reset YieldCh is already closed with no normal waiters")
	default:
	}

	// Releasing the first low-priority holder hands the slot to the waiting low2.
	slot1.Release()
	<-low2Acquired
	if err := <-low2Done; err != nil {
		t.Fatalf("second low-priority caller: %v", err)
	}
}

func TestCommandSlotBackgroundSyncYieldsToInteractiveAndResetsOnCancel(t *testing.T) {
	t.Parallel()

	f := newThreadFixture(t)
	acctA := f.account(f.ws)
	acctB := f.account(f.ws)

	interactiveQueued := make(chan struct{}, 4)
	bgQueued := make(chan struct{}, 4)
	lowQueued := make(chan struct{}, 4)
	setTestCommandSlotWaitHook(f.svc, func(accountID string, priority commandSlotPriority) {
		if accountID != acctA {
			return
		}
		switch priority {
		case commandSlotPriorityInteractive:
			interactiveQueued <- struct{}{}
		case commandSlotPriorityBackgroundSync:
			bgQueued <- struct{}{}
		case commandSlotPriorityLow:
			lowQueued <- struct{}{}
		}
	})

	_, bgSlotA, err := f.svc.acquireBackgroundDialSlot(t.Context(), f.ws, acctA)
	if err != nil {
		t.Fatalf("acquireBackgroundDialSlot(acctA): %v", err)
	}
	defer bgSlotA.Release()

	_, bgSlotB, err := f.svc.acquireBackgroundDialSlot(t.Context(), f.ws, acctB)
	if err != nil {
		t.Fatalf("acquireBackgroundDialSlot(acctB): %v", err)
	}
	defer bgSlotB.Release()

	if bgSlotA.ShouldYield() {
		t.Fatal("bgSlotA.ShouldYield = true with no waiters")
	}

	// Pre-canceled Interactive caller must fail without triggering yield.
	preCanceled, cancelPre := context.WithCancel(t.Context())
	cancelPre()
	if _, _, err := f.svc.acquireInteractiveDialSlot(preCanceled, f.ws, acctA); !errors.Is(err, context.Canceled) {
		t.Fatalf("pre-canceled interactive acquire err = %v, want context.Canceled", err)
	}
	if bgSlotA.ShouldYield() {
		t.Fatal("bgSlotA.ShouldYield = true after pre-canceled interactive caller")
	}

	// Queued BackgroundSync and Low callers must NOT trigger yield on a BackgroundSync holder.
	var (
		orderMu sync.Mutex
		order   []string
	)
	record := func(name string) {
		orderMu.Lock()
		order = append(order, name)
		orderMu.Unlock()
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, s, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acctA)
		if err != nil {
			t.Errorf("queued low acquire: %v", err)
			return
		}
		record("low")
		s.Release()
	}()
	<-lowQueued

	wg.Add(1)
	go func() {
		defer wg.Done()
		_, s, err := f.svc.acquireBackgroundDialSlot(t.Context(), f.ws, acctA)
		if err != nil {
			t.Errorf("queued background acquire: %v", err)
			return
		}
		record("background")
		s.Release()
	}()
	<-bgQueued

	if bgSlotA.ShouldYield() {
		t.Fatal("bgSlotA.ShouldYield = true when only BackgroundSync and Low waiters are queued")
	}
	yieldCh1 := bgSlotA.YieldCh()
	select {
	case <-yieldCh1:
		t.Fatal("bgSlotA.YieldCh closed when no Interactive waiter is queued")
	default:
	}

	// Queue two Interactive waiters, then cancel both before handoff.
	ctx1, cancel1 := context.WithCancel(t.Context())
	err1 := make(chan error, 1)
	go func() {
		_, rel, err := f.svc.acquireInteractiveDialSlot(ctx1, f.ws, acctA)
		if err == nil {
			rel()
		}
		err1 <- err
	}()
	<-interactiveQueued
	<-yieldCh1

	if !bgSlotA.ShouldYield() {
		t.Fatal("bgSlotA.ShouldYield = false while Interactive waiter 1 is queued")
	}
	if bgSlotB.ShouldYield() {
		t.Fatal("bgSlotB.ShouldYield = true when Interactive waiter is queued only on acctA")
	}

	ctx2, cancel2 := context.WithCancel(t.Context())
	err2 := make(chan error, 1)
	go func() {
		_, rel, err := f.svc.acquireInteractiveDialSlot(ctx2, f.ws, acctA)
		if err == nil {
			rel()
		}
		err2 <- err
	}()
	<-interactiveQueued

	cancel1()
	if err := <-err1; !errors.Is(err, context.Canceled) {
		t.Fatalf("interactive waiter 1 err = %v, want context.Canceled", err)
	}
	if !bgSlotA.ShouldYield() {
		t.Fatal("bgSlotA.ShouldYield = false while Interactive waiter 2 is still queued")
	}

	cancel2()
	if err := <-err2; !errors.Is(err, context.Canceled) {
		t.Fatalf("interactive waiter 2 err = %v, want context.Canceled", err)
	}
	if bgSlotA.ShouldYield() {
		t.Fatal("bgSlotA.ShouldYield = true after all Interactive waiters canceled")
	}
	yieldCh2 := bgSlotA.YieldCh()
	select {
	case <-yieldCh2:
		t.Fatal("reset bgSlotA.YieldCh is already closed with no Interactive waiters")
	default:
	}

	// Now queue a real Interactive waiter and release bgSlotA: handoff order
	// must be interactive -> background -> low.
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, rel, err := f.svc.acquireInteractiveDialSlot(t.Context(), f.ws, acctA)
		if err != nil {
			t.Errorf("interactive acquire: %v", err)
			return
		}
		record("interactive")
		rel()
	}()
	<-interactiveQueued
	<-yieldCh2
	if !bgSlotA.ShouldYield() {
		t.Fatal("bgSlotA.ShouldYield = false after Interactive waiter 3 queued")
	}

	bgSlotA.Release()
	wg.Wait()

	want := []string{"interactive", "background", "low"}
	if len(order) != len(want) || order[0] != want[0] || order[1] != want[1] || order[2] != want[2] {
		t.Fatalf("handoff order = %v, want %v", order, want)
	}
}

func TestCommandSlotLowPriorityDialSlotCancellationOnRemovalSuspensionAndContext(t *testing.T) {
	t.Parallel()

	t.Run("account removal cancels waiting low-priority caller", func(t *testing.T) {
		t.Parallel()
		f := newThreadFixture(t)
		acct := f.account(f.ws)
		var userID string
		if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
			t.Fatal(err)
		}

		lowQueued := make(chan struct{}, 1)
		setTestCommandSlotWaitHook(f.svc, func(accountID string, priority commandSlotPriority) {
			if accountID == acct && priority == commandSlotPriorityLow {
				lowQueued <- struct{}{}
			}
		})

		// Hold the raw command slot (not tracked as an account op) so DeleteAccount
		// only waits on the waiting low-priority dial-slot caller.
		releaseHolder, err := f.svc.acquireCommandSlot(t.Context(), acct)
		if err != nil {
			t.Fatal(err)
		}
		defer releaseHolder()

		waitErr := make(chan error, 1)
		go func() {
			_, slot, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acct)
			if err == nil {
				slot.Release()
			}
			waitErr <- err
		}()
		<-lowQueued

		if err := f.svc.DeleteAccount(t.Context(), f.ws, userID, acct, ""); err != nil {
			t.Fatalf("DeleteAccount: %v", err)
		}
		if err := <-waitErr; !errors.Is(err, ErrAccountNotFound) {
			t.Fatalf("waiting low-priority acquire err = %v, want ErrAccountNotFound", err)
		}
	})

	t.Run("account removal cancels active low-priority holder", func(t *testing.T) {
		t.Parallel()
		f := newThreadFixture(t)
		acct := f.account(f.ws)
		var userID string
		if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
			t.Fatal(err)
		}

		opCtx, slot, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acct)
		if err != nil {
			t.Fatalf("acquireLowPriorityDialSlot: %v", err)
		}
		defer slot.Release()

		deleteErr := make(chan error, 1)
		go func() {
			deleteErr <- f.svc.DeleteAccount(t.Context(), f.ws, userID, acct, "")
		}()

		<-opCtx.Done()
		slot.Release()
		if err := <-deleteErr; err != nil {
			t.Fatalf("DeleteAccount: %v", err)
		}
	})

	t.Run("user suspension cancels waiting and active low-priority callers", func(t *testing.T) {
		t.Parallel()
		f := newThreadFixture(t)
		acct := f.account(f.ws)

		lowQueued := make(chan struct{}, 1)
		setTestCommandSlotWaitHook(f.svc, func(accountID string, priority commandSlotPriority) {
			if accountID == acct && priority == commandSlotPriorityLow {
				lowQueued <- struct{}{}
			}
		})

		// Waiting caller cancels on RevokeWorkspace.
		releaseHolder, err := f.svc.acquireCommandSlot(t.Context(), acct)
		if err != nil {
			t.Fatal(err)
		}
		defer releaseHolder()

		waitErr := make(chan error, 1)
		go func() {
			_, slot, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acct)
			if err == nil {
				slot.Release()
			}
			waitErr <- err
		}()
		<-lowQueued

		f.svc.RevokeWorkspace(f.ws)
		if err := <-waitErr; !errors.Is(err, ErrAccountNotFound) {
			t.Fatalf("waiting low-priority acquire after RevokeWorkspace err = %v, want ErrAccountNotFound", err)
		}
		releaseHolder()

		// Active holder's opCtx cancels immediately on RevokeWorkspace.
		opCtx, activeSlot, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acct)
		if err != nil {
			t.Fatalf("acquireLowPriorityDialSlot active: %v", err)
		}
		defer activeSlot.Release()
		f.svc.RevokeWorkspace(f.ws)
		<-opCtx.Done()
		activeSlot.Release()

		// Suspended user in DB is rejected cleanly and frees the slot.
		f.exec(`UPDATE users SET status = 'suspended' WHERE id = (SELECT user_id FROM workspaces WHERE id = ?)`, f.ws)
		if _, _, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acct); !errors.Is(err, ErrAccountNotFound) {
			t.Fatalf("suspended user acquireLowPriorityDialSlot err = %v, want ErrAccountNotFound", err)
		}
		// Slot must not be leaked after DB rejection.
		rel, err := f.svc.acquireCommandSlot(t.Context(), acct)
		if err != nil {
			t.Fatalf("acquireCommandSlot after suspended rejection: %v", err)
		}
		rel()
	})

	t.Run("paused account and context cancellation release slot cleanly", func(t *testing.T) {
		t.Parallel()
		f := newThreadFixture(t)
		acct := f.account(f.ws)

		lowQueued := make(chan struct{}, 1)
		setTestCommandSlotWaitHook(f.svc, func(accountID string, priority commandSlotPriority) {
			if accountID == acct && priority == commandSlotPriorityLow {
				lowQueued <- struct{}{}
			}
		})

		// Caller context cancellation while waiting.
		releaseHolder, err := f.svc.acquireCommandSlot(t.Context(), acct)
		if err != nil {
			t.Fatal(err)
		}
		defer releaseHolder()

		ctx, cancel := context.WithCancel(t.Context())
		waitErr := make(chan error, 1)
		go func() {
			_, slot, err := f.svc.acquireLowPriorityDialSlot(ctx, f.ws, acct)
			if err == nil {
				slot.Release()
			}
			waitErr <- err
		}()
		<-lowQueued
		cancel()
		if err := <-waitErr; !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled waiting low-priority dial slot err = %v, want context.Canceled", err)
		}
		releaseHolder()

		// Paused account returns errAccountPaused (ErrMailAuthFailed) and frees slot.
		f.exec(`UPDATE mail_accounts SET state = ? WHERE id = ?`, accountStatePaused, acct)
		if _, _, err := f.svc.acquireLowPriorityDialSlot(t.Context(), f.ws, acct); !errors.Is(err, ErrMailAuthFailed) {
			t.Fatalf("paused account acquireLowPriorityDialSlot err = %v, want ErrMailAuthFailed", err)
		}
		rel, err := f.svc.acquireCommandSlot(t.Context(), acct)
		if err != nil {
			t.Fatalf("acquireCommandSlot after paused rejection: %v", err)
		}
		rel()
	})
}

func TestCommandSlotConcurrentPriorityAndCancellationStress(t *testing.T) {
	t.Parallel()

	s, err := NewService(Options{})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	const (
		accountID          = "mac_stress"
		interactiveWorkers = 8
		backgroundWorkers  = 8
		lowWorkers         = 8
		rounds             = 20
	)

	var (
		active    atomic.Int32
		maxActive atomic.Int32
		wg        sync.WaitGroup
	)
	recordActive := func() func() {
		cur := active.Add(1)
		for {
			prev := maxActive.Load()
			if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
				break
			}
		}
		return func() { active.Add(-1) }
	}

	start := make(chan struct{})

	for w := range interactiveWorkers {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			<-start
			for r := range rounds {
				ctx, cancel := context.WithCancel(t.Context())
				if (worker+r)%5 == 0 {
					// Race context cancellation against slot handoff.
					wg.Add(1)
					go func() {
						defer wg.Done()
						cancel()
					}()
				}
				release, err := s.acquireCommandSlotWithPriority(ctx, accountID, commandSlotPriorityInteractive)
				if err != nil {
					cancel()
					if !errors.Is(err, context.Canceled) {
						t.Errorf("interactive worker %d round %d: %v", worker, r, err)
					}
					continue
				}
				done := recordActive()
				done()
				// Exercise idempotent double-release.
				release()
				release()
				cancel()
			}
		}(w)
	}

	for w := range backgroundWorkers {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			<-start
			for r := range rounds {
				ctx, cancel := context.WithCancel(t.Context())
				if (worker+r)%5 == 0 {
					wg.Add(1)
					go func() {
						defer wg.Done()
						cancel()
					}()
				}
				release, err := s.acquireCommandSlotWithPriority(ctx, accountID, commandSlotPriorityBackgroundSync)
				if err != nil {
					cancel()
					if !errors.Is(err, context.Canceled) {
						t.Errorf("background worker %d round %d: %v", worker, r, err)
					}
					continue
				}
				slot := &heldCommandSlot{slot: s.commandSlotFor(accountID), priority: commandSlotPriorityBackgroundSync, release: release}
				done := recordActive()
				_ = slot.ShouldYield()
				_ = slot.YieldCh()
				done()
				slot.Release()
				slot.Release()
				cancel()
			}
		}(w)
	}

	for w := range lowWorkers {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			<-start
			for r := range rounds {
				ctx, cancel := context.WithCancel(t.Context())
				if (worker+r)%4 == 0 {
					wg.Add(1)
					go func() {
						defer wg.Done()
						cancel()
					}()
				}
				release, err := s.acquireCommandSlotWithPriority(ctx, accountID, commandSlotPriorityLow)
				if err != nil {
					cancel()
					if !errors.Is(err, context.Canceled) {
						t.Errorf("low worker %d round %d: %v", worker, r, err)
					}
					continue
				}
				slot := &heldCommandSlot{slot: s.commandSlotFor(accountID), priority: commandSlotPriorityLow, release: release}
				done := recordActive()
				// Check both yield seams concurrently with higher-priority traffic.
				_ = slot.ShouldYield()
				_ = slot.YieldCh()
				done()
				slot.Release()
				slot.Release()
				cancel()
			}
		}(w)
	}

	close(start)
	wg.Wait()

	if got := maxActive.Load(); got != 1 {
		t.Fatalf("max concurrent holders = %d, want 1", got)
	}
	if s.commandSlotFor(accountID).hasHigherPriorityWaiter(commandSlotPriorityLow) {
		t.Fatal("hasHigherPriorityWaiter(low) = true after all workers finished")
	}
	if s.commandSlotFor(accountID).hasHigherPriorityWaiter(commandSlotPriorityBackgroundSync) {
		t.Fatal("hasHigherPriorityWaiter(background) = true after all workers finished")
	}
	// Verify all three priorities can still acquire cleanly with zero leaked state.
	relHigh, err := s.acquireCommandSlot(t.Context(), accountID)
	if err != nil {
		t.Fatalf("final acquireCommandSlot: %v", err)
	}
	relHigh()
	relBg, err := s.acquireCommandSlotWithPriority(t.Context(), accountID, commandSlotPriorityBackgroundSync)
	if err != nil {
		t.Fatalf("final background acquire: %v", err)
	}
	finalBg := &heldCommandSlot{slot: s.commandSlotFor(accountID), priority: commandSlotPriorityBackgroundSync, release: relBg}
	if finalBg.ShouldYield() {
		t.Fatal("final background ShouldYield = true with no waiters")
	}
	finalBg.Release()
	relLow, err := s.acquireCommandSlotWithPriority(t.Context(), accountID, commandSlotPriorityLow)
	if err != nil {
		t.Fatalf("final low-priority acquire: %v", err)
	}
	finalLow := &heldCommandSlot{slot: s.commandSlotFor(accountID), priority: commandSlotPriorityLow, release: relLow}
	if finalLow.ShouldYield() {
		t.Fatal("final low ShouldYield = true with no waiters")
	}
	finalLow.Release()
}
