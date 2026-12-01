package mail

import (
	"context"
	"net"
	"time"

	"github.com/emersion/go-imap/v2/imapclient"
)

// Each Mail Account talks to its mail server over at most two connections:
// the IDLE connection that watches INBOX (idle.go) and one command
// connection for everything else. The command slot is that second
// connection. Sync, flag write-back, on-demand body and part downloads and
// the Sent copy each take the slot before they dial and give it back after
// they log out, so they queue behind one another instead of opening more
// connections or failing.
//
// Never take the slot while already holding it for the same account, and
// never wait on work that needs it while you hold it: that work would wait
// forever.

// acquireCommandSlot waits for the account's command slot. It returns an
// error only when ctx ends first. Waiters get the slot in the order they
// asked. Call release exactly once, after the connection is closed.
func (s *Service) acquireCommandSlot(ctx context.Context, accountID string) (release func(), err error) {
	val, _ := s.commandSlots.LoadOrStore(accountID, make(chan struct{}, 1))
	slot := val.(chan struct{})
	select {
	case slot <- struct{}{}:
		return func() { <-slot }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// withCommandSlot runs fn while it holds the account's command slot.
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
