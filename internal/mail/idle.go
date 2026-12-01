package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// New mail reaches Outpost through IDLE (RFC 2177): one connection per Mail
// Account sits on INBOX and the server tells it when something changes. The
// connection is held only while the account's User is using Outpost: while
// a browser tab has the event stream open, and for idleActiveTail after the
// last one closes. The rest of the time the poll (sync.go) checks the
// account on its poll interval.
//
// The IDLE connection is the first of the account's two connections. It
// never runs a sync itself. When the server reports a change it marks the
// account dirty and queues a sync, which uses the command connection
// (connslot.go).
const (
	// idleActiveTail is how long IDLE stays up after the User's last
	// Outpost tab closes.
	idleActiveTail = 30 * time.Minute
	// idleRefreshAfter restarts IDLE before the 29 minutes after which
	// RFC 2177 lets a server drop an idle client.
	idleRefreshAfter = 25 * time.Minute
	// idleRetryMin and idleRetryMax bound the wait before reconnecting a
	// dropped IDLE connection. The wait doubles on each failure in a row.
	idleRetryMin = 30 * time.Second
	idleRetryMax = 5 * time.Minute
	// idleStopTimeout bounds the wait for the server to end one IDLE.
	idleStopTimeout = 30 * time.Second
)

var (
	// errIdleUnsupported ends a worker whose server has no IDLE. The poll
	// covers the account: every activePollInterval while a tab is open.
	errIdleUnsupported = errors.New("mail: server does not support IDLE")
	// errIdleAuth ends a worker whose sign-in the server refused.
	errIdleAuth = errors.New("mail: IDLE sign-in refused")
	// errIdleGone ends a worker whose account no longer exists.
	errIdleGone = errors.New("mail: IDLE account removed")
	// errIdleDropped is a connection the server or network closed.
	errIdleDropped = errors.New("mail: IDLE connection closed")
)

// idleCoordinator starts and stops one IDLE worker per Mail Account whose
// User is active in Outpost.
type idleCoordinator struct {
	s *Service

	ctx    context.Context
	cancel context.CancelFunc
	kick   chan struct{}
	done   chan struct{}

	mu      sync.Mutex
	started bool
	// lastSeen is when each Workspace last had an Outpost tab open: the
	// moment its last stream closed, or the last reconcile that found one
	// open.
	lastSeen map[string]time.Time
	workers  map[string]*idleWorker
}

// idleWorker holds one account's IDLE connection.
type idleWorker struct {
	accountID   string
	workspaceID string
	// key changes when the account's server, sign-in or pinned certificate
	// changes, so the worker reconnects with the new settings.
	key    string
	cancel context.CancelFunc
	done   chan struct{}
}

func newIdleCoordinator(s *Service) *idleCoordinator {
	ctx, cancel := context.WithCancel(context.Background())
	return &idleCoordinator{
		s:        s,
		ctx:      ctx,
		cancel:   cancel,
		kick:     make(chan struct{}, 1),
		done:     make(chan struct{}),
		lastSeen: make(map[string]time.Time),
		workers:  make(map[string]*idleWorker),
	}
}

// start runs the coordinator until stop. It does nothing after stop.
func (c *idleCoordinator) start() {
	if c.s.store == nil {
		return
	}
	c.mu.Lock()
	if c.started || c.ctx.Err() != nil {
		c.mu.Unlock()
		return
	}
	c.started = true
	c.mu.Unlock()
	if c.s.sse != nil {
		c.s.sse.OnWorkspacePresence(c.presenceChanged)
	}
	go c.run()
	c.poke()
}

// stop closes every IDLE connection and waits for the workers to end. It is
// safe to call more than once, and before start.
func (c *idleCoordinator) stop() {
	c.cancel()
	c.mu.Lock()
	started := c.started
	c.mu.Unlock()
	if started {
		<-c.done
	}
}

