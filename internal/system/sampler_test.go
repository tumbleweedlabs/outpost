package system

import (
	"context"
	"errors"
	"math"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

func TestSamplerWraparoundAt1440Readings(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	sampler := NewSampler(SamplerOptions{
		Clock:     fc,
		StartedAt: start,
		ProcessReader: func() (ProcessStats, error) {
			return ProcessStats{CPUTime: 0, RSSBytes: 1024, NumCPU: 1}, nil
		},
		RuntimeReader: func() RuntimeStats {
			return RuntimeStats{HeapAllocBytes: 512, Goroutines: 10}
		},
		DiskReader: func() DiskStats {
			return DiskStats{
				DatabaseBytes: 2048,
				BackupsBytes:  4096,
				LocalStorage:  LocalStorageSpace{Available: true, FreeBytes: 9000, TotalBytes: 10000},
			}
		},
	})

	if _, ok := sampler.Latest(); ok {
		t.Fatal("expected Latest() == false before any reading")
	}

	// Capture 1,440 readings (fills capacity exactly without wrapping).
	for i := 0; i < DefaultSamplerCapacity; i++ {
		if i > 0 {
			fc.Advance(time.Minute)
		}
		sampler.SampleNow()
	}

	snap := sampler.Snapshot(0)
	if snap.Capacity != DefaultSamplerCapacity {
		t.Fatalf("capacity = %d, want %d", snap.Capacity, DefaultSamplerCapacity)
	}
	if len(snap.Readings) != DefaultSamplerCapacity {
		t.Fatalf("len(readings) = %d, want %d", len(snap.Readings), DefaultSamplerCapacity)
	}
	if snap.Readings[0].Seq != 1 || snap.Readings[len(snap.Readings)-1].Seq != DefaultSamplerCapacity {
		t.Fatalf("seq range = [%d..%d], want [1..%d]", snap.Readings[0].Seq, snap.Readings[len(snap.Readings)-1].Seq, DefaultSamplerCapacity)
	}

	// Capture 100 more readings to verify wraparound evicts the oldest 100 in order.
	const extra = 100
	for i := 0; i < extra; i++ {
		fc.Advance(time.Minute)
		sampler.SampleNow()
	}

	wrapped := sampler.Snapshot(0)
	if len(wrapped.Readings) != DefaultSamplerCapacity {
		t.Fatalf("wrapped len = %d, want %d", len(wrapped.Readings), DefaultSamplerCapacity)
	}
	wantFirstSeq := int64(extra + 1)
	wantLastSeq := int64(DefaultSamplerCapacity + extra)
	if wrapped.Readings[0].Seq != wantFirstSeq || wrapped.Readings[len(wrapped.Readings)-1].Seq != wantLastSeq {
		t.Fatalf("wrapped seq range = [%d..%d], want [%d..%d]", wrapped.Readings[0].Seq, wrapped.Readings[len(wrapped.Readings)-1].Seq, wantFirstSeq, wantLastSeq)
	}
	if wrapped.LatestSeq != wantLastSeq {
		t.Fatalf("LatestSeq = %d, want %d", wrapped.LatestSeq, wantLastSeq)
	}
	for i := 1; i < len(wrapped.Readings); i++ {
		prev, cur := wrapped.Readings[i-1], wrapped.Readings[i]
		if cur.Seq != prev.Seq+1 {
			t.Fatalf("non-contiguous seq at %d: %d -> %d", i, prev.Seq, cur.Seq)
		}
		if !cur.RecordedAt.After(prev.RecordedAt) {
			t.Fatalf("non-monotonic timestamp at %d: %v -> %v", i, prev.RecordedAt, cur.RecordedAt)
		}
	}

	latest, ok := sampler.Latest()
	if !ok || latest.Seq != wantLastSeq {
		t.Fatalf("Latest() = (%+v, %v), want seq %d", latest, ok, wantLastSeq)
	}

	// Verify sinceSeq filtering returns only strictly newer readings.
	tail := sampler.Snapshot(wantLastSeq - 5)
	if len(tail.Readings) != 5 || tail.Readings[0].Seq != wantLastSeq-4 || tail.Readings[4].Seq != wantLastSeq {
		t.Fatalf("sinceSeq tail = %+v, want 5 newest readings", tail.Readings)
	}
}

func TestSamplerRateMathsAndClamping(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	counters := NewCounters()

	var curCPU time.Duration
	var curRSS int64 = 50 << 20
	numCPU := 2
	var procErr error

	sampler := NewSampler(SamplerOptions{
		Clock:     fc,
		StartedAt: start,
		Counters:  counters,
		ProcessReader: func() (ProcessStats, error) {
			if procErr != nil {
				return ProcessStats{}, procErr
			}
			return ProcessStats{CPUTime: curCPU, RSSBytes: curRSS, NumCPU: numCPU}, nil
		},
		RuntimeReader: func() RuntimeStats {
			return RuntimeStats{HeapAllocBytes: 12 << 20, Goroutines: 42}
		},
		DiskReader: func() DiskStats {
			return DiskStats{
				DatabaseBytes: 8 << 20,
				BackupsBytes:  16 << 20,
				LocalStorage:  LocalStorageSpace{Available: true, FreeBytes: 100 << 30, TotalBytes: 200 << 30},
			}
		},
	})

	// 1. Start-up reading: point-in-time values present, rates & interval are 0.
	r1 := sampler.SampleNow()
	if r1.Seq != 1 || r1.IntervalSeconds != 0 || r1.CPUPercent != 0 || r1.UptimeSeconds != 0 {
		t.Fatalf("start-up reading = %+v", r1)
	}
	if r1.RSSBytes != 50<<20 || r1.HeapAllocBytes != 12<<20 || r1.Goroutines != 42 {
		t.Fatalf("start-up memory/goroutines = %+v", r1)
	}
	if r1.DatabaseBytes != 8<<20 || r1.BackupsBytes != 16<<20 || !r1.LocalStorageAvailable || r1.LocalFreeBytes != 100<<30 {
		t.Fatalf("start-up disk = %+v", r1)
	}

	// 2. Normal 1-minute interval: 12s CPU across 2 CPUs = 10% CPU; 30 requests; bytes; sync items.
	fc.Advance(time.Minute)
	curCPU = 12 * time.Second
	curRSS = 54 << 20
	for range 20 {
		counters.RecordRequestStatus(200)
	}
	for range 3 {
		counters.RecordRequestStatus(304)
	}
	for range 5 {
		counters.RecordRequestStatus(404)
	}
	for range 2 {
		counters.RecordRequestStatus(500)
	}
	counters.AddBytesIn(6000)
	counters.AddBytesOut(24000)
	counters.AddSyncItems(SyncPillarMail, 10)
	counters.AddSyncItems(SyncPillarCalendar, 5)
	counters.AddSyncItems(SyncPillarContacts, 3)
	counters.AddSyncErrors(1)

	r2 := sampler.SampleNow()
	if r2.Seq != 2 || r2.IntervalSeconds != 60 || r2.UptimeSeconds != 60 {
		t.Fatalf("r2 timing = %+v", r2)
	}
	if r2.CPUPercent != 10 {
		t.Fatalf("r2 CPUPercent = %v, want 10", r2.CPUPercent)
	}
	if r2.Requests2xx != 20 || r2.Requests3xx != 3 || r2.Requests4xx != 5 || r2.Requests5xx != 2 || r2.RequestsOther != 0 {
		t.Fatalf("r2 request classes = %+v", r2)
	}
	if r2.RequestsPerMin != 30 {
		t.Fatalf("r2 RequestsPerMin = %v, want 30", r2.RequestsPerMin)
	}
	if r2.BytesIn != 6000 || r2.BytesOut != 24000 || r2.BytesInPerMin != 6000 || r2.BytesOutPerMin != 24000 {
		t.Fatalf("r2 bandwidth = %+v", r2)
	}
	if r2.SyncMailItems != 10 || r2.SyncCalendarItems != 5 || r2.SyncContactsItems != 3 || r2.SyncItems != 18 || r2.SyncErrors != 1 || r2.SyncItemsPerMin != 18 {
		t.Fatalf("r2 sync = %+v", r2)
	}

	// 3. 5-minute jump (dt = 300s): 150 requests => 30 req/min; 60s CPU on 2 CPUs => 10% CPU.
	fc.Advance(5 * time.Minute)
	curCPU += 60 * time.Second
	for range 150 {
		counters.RecordRequestStatus(201)
	}
	counters.AddBytesIn(15000)
	counters.AddBytesOut(30000)
	counters.AddSyncItems(SyncPillarMail, 25)

	r3 := sampler.SampleNow()
	if r3.IntervalSeconds != 300 || r3.UptimeSeconds != 360 {
		t.Fatalf("r3 timing = %+v", r3)
	}
	if r3.CPUPercent != 10 {
		t.Fatalf("r3 CPUPercent = %v, want 10", r3.CPUPercent)
	}
	if r3.RequestsPerMin != 30 || r3.BytesInPerMin != 3000 || r3.BytesOutPerMin != 6000 || r3.SyncItemsPerMin != 5 {
		t.Fatalf("r3 rates = %+v", r3)
	}

	// 4. CPU saturation clamps at 100%, and running totals accumulate monotonically.
	fc.Advance(time.Minute)
	curCPU += 5 * time.Minute // exceeds 60s * 2 CPUs
	r4 := sampler.SampleNow()
	if r4.CPUPercent != 100 {
		t.Fatalf("saturated CPUPercent = %v, want 100", r4.CPUPercent)
	}

	// 5. Process reader error produces 0 CPU/RSS cleanly without NaN or panic,
	// and does not double the next good CPU reading (averages over the 2-minute span).
	fc.Advance(time.Minute)
	procErr = errors.New("proc unavailable")
	curCPU += 12 * time.Second
	r5 := sampler.SampleNow()
	if r5.CPUPercent != 0 || r5.RSSBytes != 0 {
		t.Fatalf("errored proc reading = %+v, want 0 CPU and 0 RSS", r5)
	}

	fc.Advance(time.Minute)
	procErr = nil
	curCPU += 12 * time.Second // total +24s over 120s across 2 CPUs => 10% (not 20%)
	r6 := sampler.SampleNow()
	if r6.CPUPercent != 10 {
		t.Fatalf("recovered CPUPercent after failed read = %v, want 10", r6.CPUPercent)
	}

	// 6. Zero elapsed time (same timestamp) produces 0 rates without division by zero.
	r7 := sampler.SampleNow()
	if r7.IntervalSeconds != 0 || r7.RequestsPerMin != 0 || r7.CPUPercent != 0 {
		t.Fatalf("zero-dt reading = %+v, want 0 rates", r7)
	}

	// 7. Initial process reader failure establishes baseline on first good read (no spike).
	initStart := time.Date(2026, 12, 1, 13, 0, 0, 0, time.UTC)
	initFC := clock.NewFake(initStart)
	firstFail := true
	initSampler := NewSampler(SamplerOptions{
		Clock:     initFC,
		StartedAt: initStart,
		ProcessReader: func() (ProcessStats, error) {
			if firstFail {
				return ProcessStats{}, errors.New("initial proc failure")
			}
			return ProcessStats{CPUTime: 500 * time.Second, RSSBytes: 32 << 20, NumCPU: 1}, nil
		},
	})
	if r := initSampler.SampleNow(); r.CPUPercent != 0 {
		t.Fatalf("initial failed reading cpu = %v, want 0", r.CPUPercent)
	}
	initFC.Advance(time.Minute)
	firstFail = false
	if r := initSampler.SampleNow(); r.CPUPercent != 0 || r.RSSBytes != 32<<20 {
		t.Fatalf("first good reading after initial failure = %+v, want cpu=0 baseline and rss=32MiB", r)
	}

	totals := sampler.Totals()
	if totals.Requests2xx != 170 || totals.Requests3xx != 3 || totals.Requests4xx != 5 || totals.Requests5xx != 2 {
		t.Fatalf("totals requests = %+v", totals)
	}
	if totals.BytesIn != 21000 || totals.BytesOut != 54000 {
		t.Fatalf("totals bytes = %+v", totals)
	}
	if totals.SyncMailItems != 35 || totals.SyncCalendarItems != 5 || totals.SyncContactsItems != 3 || totals.SyncItems != 43 || totals.SyncErrors != 1 {
		t.Fatalf("totals sync = %+v", totals)
	}
	if totals.CPUTimeSeconds <= 0 {
		t.Fatalf("totals CPUTimeSeconds = %v, want > 0", totals.CPUTimeSeconds)
	}
}

func TestSamplerClockLoopStartAndStop(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)

	readingCh := make(chan Reading, 4)
	var tickCount atomic.Int64
	tickDone := make(chan struct{}, 4)

	sampler := NewSampler(SamplerOptions{
		Clock:     fc,
		StartedAt: start,
		OnReading: func(r Reading) {
			readingCh <- r
		},
		OnTick: func(context.Context) {
			tickCount.Add(1)
			tickDone <- struct{}{}
		},
	})

	sampler.Start()
	defer sampler.Stop()

	// Start-up reading is emitted synchronously during Start() with no OnTick call.
	r1 := <-readingCh
	if r1.Seq != 1 {
		t.Fatalf("start-up seq = %d, want 1", r1.Seq)
	}
	if tickCount.Load() != 0 {
		t.Fatalf("OnTick called on start-up: %d", tickCount.Load())
	}

	// Advancing one minute produces seq=2 and invokes OnTick.
	fc.Advance(time.Minute)
	r2 := <-readingCh
	<-tickDone
	if r2.Seq != 2 || r2.IntervalSeconds != 60 {
		t.Fatalf("tick 1 reading = %+v, want seq 2 / 60s", r2)
	}

	// Advancing 5 minutes delivers one tick (per FakeClock semantics) with dt=300s.
	fc.Advance(5 * time.Minute)
	r3 := <-readingCh
	<-tickDone
	if r3.Seq != 3 || r3.IntervalSeconds != 300 {
		t.Fatalf("5-minute jump reading = %+v, want seq 3 / 300s", r3)
	}

	// Stop is idempotent and stops background ticks.
	sampler.Stop()
	sampler.Stop()
	if fc.ActiveTimers() != 0 {
		t.Fatalf("expected 0 active timers after Stop, got %d", fc.ActiveTimers())
	}
}

