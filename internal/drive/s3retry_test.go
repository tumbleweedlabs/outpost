package drive

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

// retryClock is a fake clock that reports each wait a retry starts, so a test
// steps time forward exactly when the client is waiting.
type retryClock struct {
	*clock.FakeClock
	waits chan time.Duration
}

func newRetryClock() *retryClock {
	return &retryClock{FakeClock: clock.NewFake(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)), waits: make(chan time.Duration, 8)}
}

func (c *retryClock) NewTimer(d time.Duration) clock.Timer {
	timer := c.FakeClock.NewTimer(d)
	c.waits <- d
	return timer
}

// run calls op and steps the clock past every retry wait until op returns.
// It returns op's error and the waits in order.
func (c *retryClock) run(op func() error) (error, []time.Duration) {
	done := make(chan error, 1)
	go func() { done <- op() }()
	var waits []time.Duration
	for {
		select {
		case err := <-done:
			return err, waits
		case wait := <-c.waits:
			waits = append(waits, wait)
			c.Advance(wait)
		}
	}
}

// s3Fault replaces the provider's answer to the next request it matches.
type s3Fault struct {
	op         string // as s3TestOp names requests
	when       func(*http.Request) bool
	status     int
	retryAfter string
	apply      bool   // the provider handles the request before the fault answers
	after      func() // runs once the provider has (or hasn't) handled it
	drop       bool   // close the connection without an answer
}

// s3TestOp names a request the way the faults match it.
func s3TestOp(r *http.Request) string {
	query := r.URL.Query()
	switch {
	case r.Method == http.MethodGet && query.Get("list-type") == "2":
		return "list"
	case r.Method == http.MethodPost && query.Has("uploads"):
		return "start"
	case r.Method == http.MethodPut && query.Has("partNumber"):
		return "part"
	case r.Method == http.MethodPost && query.Has("uploadId"):
		return "complete"
	case r.Method == http.MethodDelete && query.Has("uploadId"):
		return "abort"
	}
	return strings.ToLower(r.Method)
}

// faultyS3 answers requests with scripted faults and passes the rest on.
type faultyS3 struct {
	next   http.Handler
	mu     sync.Mutex
	faults []s3Fault
	sent   map[string]int
}

func newFaultyS3(t *testing.T, next http.Handler, faults ...s3Fault) (*faultyS3, *httptest.Server) {
	t.Helper()
	f := &faultyS3{next: next, faults: faults, sent: map[string]int{}}
	server := httptest.NewServer(f)
	t.Cleanup(server.Close)
	return f, server
}

func (f *faultyS3) count(op string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sent[op]
}

func (f *faultyS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	op := s3TestOp(r)
	f.mu.Lock()
	f.sent[op]++
	index := slices.IndexFunc(f.faults, func(fault s3Fault) bool {
		return fault.op == op && (fault.when == nil || fault.when(r))
	})
	var fault s3Fault
	if index >= 0 {
		fault = f.faults[index]
		f.faults = slices.Delete(f.faults, index, index+1)
	}
	f.mu.Unlock()
	if index < 0 {
		f.next.ServeHTTP(w, r)
		return
	}
	if fault.apply {
		f.next.ServeHTTP(httptest.NewRecorder(), r)
	}
	if fault.after != nil {
		fault.after()
	}
	if fault.drop {
		_, _ = io.Copy(io.Discard, r.Body)
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			conn.Close()
		}
		return
	}
	if fault.retryAfter != "" {
		w.Header().Set("Retry-After", fault.retryAfter)
	}
	w.WriteHeader(fault.status)
	_, _ = fmt.Fprintf(w, "<Error><Code>%s</Code></Error>", strings.ReplaceAll(http.StatusText(fault.status), " ", ""))
}

func failing(op string, status, times int) []s3Fault {
	faults := make([]s3Fault, times)
	for i := range faults {
		faults[i] = s3Fault{op: op, status: status}
	}
	return faults
}

type memS3Object struct{ body, etag, mutation string }

// memS3Quirks are ways a provider gets conditional writes wrong (#458).
type memS3Quirks struct {
	refuseIfMatchPut bool // a PUT carrying If-Match gets 412, whatever version it names
	ignorePut        bool // a PUT is carried out whatever its condition says
	ignoreDelete     bool // so is a DELETE
	ignoreComplete   bool // so is a multipart completion
	deleteMarkers    bool // HEAD for a deleted key answers 405 with x-amz-delete-marker
}

