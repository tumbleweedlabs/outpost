package drive

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

// iDriveE2 is what a versioned iDrive e2 bucket with default encryption does
// (#458): it refuses every PUT that carries If-Match, carries out a delete or
// a multipart completion whatever its condition says, and answers HEAD for a
// deleted key with 405.
var iDriveE2 = memS3Quirks{refuseIfMatchPut: true, ignoreDelete: true, ignoreComplete: true, deleteMarkers: true}

// quirkyS3 serves a provider with the given quirks and returns a client that
// sends conditional writes to it.
func quirkyS3(t *testing.T, quirks memS3Quirks, wrap func(http.Handler) http.Handler) (*memS3, *s3Client) {
	t.Helper()
	mem := newMemS3()
	mem.quirks = quirks
	var handler http.Handler = mem
	if wrap != nil {
		handler = wrap(mem)
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client := retryClientFor(server, clock.RealClock{})
	client.locks = &s3KeyLocks{}
	return mem, client
}

func TestS3WriteCheckUsesLockedCompareWhenAConditionIsWrong(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		name    string
		quirks  memS3Quirks
		step    string // the step that shows the problem
		problem string
		status  int
		// writeOnlyPasses is set when a check without the delete steps never
		// meets the problem, so conditional writes stay.
		writeOnlyPasses bool
	}{
		{name: "replace of the current version is refused", quirks: memS3Quirks{refuseIfMatchPut: true}, step: "replace", problem: "refused_current_version", status: 412},
		{name: "create over an existing object is carried out", quirks: memS3Quirks{ignorePut: true}, step: "refuse_create_over_existing", problem: "ignored", status: 200},
		{name: "stale delete is carried out", quirks: memS3Quirks{ignoreDelete: true}, step: "refuse_stale_delete", problem: "ignored", status: 204, writeOnlyPasses: true},
		{name: "iDrive e2", quirks: iDriveE2, step: "replace", problem: "refused_current_version", status: 412},
	} {
		for _, deleteEnabled := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/delete=%v", test.name, deleteEnabled), func(t *testing.T) {
				t.Parallel()
				mem, client := quirkyS3(t, test.quirks, nil)
				const key = ".outpost/conditional-probe"
				// A write-only assignment checks one reserved key every time, so
				// the second check starts from what the first one left.
				for run := range 2 {
					wrong, err := checkS3Writes(t.Context(), client, key, deleteEnabled)
					if err != nil {
						t.Fatalf("check %d = %v, want it to pass with the locked compare", run, err)
					}
					if test.writeOnlyPasses && !deleteEnabled {
						if wrong != nil {
							t.Fatalf("check %d left conditional writes over the %s step", run, wrong.step.name)
						}
						continue
					}
					if wrong == nil {
						t.Fatalf("check %d passed with conditional writes", run)
					}
					if wrong.step.name != test.step || wrong.conditionProblem() != test.problem || wrong.status != test.status {
						t.Fatalf("check %d switched on %s (%s, HTTP %d), want %s (%s, HTTP %d)",
							run, wrong.step.name, wrong.conditionProblem(), wrong.status, test.step, test.problem, test.status)
					}
				}
				obj, exists := mem.object(key)
				if exists == deleteEnabled {
					t.Fatalf("probe object exists=%v with delete=%v", exists, deleteEnabled)
				}
				if exists && obj.mutation == "" {
					t.Fatalf("the check left a probe object without its mutation token: %+v", obj)
				}
			})
		}
	}
}

func TestS3WriteCheckKeepsConditionalWritesOnACorrectProvider(t *testing.T) {
	t.Parallel()
	for _, quirks := range []memS3Quirks{{}, {deleteMarkers: true}} {
		for _, deleteEnabled := range []bool{true, false} {
			t.Run(fmt.Sprintf("%+v/delete=%v", quirks, deleteEnabled), func(t *testing.T) {
				t.Parallel()
				_, client := quirkyS3(t, quirks, nil)
				for run := range 2 {
					if wrong, err := checkS3Writes(t.Context(), client, ".outpost/conditional-probe", deleteEnabled); wrong != nil || err != nil {
						t.Fatalf("check %d = %v, %v; want it to pass with conditional writes", run, wrong, err)
					}
				}
			})
		}
	}
}

// A 412 on the replace is the provider's mistake only while the key still
// serves the version the replace named. Here another writer changed the
// object first, so the refusal is right and the check reports it as before.
func TestS3WriteCheckReportsAReplaceAnotherWriterBeat(t *testing.T) {
	t.Parallel()
	const key = ".outpost/conditional-probe"
	var mem *memS3
	var beaten atomic.Bool
	mem, client := quirkyS3(t, memS3Quirks{}, func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// The replace is the one PUT with If-Match and a body.
			if s3TestOp(r) == "put" && r.Header.Get("If-Match") != "" && r.ContentLength > 0 && beaten.CompareAndSwap(false, true) {
				mem.set(key, "outside write", "")
			}
			next.ServeHTTP(w, r)
		})
	})
	wrong, err := checkS3Writes(t.Context(), client, key, true)
	var failure *s3CheckFailure
	if wrong != nil || !errors.As(err, &failure) {
		t.Fatalf("check = %v, %v; want the replace to fail with conditional writes kept", wrong, err)
	}
	want := "Write check failed: the provider returned HTTP 412 PreconditionFailed when Outpost tried to replace an object. Check the endpoint and try again."
	if failure.step.name != "replace" || failure.problem != s3CheckFailed || failure.adminMessage() != want {
		t.Fatalf("failure = %s: %q", failure.step.name, failure.adminMessage())
	}
	if obj, _ := mem.object(key); obj.body != "outside write" {
		t.Fatalf("the check touched the other writer's object: %+v", obj)
	}
}

