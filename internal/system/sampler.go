package system

import (
	"context"
	"math"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	// DefaultSamplerCapacity holds 24 hours of 1-minute readings (24 * 60 = 1,440).
	DefaultSamplerCapacity = 1440
	// DefaultSamplerInterval is the cadence between periodic monitoring readings.
	DefaultSamplerInterval = time.Minute
)

// SyncPillar identifies which background sync worker processed items.
// It is a closed, low-cardinality enum — never a User, Workspace, or account ID.
type SyncPillar string

const (
	SyncPillarMail     SyncPillar = "mail"
	SyncPillarCalendar SyncPillar = "calendar"
	SyncPillarContacts SyncPillar = "contacts"
)

// RuntimeStats holds Go runtime memory and goroutine counts.
type RuntimeStats struct {
	HeapAllocBytes int64
	Goroutines     int
}

// RuntimeReader reads Go runtime memory and goroutine counts.
type RuntimeReader func() RuntimeStats

// DiskStats holds database size, backup-folder size, and local filesystem space.
type DiskStats struct {
	DatabaseBytes int64
	BackupsBytes  int64
	LocalStorage  LocalStorageSpace
}

// DiskReader reads database size, backup-folder size, and local filesystem space.
type DiskReader func() DiskStats

// Counters accumulates strictly aggregate, monotonic Instance-level HTTP and
// background sync counters in memory. It never records client addresses,
// request paths, User IDs, or Workspace identifiers.
type Counters struct {
	requests2xx       atomic.Int64
	requests3xx       atomic.Int64
	requests4xx       atomic.Int64
	requests5xx       atomic.Int64
	requestsOther     atomic.Int64
	bytesIn           atomic.Int64
	bytesOut          atomic.Int64
	syncMailItems     atomic.Int64
	syncCalendarItems atomic.Int64
	syncContactsItems atomic.Int64
	syncErrors        atomic.Int64
}

// NewCounters creates a fresh set of zero-initialized aggregate counters.
func NewCounters() *Counters {
	return &Counters{}
}

// RecordRequestStatus increments the counter for the HTTP status class of code.
func (c *Counters) RecordRequestStatus(code int) {
	if c == nil {
		return
	}
	switch {
	case code >= 200 && code < 300:
		c.requests2xx.Add(1)
	case code >= 300 && code < 400:
		c.requests3xx.Add(1)
	case code >= 400 && code < 500:
		c.requests4xx.Add(1)
	case code >= 500 && code < 600:
		c.requests5xx.Add(1)
	default:
		c.requestsOther.Add(1)
	}
}

// AddBytesIn adds n received HTTP request body bytes to the running total.
func (c *Counters) AddBytesIn(n int64) {
	if c == nil || n <= 0 {
		return
	}
	c.bytesIn.Add(n)
}

// AddBytesOut adds n written HTTP response body bytes to the running total.
func (c *Counters) AddBytesOut(n int64) {
	if c == nil || n <= 0 {
		return
	}
	c.bytesOut.Add(n)
}

// AddSyncItems records n background sync items processed for pillar.
func (c *Counters) AddSyncItems(pillar SyncPillar, n int64) {
	if c == nil || n <= 0 {
		return
	}
	switch pillar {
	case SyncPillarMail:
		c.syncMailItems.Add(n)
	case SyncPillarCalendar:
		c.syncCalendarItems.Add(n)
	case SyncPillarContacts:
		c.syncContactsItems.Add(n)
	}
}

// AddSyncErrors records n failed background sync operations.
func (c *Counters) AddSyncErrors(n int64) {
	if c == nil || n <= 0 {
		return
	}
	c.syncErrors.Add(n)
}

// Snapshot returns a point-in-time copy of all monotonic counters.
func (c *Counters) Snapshot() Totals {
	if c == nil {
		return Totals{}
	}
	mail := c.syncMailItems.Load()
	cal := c.syncCalendarItems.Load()
	contacts := c.syncContactsItems.Load()
	return Totals{
		Requests2xx:       c.requests2xx.Load(),
		Requests3xx:       c.requests3xx.Load(),
		Requests4xx:       c.requests4xx.Load(),
		Requests5xx:       c.requests5xx.Load(),
		RequestsOther:     c.requestsOther.Load(),
		BytesIn:           c.bytesIn.Load(),
		BytesOut:          c.bytesOut.Load(),
		SyncMailItems:     mail,
		SyncCalendarItems: cal,
		SyncContactsItems: contacts,
		SyncItems:         mail + cal + contacts,
		SyncErrors:        c.syncErrors.Load(),
	}
}

