package logging_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func TestTailBufferDefaultCapacityAndEviction(t *testing.T) {
	t.Parallel()

	buf := logging.NewTailBuffer(0)
	if buf.Capacity() != logging.DefaultTailCapacity || buf.Capacity() != 1000 {
		t.Fatalf("default capacity = %d, want 1000", buf.Capacity())
	}

	var sink bytes.Buffer
	logger, err := logging.New(logging.Options{
		Writer: &sink,
		Level:  "debug",
		Format: "json",
		Tail:   buf,
	})
	if err != nil {
		t.Fatalf("logging.New: %v", err)
	}

	const total = 1025
	for i := 1; i <= total; i++ {
		logger.Info(fmt.Sprintf("msg-%d", i), "subsystem", "sync", "index", i)
	}

	snap := buf.Snapshot(logging.TailFilter{})
	if snap.Capacity != 1000 {
		t.Fatalf("snap.Capacity = %d, want 1000", snap.Capacity)
	}
	if snap.TotalBuffered != 1000 {
		t.Fatalf("snap.TotalBuffered = %d, want 1000", snap.TotalBuffered)
	}
	if snap.LatestSeq != total {
		t.Fatalf("snap.LatestSeq = %d, want %d", snap.LatestSeq, total)
	}
	if len(snap.Entries) != 1000 {
		t.Fatalf("len(snap.Entries) = %d, want 1000", len(snap.Entries))
	}
	// Oldest 25 entries (seq 1..25) were evicted; remaining entries are 26..1025 in order.
	if snap.Entries[0].Seq != 26 || snap.Entries[0].Message != "msg-26" {
		t.Fatalf("oldest retained entry = %+v, want seq=26 msg-26", snap.Entries[0])
	}
	last := snap.Entries[len(snap.Entries)-1]
	if last.Seq != total || last.Message != "msg-1025" {
		t.Fatalf("newest retained entry = %+v, want seq=%d msg-1025", last, total)
	}
	for i := 1; i < len(snap.Entries); i++ {
		if snap.Entries[i].Seq != snap.Entries[i-1].Seq+1 {
			t.Fatalf("non-monotonic seq at %d: %d followed by %d", i, snap.Entries[i-1].Seq, snap.Entries[i].Seq)
		}
	}
}

func TestTailBufferWraparoundSmallCapacity(t *testing.T) {
	t.Parallel()

	buf := logging.NewTailBuffer(3)
	for i := 1; i <= 7; i++ {
		buf.Append(logging.LogEntry{
			Level:     "info",
			Subsystem: "drive",
			Message:   fmt.Sprintf("e-%d", i),
		})
	}

	snap := buf.Snapshot(logging.TailFilter{})
	if snap.TotalBuffered != 3 || snap.LatestSeq != 7 {
		t.Fatalf("snapshot metadata = %+v, want total=3 latest=7", snap)
	}
	wantSeqs := []int64{5, 6, 7}
	gotSeqs := make([]int64, len(snap.Entries))
	for i, e := range snap.Entries {
		gotSeqs[i] = e.Seq
	}
	if !slices.Equal(gotSeqs, wantSeqs) {
		t.Fatalf("retained seqs = %v, want %v", gotSeqs, wantSeqs)
	}

	// SinceSeq pointing at an evicted entry still returns all retained entries.
	afterEvicted := buf.Snapshot(logging.TailFilter{SinceSeq: 2})
	if len(afterEvicted.Entries) != 3 || afterEvicted.Entries[0].Seq != 5 {
		t.Fatalf("SinceSeq=2 entries = %+v, want seqs 5..7", afterEvicted.Entries)
	}
	// SinceSeq at latest returns empty slice (non-nil).
	atLatest := buf.Snapshot(logging.TailFilter{SinceSeq: 7})
	if atLatest.Entries == nil || len(atLatest.Entries) != 0 {
		t.Fatalf("SinceSeq=7 entries = %#v, want empty non-nil slice", atLatest.Entries)
	}
}