// memS3 is a provider that honors If-Match and If-None-Match on writes,
// deletes and multipart completion, except where its quirks say otherwise.
type memS3 struct {
	mu      sync.Mutex
	version int
	objects map[string]memS3Object
	uploads map[string]map[string]string // upload ID -> part number -> bytes
	starts  map[string]string            // upload ID -> mutation header
	quirks  memS3Quirks
	deleted map[string]bool // keys whose current version is a delete marker
}

func newMemS3() *memS3 {
	return &memS3{objects: map[string]memS3Object{}, uploads: map[string]map[string]string{}, starts: map[string]string{}, deleted: map[string]bool{}}
}

func (m *memS3) object(key string) (memS3Object, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	obj, ok := m.objects[key]
	return obj, ok
}

func (m *memS3) set(key, body, mutation string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.version++
	m.objects[key] = memS3Object{body: body, etag: fmt.Sprintf("v%d", m.version), mutation: mutation}
	delete(m.deleted, key)
}

// keys returns the stored object keys and the number of open uploads.
func (m *memS3) keys() ([]string, int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Sorted(maps.Keys(m.objects)), len(m.uploads)
}

// refused reports whether a write's condition fails against the key's state.
func (m *memS3) refused(r *http.Request, key string) bool {
	obj, exists := m.objects[key]
	if r.Header.Get("If-None-Match") == "*" && exists {
		return true
	}
	if match := r.Header.Get("If-Match"); match != "" && (!exists || quoteS3ETag(obj.etag) != match) {
		return true
	}
	return false
}