// poke asks the coordinator to compare its workers with the accounts that
// should have one. It never blocks.
func (c *idleCoordinator) poke() {
	if c == nil {
		return
	}
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

// RevokeWorkspace stops every mail connection of workspaceID right away (its
// IDLE connections and the work holding a command connection) when its User
// is suspended or deleted, without waiting for the 30-minute active-session
// tail to expire. A deleted Workspace also loses its blob files on disk.
func (s *Service) RevokeWorkspace(workspaceID string) {
	if s == nil {
		return
	}
	s.cancelWorkspaceOps(workspaceID)
	if s.idle != nil {
		s.idle.revokeWorkspace(workspaceID)
	}
	s.removeDeletedWorkspaceBlobs(workspaceID)
}

func (c *idleCoordinator) revokeWorkspace(workspaceID string) {
	c.mu.Lock()
	delete(c.lastSeen, workspaceID)
	c.mu.Unlock()
	if c.s.sse != nil {
		c.s.sse.ClearWorkspaceDisconnectedAt(workspaceID)
	}
	c.stopWorkers(func(w *idleWorker) bool { return w.workspaceID == workspaceID })
	c.poke()
}

// stopAccount immediately cancels and waits for one account's IDLE worker to
// close, then wakes reconcile.
func (c *idleCoordinator) stopAccount(accountID string) {
	if c == nil || accountID == "" {
		return
	}
	c.stopWorkers(func(w *idleWorker) bool { return w.accountID == accountID })
	c.poke()
}

// presenceChanged runs when a Workspace's first Outpost tab opens or its
// last one closes.
func (c *idleCoordinator) presenceChanged(workspaceID string) {
	if c.s.sse != nil && !c.s.sse.WorkspaceConnected(workspaceID) {
		if ts, ok := c.s.sse.WorkspaceDisconnectedAt(workspaceID); ok {
			c.mu.Lock()
			c.lastSeen[workspaceID] = ts
			c.mu.Unlock()
		}
	}
	c.poke()
}

// workspaceActive reports whether the Workspace's User has Outpost open, or
// closed it less than idleActiveTail ago.
func (c *idleCoordinator) workspaceActive(workspaceID string, now time.Time) bool {
	if c == nil {
		return false
	}
	if c.s.sse != nil && c.s.sse.WorkspaceConnected(workspaceID) {
		c.mu.Lock()
		c.lastSeen[workspaceID] = now
		c.mu.Unlock()
		return true
	}
	if c.s.sse != nil {
		if ts, ok := c.s.sse.WorkspaceDisconnectedAt(workspaceID); ok {
			c.mu.Lock()
			c.lastSeen[workspaceID] = ts
			c.mu.Unlock()
		}
	}
	c.mu.Lock()
	seen, ok := c.lastSeen[workspaceID]
	if ok && now.Sub(seen) >= idleActiveTail {
		delete(c.lastSeen, workspaceID)
		c.mu.Unlock()
		if c.s.sse != nil {
			c.s.sse.ClearWorkspaceDisconnectedAt(workspaceID)
		}
		return false
	}
	c.mu.Unlock()
	return ok
}

// pruneExpiredTails removes lastSeen entries for Workspaces that have no open
// stream and have passed the 30-minute active tail.
func (c *idleCoordinator) pruneExpiredTails(now time.Time) {
	c.mu.Lock()
	type entry struct {
		wsID string
		seen time.Time
	}
	snapshot := make([]entry, 0, len(c.lastSeen))
	for wsID, seen := range c.lastSeen {
		snapshot = append(snapshot, entry{wsID: wsID, seen: seen})
	}
	c.mu.Unlock()

	for _, e := range snapshot {
		if c.s.sse != nil && c.s.sse.WorkspaceConnected(e.wsID) {
			continue
		}
		seen := e.seen
		if c.s.sse != nil {
			if ts, ok := c.s.sse.WorkspaceDisconnectedAt(e.wsID); ok {
				seen = ts
			}
		}
		if now.Sub(seen) >= idleActiveTail {
			c.mu.Lock()
			if cur, ok := c.lastSeen[e.wsID]; ok && (cur.Equal(e.seen) || cur.Equal(seen)) {
				delete(c.lastSeen, e.wsID)
			}
			c.mu.Unlock()
			if c.s.sse != nil {
				c.s.sse.ClearWorkspaceDisconnectedAt(e.wsID)
			}
		}
	}
}

// nextTailWait returns how long until the earliest non-connected Workspace's
// 30-minute tail expires, so the coordinator wakes on the Instance clock
// without polling.
func (c *idleCoordinator) nextTailWait() (time.Duration, bool) {
	c.mu.Lock()
	type entry struct {
		wsID string
		seen time.Time
	}
	snapshot := make([]entry, 0, len(c.lastSeen))
	for wsID, seen := range c.lastSeen {
		snapshot = append(snapshot, entry{wsID: wsID, seen: seen})
	}
	c.mu.Unlock()

	now := c.s.clock.Now()
	var earliest time.Duration
	found := false
	for _, e := range snapshot {
		if c.s.sse != nil && c.s.sse.WorkspaceConnected(e.wsID) {
			continue
		}
		rem := e.seen.Add(idleActiveTail).Sub(now)
		if rem < 0 {
			rem = 0
		}
		if !found || rem < earliest {
			earliest = rem
			found = true
		}
	}
	return earliest, found
}

func (c *idleCoordinator) run() {
	defer close(c.done)
	var tailTimer clock.Timer
	stopTail := func() {
		if tailTimer != nil {
			tailTimer.Stop()
			tailTimer = nil
		}
	}
	defer stopTail()
	for {
		var tailCh <-chan time.Time
		if wait, ok := c.nextTailWait(); ok {
			stopTail()
			tailTimer = c.s.clock.NewTimer(wait)
			tailCh = tailTimer.C()
		} else {
			stopTail()
		}
		select {
		case <-c.ctx.Done():
			stopTail()
			c.stopWorkers(func(*idleWorker) bool { return true })
			return
		case <-c.kick:
		case <-tailCh:
		}
		if err := c.reconcile(); err != nil && c.ctx.Err() == nil {
			c.s.logger.Warn("mail: updating IDLE connections failed", "error", err)
		}
	}
}

// reconcile starts a worker for each account whose User is active, restarts
// one whose settings changed, and stops the rest.
func (c *idleCoordinator) reconcile() error {
	now := c.s.clock.Now()
	c.pruneExpiredTails(now)
	rows, err := c.s.store.Queries().ListIdleMailAccounts(c.ctx)
	if err != nil {
		return err
	}
	want := make(map[string]sqlcgen.ListIdleMailAccountsRow, len(rows))
	active := make(map[string]bool)
	for _, row := range rows {
		isActive, seen := active[row.WorkspaceID]
		if !seen {
			isActive = c.workspaceActive(row.WorkspaceID, now)
			active[row.WorkspaceID] = isActive
		}
		if isActive {
			want[row.ID] = row
		}
	}

	// Stop first and wait, so a restarted account never holds two IDLE
	// connections at once.
	c.stopWorkers(func(w *idleWorker) bool {
		row, ok := want[w.accountID]
		return !ok || idleKey(row) != w.key
	})

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ctx.Err() != nil {
		return nil
	}
	for accountID, row := range want {
		if c.workers[accountID] != nil {
			continue
		}
		ctx, cancel := context.WithCancel(c.ctx)
		w := &idleWorker{
			accountID:   row.ID,
			workspaceID: row.WorkspaceID,
			key:         idleKey(row),
			cancel:      cancel,
			done:        make(chan struct{}),
		}
		c.workers[accountID] = w
		go c.s.runIdleWorker(ctx, w, row.UserID)
	}
	return nil
}

// stopWorkers stops the workers drop selects and waits for them to end.
func (c *idleCoordinator) stopWorkers(drop func(*idleWorker) bool) {
	c.mu.Lock()
	var stopping []*idleWorker
	for accountID, w := range c.workers {
		if drop(w) {
			w.cancel()
			stopping = append(stopping, w)
			delete(c.workers, accountID)
		}
	}
	c.mu.Unlock()
	for _, w := range stopping {
		<-w.done
	}
}

func idleKey(row sqlcgen.ListIdleMailAccountsRow) string {
	// The credential generation, not the sealed credentials: a token
	// refresh keeps the connection, a Reconnect restarts it.
	return fmt.Sprintf("%s\x00%d\x00%s\x00%s\x00%d\x00%s",
		row.ImapHost, row.ImapPort, row.ImapSecurity, row.ImapUsername, row.CredentialGeneration, row.TlsPinnedCertSha256)
}

// runIdleWorker keeps the account's IDLE connection up until ctx ends. A
// connection that stayed in IDLE for at least idleRetryMin reconnects at
// once when it drops. Failures in a row wait first, longer each time, on the
// Instance clock, so a server that keeps refusing is not hammered.
func (s *Service) runIdleWorker(ctx context.Context, w *idleWorker, userID string) {
	defer close(w.done)
	retry := idleRetryMin
	for {
		idleSince, err := s.idleSession(ctx, w, userID)
		if ctx.Err() != nil {
			return
		}
		switch {
		case errors.Is(err, errIdleUnsupported), errors.Is(err, errIdleAuth), errors.Is(err, errIdleGone):
			// The poll covers an account without IDLE; a changed setting or
			// a new password restarts the worker through reconcile.
			return
		case err != nil && !errors.Is(err, errIdleDropped):
			s.logger.Info("mail: IDLE connection failed, will retry", "account_id", w.accountID, "error", err)
		}
		// Mail that arrives while the connection is down is found when it
		// comes back (inboxBehind), or by the poll.
		if !idleSince.IsZero() {
			retry = idleRetryMin
			if s.clock.Now().Sub(idleSince) >= idleRetryMin {
				continue
			}
		}
		t := s.clock.NewTimer(retry)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C():
		}
		retry = min(retry*2, idleRetryMax)
	}
}