// Totals holds monotonic running totals accumulated since Instance start-up.
// All fields are aggregate totals only and never include client addresses,
// request paths, User IDs, or Workspace identifiers.
type Totals struct {
	Requests2xx       int64   `json:"requests_2xx" minimum:"0" doc:"Total HTTP 2xx responses since start-up."`
	Requests3xx       int64   `json:"requests_3xx" minimum:"0" doc:"Total HTTP 3xx responses since start-up."`
	Requests4xx       int64   `json:"requests_4xx" minimum:"0" doc:"Total HTTP 4xx responses since start-up."`
	Requests5xx       int64   `json:"requests_5xx" minimum:"0" doc:"Total HTTP 5xx responses since start-up."`
	RequestsOther     int64   `json:"requests_other" minimum:"0" doc:"Total HTTP responses outside 2xx–5xx since start-up."`
	BytesIn           int64   `json:"bytes_in" minimum:"0" doc:"Total HTTP request body bytes received since start-up."`
	BytesOut          int64   `json:"bytes_out" minimum:"0" doc:"Total HTTP response body bytes sent since start-up."`
	SyncMailItems     int64   `json:"sync_mail_items" minimum:"0" doc:"Total Mail items processed by background sync since start-up."`
	SyncCalendarItems int64   `json:"sync_calendar_items" minimum:"0" doc:"Total Calendar items processed by background sync since start-up."`
	SyncContactsItems int64   `json:"sync_contacts_items" minimum:"0" doc:"Total Contacts items processed by background sync since start-up."`
	SyncItems         int64   `json:"sync_items" minimum:"0" doc:"Total background sync items processed across Mail, Calendar, and Contacts since start-up."`
	SyncErrors        int64   `json:"sync_errors" minimum:"0" doc:"Total background sync errors recorded since start-up."`
	CPUTimeSeconds    float64 `json:"cpu_time_seconds" minimum:"0" doc:"Cumulative process CPU time (user + system) in seconds as of the latest reading."`
}

// Reading is a single point-in-time and interval-rate monitoring sample held in
// the fixed-capacity 24-hour in-memory ring buffer. Every field is an aggregate
// total, gauge, or rate — never a client address, path, or per-User record.
type Reading struct {
	Seq                   int64     `json:"seq" minimum:"1" doc:"Monotonic in-memory reading sequence number since Instance start-up (starts at 1 for the start-up reading)."`
	RecordedAt            time.Time `json:"recorded_at" doc:"Timestamp when this reading was captured (UTC RFC 3339)."`
	IntervalSeconds       float64   `json:"interval_seconds" minimum:"0" doc:"Elapsed wall-clock seconds since the previous reading (0 for the start-up reading)."`
	UptimeSeconds         int64     `json:"uptime_seconds" minimum:"0" doc:"Elapsed Instance uptime in whole seconds."`
	CPUPercent            float64   `json:"cpu_percent" minimum:"0" maximum:"100" doc:"Average process processor utilization over the interval normalized to total logical CPUs (0–100%)."`
	RSSBytes              int64     `json:"rss_bytes" minimum:"0" doc:"Process resident memory size in bytes."`
	HeapAllocBytes        int64     `json:"heap_alloc_bytes" minimum:"0" doc:"Allocated Go heap memory in bytes."`
	Goroutines            int       `json:"goroutines" minimum:"0" doc:"Live Go goroutine count."`
	DatabaseBytes         int64     `json:"database_bytes" minimum:"0" doc:"On-disk size in bytes of the SQLite database including WAL and SHM files."`
	BackupsBytes          int64     `json:"backups_bytes" minimum:"0" doc:"Total on-disk size in bytes of files inside the backups directory."`
	LocalStorageAvailable bool      `json:"local_storage_available" doc:"True when local filesystem free-space stats could be read."`
	LocalFreeBytes        int64     `json:"local_free_bytes" minimum:"0" doc:"Free bytes available on local storage."`
	LocalTotalBytes       int64     `json:"local_total_bytes" minimum:"0" doc:"Total capacity in bytes of local storage."`
	BytesIn               int64     `json:"bytes_in" minimum:"0" doc:"HTTP request body bytes received during this interval."`
	BytesOut              int64     `json:"bytes_out" minimum:"0" doc:"HTTP response body bytes sent during this interval."`
	BytesInPerMin         float64   `json:"bytes_in_per_min" minimum:"0" doc:"HTTP ingress rate in bytes per minute over this interval."`
	BytesOutPerMin        float64   `json:"bytes_out_per_min" minimum:"0" doc:"HTTP egress rate in bytes per minute over this interval."`
	Requests2xx           int64     `json:"requests_2xx" minimum:"0" doc:"HTTP 2xx responses during this interval."`
	Requests3xx           int64     `json:"requests_3xx" minimum:"0" doc:"HTTP 3xx responses during this interval."`
	Requests4xx           int64     `json:"requests_4xx" minimum:"0" doc:"HTTP 4xx responses during this interval."`
	Requests5xx           int64     `json:"requests_5xx" minimum:"0" doc:"HTTP 5xx responses during this interval."`
	RequestsOther         int64     `json:"requests_other" minimum:"0" doc:"HTTP responses outside 2xx–5xx during this interval."`
	RequestsPerMin        float64   `json:"requests_per_min" minimum:"0" doc:"Total HTTP request rate in requests per minute over this interval."`
	SyncMailItems         int64     `json:"sync_mail_items" minimum:"0" doc:"Background Mail sync items processed during this interval."`
	SyncCalendarItems     int64     `json:"sync_calendar_items" minimum:"0" doc:"Background Calendar sync items processed during this interval."`
	SyncContactsItems     int64     `json:"sync_contacts_items" minimum:"0" doc:"Background Contacts sync items processed during this interval."`
	SyncItems             int64     `json:"sync_items" minimum:"0" doc:"Total background sync items processed during this interval."`
	SyncErrors            int64     `json:"sync_errors" minimum:"0" doc:"Background sync errors recorded during this interval."`
	SyncItemsPerMin       float64   `json:"sync_items_per_min" minimum:"0" doc:"Background sync throughput in items per minute over this interval."`
}

