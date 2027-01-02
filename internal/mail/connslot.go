package mail

import (
	"context"
	"net"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2/imapclient"
)

// Each Mail Account talks to its mail server over at most two connections:
// the IDLE connection that watches INBOX (idle.go) and one command
// connection for everything else. The command slot is that second
// connection. Sync, flag write-back, on-demand body and part downloads,
// remote search, draft sync, folder management, OAuth checks, reconnects,
// the Sent copy and low-priority background archive backfill each take the
// slot before they dial and give it back after they log out, so they queue
// behind one another instead of opening more connections or failing.
//
// Waiters are served in three strict priority tiers (FIFO within each tier):
//  1. Interactive: CreateFolder, RenameFolder, DeleteFolder, reparent,
//     ensureSnoozedFolder, on-demand message/body/part opens, remote search,
//     connection tests, OAuth checks, and reconnects.
//  2. BackgroundSync: runSyncAccountIMAP, runSyncAccountPOP3, and background
//     flag/move/delete/draft/outbox write-backs.
//  3. Low: search-archive backfill.
//
// Callers record themselves as waiting before blocking so lower-priority
// holders that opt into yield checks can yield between work slices:
//   - BackgroundSync leases expose yield signaling when any Interactive waiter
//     queues; runSyncAccountIMAP checks it between batches and folders (short
//     background write-backs finish their current operation).
//   - Low leases expose yield signaling when any Interactive or BackgroundSync
//     waiter queues; search-archive backfill checks it between work slices.
//
// Never take the slot while already holding it for the same account, and
// never wait on work that needs it while you hold it: that work would wait
// forever.

type commandSlotPriority uint8

const (
	commandSlotPriorityInteractive commandSlotPriority = iota
	commandSlotPriorityBackgroundSync
	commandSlotPriorityLow
)

type commandSlotWaiter struct {
	granted chan struct{}
	active  bool
}

type commandSlot struct {
	mu                 sync.Mutex
	held               bool
	interactiveWaiters []*commandSlotWaiter
	backgroundWaiters  []*commandSlotWaiter
	lowWaiters         []*commandSlotWaiter
	// interactiveYieldCh is closed whenever len(interactiveWaiters) > 0 and
	// replaced with a fresh open channel whenever len(interactiveWaiters)
	// returns to 0.
	interactiveYieldCh chan struct{}
	// lowYieldCh is closed whenever len(interactiveWaiters)+len(backgroundWaiters) > 0
	// and replaced with a fresh open channel whenever both return to 0.
	lowYieldCh chan struct{}
}

func newCommandSlot() *commandSlot {
	return &commandSlot{
		interactiveYieldCh: make(chan struct{}),
		lowYieldCh:         make(chan struct{}),
	}
}

func (s *Service) commandSlotFor(accountID string) *commandSlot {
	if val, ok := s.commandSlots.Load(accountID); ok {
		return val.(*commandSlot)
	}
	slot := newCommandSlot()
	val, _ := s.commandSlots.LoadOrStore(accountID, slot)
	return val.(*commandSlot)
}

func (c *commandSlot) acquire(ctx context.Context, accountID string, priority commandSlotPriority, onWait func(string, commandSlotPriority)) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	c.mu.Lock()
	if !c.held {
		// Invariant: held == false implies all waiter queues are empty.
		c.held = true
		c.mu.Unlock()
		return c.makeRelease(), nil
	}

	w := &commandSlotWaiter{
		granted: make(chan struct{}),
		active:  true,
	}
	c.enqueueLocked(w, priority, false)
	c.mu.Unlock()

	if onWait != nil {
		onWait(accountID, priority)
	}

	for {
		select {
		case <-w.granted:
			if err := ctx.Err(); err != nil {
				c.release()
				return nil, err
			}
			if priority != commandSlotPriorityInteractive {
				c.mu.Lock()
				if c.hasHigherPriorityWaiterLocked(priority) {
					// A higher-priority caller queued after handoff and before
					// this goroutine resumed. Pass the slot directly to it and
					// keep our place at the front of our priority queue.
					c.releaseLocked()
					w = &commandSlotWaiter{
						granted: make(chan struct{}),
						active:  true,
					}
					c.enqueueLocked(w, priority, true)
					c.mu.Unlock()
					continue
				}
				c.mu.Unlock()
			}
			return c.makeRelease(), nil
		case <-ctx.Done():
			c.mu.Lock()
			if w.active {
				c.removeWaiterLocked(w, priority)
				c.mu.Unlock()
				return nil, ctx.Err()
			}
			// releaseLocked already popped w and handed ownership to us; pass
			// the slot to the next waiter (or mark it free) before returning.
			c.releaseLocked()
			c.mu.Unlock()
			return nil, ctx.Err()
		}
	}
}