func (m *memS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	key := strings.TrimPrefix(r.URL.Path, "/bucket/")
	query := r.URL.Query()
	raw, _ := io.ReadAll(r.Body)
	m.mu.Lock()
	defer m.mu.Unlock()
	obj, exists := m.objects[key]
	switch s3TestOp(r) {
	case "list":
		_, _ = io.WriteString(w, "<ListBucketResult><IsTruncated>false</IsTruncated>")
		for name := range m.objects {
			if strings.HasPrefix(name, query.Get("prefix")) {
				_, _ = fmt.Fprintf(w, "<Contents><Key>%s</Key><ETag>%q</ETag></Contents>", url.QueryEscape(name), m.objects[name].etag)
			}
		}
		_, _ = io.WriteString(w, "</ListBucketResult>")
	case "head", "get":
		if !exists {
			if m.deleted[key] && r.Method == http.MethodHead {
				w.Header().Set("X-Amz-Delete-Marker", "true")
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("ETag", quoteS3ETag(obj.etag))
		w.Header().Set("X-Amz-Meta-Outpost-Mutation", obj.mutation)
		w.Header().Set("Content-Length", fmt.Sprint(len(obj.body)))
		_, _ = io.WriteString(w, obj.body)
	case "put":
		wronglyRefused := m.quirks.refuseIfMatchPut && r.Header.Get("If-Match") != ""
		if wronglyRefused || !m.quirks.ignorePut && m.refused(r, key) {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		m.version++
		m.objects[key] = memS3Object{body: string(raw), etag: fmt.Sprintf("v%d", m.version), mutation: r.Header.Get("X-Amz-Meta-Outpost-Mutation")}
		delete(m.deleted, key)
	case "delete":
		switch {
		case exists && !m.quirks.ignoreDelete && m.refused(r, key):
			w.WriteHeader(http.StatusPreconditionFailed)
		case !exists && !m.quirks.deleteMarkers:
			w.WriteHeader(http.StatusNotFound)
		default:
			// A versioned bucket adds a delete marker, to a missing key too.
			delete(m.objects, key)
			m.deleted[key] = m.quirks.deleteMarkers
			w.WriteHeader(http.StatusNoContent)
		}
	case "start":
		id := fmt.Sprintf("upload-%d", len(m.starts)+1)
		m.starts[id] = r.Header.Get("X-Amz-Meta-Outpost-Mutation")
		m.uploads[id] = map[string]string{}
		_, _ = fmt.Fprintf(w, "<InitiateMultipartUploadResult><UploadId>%s</UploadId></InitiateMultipartUploadResult>", id)
	case "part":
		parts, ok := m.uploads[query.Get("uploadId")]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		parts[query.Get("partNumber")] = string(raw)
		w.Header().Set("ETag", `"part"`)
	case "complete":
		id := query.Get("uploadId")
		parts, ok := m.uploads[id]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, "<Error><Code>NoSuchUpload</Code></Error>")
			return
		}
		if !m.quirks.ignoreComplete && m.refused(r, key) {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		var body strings.Builder
		for i := 1; i <= len(parts); i++ {
			body.WriteString(parts[fmt.Sprint(i)])
		}
		m.version++
		m.objects[key] = memS3Object{body: body.String(), etag: fmt.Sprintf("v%d", m.version), mutation: m.starts[id]}
		delete(m.deleted, key)
		delete(m.uploads, id)
		_, _ = fmt.Fprintf(w, "<CompleteMultipartUploadResult><ETag>v%d</ETag></CompleteMultipartUploadResult>", m.version)
	case "abort":
		delete(m.uploads, query.Get("uploadId"))
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusBadRequest)
	}
}

// retryClientFor returns a client for server on clk, with each retry
// waiting the longest time its attempt allows.
func retryClientFor(server *httptest.Server, clk clock.Clock) *s3Client {
	cfg := config.S3Settings{Endpoint: server.URL, Bucket: "bucket", PathStyle: true, AccessKeyID: "id", SecretAccessKey: "secret", Region: "us-east-1"}
	client := newS3Client(cfg, server.Client(), clk)
	client.randInt64N = func(n int64) int64 { return n - 1 }
	client.retryClock = clk
	return client
}

func TestS3RetrySendsAReadAgainAfterOneFailure(t *testing.T) {
	t.Parallel()
	reads := map[string]func(*s3Client) error{
		"list": func(c *s3Client) error { _, err := c.ListObjectsV2(context.Background(), "", "", 0); return err },
		"head": func(c *s3Client) error { _, err := c.HeadObject(context.Background(), "a.md"); return err },
		"get": func(c *s3Client) error {
			resp, err := c.GetObject(context.Background(), "a.md", s3GetOptions{})
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			if err == nil && string(body) != "note" {
				err = fmt.Errorf("body = %q", body)
			}
			return err
		},
	}
	for op, read := range reads {
		for _, status := range []int{http.StatusServiceUnavailable, http.StatusTooManyRequests, http.StatusInternalServerError} {
			t.Run(fmt.Sprintf("%s/%d", op, status), func(t *testing.T) {
				t.Parallel()
				store := newMemS3()
				store.set("a.md", "note", "")
				faults, server := newFaultyS3(t, store, s3Fault{op: op, status: status})
				clk := newRetryClock()
				err, waits := clk.run(func() error { return read(retryClientFor(server, clk)) })
				if err != nil {
					t.Fatalf("%s after one %d = %v, want success", op, status, err)
				}
				if got := faults.count(op); got != 2 || !slices.Equal(waits, []time.Duration{s3RetryBase}) {
					t.Fatalf("%s sent %d times with waits %v, want 2 sends and one %v wait", op, got, waits, s3RetryBase)
				}
			})
		}
	}
}

func TestS3RetryGivesUpWhenEveryTryFails(t *testing.T) {
	t.Parallel()
	faults, server := newFaultyS3(t, newMemS3(), failing("head", http.StatusServiceUnavailable, s3MaxAttempts+1)...)
	clk := newRetryClock()
	err, waits := clk.run(func() error {
		_, err := retryClientFor(server, clk).HeadObject(context.Background(), "a.md")
		return err
	})
	var status *s3StatusError
	if !errors.Is(err, ErrUnavailable) || !errors.As(err, &status) || status.StatusCode != http.StatusServiceUnavailable || s3Attempts(err) != s3MaxAttempts {
		t.Fatalf("HeadObject = %v (%d tries), want storage unavailable after %d tries", err, s3Attempts(err), s3MaxAttempts)
	}
	want := []time.Duration{s3RetryBase, 2 * s3RetryBase, 4 * s3RetryBase}
	if got := faults.count("head"); got != s3MaxAttempts || !slices.Equal(waits, want) {
		t.Fatalf("sent %d times with waits %v, want %d sends and waits %v", got, waits, s3MaxAttempts, want)
	}
}

func TestS3RetryWaitsAsTheProviderAsks(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		retryAfter string
		want       time.Duration
	}{
		{retryAfter: "2", want: 2 * time.Second},
		{retryAfter: "120", want: s3RetryAfterMax},
		{retryAfter: "soon", want: s3RetryBase},
	} {
		t.Run(test.retryAfter, func(t *testing.T) {
			t.Parallel()
			_, server := newFaultyS3(t, newMemS3(), s3Fault{op: "list", status: http.StatusTooManyRequests, retryAfter: test.retryAfter})
			clk := newRetryClock()
			err, waits := clk.run(func() error { return retryClientFor(server, clk).CheckAccess(context.Background(), "") })
			if err != nil || !slices.Equal(waits, []time.Duration{test.want}) {
				t.Fatalf("CheckAccess = %v with waits %v, want success after one %v wait", err, waits, test.want)
			}
		})
	}
}

