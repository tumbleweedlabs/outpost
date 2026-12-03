package logging

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultTailCapacity is the number of redacted log records retained in memory
// by the Admin log tail buffer.
const DefaultTailCapacity = 1000

// LogEntry is one already-redacted structured log record retained in the
// in-memory tail buffer and streamed over the Admin event stream.
type LogEntry struct {
	Seq       int64             `json:"seq" doc:"Monotonic sequence number assigned to this entry since process start."`
	Time      time.Time         `json:"time" doc:"Timestamp when the log record was emitted (UTC RFC 3339)."`
	Level     string            `json:"level" enum:"debug,info,warn,error" doc:"Normalized log severity level."`
	Subsystem string            `json:"subsystem" doc:"Outpost subsystem that emitted the record."`
	Message   string            `json:"message" doc:"Log message."`
	Attrs     map[string]string `json:"attrs,omitempty" doc:"Structured attributes attached to the record, built from an allowlist: numbers, matched route patterns, Outpost IDs and a fixed set of Outpost-written values are shown; errors appear as an allowlisted summary; any other value is replaced with [REDACTED]."`
}

// TailFilter narrows entries returned by TailBuffer.List.
type TailFilter struct {
	Level     string // Optional exact level ("debug", "info", "warn", "error"); empty matches all.
	Subsystem string // Optional case-insensitive subsystem name; empty matches all.
	SinceSeq  int64  // Optional exclusive lower bound on entry sequence number.
	Limit     int    // Optional maximum number of newest matching entries to return (<=0 returns all).
}

// TailSnapshot is a consistent point-in-time read of the TailBuffer.
type TailSnapshot struct {
	Entries       []LogEntry
	Subsystems    []string
	Capacity      int
	TotalBuffered int
	LatestSeq     int64
}

// TailBuffer is a bounded, concurrency-safe ring buffer of redacted log entries.
type TailBuffer struct {
	mu      sync.RWMutex
	entries []LogEntry
	head    int
	count   int
	nextSeq int64
	onEntry func(LogEntry)
}

// NewTailBuffer constructs a TailBuffer retaining at most capacity entries.
// A non-positive capacity defaults to DefaultTailCapacity (1,000).
func NewTailBuffer(capacity int) *TailBuffer {
	if capacity <= 0 {
		capacity = DefaultTailCapacity
	}
	return &TailBuffer{
		entries: make([]LogEntry, capacity),
	}
}

// SetOnEntry registers a callback invoked after each new entry is recorded.
// The callback runs outside the buffer lock and receives an independent copy
// of the entry. Passing nil clears the callback.
func (b *TailBuffer) SetOnEntry(fn func(LogEntry)) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.onEntry = fn
	b.mu.Unlock()
}

// Capacity returns the maximum number of entries retained in memory.
func (b *TailBuffer) Capacity() int {
	if b == nil {
		return 0
	}
	return len(b.entries)
}

// Append records entry in the ring buffer (evicting the oldest entry once full),
// assigns its monotonic Seq, and notifies any registered OnEntry listener.
func (b *TailBuffer) Append(entry LogEntry) LogEntry {
	if b == nil || len(b.entries) == 0 {
		return entry
	}
	stored := cloneLogEntry(entry)

	b.mu.Lock()
	b.nextSeq++
	stored.Seq = b.nextSeq
	if b.count < len(b.entries) {
		idx := (b.head + b.count) % len(b.entries)
		b.entries[idx] = stored
		b.count++
	} else {
		b.entries[b.head] = stored
		b.head = (b.head + 1) % len(b.entries)
	}
	cb := b.onEntry
	b.mu.Unlock()

	if cb != nil {
		cb(cloneLogEntry(stored))
	}
	return cloneLogEntry(stored)
}