func TestSamplerSlowOnTickDoesNotStallReadings(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)

	readingCh := make(chan Reading, 4)
	tickEntered := make(chan struct{}, 4)
	tickRelease := make(chan struct{})
	var tickCalls atomic.Int64

	sampler := NewSampler(SamplerOptions{
		Clock:     fc,
		StartedAt: start,
		OnReading: func(r Reading) {
			readingCh <- r
		},
		OnTick: func(ctx context.Context) {
			tickCalls.Add(1)
			tickEntered <- struct{}{}
			select {
			case <-tickRelease:
			case <-ctx.Done():
			}
		},
	})

	sampler.Start()
	defer sampler.Stop()
	<-readingCh // seq=1

	// Minute 1 starts a blocked OnTick callback.
	fc.Advance(time.Minute)
	r2 := <-readingCh
	<-tickEntered
	if r2.Seq != 2 {
		t.Fatalf("r2 seq = %d, want 2", r2.Seq)
	}

	// Minute 2 still delivers seq=3 on time without waiting for the blocked OnTick
	// and skips launching a second overlapping OnTick.
	fc.Advance(time.Minute)
	r3 := <-readingCh
	if r3.Seq != 3 || r3.IntervalSeconds != 60 {
		t.Fatalf("r3 = %+v, want seq 3 / 60s while OnTick is blocked", r3)
	}
	if got := tickCalls.Load(); got != 1 {
		t.Fatalf("tickCalls = %d, want 1 (overlapping OnTick must be skipped)", got)
	}

	close(tickRelease)
	sampler.Stop()
}