func TestS3RetryLeavesOtherAnswersAlone(t *testing.T) {
	t.Parallel()
	t.Run("denied", func(t *testing.T) {
		t.Parallel()
		faults, server := newFaultyS3(t, newMemS3(), s3Fault{op: "head", status: http.StatusForbidden})
		clk := newRetryClock()
		err, waits := clk.run(func() error {
			_, err := retryClientFor(server, clk).HeadObject(context.Background(), "a.md")
			return err
		})
		if !errors.Is(err, ErrUnavailable) || faults.count("head") != 1 || len(waits) != 0 {
			t.Fatalf("HeadObject after 403 = %v with %d sends and waits %v, want one send", err, faults.count("head"), waits)
		}
	})
	t.Run("start multipart", func(t *testing.T) {
		t.Parallel()
		faults, server := newFaultyS3(t, newMemS3(), s3Fault{op: "start", status: http.StatusServiceUnavailable})
		clk := newRetryClock()
		err, waits := clk.run(func() error {
			return retryClientFor(server, clk).putMultipart(context.Background(), "big.bin", strings.NewReader("bytes"), 5, "", nil)
		})
		if !errors.Is(err, ErrUnavailable) || faults.count("start") != 1 || len(waits) != 0 {
			t.Fatalf("putMultipart after a refused start = %v with %d starts and waits %v, want one start", err, faults.count("start"), waits)
		}
	})
}

func TestS3RetryResendsAWriteAfterADroppedConnection(t *testing.T) {
	t.Parallel()
	store := newMemS3()
	faults, server := newFaultyS3(t, store, s3Fault{op: "put", drop: true})
	clk := newRetryClock()
	err, _ := clk.run(func() error {
		return retryClientFor(server, clk).putObject(context.Background(), "a.md", strings.NewReader("note"), 4, "", "token", "")
	})
	if obj, _ := store.object("a.md"); err != nil || obj.body != "note" || faults.count("put") != 2 {
		t.Fatalf("putObject after a dropped connection = %v, stored %+v after %d sends", err, obj, faults.count("put"))
	}
}