// ReadingsSnapshot is the consistent point-in-time snapshot returned by
// Sampler.Snapshot.
type ReadingsSnapshot struct {
	Readings        []Reading
	Capacity        int
	IntervalSeconds int
	StartedAt       time.Time
	LatestSeq       int64
	Totals          Totals
}

// SamplerOptions configures an in-memory monitoring Sampler.
type SamplerOptions struct {
	Clock         clock.Clock
	StartedAt     time.Time
	Interval      time.Duration
	Capacity      int
	Counters      *Counters
	ProcessReader ProcessReader
	RuntimeReader RuntimeReader
	DiskReader    DiskReader
	// OnReading is invoked synchronously after each reading is appended to the
	// ring buffer (both the start-up reading and every periodic tick).
	OnReading func(Reading)
	// OnTick is invoked after OnReading on every periodic tick (not on the
	// start-up reading), allowing the Instance to publish a fresh system.overview
	// snapshot when Admin stream subscribers are connected.
	OnTick func(context.Context)
}

// Sampler periodically captures Instance monitoring readings into a fixed-size
// in-memory ring buffer (default 1,440 readings = 24 hours at 1-minute cadence).
// Nothing is ever written to SQLite.
//
// Downstream consumers (the REST endpoint, the Admin event stream, and the
// Prometheus /metrics exporter) read point-in-time gauges via Latest() and
// monotonic counters via Totals().
type Sampler struct {
	clock     clock.Clock
	startedAt time.Time
	interval  time.Duration
	capacity  int
	counters  *Counters
	onReading func(Reading)
	onTick    func(context.Context)

	mu            sync.RWMutex
	processReader ProcessReader
	runtimeReader RuntimeReader
	diskReader    DiskReader

	buf          []Reading
	head         int
	count        int
	latestSeq    int64
	hasPrev      bool
	prevTime     time.Time
	hasPrevCPU   bool
	prevCPUTime  time.Time
	prevCPU      time.Duration
	prevTotals   Totals
	lastCPU      time.Duration

	runMu        sync.Mutex
	started      bool
	stopped      bool
	cancel       context.CancelFunc
	done         chan struct{}
	tickInFlight atomic.Bool
	tickWG       sync.WaitGroup
}

