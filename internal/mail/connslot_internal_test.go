package mail

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
)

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