// A write whose first try was stored but answered 503 sees its own object on
// the next try. The mutation token tells that apart from another writer.
func TestS3RetryRecognizesItsOwnEarlierWrite(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, test := range []struct {
		name    string
		seed    bool // the key exists before the write
		lost    bool // the first try was not stored
		fault   s3Fault
		write   func(c *s3Client, etag string) error
		want    error
		deleted bool
	}{
		{
			name:  "create",
			fault: s3Fault{op: "put"},
			write: func(c *s3Client, _ string) error {
				return c.putObject(ctx, "a.md", strings.NewReader("mine"), 4, "", "token", "")
			},
		},
		{
			name:  "replace",
			seed:  true,
			fault: s3Fault{op: "put"},
			write: func(c *s3Client, etag string) error {
				return c.putObject(ctx, "a.md", strings.NewReader("mine"), 4, etag, "token", "")
			},
		},
		{
			name:  "multipart complete",
			seed:  true,
			fault: s3Fault{op: "complete"},
			write: func(c *s3Client, etag string) error {
				return c.putMultipart(ctx, "a.md", strings.NewReader("mine"), 4, etag, http.Header{"X-Amz-Meta-Outpost-Mutation": {"token"}})
			},
		},
		{
			name:    "delete",
			seed:    true,
			fault:   s3Fault{op: "delete"},
			write:   func(c *s3Client, etag string) error { return c.deleteObject(ctx, "a.md", etag) },
			deleted: true,
		},
		{
			name:  "create that another writer replaced",
			fault: s3Fault{op: "put"},
			write: func(c *s3Client, _ string) error {
				return c.putObject(ctx, "a.md", strings.NewReader("mine"), 4, "", "token", "")
			},
			want: errS3Condition,
		},
		{
			name:  "create without a token",
			seed:  true,
			lost:  true,
			fault: s3Fault{op: "put"},
			write: func(c *s3Client, _ string) error {
				return c.putObject(ctx, "a.md", nil, 0, "", "", "")
			},
			want: errS3Condition,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			store := newMemS3()
			if test.seed {
				store.set("a.md", "old", "earlier")
			}
			before, _ := store.object("a.md")
			fault := test.fault
			fault.status = http.StatusServiceUnavailable
			fault.apply = !test.lost
			if test.want != nil && fault.apply {
				fault.after = func() { store.set("a.md", "theirs", "someone-else") }
			}
			faults, server := newFaultyS3(t, store, fault)
			clk := newRetryClock()
			err, waits := clk.run(func() error { return test.write(retryClientFor(server, clk), before.etag) })
			if !errors.Is(err, test.want) || (test.want == nil && err != nil) || len(waits) != 1 {
				t.Fatalf("write = %v after waits %v, want %v after one retry", err, waits, test.want)
			}
			// Reading the key before the resend finds the stored try, so the
			// write is not sent a second time.
			if sent := faults.count(fault.op); test.want == nil && sent != 1 {
				t.Fatalf("%s sent %d times, want once", fault.op, sent)
			}
			obj, exists := store.object("a.md")
			switch {
			case test.deleted && exists:
				t.Fatalf("object still stored: %+v", obj)
			case test.want == nil && !test.deleted && (obj.body != "mine" || obj.mutation != "token"):
				t.Fatalf("stored %+v, want this write's bytes and token", obj)
			}
		})
	}
}

// In fallback mode Outpost compares the key itself before an unconditional
// write. A resend must compare again: another writer can change the key while
// the write waits, and the resend would otherwise overwrite or delete that.
func TestS3RetryComparesAgainBeforeAFallbackResend(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, test := range []struct {
		name  string
		fault s3Fault
		seed  bool
		write func(c *s3Client, etag string) error
	}{
		{
			name:  "create",
			fault: s3Fault{op: "put"},
			write: func(c *s3Client, _ string) error {
				return c.putObject(ctx, "a.md", strings.NewReader("mine"), 4, "", "token", "")
			},
		},
		{
			name:  "replace",
			seed:  true,
			fault: s3Fault{op: "put"},
			write: func(c *s3Client, etag string) error {
				return c.putObject(ctx, "a.md", strings.NewReader("mine"), 4, etag, "token", "")
			},
		},
		{
			name:  "delete",
			seed:  true,
			fault: s3Fault{op: "delete", apply: true},
			write: func(c *s3Client, etag string) error { return c.deleteObject(ctx, "a.md", etag) },
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			store := newMemS3()
			if test.seed {
				store.set("a.md", "old", "earlier")
			}
			before, _ := store.object("a.md")
			fault := test.fault
			fault.status = http.StatusServiceUnavailable
			fault.after = func() { store.set("a.md", "theirs", "someone-else") }
			faults, server := newFaultyS3(t, store, fault)
			clk := newRetryClock()
			err, _ := clk.run(func() error {
				client := retryClientFor(server, clk)
				client.locks = &s3KeyLocks{}
				client.mode = &atomic.Uint32{}
				client.mode.Store(s3NoConditionalWrites)
				return test.write(client, before.etag)
			})
			if !errors.Is(err, errS3Condition) || faults.count(fault.op) != 1 {
				t.Fatalf("write = %v after %d sends, want a changed-object refusal and no resend", err, faults.count(fault.op))
			}
			if obj, _ := store.object("a.md"); obj.body != "theirs" {
				t.Fatalf("stored %+v, want the other writer's object kept", obj)
			}
		})
	}
}