func TestTailBufferFilterEdgeCases(t *testing.T) {
	t.Parallel()

	buf := logging.NewTailBuffer(16)
	// Empty buffer snapshot returns non-nil slices.
	empty := buf.Snapshot(logging.TailFilter{})
	if empty.Entries == nil || len(empty.Entries) != 0 {
		t.Fatalf("empty buffer entries = %#v, want non-nil empty", empty.Entries)
	}
	if empty.Subsystems == nil || len(empty.Subsystems) != 0 {
		t.Fatalf("empty buffer subsystems = %#v, want non-nil empty", empty.Subsystems)
	}

	seed := []logging.LogEntry{
		{Level: "debug", Subsystem: "sync", Message: "d1"},
		{Level: "info", Subsystem: "http", Message: "i1"},
		{Level: "warn", Subsystem: "mail", Message: "w1"},
		{Level: "error", Subsystem: "drive", Message: "e1"},
		{Level: "error", Subsystem: "mail", Message: "e2"},
		{Level: "error", Subsystem: "mail", Message: "e3"},
		{Level: "info", Subsystem: "auth", Message: "i2"},
	}
	for _, e := range seed {
		buf.Append(e)
	}

	// Subsystems list is sorted and reflects all buffered entries regardless of active filter.
	all := buf.Snapshot(logging.TailFilter{})
	wantSubs := []string{"auth", "drive", "http", "mail", "sync"}
	if !slices.Equal(all.Subsystems, wantSubs) {
		t.Fatalf("subsystems = %v, want %v", all.Subsystems, wantSubs)
	}

	// Case-insensitive and whitespace-trimmed level + subsystem filter.
	errMail := buf.Snapshot(logging.TailFilter{Level: " ERROR ", Subsystem: " Mail "})
	if len(errMail.Entries) != 2 || errMail.Entries[0].Message != "e2" || errMail.Entries[1].Message != "e3" {
		t.Fatalf("level=ERROR subsystem=Mail entries = %+v", errMail.Entries)
	}
	if !slices.Equal(errMail.Subsystems, wantSubs) {
		t.Fatalf("filtered snapshot subsystems = %v, want full %v", errMail.Subsystems, wantSubs)
	}

	// Limit returns the newest N matching entries in chronological order.
	limited := buf.Snapshot(logging.TailFilter{Level: "error", Limit: 2})
	if len(limited.Entries) != 2 || limited.Entries[0].Message != "e2" || limited.Entries[1].Message != "e3" {
		t.Fatalf("level=error limit=2 entries = %+v, want [e2 e3]", limited.Entries)
	}

	// "all" tokens match everything.
	allTok := buf.Snapshot(logging.TailFilter{Level: "all", Subsystem: "ALL"})
	if len(allTok.Entries) != len(seed) {
		t.Fatalf("level=all subsystem=ALL len = %d, want %d", len(allTok.Entries), len(seed))
	}

	// Unknown level or subsystem returns empty non-nil slice.
	noLevel := buf.Snapshot(logging.TailFilter{Level: "fatal"})
	if noLevel.Entries == nil || len(noLevel.Entries) != 0 {
		t.Fatalf("unknown level entries = %#v, want empty", noLevel.Entries)
	}
	noSub := buf.Snapshot(logging.TailFilter{Subsystem: "nonexistent"})
	if noSub.Entries == nil || len(noSub.Entries) != 0 {
		t.Fatalf("unknown subsystem entries = %#v, want empty", noSub.Entries)
	}

	// SinceSeq combined with Level + Limit.
	since := buf.Snapshot(logging.TailFilter{Level: "error", SinceSeq: 4, Limit: 1})
	if len(since.Entries) != 1 || since.Entries[0].Message != "e3" {
		t.Fatalf("since+level+limit entries = %+v, want [e3]", since.Entries)
	}

	// Mutating returned Attrs does not corrupt stored entries.
	buf.Append(logging.LogEntry{Level: "info", Subsystem: "auth", Message: "immutable", Attrs: map[string]string{"k": "v"}})
	first := buf.Snapshot(logging.TailFilter{Subsystem: "auth"})
	first.Entries[len(first.Entries)-1].Attrs["k"] = "mutated"
	second := buf.Snapshot(logging.TailFilter{Subsystem: "auth"})
	if got := second.Entries[len(second.Entries)-1].Attrs["k"]; got != "v" {
		t.Fatalf("stored attr mutated to %q, want %q", got, "v")
	}
}