// A 409 names another operation on the key. It says nothing about how the
// provider compares versions, so the check fails with conditional writes kept.
func TestS3WriteCheckReportsAConflictOnTheReplace(t *testing.T) {
	t.Parallel()
	const key = ".outpost/conditional-probe"
	mem, client := quirkyS3(t, memS3Quirks{}, func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// The replace is the one PUT with If-Match and a body.
			if s3TestOp(r) == "put" && r.Header.Get("If-Match") != "" && r.ContentLength > 0 {
				w.WriteHeader(http.StatusConflict)
				return
			}
			next.ServeHTTP(w, r)
		})
	})
	wrong, err := checkS3Writes(t.Context(), client, key, true)
	var failure *s3CheckFailure
	if wrong != nil || !errors.As(err, &failure) {
		t.Fatalf("check = %v, %v; want the replace to fail with conditional writes kept", wrong, err)
	}
	want := "Write check failed: the provider returned HTTP 409 when Outpost tried to replace an object. Check the endpoint and try again."
	if failure.step.name != "replace" || failure.problem != s3CheckFailed || failure.status != http.StatusConflict || failure.adminMessage() != want {
		t.Fatalf("failure = %s (HTTP %d): %q", failure.step.name, failure.status, failure.adminMessage())
	}
	if keys, _ := mem.keys(); len(keys) != 0 {
		t.Fatalf("the failed check left %v", keys)
	}
}

// Writes already under way read the mode a check stores. A check that fails
// has not shown that conditions work, so it must not put those writes back on
// them.
func TestS3WriteCheckThatFailsKeepsTheLockedCompare(t *testing.T) {
	t.Parallel()
	check := &s3WriteCheck{}
	check.store(s3VerifiedWrite | s3VerifiedDelete | s3NoConditionalWrites)
	if got := check.store(0); got != s3NoConditionalWrites {
		t.Fatalf("a failed check stored %b, want the locked compare kept and nothing verified", got)
	}
	if got := check.store(s3VerifiedWrite); got != s3VerifiedWrite {
		t.Fatalf("a check that passed with conditional writes stored %b", got)
	}
	check.verified.Or(s3NoMultipartConditions)
	if got := check.store(0); got != s3NoMultipartConditions {
		t.Fatalf("a failed check stored %b, want what an upload found kept", got)
	}
}

func TestS3HeadObjectReadsADeleteMarkerAsNotFound(t *testing.T) {
	t.Parallel()
	mem, client := quirkyS3(t, memS3Quirks{deleteMarkers: true}, func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/not-allowed") {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			next.ServeHTTP(w, r)
		})
	})
	ctx := t.Context()
	mem.set("deleted.txt", "body", "token")
	meta, err := client.HeadObject(ctx, "deleted.txt")
	if err != nil {
		t.Fatal(err)
	}
	if err := client.deleteObject(ctx, "deleted.txt", meta.ETag); err != nil {
		t.Fatal(err)
	}
	if _, err := client.HeadObject(ctx, "deleted.txt"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("HEAD for a delete marker = %v, want ErrNotFound", err)
	}
	// The locked compare reads the key first, so a create over a delete
	// marker depends on that answer.
	locked := *client
	locked.mode = new(atomic.Uint32)
	locked.mode.Store(s3NoConditionalWrites)
	if err := locked.putObject(ctx, "deleted.txt", strings.NewReader("again"), 5, "", "second", ""); err != nil {
		t.Fatalf("create over a delete marker: %v", err)
	}
	if obj, _ := mem.object("deleted.txt"); obj.body != "again" {
		t.Fatalf("stored %+v", obj)
	}
	var status *s3StatusError
	if _, err := client.HeadObject(ctx, "not-allowed"); errors.Is(err, ErrNotFound) || !errors.As(err, &status) || status.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("HEAD answered 405 without a delete marker = %v, want the 405 reported", err)
	}
}