// NewSampler creates a stopped monitoring Sampler. Call Start to record the
// initial start-up reading and begin periodic sampling.
func NewSampler(opts SamplerOptions) *Sampler {
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	startedAt := opts.StartedAt
	if startedAt.IsZero() {
		startedAt = clk.Now()
	}
	interval := opts.Interval
	if interval <= 0 {
		interval = DefaultSamplerInterval
	}
	capacity := opts.Capacity
	if capacity <= 0 {
		capacity = DefaultSamplerCapacity
	}
	counters := opts.Counters
	if counters == nil {
		counters = NewCounters()
	}
	procReader := opts.ProcessReader
	if procReader == nil {
		procReader = defaultProcessReader
	}
	rtReader := opts.RuntimeReader
	if rtReader == nil {
		rtReader = defaultRuntimeReader
	}
	diskReader := opts.DiskReader
	if diskReader == nil {
		diskReader = func() DiskStats { return DiskStats{} }
	}
	return &Sampler{
		clock:         clk,
		startedAt:     startedAt.UTC(),
		interval:      interval,
		capacity:      capacity,
		counters:      counters,
		onReading:     opts.OnReading,
		onTick:        opts.OnTick,
		processReader: procReader,
		runtimeReader: rtReader,
		diskReader:    diskReader,
		buf:           make([]Reading, capacity),
	}
}

func defaultRuntimeReader() RuntimeStats {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	return RuntimeStats{
		HeapAllocBytes: int64(min(mem.HeapAlloc, uint64(math.MaxInt64))),
		Goroutines:     runtime.NumGoroutine(),
	}
}

// Counters returns the aggregate HTTP and sync counter set observed by this Sampler.
func (s *Sampler) Counters() *Counters {
	return s.counters
}

// SetProcessReader replaces the OS process CPU/RSS reader (primarily for tests).
func (s *Sampler) SetProcessReader(fn ProcessReader) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn == nil {
		fn = defaultProcessReader
	}
	s.processReader = fn
}

// SetRuntimeReader replaces the Go runtime heap/goroutine reader (primarily for tests).
func (s *Sampler) SetRuntimeReader(fn RuntimeReader) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn == nil {
		fn = defaultRuntimeReader
	}
	s.runtimeReader = fn
}

// SetDiskReader replaces the database/backups/local-disk reader (primarily for tests).
func (s *Sampler) SetDiskReader(fn DiskReader) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn == nil {
		fn = func() DiskStats { return DiskStats{} }
	}
	s.diskReader = fn
}

// Start synchronously records the initial start-up reading, arms the periodic
// ticker on the Sampler's Clock, and launches the background sampling loop.
// Calling Start more than once or after Stop is a no-op.
func (s *Sampler) Start() {
	s.runMu.Lock()
	if s.started || s.stopped {
		s.runMu.Unlock()
		return
	}
	s.started = true
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.cancel = cancel
	s.done = done

	// Capture the start-up reading and arm the first one-shot timer synchronously
	// before returning so REST immediately returns seq=1 and FakeClock.Advance
	// fires deterministically on the very next call. Using a one-shot Timer
	// re-armed after each wake guarantees a multi-minute FakeClock jump produces
	// exactly one reading (never multiple readings from a single Advance).
	s.SampleNow()
	timer := s.clock.NewTimer(s.interval)
	s.runMu.Unlock()

	go func() {
		defer close(done)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C():
				if ctx.Err() != nil {
					return
				}
				// Re-arm before SampleNow/OnTick so that by the time any
				// OnReading subscriber observes the new reading, the next
				// interval timer is already registered on the Clock.
				timer.Reset(s.interval)
				s.SampleNow()
				if s.onTick != nil && ctx.Err() == nil && s.tickInFlight.CompareAndSwap(false, true) {
					s.tickWG.Add(1)
					go func() {
						defer s.tickWG.Done()
						defer s.tickInFlight.Store(false)
						s.onTick(ctx)
					}()
				}
			}
		}
	}()
}

// Stop halts periodic sampling and waits for both the background sampling loop
// and any in-flight OnTick callback to exit. Safe to call multiple times or
// before Start.
func (s *Sampler) Stop() {
	s.runMu.Lock()
	s.stopped = true
	cancel := s.cancel
	done := s.done
	s.runMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
	s.tickWG.Wait()
}

// SampleNow captures one monitoring reading immediately, appends it to the
// fixed-capacity ring buffer, and invokes OnReading if configured.
func (s *Sampler) SampleNow() Reading {
	s.mu.RLock()
	procReader := s.processReader
	rtReader := s.runtimeReader
	diskReader := s.diskReader
	s.mu.RUnlock()

	now := s.clock.Now().UTC()
	procStats, procErr := procReader()
	rtStats := rtReader()
	diskStats := diskReader()
	curTotals := s.counters.Snapshot()

	s.mu.Lock()
	r := s.buildReadingLocked(now, procStats, procErr, rtStats, diskStats, curTotals)
	s.appendLocked(r)
	s.mu.Unlock()

	if s.onReading != nil {
		s.onReading(r)
	}
	return r
}

