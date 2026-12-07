package clock_test

import (
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

func TestFakeClockTimersAndTickers(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)

	if got := fc.Now(); !got.Equal(start) {
		t.Fatalf("Now() = %v, want %v", got, start)
	}

	timer := fc.NewTimer(15 * time.Second)
	ticker := fc.NewTicker(10 * time.Second)
	defer ticker.Stop()

	// Advancing 9s should fire neither.
	fc.Advance(9 * time.Second)
	select {
	case <-timer.C():
		t.Fatal("timer fired early")
	case <-ticker.C():
		t.Fatal("ticker fired early")
	default:
	}

	// Advancing 1s (total 10s) fires ticker at start+10s.
	fc.Advance(1 * time.Second)
	select {
	case ts := <-ticker.C():
		if !ts.Equal(start.Add(10 * time.Second)) {
			t.Fatalf("ticker ts = %v, want %v", ts, start.Add(10*time.Second))
		}
	default:
		t.Fatal("expected ticker to fire at +10s")
	}

	// Advancing 5s (total 15s) fires timer at start+15s.
	fc.Advance(5 * time.Second)
	select {
	case ts := <-timer.C():
		if !ts.Equal(start.Add(15 * time.Second)) {
			t.Fatalf("timer ts = %v, want %v", ts, start.Add(15*time.Second))
		}
	default:
		t.Fatal("expected timer to fire at +15s")
	}

	// Resetting timer schedules a new firing at +25s.
	timer.Reset(10 * time.Second)
	fc.Advance(10 * time.Second)
	select {
	case ts := <-timer.C():
		if !ts.Equal(start.Add(25 * time.Second)) {
			t.Fatalf("reset timer ts = %v, want %v", ts, start.Add(25*time.Second))
		}
	default:
		t.Fatal("expected reset timer to fire at +25s")
	}
}

func TestFakeClockStopAndZeroDuration(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC))

	// Zero-duration timer fires immediately.
	select {
	case <-fc.After(0):
	default:
		t.Fatal("expected After(0) to fire immediately")
	}

	timer := fc.NewTimer(5 * time.Second)
	if !timer.Stop() {
		t.Fatal("expected Stop() to return true for active timer")
	}
	if timer.Stop() {
		t.Fatal("expected second Stop() to return false")
	}

	fc.Advance(10 * time.Second)
	select {
	case <-timer.C():
		t.Fatal("stopped timer should not fire")
	default:
	}
}

func TestFakeClockConcurrentAccess(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC))

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tm := fc.NewTimer(time.Second)
			_ = fc.Now()
			<-tm.C()
		}()
	}

	for fc.ActiveTimers() < 8 {
		time.Sleep(time.Millisecond)
	}
	fc.Advance(2 * time.Second)
	wg.Wait()
}

func TestFakeClockLargeAdvanceCoalescesTicker(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	ticker := fc.NewTicker(5 * time.Second)
	defer ticker.Stop()

	// Advancing 31 days across a 5-second ticker delivers one coalesced tick
	// and realigns the next tick strictly past the new time without looping
	// over hundreds of thousands of intermediate ticks.
	fc.Advance(31 * 24 * time.Hour)

	select {
	case ts := <-ticker.C():
		if !ts.Equal(start.Add(5 * time.Second)) {
			t.Fatalf("coalesced tick ts = %v, want %v", ts, start.Add(5*time.Second))
		}
	default:
		t.Fatal("expected coalesced tick after 31-day advance")
	}

	// Next tick should be at start + 31d + 5s (not before).
	fc.Advance(4 * time.Second)
	select {
	case ts := <-ticker.C():
		t.Fatalf("ticker fired early at %v", ts)
	default:
	}

	fc.Advance(1 * time.Second)
	select {
	case ts := <-ticker.C():
		want := start.Add(31*24*time.Hour + 5*time.Second)
		if !ts.Equal(want) {
			t.Fatalf("next tick ts = %v, want %v", ts, want)
		}
	default:
		t.Fatal("expected ticker to fire at 31d + 5s")
	}
}
