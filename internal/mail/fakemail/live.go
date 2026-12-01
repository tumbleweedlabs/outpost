package fakemail

import (
	"context"
	"sync"

	"github.com/emersion/go-imap/v2/imapserver"
)

// ConnStats counts one Account's logged-in IMAP connections, so tests can
// check how many connections Outpost holds and whether it is idling.
type ConnStats struct {
	// Open is the number of logged-in connections open right now.
	Open int
	// MaxOpen is the most connections that were open at the same time.
	MaxOpen int
	// IdleStarts counts IDLE commands the server accepted.
	IdleStarts int
	// Idling is the number of connections in IDLE right now.
	Idling int
}

// connTracker holds an Account's ConnStats. Every change closes changed and
// makes a new channel, so a waiter wakes on each change without polling.
type connTracker struct {
	mu      sync.Mutex
	stats   ConnStats
	idling  map[*serverSession]struct{}
	changed chan struct{}
}

func (c *connTracker) update(fn func(*ConnStats)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	fn(&c.stats)
	if c.stats.Open > c.stats.MaxOpen {
		c.stats.MaxOpen = c.stats.Open
	}
	if c.changed != nil {
		close(c.changed)
	}
	c.changed = make(chan struct{})
}

func (c *connTracker) snapshot() (ConnStats, chan struct{}) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.changed == nil {
		c.changed = make(chan struct{})
	}
	return c.stats, c.changed
}

// Connections returns the Account's connection counts.
func (a *Account) Connections() ConnStats {
	s, _ := a.conns.snapshot()
	return s
}

// WaitConnections waits until cond holds for the Account's connection counts
// and returns them. It wakes on every change, never on a timer.
func (a *Account) WaitConnections(ctx context.Context, cond func(ConnStats) bool) (ConnStats, error) {
	for {
		s, changed := a.conns.snapshot()
		if cond(s) {
			return s, nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return s, ctx.Err()
		}
	}
}

// ResetMaxConnections sets MaxOpen back to the number open now, so a test can
// measure the peak of one stretch of work.
func (a *Account) ResetMaxConnections() {
	a.conns.update(func(s *ConnStats) { s.MaxOpen = s.Open })
}

// DropIdle cuts every connection of the Account that is in IDLE, as a server
// restart or a network drop would, and returns how many it cut.
func (a *Account) DropIdle() int {
	a.conns.mu.Lock()
	sessions := make([]*serverSession, 0, len(a.conns.idling))
	for s := range a.conns.idling {
		sessions = append(sessions, s)
	}
	a.conns.mu.Unlock()
	for _, s := range sessions {
		if s.proxy != nil {
			_ = s.proxy.closeClient()
		}
	}
	return len(sessions)
}

func (s *serverSession) countLogin() {
	// Skip fakemail's internal in-process pipe connections (modseq snapshots),
	// which have no client proxy.
	if s.acct == nil || s.proxy == nil || s.counted {
		return
	}
	s.counted = true
	s.acct.conns.update(func(c *ConnStats) { c.Open++ })
}

func (s *serverSession) Close() error {
	s.closeOnce.Do(func() {
		if s.counted {
			s.acct.conns.update(func(c *ConnStats) { c.Open-- })
		}
	})
	return s.inner.Close()
}

func (s *serverSession) Idle(w *imapserver.UpdateWriter, stop <-chan struct{}) error {
	if s.acct == nil {
		return s.inner.Idle(w, stop)
	}
	t := &s.acct.conns
	t.update(func(c *ConnStats) {
		c.IdleStarts++
		c.Idling++
		if t.idling == nil {
			t.idling = make(map[*serverSession]struct{})
		}
		t.idling[s] = struct{}{}
	})
	defer t.update(func(c *ConnStats) {
		c.Idling--
		delete(t.idling, s)
	})
	return s.inner.Idle(w, stop)
}
