package mail

import (
	"context"
	"net"
	"sync/atomic"
	"testing"
)

// closeCountingConn counts Close calls and reports the first on closed.
type closeCountingConn struct {
	net.Conn
	closes atomic.Int64
	closed chan struct{}
}

func (c *closeCountingConn) Close() error {
	if c.closes.Add(1) == 1 && c.closed != nil {
		close(c.closed)
	}
	return nil
}

func TestCancelConnOnDoneClosesConnWhenContextEnds(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	conn := &closeCountingConn{closed: make(chan struct{})}
	stop := cancelConnOnDone(ctx, conn)
	defer stop()
	cancel()
	<-conn.closed
}