func TestParsePSRSS(t *testing.T) {
	t.Parallel()

	rss, ok := parsePSRSS("  24576 \n")
	if !ok || rss != 24576*1024 {
		t.Fatalf("parsePSRSS = (%d, %v), want (%d, true)", rss, ok, 24576*1024)
	}
	if _, ok := parsePSRSS(""); ok {
		t.Fatal("expected empty ps output to fail")
	}
	if _, ok := parsePSRSS("-10"); ok {
		t.Fatal("expected negative ps output to fail")
	}
	if _, ok := parsePSRSS("not-a-number"); ok {
		t.Fatal("expected non-numeric ps output to fail")
	}
	overflow, ok := parsePSRSS("9223372036854775807")
	if !ok || overflow != math.MaxInt64 {
		t.Fatalf("parsePSRSS overflow = (%d, %v), want (MaxInt64, true)", overflow, ok)
	}
}

func TestParseProcStatmRSS(t *testing.T) {
	t.Parallel()

	rss, ok := parseProcStatmRSS("12345 1024 500 100 0 800 0\n", 4096)
	if !ok || rss != 1024*4096 {
		t.Fatalf("parseProcStatmRSS = (%d, %v), want (%d, true)", rss, ok, 1024*4096)
	}
	if _, ok := parseProcStatmRSS("only-one-field", 4096); ok {
		t.Fatal("expected single field to fail")
	}
	if _, ok := parseProcStatmRSS("100 -5 0", 4096); ok {
		t.Fatal("expected negative resident pages to fail")
	}
	if _, ok := parseProcStatmRSS("100 200", 0); ok {
		t.Fatal("expected zero page size to fail")
	}
	overflow, ok := parseProcStatmRSS("100 9223372036854775807", 4096)
	if !ok || overflow != math.MaxInt64 {
		t.Fatalf("overflow clamp = (%d, %v), want (MaxInt64, true)", overflow, ok)
	}
}

func TestDefaultProcessReaderSmoke(t *testing.T) {
	t.Parallel()

	stats, err := defaultProcessReader()
	if err != nil {
		t.Fatalf("defaultProcessReader() error = %v", err)
	}
	if stats.RSSBytes <= 0 {
		t.Fatalf("expected positive RSSBytes from defaultProcessReader, got %+v", stats)
	}
	if stats.NumCPU <= 0 {
		t.Fatalf("expected positive NumCPU from defaultProcessReader, got %+v", stats)
	}
	if stats.CPUTime < 0 {
		t.Fatalf("expected non-negative CPUTime, got %+v", stats)
	}
}