// Snapshot returns matching entries in chronological order (oldest to newest),
// along with buffer metadata and the sorted set of subsystems currently present
// in the buffer.
func (b *TailBuffer) Snapshot(filter TailFilter) TailSnapshot {
	if b == nil {
		return TailSnapshot{
			Entries:    []LogEntry{},
			Subsystems: []string{},
		}
	}

	levelFilter := normalizeFilterToken(filter.Level)
	subsystemFilter := normalizeFilterToken(filter.Subsystem)

	b.mu.RLock()
	capLen := len(b.entries)
	total := b.count
	latestSeq := b.nextSeq
	subsystemSet := make(map[string]struct{})
	matched := make([]LogEntry, 0, total)
	for i := 0; i < total; i++ {
		e := b.entries[(b.head+i)%capLen]
		if e.Subsystem != "" {
			subsystemSet[e.Subsystem] = struct{}{}
		}
		if filter.SinceSeq > 0 && e.Seq <= filter.SinceSeq {
			continue
		}
		if levelFilter != "" && e.Level != levelFilter {
			continue
		}
		if subsystemFilter != "" && e.Subsystem != subsystemFilter {
			continue
		}
		matched = append(matched, cloneLogEntry(e))
	}
	b.mu.RUnlock()

	if filter.Limit > 0 && len(matched) > filter.Limit {
		matched = matched[len(matched)-filter.Limit:]
	}
	subsystems := make([]string, 0, len(subsystemSet))
	for s := range subsystemSet {
		subsystems = append(subsystems, s)
	}
	slices.Sort(subsystems)

	return TailSnapshot{
		Entries:       matched,
		Subsystems:    subsystems,
		Capacity:      capLen,
		TotalBuffered: total,
		LatestSeq:     latestSeq,
	}
}

// WithSubsystem returns a child logger tagged with the given subsystem name.
func WithSubsystem(logger *slog.Logger, subsystem string) *slog.Logger {
	if logger == nil {
		return nil
	}
	sub := normalizeSubsystem(subsystem)
	if sub == "" {
		return logger
	}
	return logger.With("subsystem", sub)
}

type tailBufferProvider interface {
	tailBuffer() *TailBuffer
}

// TailBufferFromLogger returns the TailBuffer attached to logger, or nil when
// the logger was constructed without one.
func TailBufferFromLogger(logger *slog.Logger) *TailBuffer {
	if logger == nil {
		return nil
	}
	if p, ok := logger.Handler().(tailBufferProvider); ok {
		return p.tailBuffer()
	}
	return nil
}

// teeHandler fans already-redacted slog records out to the primary output
// handler and the in-memory tailHandler. Because redactingHandler sits above
// teeHandler, both destinations have secrets removed; the tailHandler then
// keeps only allowlisted attributes (see tailAttrValue).
type teeHandler struct {
	primary slog.Handler
	tail    *tailHandler
}

func (h *teeHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.primary.Enabled(ctx, level)
}

func (h *teeHandler) Handle(ctx context.Context, r slog.Record) error {
	err := h.primary.Handle(ctx, r)
	_ = h.tail.Handle(ctx, r)
	return err
}

func (h *teeHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &teeHandler{
		primary: h.primary.WithAttrs(attrs),
		tail:    h.tail.withAttrs(attrs),
	}
}

func (h *teeHandler) WithGroup(name string) slog.Handler {
	return &teeHandler{
		primary: h.primary.WithGroup(name),
		tail:    h.tail.withGroup(name),
	}
}

func (h *teeHandler) tailBuffer() *TailBuffer {
	if h == nil || h.tail == nil {
		return nil
	}
	return h.tail.buf
}

type boundAttr struct {
	prefix string
	attr   slog.Attr
}

type tailHandler struct {
	buf    *TailBuffer
	groups []string
	attrs  []boundAttr
}

func newTailHandler(buf *TailBuffer) *tailHandler {
	return &tailHandler{buf: buf}
}

func (h *tailHandler) withAttrs(attrs []slog.Attr) *tailHandler {
	if len(attrs) == 0 {
		return h
	}
	prefix := groupPrefix(h.groups)
	nextAttrs := make([]boundAttr, len(h.attrs), len(h.attrs)+len(attrs))
	copy(nextAttrs, h.attrs)
	for _, a := range attrs {
		nextAttrs = append(nextAttrs, boundAttr{prefix: prefix, attr: a})
	}
	return &tailHandler{
		buf:    h.buf,
		groups: h.groups,
		attrs:  nextAttrs,
	}
}

func (h *tailHandler) withGroup(name string) *tailHandler {
	if name == "" {
		return h
	}
	nextGroups := make([]string, len(h.groups)+1)
	copy(nextGroups, h.groups)
	nextGroups[len(h.groups)] = name
	return &tailHandler{
		buf:    h.buf,
		groups: nextGroups,
		attrs:  h.attrs,
	}
}

