package drive

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

type fakeB2Object struct {
	body, etag, mutation string
}

// fakeB2 behaves like a provider without conditional writes: any write that
// carries If-Match or If-None-Match gets 501 NotImplemented.
type fakeB2 struct {
	mu        sync.Mutex
	objects   map[string]fakeB2Object
	version   int
	puts      map[string]int
	deletes   map[string]int
	staged    map[string]string
	deny      map[string]bool // method -> 403 AccessDenied
	refuseAll bool            // 501 for unconditional PUTs too
	// beforePut runs before an unconditional PUT applies, outside the lock.
	beforePut func(key string)
	// afterPut runs after a PUT applies, under the lock.
	afterPut func(key string)
	server   *httptest.Server
}

func newFakeB2(t *testing.T) *fakeB2 {
	t.Helper()
	f := &fakeB2{objects: map[string]fakeB2Object{}, puts: map[string]int{}, deletes: map[string]int{}, staged: map[string]string{}, deny: map[string]bool{}}
	f.server = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeB2) client(fallback bool) *s3Client {
	cfg := config.S3Settings{Endpoint: f.server.URL, Bucket: "bucket", PathStyle: true, AccessKeyID: "id", SecretAccessKey: "secret", Region: "us-east-1"}
	client := newS3Client(cfg, f.server.Client(), clock.RealClock{})
	client.locks = &s3KeyLocks{}
	if fallback {
		client.mode = new(atomic.Uint32)
		client.mode.Store(s3NoConditionalWrites)
	}
	return client
}

func (f *fakeB2) refuse(w http.ResponseWriter, status int, code string) {
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, "<Error><Code>%s</Code><Message>refused</Message></Error>", code)
}

func (f *fakeB2) serve(w http.ResponseWriter, r *http.Request) {
	key := strings.TrimPrefix(r.URL.Path, "/bucket/")
	query := r.URL.Query()
	conditional := r.Header.Get("If-Match") != "" || r.Header.Get("If-None-Match") != ""
	f.mu.Lock()
	denied := f.deny[r.Method]
	refuseAll := f.refuseAll
	f.mu.Unlock()
	if r.Method != http.MethodHead && r.Method != http.MethodGet {
		switch {
		case conditional:
			f.refuse(w, http.StatusNotImplemented, "NotImplemented")
			return
		case denied:
			f.refuse(w, http.StatusForbidden, "AccessDenied")
			return
		case refuseAll && r.Method == http.MethodPut:
			f.refuse(w, http.StatusNotImplemented, "NotImplemented")
			return
		}
	}
	switch {
	case r.Method == http.MethodHead:
		f.mu.Lock()
		obj, ok := f.objects[key]
		f.mu.Unlock()
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("ETag", `"`+obj.etag+`"`)
		w.Header().Set("X-Amz-Meta-Outpost-Mutation", obj.mutation)
		w.Header().Set("Content-Length", fmt.Sprint(len(obj.body)))
		w.WriteHeader(http.StatusOK)
	case r.Method == http.MethodPost && query.Has("uploads"):
		f.mu.Lock()
		f.staged[key+"#mutation"] = r.Header.Get("X-Amz-Meta-Outpost-Mutation")
		f.mu.Unlock()
		_, _ = io.WriteString(w, "<InitiateMultipartUploadResult><UploadId>up</UploadId></InitiateMultipartUploadResult>")
	case r.Method == http.MethodPut && query.Get("uploadId") == "up":
		raw, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.staged[key] += string(raw)
		f.mu.Unlock()
		w.Header().Set("ETag", `"part"`)
		w.WriteHeader(http.StatusOK)
	case r.Method == http.MethodPost && query.Get("uploadId") == "up":
		f.mu.Lock()
		f.version++
		etag := fmt.Sprintf("v%d", f.version)
		f.objects[key] = fakeB2Object{body: f.staged[key], etag: etag, mutation: f.staged[key+"#mutation"]}
		f.puts[key]++
		delete(f.staged, key)
		f.mu.Unlock()
		_, _ = fmt.Fprintf(w, "<CompleteMultipartUploadResult><ETag>%s</ETag></CompleteMultipartUploadResult>", etag)
	case r.Method == http.MethodDelete && query.Get("uploadId") == "up":
		f.mu.Lock()
		delete(f.staged, key)
		f.deletes[key+"#abort"]++
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPut:
		raw, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		hold := f.beforePut
		f.mu.Unlock()
		if hold != nil {
			hold(key)
		}
		f.mu.Lock()
		f.version++
		f.objects[key] = fakeB2Object{body: string(raw), etag: fmt.Sprintf("v%d", f.version), mutation: r.Header.Get("X-Amz-Meta-Outpost-Mutation")}
		f.puts[key]++
		if f.afterPut != nil {
			f.afterPut(key)
		}
		f.mu.Unlock()
		w.WriteHeader(http.StatusOK)
	case r.Method == http.MethodDelete:
		f.mu.Lock()
		delete(f.objects, key)
		f.deletes[key]++
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusBadRequest)
	}
}