func (s *Sampler) buildReadingLocked(
	now time.Time,
	proc ProcessStats,
	procErr error,
	rt RuntimeStats,
	disk DiskStats,
	cur Totals,
) Reading {
	s.latestSeq++

	uptime := now.Sub(s.startedAt)
	if uptime < 0 {
		uptime = 0
	}

	var (
		intervalSec     float64
		cpuPercent      float64
		bytesIn         int64
		bytesOut        int64
		req2xx          int64
		req3xx          int64
		req4xx          int64
		req5xx          int64
		reqOther        int64
		syncMail        int64
		syncCal         int64
		syncContacts    int64
		syncErrors      int64
		bytesInPerMin   float64
		bytesOutPerMin  float64
		requestsPerMin  float64
		syncItemsPerMin float64
	)

	// Track CPU time baseline independently from prevTime so a failed process
	// read never doubles the next CPU reading or attributes lifetime CPU to one
	// interval if the initial read failed.
	if procErr == nil && proc.CPUTime >= 0 {
		s.lastCPU = proc.CPUTime
		if s.hasPrevCPU {
			cpuDT := now.Sub(s.prevCPUTime)
			if cpuDT > 0 && proc.CPUTime >= s.prevCPU {
				cpuDelta := proc.CPUTime - s.prevCPU
				numCPU := proc.NumCPU
				if numCPU <= 0 {
					numCPU = runtime.NumCPU()
				}
				if numCPU <= 0 {
					numCPU = 1
				}
				pct := (cpuDelta.Seconds() / (cpuDT.Seconds() * float64(numCPU))) * 100.0
				cpuPercent = round2(clampFloat(pct, 0, 100))
			}
		}
		s.hasPrevCPU = true
		s.prevCPUTime = now
		s.prevCPU = proc.CPUTime
	}

	if !s.hasPrev {
		bytesIn = cur.BytesIn
		bytesOut = cur.BytesOut
		req2xx = cur.Requests2xx
		req3xx = cur.Requests3xx
		req4xx = cur.Requests4xx
		req5xx = cur.Requests5xx
		reqOther = cur.RequestsOther
		syncMail = cur.SyncMailItems
		syncCal = cur.SyncCalendarItems
		syncContacts = cur.SyncContactsItems
		syncErrors = cur.SyncErrors
		s.hasPrev = true
		s.prevTime = now
		s.prevTotals = cur
	} else {
		dt := now.Sub(s.prevTime)
		if dt > 0 {
			intervalSec = round2(dt.Seconds())
		}

		bytesIn = clampDelta(cur.BytesIn, s.prevTotals.BytesIn)
		bytesOut = clampDelta(cur.BytesOut, s.prevTotals.BytesOut)
		req2xx = clampDelta(cur.Requests2xx, s.prevTotals.Requests2xx)
		req3xx = clampDelta(cur.Requests3xx, s.prevTotals.Requests3xx)
		req4xx = clampDelta(cur.Requests4xx, s.prevTotals.Requests4xx)
		req5xx = clampDelta(cur.Requests5xx, s.prevTotals.Requests5xx)
		reqOther = clampDelta(cur.RequestsOther, s.prevTotals.RequestsOther)
		syncMail = clampDelta(cur.SyncMailItems, s.prevTotals.SyncMailItems)
		syncCal = clampDelta(cur.SyncCalendarItems, s.prevTotals.SyncCalendarItems)
		syncContacts = clampDelta(cur.SyncContactsItems, s.prevTotals.SyncContactsItems)
		syncErrors = clampDelta(cur.SyncErrors, s.prevTotals.SyncErrors)

		if dt > 0 {
			dtSec := dt.Seconds()
			totalReqs := req2xx + req3xx + req4xx + req5xx + reqOther
			totalSync := syncMail + syncCal + syncContacts
			requestsPerMin = round2(float64(totalReqs) * 60.0 / dtSec)
			bytesInPerMin = round2(float64(bytesIn) * 60.0 / dtSec)
			bytesOutPerMin = round2(float64(bytesOut) * 60.0 / dtSec)
			syncItemsPerMin = round2(float64(totalSync) * 60.0 / dtSec)
		}

		s.prevTime = now
		s.prevTotals = cur
	}

	var rssBytes int64
	if procErr == nil && proc.RSSBytes > 0 {
		rssBytes = proc.RSSBytes
	}

	return Reading{
		Seq:                   s.latestSeq,
		RecordedAt:            now,
		IntervalSeconds:       intervalSec,
		UptimeSeconds:         int64(uptime / time.Second),
		CPUPercent:            cpuPercent,
		RSSBytes:              rssBytes,
		HeapAllocBytes:        max(int64(0), rt.HeapAllocBytes),
		Goroutines:            max(0, rt.Goroutines),
		DatabaseBytes:         max(int64(0), disk.DatabaseBytes),
		BackupsBytes:          max(int64(0), disk.BackupsBytes),
		LocalStorageAvailable: disk.LocalStorage.Available,
		LocalFreeBytes:        max(int64(0), disk.LocalStorage.FreeBytes),
		LocalTotalBytes:       max(int64(0), disk.LocalStorage.TotalBytes),
		BytesIn:               bytesIn,
		BytesOut:              bytesOut,
		BytesInPerMin:         bytesInPerMin,
		BytesOutPerMin:        bytesOutPerMin,
		Requests2xx:           req2xx,
		Requests3xx:           req3xx,
		Requests4xx:           req4xx,
		Requests5xx:           req5xx,
		RequestsOther:         reqOther,
		RequestsPerMin:        requestsPerMin,
		SyncMailItems:         syncMail,
		SyncCalendarItems:     syncCal,
		SyncContactsItems:     syncContacts,
		SyncItems:             syncMail + syncCal + syncContacts,
		SyncErrors:            syncErrors,
		SyncItemsPerMin:       syncItemsPerMin,
	}
}