func (c *commandSlot) updateYieldChannelsLocked(prevInteractive, prevHigher int) {
	curInteractive := len(c.interactiveWaiters)
	curHigher := curInteractive + len(c.backgroundWaiters)

	if prevInteractive == 0 && curInteractive > 0 {
		close(c.interactiveYieldCh)
	} else if prevInteractive > 0 && curInteractive == 0 {
		c.interactiveYieldCh = make(chan struct{})
	}

	if prevHigher == 0 && curHigher > 0 {
		close(c.lowYieldCh)
	} else if prevHigher > 0 && curHigher == 0 {
		c.lowYieldCh = make(chan struct{})
	}
}

func (c *commandSlot) enqueueLocked(w *commandSlotWaiter, priority commandSlotPriority, front bool) {
	prevInteractive := len(c.interactiveWaiters)
	prevHigher := prevInteractive + len(c.backgroundWaiters)

	switch priority {
	case commandSlotPriorityInteractive:
		c.interactiveWaiters = insertCommandSlotWaiter(c.interactiveWaiters, w, front)
	case commandSlotPriorityBackgroundSync:
		c.backgroundWaiters = insertCommandSlotWaiter(c.backgroundWaiters, w, front)
	default:
		c.lowWaiters = insertCommandSlotWaiter(c.lowWaiters, w, front)
	}

	c.updateYieldChannelsLocked(prevInteractive, prevHigher)
}

func (c *commandSlot) removeWaiterLocked(w *commandSlotWaiter, priority commandSlotPriority) {
	prevInteractive := len(c.interactiveWaiters)
	prevHigher := prevInteractive + len(c.backgroundWaiters)

	w.active = false
	switch priority {
	case commandSlotPriorityInteractive:
		c.interactiveWaiters = deleteCommandSlotWaiter(c.interactiveWaiters, w)
	case commandSlotPriorityBackgroundSync:
		c.backgroundWaiters = deleteCommandSlotWaiter(c.backgroundWaiters, w)
	default:
		c.lowWaiters = deleteCommandSlotWaiter(c.lowWaiters, w)
	}

	c.updateYieldChannelsLocked(prevInteractive, prevHigher)
}

func insertCommandSlotWaiter(waiters []*commandSlotWaiter, w *commandSlotWaiter, front bool) []*commandSlotWaiter {
	if !front {
		return append(waiters, w)
	}
	waiters = append(waiters, nil)
	copy(waiters[1:], waiters)
	waiters[0] = w
	return waiters
}

func popCommandSlotWaiter(waiters []*commandSlotWaiter) (*commandSlotWaiter, []*commandSlotWaiter) {
	w := waiters[0]
	copy(waiters, waiters[1:])
	waiters[len(waiters)-1] = nil
	return w, waiters[:len(waiters)-1]
}

func deleteCommandSlotWaiter(waiters []*commandSlotWaiter, target *commandSlotWaiter) []*commandSlotWaiter {
	for i, w := range waiters {
		if w == target {
			copy(waiters[i:], waiters[i+1:])
			waiters[len(waiters)-1] = nil
			return waiters[:len(waiters)-1]
		}
	}
	return waiters
}

func (c *commandSlot) release() {
	c.mu.Lock()
	c.releaseLocked()
	c.mu.Unlock()
}

func (c *commandSlot) releaseLocked() {
	prevInteractive := len(c.interactiveWaiters)
	prevHigher := prevInteractive + len(c.backgroundWaiters)

	var w *commandSlotWaiter
	switch {
	case len(c.interactiveWaiters) > 0:
		w, c.interactiveWaiters = popCommandSlotWaiter(c.interactiveWaiters)
	case len(c.backgroundWaiters) > 0:
		w, c.backgroundWaiters = popCommandSlotWaiter(c.backgroundWaiters)
	case len(c.lowWaiters) > 0:
		w, c.lowWaiters = popCommandSlotWaiter(c.lowWaiters)
	default:
		c.held = false
		return
	}

	c.updateYieldChannelsLocked(prevInteractive, prevHigher)
	w.active = false
	close(w.granted)
}

func (c *commandSlot) makeRelease() func() {
	var once sync.Once
	return func() {
		once.Do(c.release)
	}
}

func (c *commandSlot) hasHigherPriorityWaiterLocked(holderPriority commandSlotPriority) bool {
	switch holderPriority {
	case commandSlotPriorityLow:
		return len(c.interactiveWaiters) > 0 || len(c.backgroundWaiters) > 0
	case commandSlotPriorityBackgroundSync:
		return len(c.interactiveWaiters) > 0
	default:
		return false
	}
}

func (c *commandSlot) hasHigherPriorityWaiter(holderPriority commandSlotPriority) bool {
	c.mu.Lock()
	waiting := c.hasHigherPriorityWaiterLocked(holderPriority)
	c.mu.Unlock()
	return waiting
}

func (c *commandSlot) isBusy() bool {
	c.mu.Lock()
	busy := c.held || len(c.interactiveWaiters) > 0 || len(c.backgroundWaiters) > 0
	c.mu.Unlock()
	return busy
}