// configure changes the fake's behavior while its handlers may be running.
func (f *fakeB2) configure(change func(*fakeB2)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change(f)
}

func (f *fakeB2) state(key string) (fakeB2Object, bool, int, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	obj, ok := f.objects[key]
	return obj, ok, f.puts[key], f.deletes[key]
}

func TestS3WriteCheckFallsBackWhenConditionsAre501(t *testing.T) {
	t.Parallel()
	for _, deleteEnabled := range []bool{true, false} {
		t.Run(fmt.Sprintf("delete=%v", deleteEnabled), func(t *testing.T) {
			t.Parallel()
			b2 := newFakeB2(t)
			refused, err := checkS3Writes(t.Context(), b2.client(false), ".outpost/conditional-probe", deleteEnabled)
			if err != nil || refused == nil {
				t.Fatalf("checkS3Writes = %v, %v; want fallback with no error", refused, err)
			}
			if refused.step.name != "create" || refused.status != 501 || refused.code != "NotImplemented" {
				t.Fatalf("refused step = %s HTTP %d %s, want create HTTP 501 NotImplemented", refused.step.name, refused.status, refused.code)
			}
			_, exists, puts, deletes := b2.state(".outpost/conditional-probe")
			if exists == deleteEnabled || puts != 2 || deletes != map[bool]int{true: 1}[deleteEnabled] {
				t.Fatalf("probe left exists=%v after %d puts and %d deletes", exists, puts, deletes)
			}
		})
	}
}

func TestS3WriteCheckTellsDeniedFromUnsupported(t *testing.T) {
	t.Parallel()
	check := func(t *testing.T, b2 *fakeB2) (bool, *s3CheckFailure) {
		t.Helper()
		refused, err := checkS3Writes(t.Context(), b2.client(false), ".outpost/conditional-probe", true)
		var failure *s3CheckFailure
		if !errors.As(err, &failure) {
			t.Fatalf("checkS3Writes error = %v, want a step failure", err)
		}
		return refused != nil, failure
	}

	t.Run("put denied", func(t *testing.T) {
		t.Parallel()
		b2 := newFakeB2(t)
		b2.configure(func(f *fakeB2) { f.deny[http.MethodPut] = true })
		noConditions, failure := check(t, b2)
		want := "Write check failed: the provider denied access (HTTP 403 AccessDenied) when Outpost tried to create an object. Grant s3:PutObject under the effective prefix."
		if !noConditions || failure.problem != s3CheckDenied || failure.step.name != "create" || failure.adminMessage() != want {
			t.Fatalf("noConditions=%v failure=%q step=%s", noConditions, failure.adminMessage(), failure.step.name)
		}
	})
	t.Run("delete denied", func(t *testing.T) {
		t.Parallel()
		b2 := newFakeB2(t)
		b2.configure(func(f *fakeB2) { f.deny[http.MethodDelete] = true })
		noConditions, failure := check(t, b2)
		if !noConditions || failure.problem != s3CheckDenied || !failure.step.delete ||
			!strings.HasPrefix(failure.adminMessage(), "Delete check failed: the provider denied access (HTTP 403 AccessDenied)") ||
			!strings.Contains(failure.adminMessage(), "Grant s3:DeleteObject") {
			t.Fatalf("noConditions=%v failure=%q", noConditions, failure.adminMessage())
		}
	})
	t.Run("put unsupported", func(t *testing.T) {
		t.Parallel()
		b2 := newFakeB2(t)
		b2.configure(func(f *fakeB2) { f.refuseAll = true })
		_, failure := check(t, b2)
		want := "Write check failed: the provider does not support the request (HTTP 501 NotImplemented) Outpost sent to create an object."
		if failure.problem != s3CheckUnsupported || !strings.HasPrefix(failure.adminMessage(), want) {
			t.Fatalf("failure=%q", failure.adminMessage())
		}
	})
}