func TestS3LargeUploadSwitchesToLockedCompareWhenCompletionIgnoresConditions(t *testing.T) {
	t.Parallel()
	for _, permissions := range []int64{s3Write, s3Delete} {
		t.Run(fmt.Sprintf("permissions=%d", permissions), func(t *testing.T) {
			t.Parallel()
			mem, client := quirkyS3(t, memS3Quirks{ignoreComplete: true}, nil)
			check := &s3WriteCheck{}
			check.store(s3VerifiedWrite)
			client.mode = &check.verified
			m := &s3StorageBackend{target: s3WorkspaceTarget{permissions: permissions, cfg: config.S3Settings{Bucket: "bucket"}, prefix: "ws"}, client: client}
			ctx := t.Context()
			upload, err := m.largeUploadClient(ctx)
			if err != nil {
				t.Fatalf("largeUploadClient = %v, want the locked compare", err)
			}
			if !client.fallbackWrites() || !upload.fallbackWrites() {
				t.Fatal("writes still send conditions the provider ignores on multipart completion")
			}
			// The write check does not test multipart completion, so its next
			// result must not put writes back on conditions.
			check.store(s3VerifiedWrite | s3VerifiedDelete)
			if !client.fallbackWrites() || check.verified.Load()&s3VerifiedDelete == 0 {
				t.Fatalf("a later write check stored %b", check.verified.Load())
			}
			keys, uploads := mem.keys()
			wantKeys := []string{"ws/.outpost/multipart-write"}
			if permissions == s3Delete {
				wantKeys = nil
			}
			if fmt.Sprint(keys) != fmt.Sprint(wantKeys) || uploads != 0 {
				t.Fatalf("the probe left objects %v and %d open uploads, want %v and none", keys, uploads, wantKeys)
			}

			mem.set("ws/big.bin", "current", "first")
			headers := http.Header{"X-Amz-Meta-Outpost-Mutation": {"second"}}
			if err := upload.putMultipart(ctx, "ws/big.bin", strings.NewReader("stale"), 5, "old", headers); !errors.Is(err, errS3Condition) {
				t.Fatalf("stale multipart replace = %v, want errS3Condition", err)
			}
			if err := upload.putMultipart(ctx, "ws/big.bin", strings.NewReader("taken"), 5, "", headers); !errors.Is(err, errS3Condition) {
				t.Fatalf("multipart create over an existing object = %v, want errS3Condition", err)
			}
			obj, _ := mem.object("ws/big.bin")
			if obj.body != "current" {
				t.Fatalf("a refused multipart upload replaced the object: %+v", obj)
			}
			if err := upload.putMultipart(ctx, "ws/big.bin", strings.NewReader("fresh"), 5, obj.etag, headers); err != nil {
				t.Fatalf("multipart replace of the current version: %v", err)
			}
			if obj, _ := mem.object("ws/big.bin"); obj.body != "fresh" || obj.mutation != "second" {
				t.Fatalf("multipart replace stored %+v", obj)
			}
		})
	}
}

func TestS3LargeUploadKeepsConditionsWhenCompletionHonorsThem(t *testing.T) {
	t.Parallel()
	mem, client := quirkyS3(t, memS3Quirks{}, nil)
	client.mode = new(atomic.Uint32)
	m := &s3StorageBackend{target: s3WorkspaceTarget{permissions: s3Delete, prefix: "ws"}, client: client}
	upload, err := m.largeUploadClient(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if client.fallbackWrites() || upload.fallbackWrites() {
		t.Fatal("a provider that honors multipart conditions was put on the locked compare")
	}
	if keys, uploads := mem.keys(); len(keys) != 0 || uploads != 0 {
		t.Fatalf("the probe left objects %v and %d open uploads", keys, uploads)
	}
}

// The write check found conditions wrong, so a large upload starts on the
// locked compare with no multipart test. A check that ends while the upload
// sends its parts can put the assignment back on conditions. The upload must
// still complete with the locked compare: nothing tested this provider's
// multipart completion, and here it ignores conditions.
func TestS3LargeUploadKeepsTheLockedCompareThroughALaterWriteCheck(t *testing.T) {
	t.Parallel()
	mem, client := quirkyS3(t, memS3Quirks{ignoreComplete: true}, nil)
	check := &s3WriteCheck{}
	check.store(s3VerifiedWrite | s3NoConditionalWrites)
	client.mode = &check.verified
	m := &s3StorageBackend{target: s3WorkspaceTarget{permissions: s3Write, prefix: "ws"}, client: client}
	ctx := t.Context()
	upload, err := m.largeUploadClient(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if keys, uploads := mem.keys(); len(keys) != 0 || uploads != 0 {
		t.Fatalf("an upload already on the locked compare tested multipart completion: %v, %d open uploads", keys, uploads)
	}
	check.store(s3VerifiedWrite)
	if client.fallbackWrites() {
		t.Fatal("the later check did not put the assignment back on conditional writes")
	}
	mem.set("ws/big.bin", "current", "first")
	headers := http.Header{"X-Amz-Meta-Outpost-Mutation": {"second"}}
	if err := upload.putMultipart(ctx, "ws/big.bin", strings.NewReader("stale"), 5, "old", headers); !errors.Is(err, errS3Condition) {
		t.Fatalf("stale multipart replace = %v, want errS3Condition", err)
	}
	if obj, _ := mem.object("ws/big.bin"); obj.body != "current" {
		t.Fatalf("the upload replaced a version it did not name: %+v", obj)
	}
}