// A write whose outcome can't be read back is reported as unavailable, not
// as a changed object: the user should retry, not resolve a conflict.
func TestS3RetryReportsAnUnreadableOutcomeAsUnavailable(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		name string
		// headFailsFrom is the first HEAD that fails; every later one fails too.
		headFailsFrom int64
		fault         s3Fault
		puts          int
	}{
		// The check before the resend can't read the key.
		{name: "check before the resend", headFailsFrom: 1, fault: s3Fault{op: "put", apply: true}, puts: 1},
		// The resend is refused, and the read that would tell this write's
		// stored try from another writer's object fails.
		{name: "read after a refusal", headFailsFrom: 2, fault: s3Fault{op: "put"}, puts: 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			store := newMemS3()
			fault := test.fault
			fault.status = http.StatusServiceUnavailable
			if !fault.apply {
				fault.after = func() { store.set("a.md", "theirs", "someone-else") }
			}
			var heads atomic.Int64
			faultList := []s3Fault{fault}
			for range s3MaxAttempts * 2 {
				faultList = append(faultList, s3Fault{op: "head", status: http.StatusServiceUnavailable, when: func(*http.Request) bool {
					return heads.Load() >= test.headFailsFrom
				}})
			}
			faults := &faultyS3{next: store, faults: faultList, sent: map[string]int{}}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if s3TestOp(r) == "head" {
					heads.Add(1)
				}
				faults.ServeHTTP(w, r)
			}))
			t.Cleanup(server.Close)
			clk := newRetryClock()
			err, _ := clk.run(func() error {
				return retryClientFor(server, clk).putObject(context.Background(), "a.md", strings.NewReader("mine"), 4, "", "token", "")
			})
			if !errors.Is(err, ErrUnavailable) || errors.Is(err, errS3Condition) {
				t.Fatalf("putObject = %v, want storage unavailable rather than a changed object", err)
			}
			if got := faults.count("put"); got != test.puts {
				t.Fatalf("put sent %d times, want %d", got, test.puts)
			}
		})
	}
}

func TestS3RetryStopsWaitingWhenCancelled(t *testing.T) {
	t.Parallel()
	faults, server := newFaultyS3(t, newMemS3(), failing("head", http.StatusServiceUnavailable, s3MaxAttempts)...)
	clk := newRetryClock()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := retryClientFor(server, clk).HeadObject(ctx, "a.md")
		done <- err
	}()
	<-clk.waits
	cancel()
	err := <-done
	if !errors.Is(err, context.Canceled) || !errors.Is(err, ErrUnavailable) || faults.count("head") != 1 {
		t.Fatalf("HeadObject cancelled while waiting = %v after %d sends, want cancellation after one send", err, faults.count("head"))
	}
}

// The case from #296: B2 refuses the conditional create with 501, and the
// first request of the locked-compare run gets a 503.
func TestS3WriteCheckSurvivesOne503AfterTheFallback(t *testing.T) {
	t.Parallel()
	for _, op := range []string{"head", "put"} {
		t.Run(op, func(t *testing.T) {
			t.Parallel()
			b2 := newFakeB2(t)
			var refused atomic.Bool
			faults, server := newFaultyS3(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("If-None-Match") != "" {
					refused.Store(true)
				}
				b2.serve(w, r)
			}), s3Fault{op: op, status: http.StatusServiceUnavailable, when: func(r *http.Request) bool {
				return refused.Load() && r.Header.Get("If-None-Match") == ""
			}})
			clk := newRetryClock()
			client := retryClientFor(server, clk)
			client.locks = &s3KeyLocks{}
			var fallback *s3CheckFailure
			err, waits := clk.run(func() error {
				var err error
				fallback, err = checkS3Writes(context.Background(), client, ".outpost/conditional-probe", true)
				return err
			})
			if err != nil || fallback == nil || len(waits) != 1 {
				t.Fatalf("write check = %v, %v after waits %v; want the fallback to pass after one retry", fallback, err, waits)
			}
			if faults.count(op) < 2 {
				t.Fatalf("%s was not sent again", op)
			}
		})
	}
}