func TestTailBufferReceivesAlreadyRedactedRecords(t *testing.T) {
	t.Parallel()

	var sink bytes.Buffer
	buf := logging.NewTailBuffer(16)
	logger, err := logging.New(logging.Options{
		Writer: &sink,
		Level:  "debug",
		Format: "json",
		Tail:   buf,
	})
	if err != nil {
		t.Fatalf("logging.New: %v", err)
	}

	if logging.TailBufferFromLogger(logger) != buf {
		t.Fatal("TailBufferFromLogger(root) did not return attached buffer")
	}

	subLogger := logging.WithSubsystem(logger, "Mail").With("api_key", "secret-api-key")
	if logging.TailBufferFromLogger(subLogger) != buf {
		t.Fatal("TailBufferFromLogger(derived) did not return attached buffer")
	}

	subLogger.Warn("smtp auth rejected",
		"password", "hunter2-super-secret",
		"header", "Bearer leaked-token-value",
		"dav", "op_dav_secret_cred",
		"error", errors.New("failed with op_dav_err_cred"),
		"account_id", "mac_safe",
		slog.Group("oidc",
			"issuer", "https://idp.example.com",
			"client_secret", "oidc-nested-secret",
		),
	)

	// Sensitive group via WithGroup must also redact every child attribute.
	logger.WithGroup("credentials").Error("bad creds", "raw", "top-secret-raw")

	// Struct values must follow JSON tags so json:"-" fields never leak into the tail.
	type safePayload struct {
		Public string `json:"public"`
		Hidden string `json:"-"`
	}
	logger.Info("struct check", "payload", safePayload{Public: "visible-value", Hidden: "hidden-json-dash-secret"})

	snap := buf.Snapshot(logging.TailFilter{})
	if len(snap.Entries) != 3 {
		t.Fatalf("expected 3 buffered entries, got %d", len(snap.Entries))
	}

	entry := snap.Entries[0]
	if entry.Level != "warn" || entry.Subsystem != "mail" {
		t.Fatalf("entry level/subsystem = %q/%q, want warn/mail", entry.Level, entry.Subsystem)
	}
	for _, key := range []string{"api_key", "password", "header", "dav", "oidc.client_secret", "oidc.issuer", "account_id"} {
		if got := entry.Attrs[key]; got != logging.RedactedValue {
			t.Fatalf("entry.Attrs[%q] = %q, want %q", key, got, logging.RedactedValue)
		}
	}
	if got := entry.Attrs["error"]; got != "error ("+logging.RedactedValue+")" {
		t.Fatalf("entry.Attrs[error] = %q, want the allowlisted error summary", got)
	}
	if _, hasSubAttr := entry.Attrs["subsystem"]; hasSubAttr {
		t.Fatalf("subsystem attr should be lifted to Subsystem field, not duplicated in Attrs: %+v", entry.Attrs)
	}

	groupEntry := snap.Entries[1]
	if groupEntry.Attrs["credentials.raw"] != logging.RedactedValue {
		t.Fatalf("sensitive group attr = %q, want %q", groupEntry.Attrs["credentials.raw"], logging.RedactedValue)
	}

	structEntry := snap.Entries[2]
	if structEntry.Attrs["payload"] != logging.RedactedValue {
		t.Fatalf("struct payload = %q, want %q", structEntry.Attrs["payload"], logging.RedactedValue)
	}

	// Verify none of the raw secrets appear in stdout OR in any tail entry.
	for _, secret := range []string{
		"secret-api-key",
		"hunter2-super-secret",
		"leaked-token-value",
		"op_dav_secret_cred",
		"op_dav_err_cred",
		"oidc-nested-secret",
		"top-secret-raw",
		"hidden-json-dash-secret",
	} {
		if strings.Contains(sink.String(), secret) {
			t.Fatalf("stdout leaked secret %q", secret)
		}
		for _, e := range snap.Entries {
			if strings.Contains(e.Message, secret) {
				t.Fatalf("tail message leaked secret %q", secret)
			}
			for _, v := range e.Attrs {
				if strings.Contains(v, secret) {
					t.Fatalf("tail attrs leaked secret %q", secret)
				}
			}
		}
	}
}

// The tail is an Admin surface, so it is built from an allowlist: a value
// reaches it only when it cannot carry Workspace content.
func TestTailShowsOnlyAllowlistedAttributes(t *testing.T) {
	t.Parallel()

	var sink bytes.Buffer
	buf := logging.NewTailBuffer(16)
	logger, err := logging.New(logging.Options{Writer: &sink, Level: "debug", Format: "json", Tail: buf})
	if err != nil {
		t.Fatalf("logging.New: %v", err)
	}

	const (
		folder  = "Tax Returns 2026"
		file    = "/srv/outpost/files/usr_x/Tax Returns 2026/passport.pdf"
		jobID   = "job_01936f4c-7f00-7a00-8000-000000000001"
		notAnID = "Holiday plans"
		address = "friend@example.test"
	)
	logger.Warn("mail body download failed",
		"subsystem", "mail",
		"message_id", jobID,
		"folder_id", notAnID,
		"folder", folder,
		"error", fmt.Errorf("imap: SELECT %q for %s: [NONEXISTENT] Unknown Mailbox", folder, address),
	)
	logger.Error("Drive request failed",
		"kind", "drive.index",
		"attempts", 3,
		"duration", 1500*time.Millisecond,
		"ok", false,
		"reason", "open "+file+": no such file or directory",
		slog.Group("upload", "name", "passport.pdf", "size", 42),
	)

	snap := buf.Snapshot(logging.TailFilter{})
	if len(snap.Entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(snap.Entries))
	}
	mail, drive := snap.Entries[0], snap.Entries[1]
	want := map[string]string{
		"message_id": jobID,
		"folder_id":  logging.RedactedValue,
		"folder":     logging.RedactedValue,
		"error":      "IMAP error: [NONEXISTENT] (" + logging.RedactedValue + ")",
	}
	if !maps.Equal(mail.Attrs, want) {
		t.Fatalf("mail entry attrs = %v, want %v", mail.Attrs, want)
	}
	want = map[string]string{
		"kind":        "drive.index",
		"attempts":    "3",
		"duration":    "1.5s",
		"ok":          "false",
		"reason":      "file not found (" + logging.RedactedValue + ")",
		"upload.name": logging.RedactedValue,
		"upload.size": "42",
	}
	if !maps.Equal(drive.Attrs, want) {
		t.Fatalf("drive entry attrs = %v, want %v", drive.Attrs, want)
	}

	// The server's own output keeps the detail the operator needs.
	if !strings.Contains(sink.String(), folder) || !strings.Contains(sink.String(), "passport.pdf") {
		t.Fatalf("standard output lost operator detail: %s", sink.String())
	}
}