// Two Outpost writers race to create one key. The first PUT is held at the
// provider while the second writer waits on the key lock; only one may land.
func TestS3FallbackWritesToOneKeyNeverBothSucceed(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		name  string
		match func(etag string) string
	}{
		{name: "create", match: func(string) string { return "" }},
		{name: "replace", match: func(etag string) string { return etag }},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			b2 := newFakeB2(t)
			const key = "notes/race.md"
			etag := ""
			if test.name == "replace" {
				if err := b2.client(true).putObject(t.Context(), key, strings.NewReader("base"), 4, "", "base", ""); err != nil {
					t.Fatal(err)
				}
				obj, _, _, _ := b2.state(key)
				etag = obj.etag
			}
			arrived := make(chan struct{})
			release := make(chan struct{})
			var holdOnce sync.Once
			b2.configure(func(f *fakeB2) {
				f.beforePut = func(string) {
					holdOnce.Do(func() {
						close(arrived)
						<-release
					})
				}
			})
			waiting := make(chan struct{})
			first, second := b2.client(true), b2.client(true)
			second.locks = first.locks
			first.locks.onWait = func(string) { close(waiting) }

			results := make(chan error, 2)
			go func() {
				results <- first.putObject(t.Context(), key, strings.NewReader("one"), 3, test.match(etag), "one", "")
			}()
			<-arrived
			go func() {
				results <- second.putObject(t.Context(), key, strings.NewReader("two"), 3, test.match(etag), "two", "")
			}()
			<-waiting
			close(release)
			var won, conflicted int
			for range 2 {
				switch err := <-results; {
				case err == nil:
					won++
				case errors.Is(err, errS3Condition):
					conflicted++
				default:
					t.Fatalf("unexpected write error: %v", err)
				}
			}
			obj, _, puts, _ := b2.state(key)
			wantPuts := map[string]int{"create": 1, "replace": 2}[test.name]
			if won != 1 || conflicted != 1 || puts != wantPuts || obj.body != "one" || obj.mutation != "one" {
				t.Fatalf("won=%d conflicted=%d puts=%d object=%+v", won, conflicted, puts, obj)
			}
		})
	}
}

func TestS3FallbackRefusesStaleWritesBeforeSending(t *testing.T) {
	t.Parallel()
	b2 := newFakeB2(t)
	client := b2.client(true)
	ctx := t.Context()
	const key = "file.txt"
	if err := client.putObject(ctx, key, strings.NewReader("a"), 1, "", "m1", ""); err != nil {
		t.Fatal(err)
	}
	obj, _, _, _ := b2.state(key)
	for name, err := range map[string]error{
		"create over existing": client.putObject(ctx, key, strings.NewReader("b"), 1, "", "m2", ""),
		"stale replace":        client.putObject(ctx, key, strings.NewReader("b"), 1, "stale", "m2", ""),
		"replace missing":      client.putObject(ctx, "missing.txt", strings.NewReader("b"), 1, obj.etag, "m2", ""),
		"stale delete":         client.deleteObject(ctx, key, "stale"),
		"delete missing":       client.deleteObject(ctx, "missing.txt", obj.etag),
	} {
		if !errors.Is(err, errS3Condition) {
			t.Errorf("%s = %v, want errS3Condition", name, err)
		}
	}
	after, exists, puts, deletes := b2.state(key)
	if !exists || after != obj || puts != 1 || deletes != 0 {
		t.Fatalf("stale writes reached storage: object=%+v puts=%d deletes=%d", after, puts, deletes)
	}
	if err := client.deleteObject(ctx, key, obj.etag); err != nil {
		t.Fatalf("fresh delete: %v", err)
	}
	if _, exists, _, _ := b2.state(key); exists {
		t.Fatal("fresh delete left the object")
	}
}