func (h *tailHandler) Handle(_ context.Context, r slog.Record) error {
	if h == nil || h.buf == nil {
		return nil
	}
	attrs := make(map[string]string)
	subsystem := ""

	for _, ba := range h.attrs {
		collectFlatAttr(attrs, ba.prefix, ba.attr, &subsystem)
	}
	curPrefix := groupPrefix(h.groups)
	r.Attrs(func(a slog.Attr) bool {
		collectFlatAttr(attrs, curPrefix, a, &subsystem)
		return true
	})

	if subsystem == "" {
		subsystem = inferSubsystemFromPC(r.PC)
	}
	if len(attrs) == 0 {
		attrs = nil
	}
	ts := r.Time
	if ts.IsZero() {
		ts = time.Now().UTC()
	} else {
		ts = ts.UTC()
	}

	h.buf.Append(LogEntry{
		Time:      ts,
		Level:     formatLevel(r.Level),
		Subsystem: subsystem,
		Message:   r.Message,
		Attrs:     attrs,
	})
	return nil
}

func collectFlatAttr(dst map[string]string, prefix string, a slog.Attr, subsystem *string) {
	if a.Equal(slog.Attr{}) {
		return
	}
	val := a.Value.Resolve()
	if val.Kind() == slog.KindGroup {
		groupAttrs := val.Group()
		if len(groupAttrs) == 0 {
			return
		}
		nextPrefix := prefix
		if a.Key != "" {
			if nextPrefix == "" {
				nextPrefix = a.Key
			} else {
				nextPrefix += "." + a.Key
			}
		}
		for _, child := range groupAttrs {
			collectFlatAttr(dst, nextPrefix, child, subsystem)
		}
		return
	}
	if a.Key == "" {
		return
	}
	key := a.Key
	if prefix != "" {
		key = prefix + "." + a.Key
	}
	if prefix == "" && a.Key == "subsystem" {
		if sub := normalizeSubsystem(formatSlogValue(val)); sub != "" {
			*subsystem = sub
			return
		}
	}
	dst[key] = tailAttrValue(a.Key, val)
}

func formatSlogValue(v slog.Value) string {
	switch v.Kind() {
	case slog.KindString:
		return v.String()
	case slog.KindInt64:
		return strconv.FormatInt(v.Int64(), 10)
	case slog.KindUint64:
		return strconv.FormatUint(v.Uint64(), 10)
	case slog.KindFloat64:
		return strconv.FormatFloat(v.Float64(), 'g', -1, 64)
	case slog.KindBool:
		return strconv.FormatBool(v.Bool())
	case slog.KindDuration:
		return v.Duration().String()
	case slog.KindTime:
		return v.Time().UTC().Format(time.RFC3339Nano)
	case slog.KindAny:
		anyVal := v.Any()
		if anyVal == nil {
			return ""
		}
		if err, ok := anyVal.(error); ok {
			return err.Error()
		}
		if s, ok := anyVal.(fmt.Stringer); ok {
			return s.String()
		}
		// Match slog.JSONHandler so struct fields marked json:"-" never leak.
		if encoded, err := json.Marshal(anyVal); err == nil {
			return string(encoded)
		}
		return "[unserializable]"
	default:
		return v.String()
	}
}

func formatLevel(l slog.Level) string {
	switch {
	case l < slog.LevelInfo:
		return "debug"
	case l < slog.LevelWarn:
		return "info"
	case l < slog.LevelError:
		return "warn"
	default:
		return "error"
	}
}

func groupPrefix(groups []string) string {
	if len(groups) == 0 {
		return ""
	}
	return strings.Join(groups, ".")
}

func normalizeSubsystem(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

func normalizeFilterToken(raw string) string {
	tok := strings.ToLower(strings.TrimSpace(raw))
	if tok == "all" {
		return ""
	}
	return tok
}

func inferSubsystemFromPC(pc uintptr) string {
	if pc == 0 {
		return "system"
	}
	fn := runtime.FuncForPC(pc)
	if fn == nil {
		return "system"
	}
	const prefix = "github.com/tumbleweedlabs/outpost/internal/"
	name := fn.Name()
	rest, ok := strings.CutPrefix(name, prefix)
	if !ok {
		return "system"
	}
	pkg, _, _ := strings.Cut(rest, "/")
	pkg, _, _ = strings.Cut(pkg, ".")
	switch pkg {
	case "auth", "backup", "calendar", "contacts", "crypto", "dav", "db", "drive", "jobs", "mail", "shares", "sync":
		return pkg
	case "providersync":
		return "sync"
	case "httpapi", "logging":
		return "http"
	case "sse", "adminstream":
		return "sse"
	case "app":
		return "system"
	default:
		return "system"
	}
}

func cloneLogEntry(e LogEntry) LogEntry {
	if e.Attrs != nil {
		e.Attrs = maps.Clone(e.Attrs)
	}
	return e
}
