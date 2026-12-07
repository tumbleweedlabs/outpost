package clock

import (
	"sync"
	"time"
)

// Timer represents a single scheduled event.
type Timer interface {
	C() <-chan time.Time
	Stop() bool
	Reset(d time.Duration) bool
}

// Ticker represents a periodic event source.
type Ticker interface {
	C() <-chan time.Time
	Stop()
	Reset(d time.Duration)
}

// Clock provides current time and timer/ticker primitives so production and
// tests share one deterministic time seam without sleeping.
type Clock interface {
	Now() time.Time
	NewTimer(d time.Duration) Timer
	NewTicker(d time.Duration) Ticker
	After(d time.Duration) <-chan time.Time
}

// RealClock delegates directly to Go's time package.
type RealClock struct{}

func (RealClock) Now() time.Time                         { return time.Now().UTC() }
func (RealClock) NewTimer(d time.Duration) Timer         { return &realTimer{t: time.NewTimer(d)} }
func (RealClock) NewTicker(d time.Duration) Ticker       { return &realTicker{t: time.NewTicker(d)} }
func (RealClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

type realTimer struct{ t *time.Timer }

func (r *realTimer) C() <-chan time.Time        { return r.t.C }
func (r *realTimer) Stop() bool                 { return r.t.Stop() }
func (r *realTimer) Reset(d time.Duration) bool { return r.t.Reset(d) }

type realTicker struct{ t *time.Ticker }

func (r *realTicker) C() <-chan time.Time   { return r.t.C }
func (r *realTicker) Stop()                 { r.t.Stop() }
func (r *realTicker) Reset(d time.Duration) { r.t.Reset(d) }

// FakeClock is a thread-safe deterministic Clock for parallel tests.
type FakeClock struct {
	mu      sync.Mutex
	now     time.Time
	entries []*fakeEntry
	nextID  uint64
}

type fakeEntry struct {
	id       uint64
	deadline time.Time
	period   time.Duration // 0 for one-shot timer, >0 for ticker
	active   bool
	ch       chan time.Time
}

// NewFake creates a FakeClock starting at start (UTC). If start is zero, a
// fixed canonical timestamp is used.
func NewFake(start time.Time) *FakeClock {
	if start.IsZero() {
		start = time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	}
	return &FakeClock{now: start.UTC()}
}

func (f *FakeClock) Now() time.Time {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.now
}

// Advance moves the clock forward by d, firing all due timers and tickers in
// chronological order up to the new time. Tickers fire at most once per Advance
// call, matching time.Ticker's drop-on-slow-receiver behavior.
func (f *FakeClock) Advance(d time.Duration) {
	if d <= 0 {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.advanceLocked(f.now.Add(d))
}

// Set moves the clock to t (UTC). If t is after the current time, due timers
// and tickers fire in chronological order.
func (f *FakeClock) Set(t time.Time) {
	t = t.UTC()
	f.mu.Lock()
	defer f.mu.Unlock()
	if t.After(f.now) {
		f.advanceLocked(t)
		return
	}
	f.now = t
}

// ActiveTimers returns the number of active timers and tickers currently
// registered on the FakeClock.
func (f *FakeClock) ActiveTimers() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, e := range f.entries {
		if e.active {
			count++
		}
	}
	return count
}

func (f *FakeClock) advanceLocked(target time.Time) {
	for {
		var earliest *fakeEntry
		for _, e := range f.entries {
			if !e.active || e.deadline.After(target) {
				continue
			}
			if earliest == nil || e.deadline.Before(earliest.deadline) ||
				(e.deadline.Equal(earliest.deadline) && e.id < earliest.id) {
				earliest = e
			}
		}
		if earliest == nil {
			break
		}

		f.now = earliest.deadline
		fireTime := earliest.deadline
		if earliest.period > 0 {
			// Advance past target in O(1) so large clock jumps (e.g., 31 days
			// with a 5s ticker) do not spin hundreds of thousands of times
			// dropping ticks onto a 1-buffered channel.
			for !earliest.deadline.After(target) {
				remaining := target.Sub(earliest.deadline)
				fullSteps := remaining / earliest.period
				if fullSteps > 0 {
					earliest.deadline = earliest.deadline.Add(fullSteps * earliest.period)
				}
				if !earliest.deadline.After(target) {
					earliest.deadline = earliest.deadline.Add(earliest.period)
				}
			}
		} else {
			earliest.active = false
		}

		// Non-blocking send matches Go's time.Timer and time.Ticker channels.
		select {
		case earliest.ch <- fireTime:
		default:
		}
	}
	f.now = target
	f.compactLocked()
}

func (f *FakeClock) compactLocked() {
	n := 0
	for _, e := range f.entries {
		if e.active {
			f.entries[n] = e
			n++
		}
	}
	for i := n; i < len(f.entries); i++ {
		f.entries[i] = nil
	}
	f.entries = f.entries[:n]
}

func (f *FakeClock) NewTimer(d time.Duration) Timer {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextID++
	e := &fakeEntry{
		id: f.nextID,
		ch: make(chan time.Time, 1),
	}
	if d <= 0 {
		e.active = false
		e.ch <- f.now
	} else {
		e.deadline = f.now.Add(d)
		e.active = true
		f.entries = append(f.entries, e)
	}
	return &fakeTimer{clock: f, entry: e}
}

func (f *FakeClock) NewTicker(d time.Duration) Ticker {
	if d <= 0 {
		panic("clock: non-positive interval for NewTicker")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextID++
	e := &fakeEntry{
		id:       f.nextID,
		deadline: f.now.Add(d),
		period:   d,
		active:   true,
		ch:       make(chan time.Time, 1),
	}
	f.entries = append(f.entries, e)
	return &fakeTicker{clock: f, entry: e}
}

func (f *FakeClock) After(d time.Duration) <-chan time.Time {
	return f.NewTimer(d).C()
}

type fakeTimer struct {
	clock *FakeClock
	entry *fakeEntry
}

func (t *fakeTimer) C() <-chan time.Time { return t.entry.ch }

func (t *fakeTimer) Stop() bool {
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	wasActive := t.entry.active
	t.entry.active = false
	return wasActive
}

func (t *fakeTimer) Reset(d time.Duration) bool {
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	wasActive := t.entry.active
	if d <= 0 {
		t.entry.active = false
		select {
		case t.entry.ch <- t.clock.now:
		default:
		}
		return wasActive
	}
	t.entry.deadline = t.clock.now.Add(d)
	if !t.entry.active {
		t.entry.active = true
		t.clock.entries = append(t.clock.entries, t.entry)
	}
	return wasActive
}

type fakeTicker struct {
	clock *FakeClock
	entry *fakeEntry
}

func (t *fakeTicker) C() <-chan time.Time { return t.entry.ch }

func (t *fakeTicker) Stop() {
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	t.entry.active = false
}

func (t *fakeTicker) Reset(d time.Duration) {
	if d <= 0 {
		panic("clock: non-positive interval for Ticker.Reset")
	}
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	t.entry.period = d
	t.entry.deadline = t.clock.now.Add(d)
	if !t.entry.active {
		t.entry.active = true
		t.clock.entries = append(t.clock.entries, t.entry)
	}
}