// A request is shown in the tail by the route that served it, never by its raw
// path, which can carry a calendar, a DAV resource or a file name.
func TestRequestLogNamesTheRouteForTheTail(t *testing.T) {
	t.Parallel()

	var sink bytes.Buffer
	buf := logging.NewTailBuffer(16)
	logger, err := logging.New(logging.Options{Writer: &sink, Level: "info", Format: "json", Tail: buf})
	if err != nil {
		t.Fatalf("logging.New: %v", err)
	}
	r := chi.NewRouter()
	r.Use(logging.RequestIDMiddleware(logger, nil))
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			if strings.HasPrefix(req.URL.Path, "/dav/") {
				w.WriteHeader(http.StatusMultiStatus)
				return
			}
			next.ServeHTTP(w, req)
		})
	})
	r.Get("/api/v1/drive/items/{id}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	r.NotFound(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })

	for _, p := range []string{
		"/api/v1/drive/items/itm_secret-holiday",
		"/dav/alice/calendars/secret-holiday/secret-holiday.ics",
		"/files/secret-holiday/passport.pdf",
	} {
		r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, p, nil))
	}

	snap := buf.Snapshot(logging.TailFilter{})
	var routes []string
	for _, e := range snap.Entries {
		if e.Attrs["path"] != logging.RedactedValue {
			t.Fatalf("tail path = %q, want %q", e.Attrs["path"], logging.RedactedValue)
		}
		routes = append(routes, e.Attrs["route"])
	}
	if want := []string{"/api/v1/drive/items/{id}", "/dav/*", "/*"}; !slices.Equal(routes, want) {
		t.Fatalf("routes = %q, want %q", routes, want)
	}
	for _, e := range snap.Entries {
		raw, _ := json.Marshal(e)
		if strings.Contains(string(raw), "secret-holiday") {
			t.Fatalf("tail entry leaked a path segment: %s", raw)
		}
	}
	if !strings.Contains(sink.String(), "secret-holiday.ics") {
		t.Fatalf("standard output lost the raw path: %s", sink.String())
	}
}

func TestTailBufferOnEntryAndConcurrency(t *testing.T) {
	t.Parallel()

	buf := logging.NewTailBuffer(50)
	var mu sync.Mutex
	var seen []int64

	// Verify OnEntry runs outside the buffer lock (calling Snapshot inside it cannot deadlock).
	buf.SetOnEntry(func(e logging.LogEntry) {
		_ = buf.Snapshot(logging.TailFilter{Limit: 1})
		mu.Lock()
		seen = append(seen, e.Seq)
		mu.Unlock()
	})

	var wg sync.WaitGroup
	for g := range 4 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := range 40 {
				buf.Append(logging.LogEntry{
					Level:     "info",
					Subsystem: "sync",
					Message:   fmt.Sprintf("w%d-%d", worker, i),
				})
				_ = buf.Snapshot(logging.TailFilter{Subsystem: "sync", Limit: 5})
			}
		}(g)
	}
	wg.Wait()

	mu.Lock()
	gotCallbacks := len(seen)
	mu.Unlock()
	if gotCallbacks != 160 {
		t.Fatalf("OnEntry callback count = %d, want 160", gotCallbacks)
	}
	snap := buf.Snapshot(logging.TailFilter{})
	if snap.TotalBuffered != 50 || snap.LatestSeq != 160 {
		t.Fatalf("post-concurrency snapshot = total %d latest %d, want 50 / 160", snap.TotalBuffered, snap.LatestSeq)
	}
}