// idleSession opens one IDLE connection and holds it until ctx ends or the
// connection fails. idleSince is when it first entered IDLE, or zero if it
// never got that far.
func (s *Service) idleSession(ctx context.Context, w *idleWorker, userID string) (idleSince time.Time, err error) {
	creds, err := s.AccountCredentials(ctx, w.workspaceID, userID, w.accountID)
	if err != nil {
		if errors.Is(err, ErrMailAuthFailed) {
			// Paused: reconcile stops this worker.
			return time.Time{}, errIdleAuth
		}
		return time.Time{}, err
	}
	acct, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: w.workspaceID, ID: w.accountID})
	if errors.Is(err, sql.ErrNoRows) {
		s.idle.poke()
		return time.Time{}, errIdleGone
	}
	if err != nil {
		return time.Time{}, err
	}

	// The server's reports arrive on the client's reader goroutine. They
	// only wake the loop below, which queues the sync.
	changed := make(chan struct{}, 1)
	notify := func() {
		select {
		case changed <- struct{}{}:
		default:
		}
	}
	handler := &imapclient.UnilateralDataHandler{
		Mailbox: func(d *imapclient.UnilateralDataMailbox) {
			if d.NumMessages != nil {
				notify()
			}
		},
		Expunge: func(uint32) { notify() },
		Fetch: func(msg *imapclient.FetchMessageData) {
			_, _ = msg.Collect()
			notify()
		},
	}

	connectCtx, cancelConnect := context.WithTimeout(ctx, defaultIMAPConnectTimeout)
	client, conn, err := s.DialIMAP(connectCtx, IMAPConnectConfig{
		WorkspaceID: w.workspaceID,
		AccountID:   w.accountID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
		Unilateral:  handler,
	})
	cancelConnect()
	if err != nil {
		return time.Time{}, err
	}
	defer func() { _ = client.Close() }()
	stopWatch := cancelConnOnDone(ctx, conn)
	defer stopWatch()

	_ = conn.SetDeadline(time.Now().Add(defaultIMAPConnectTimeout))
	if err := s.imapLogin(ctx, client, acct.ImapUsername, &creds); err != nil {
		classified := s.loginFailed(ctx, w.workspaceID, w.accountID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
		if errors.Is(classified, ErrMailAuthFailed) {
			return time.Time{}, errIdleAuth
		}
		return time.Time{}, classified
	}
	caps := client.Caps()
	if len(caps) == 0 {
		// Every IMAP server lists at least IMAP4rev1, so an empty set means
		// the CAPABILITY request failed. Retry instead of giving up on IDLE.
		return time.Time{}, errIdleDropped
	}
	if !caps.Has(imap.CapIdle) {
		logoutAndCloseIMAP(client, conn, 5*time.Second)
		return time.Time{}, errIdleUnsupported
	}
	selected, err := client.Select("INBOX", &imap.SelectOptions{
		ReadOnly:  true,
		CondStore: caps.Has(imap.CapCondStore),
	}).Wait()
	if err != nil {
		return time.Time{}, err
	}
	if s.inboxBehind(ctx, w, selected) {
		s.markSyncDirty(w.accountID)
		s.enqueueIdleSync(ctx, w)
	}

	for {
		// The refresh timer exists before IDLE starts, so whoever sees
		// the connection idling can move the clock past it.
		refresh := s.clock.NewTimer(idleRefreshAfter)
		// Starting IDLE waits for the server's go-ahead, so bound it: a
		// server that never answers drops the connection and the worker
		// reconnects. Once idling, the connection may stay quiet for minutes.
		_ = conn.SetDeadline(time.Now().Add(idleStopTimeout))
		idle, err := client.Idle()
		if err != nil {
			refresh.Stop()
			return idleSince, err
		}
		_ = conn.SetDeadline(time.Time{})
		if idleSince.IsZero() {
			idleSince = s.clock.Now()
		}

	waiting:
		for {
			select {
			case <-ctx.Done():
				refresh.Stop()
				return idleSince, ctx.Err()
			case <-client.Closed():
				refresh.Stop()
				return idleSince, errIdleDropped
			case <-changed:
				s.markSyncDirty(w.accountID)
				s.enqueueIdleSync(ctx, w)
			case <-refresh.C():
				break waiting
			}
		}
		_ = conn.SetDeadline(time.Now().Add(idleStopTimeout))
		if err := idle.Close(); err != nil {
			return idleSince, err
		}
		if err := idle.Wait(); err != nil {
			return idleSince, err
		}
	}
}