// An outside writer lands between Outpost's unconditional PUT and its
// HeadObject confirmation. Outpost must not report its write as published.
func TestS3FallbackConfirmsItsMutationLanded(t *testing.T) {
	t.Parallel()
	b2 := newFakeB2(t)
	b2.configure(func(f *fakeB2) {
		f.afterPut = func(key string) {
			obj := f.objects[key]
			obj.mutation = "outside"
			f.objects[key] = obj
		}
	})
	err := b2.client(true).putObject(t.Context(), "file.txt", strings.NewReader("a"), 1, "", "mine", "")
	if !errors.Is(err, errS3Condition) {
		t.Fatalf("putObject = %v, want errS3Condition", err)
	}
}

func TestS3FallbackMultipartComparesBeforeCompletion(t *testing.T) {
	t.Parallel()
	b2 := newFakeB2(t)
	client := b2.client(true)
	ctx := t.Context()
	const key = "big.bin"
	headers := http.Header{"X-Amz-Meta-Outpost-Mutation": {"first"}}
	if err := client.putMultipart(ctx, key, strings.NewReader("payload"), 7, "", headers); err != nil {
		t.Fatalf("multipart create: %v", err)
	}
	obj, _, _, _ := b2.state(key)
	if obj.body != "payload" || obj.mutation != "first" {
		t.Fatalf("multipart create stored %+v", obj)
	}
	headers.Set("X-Amz-Meta-Outpost-Mutation", "second")
	if err := client.putMultipart(ctx, key, strings.NewReader("stale"), 5, "old", headers); !errors.Is(err, errS3Condition) {
		t.Fatalf("stale multipart replace = %v, want errS3Condition", err)
	}
	if err := client.putMultipart(ctx, key, strings.NewReader("taken"), 5, "", headers); !errors.Is(err, errS3Condition) {
		t.Fatalf("multipart create over existing = %v, want errS3Condition", err)
	}
	if after, _, _, aborts := b2.state(key + "#abort"); after.body != "" || aborts != 2 {
		t.Fatalf("refused multipart uploads were not aborted: %d", aborts)
	}
	if err := client.putMultipart(ctx, key, strings.NewReader("fresh"), 5, obj.etag, headers); err != nil {
		t.Fatalf("fresh multipart replace: %v", err)
	}
	if obj, _, puts, _ := b2.state(key); obj.body != "fresh" || obj.mutation != "second" || puts != 2 {
		t.Fatalf("fresh multipart replace stored %+v after %d completions", obj, puts)
	}
}

func TestS3KeyLocksReleaseWaitersOnCancel(t *testing.T) {
	t.Parallel()
	var locks s3KeyLocks
	unlock, err := locks.lock(t.Context(), "k")
	if err != nil {
		t.Fatal(err)
	}
	waiting := make(chan struct{})
	locks.mu.Lock()
	locks.onWait = func(string) { close(waiting) }
	locks.mu.Unlock()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		_, err := locks.lock(ctx, "k")
		done <- err
	}()
	<-waiting
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiter error = %v, want context.Canceled", err)
	}
	unlock()
	unlock() // a second call is a no-op
	locks.mu.Lock()
	left := len(locks.held)
	locks.mu.Unlock()
	if left != 0 {
		t.Fatalf("lock table kept %d entries", left)
	}
}