func (s *Sampler) appendLocked(r Reading) {
	if s.capacity <= 0 {
		return
	}
	if s.count < s.capacity {
		idx := (s.head + s.count) % s.capacity
		s.buf[idx] = r
		s.count++
		return
	}
	s.buf[s.head] = r
	s.head = (s.head + 1) % s.capacity
}

// Latest returns the most recently recorded Reading and true, or the zero
// Reading and false if no reading has been recorded yet. Intended for
// point-in-time gauges in REST responses and Prometheus /metrics (#367).
func (s *Sampler) Latest() (Reading, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.count == 0 {
		return Reading{}, false
	}
	idx := (s.head + s.count - 1) % s.capacity
	return s.buf[idx], true
}

// Totals returns the live monotonic running totals accumulated since start-up,
// plus the cumulative CPU seconds observed as of the latest reading. Intended
// for REST summaries and Prometheus /metrics counters (#367).
func (s *Sampler) Totals() Totals {
	totals := s.counters.Snapshot()
	s.mu.RLock()
	cpuSec := round2(max(0, s.lastCPU.Seconds()))
	s.mu.RUnlock()
	totals.CPUTimeSeconds = cpuSec
	return totals
}

// Snapshot returns buffered readings strictly after sinceSeq in chronological
// order (oldest to newest), along with buffer capacity, sampling interval,
// start-up time, latest sequence number, and running totals.
func (s *Sampler) Snapshot(sinceSeq int64) ReadingsSnapshot {
	totals := s.counters.Snapshot()

	s.mu.RLock()
	out := make([]Reading, 0, s.count)
	for i := 0; i < s.count; i++ {
		item := s.buf[(s.head+i)%s.capacity]
		if sinceSeq > 0 && item.Seq <= sinceSeq {
			continue
		}
		out = append(out, item)
	}
	latestSeq := s.latestSeq
	cpuSec := round2(max(0, s.lastCPU.Seconds()))
	s.mu.RUnlock()

	totals.CPUTimeSeconds = cpuSec
	intervalSec := int(s.interval / time.Second)
	if intervalSec < 1 {
		intervalSec = 1
	}

	return ReadingsSnapshot{
		Readings:        out,
		Capacity:        s.capacity,
		IntervalSeconds: intervalSec,
		StartedAt:       s.startedAt,
		LatestSeq:       latestSeq,
		Totals:          totals,
	}
}

func clampDelta(cur, prev int64) int64 {
	if cur <= prev {
		return 0
	}
	return cur - prev
}

func clampFloat(v, lo, hi float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func round2(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*100) / 100
}