func (s *Service) allCommandSlotsBusy(accountIDs []string) bool {
	if len(accountIDs) == 0 {
		return false
	}
	for _, id := range accountIDs {
		val, ok := s.commandSlots.Load(id)
		if !ok {
			return false
		}
		if !val.(*commandSlot).isBusy() {
			return false
		}
	}
	return true
}

func (c *commandSlot) yieldNotify(holderPriority commandSlotPriority) <-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch holderPriority {
	case commandSlotPriorityLow:
		return c.lowYieldCh
	case commandSlotPriorityBackgroundSync:
		return c.interactiveYieldCh
	default:
		return nil
	}
}

// heldCommandSlot is a held command slot for one Mail Account whose holder
// can check for strictly higher-priority waiters between work slices.
//
// Release frees the slot (and stops account-removal tracking when acquired
// through a dial-slot helper); ShouldYield and YieldCh report when a strictly
// higher-priority waiter is queued for the same account:
//   - BackgroundSync leases signal when an Interactive waiter queues
//     (checked by runSyncAccountIMAP between batches and folders).
//   - Low leases signal when an Interactive or BackgroundSync waiter queues
//     (checked by search-archive backfill between slices).
type heldCommandSlot struct {
	slot     *commandSlot
	priority commandSlotPriority
	release  func()
}

// Release frees the held command slot. Safe to call more than once.
func (h *heldCommandSlot) Release() {
	if h == nil || h.release == nil {
		return
	}
	h.release()
}

// ShouldYield reports whether any strictly higher-priority caller is currently
// waiting for this account's command slot.
func (h *heldCommandSlot) ShouldYield() bool {
	if h == nil || h.slot == nil {
		return false
	}
	return h.slot.hasHigherPriorityWaiter(h.priority)
}

// YieldCh returns a channel that is closed while any strictly higher-priority
// caller is queued for this account's command slot, or closes as soon as one
// queues. Callers that wake on it should still check ShouldYield in case the
// waiter canceled before handoff.
func (h *heldCommandSlot) YieldCh() <-chan struct{} {
	if h == nil || h.slot == nil {
		return nil
	}
	return h.slot.yieldNotify(h.priority)
}

// acquireCommandSlot waits for the account's command slot at interactive
// priority. It records itself as a waiting interactive caller before blocking
// so any BackgroundSync or Low holder can yield between work slices. Waiters
// at the same priority get the slot in FIFO order. It returns an error only
// when ctx ends first. Call release after the connection is closed.
func (s *Service) acquireCommandSlot(ctx context.Context, accountID string) (release func(), err error) {
	return s.acquireCommandSlotWithPriority(ctx, accountID, commandSlotPriorityInteractive)
}

func (s *Service) acquireCommandSlotWithPriority(ctx context.Context, accountID string, priority commandSlotPriority) (release func(), err error) {
	slot := s.commandSlotFor(accountID)
	var onWait func(string, commandSlotPriority)
	if fn := s.onCommandSlotWait.Load(); fn != nil {
		onWait = *fn
	}
	return slot.acquire(ctx, accountID, priority, onWait)
}

// withCommandSlot runs fn while it holds the account's command slot at
// interactive priority.
func (s *Service) withCommandSlot(ctx context.Context, accountID string, fn func() error) error {
	release, err := s.acquireCommandSlot(ctx, accountID)
	if err != nil {
		return err
	}
	defer release()
	return fn()
}

// markSyncDirty records that the server reported a change for the account
// (new mail, an expunge, a flag change) that the running or queued sync may
// have missed. finishAccountSync runs the sync again when it is set.
func (s *Service) markSyncDirty(accountID string) {
	s.syncDirty.Store(accountID, struct{}{})
}

// takeSyncDirty clears the account's dirty flag and reports whether it was set.
func (s *Service) takeSyncDirty(accountID string) bool {
	_, ok := s.syncDirty.LoadAndDelete(accountID)
	return ok
}

// logoutAndCloseIMAP logs out cleanly and waits for the server to close its
// end of the connection (bounded by conn's deadline) before closing the local
// socket. That ensures the server has freed the connection slot before the
// next command connection dials. The wait is bounded by timeout on its own,
// because the client clears the socket's read deadline after each reply, so a
// server that answers LOGOUT but keeps the socket open would otherwise hold
// the account's command slot forever.
func logoutAndCloseIMAP(client *imapclient.Client, conn net.Conn, timeout time.Duration) {
	if client == nil {
		return
	}
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if conn != nil {
		_ = conn.SetDeadline(time.Now().Add(timeout))
	}
	if err := client.Logout().Wait(); err == nil {
		wait := time.NewTimer(timeout)
		select {
		case <-client.Closed():
		case <-wait.C:
		}
		wait.Stop()
	}
	_ = client.Close()
}