// inboxBehind reports whether INBOX on the server differs from Outpost's
// copy, so mail that arrived while no IDLE connection was up gets synced.
func (s *Service) inboxBehind(ctx context.Context, w *idleWorker, selected *imap.SelectData) bool {
	folders, err := s.store.Queries().ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID:   w.workspaceID,
		MailAccountID: w.accountID,
	})
	if err != nil {
		return true
	}
	for _, f := range folders {
		if !isInboxName(f.ImapName) {
			continue
		}
		if f.Uidvalidity != int64(selected.UIDValidity) || f.TotalCount != int64(selected.NumMessages) {
			return true
		}
		if selected.UIDNext > 0 && int64(selected.UIDNext) > f.LastSyncedUid+1 {
			return true
		}
		if selected.HighestModSeq > 0 && f.HighestModseq > 0 && int64(selected.HighestModSeq) != f.HighestModseq {
			return true
		}
		return false
	}
	return true
}

// enqueueIdleSync queues a sync of the account. A sync already queued
// covers the change. One already running sees the dirty flag when it ends
// and runs again.
func (s *Service) enqueueIdleSync(ctx context.Context, w *idleWorker) {
	if s.jobs == nil {
		return
	}
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := s.enqueueSyncAccountTx(ctx, q, w.workspaceID, w.accountID)
		return err
	})
	if err != nil && ctx.Err() == nil && !errors.Is(err, sql.ErrNoRows) {
		s.logger.Warn("mail: queueing a sync after new mail failed", "account_id", w.accountID, "error", err)
	}
}
