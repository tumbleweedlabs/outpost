package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
)

type stubLatestSeqProvider struct {
	seqByWorkspace map[string]int64
	err            error
}

func (s *stubLatestSeqProvider) LatestSeq(_ context.Context, workspaceID string) (int64, error) {
	if s.err != nil {
		return 0, s.err
	}
	return s.seqByWorkspace[workspaceID], nil
}

type staticPrincipalAuthenticator struct {
	principal *authctx.Principal
}

func (a staticPrincipalAuthenticator) Authenticate(_ context.Context, _ *http.Request) (*authctx.Principal, error) {
	return a.principal, nil
}

type stubDriveHook struct {
	ready   bool
	touched atomic.Int64
}

func (d *stubDriveHook) IsWorkspaceReady(string) bool { return d.ready }
func (d *stubDriveHook) TouchWorkspace(string)        { d.touched.Add(1) }

func TestConditionalGETWeakETag304AndInvalidation(t *testing.T) {
	t.Parallel()

	seqProvider := &stubLatestSeqProvider{
		seqByWorkspace: map[string]int64{
			"ws_alice": 42,
			"ws_bob":   42,
		},
	}
	driveHook := &stubDriveHook{ready: true}
	serverVer := "1.2.3"
	currentPrincipal := &authctx.Principal{
		UserID:      "usr_alice",
		WorkspaceID: "ws_alice",
		AuthKind:    authctx.AuthKindSession,
	}

	var (
		listHits     atomic.Int64
		reminderHits atomic.Int64
		errorHits    atomic.Int64
	)

	root := chi.NewRouter()
	root.Use(gzipMiddleware())
	api := humachi.New(root, huma.DefaultConfig("Test", "1.0.0"))
	authed := huma.NewGroup(api)
	authed.UseMiddleware(humaAuthMiddleware(api, func() authctx.Authenticator {
		return staticPrincipalAuthenticator{principal: currentPrincipal}
	}, nil))
	authed.UseMiddleware(humaWorkspaceConditionalGETMiddleware(conditionalGETOptions{
		SyncFn:          func() latestSeqReader { return seqProvider },
		DriveFn:         func() driveConditionalHook { return driveHook },
		ServerVersionFn: func() string { return serverVer },
		BootNonce:       "boot-a",
	}))

	// Allowlisted workspace_changes-pure collection route (intentionally omits Cache-Control
	// to prove middleware guarantees Cache-Control: private, no-store on Workspace JSON).
	type listOut struct {
		Body struct {
			Items []string `json:"items"`
		}
	}
	huma.Register(authed, huma.Operation{
		OperationID: "testListDrive",
		Method:      http.MethodGet,
		Path:        "/api/v1/drive/items",
	}, func(_ context.Context, _ *struct {
		Limit int `query:"limit"`
	}) (*listOut, error) {
		listHits.Add(1)
		out := &listOut{}
		out.Body.Items = []string{"a", "b"}
		return out, nil
	})

	// Allowlisted parameterized route that can return 404 (must never emit weak ETag on 404).
	huma.Register(authed, huma.Operation{
		OperationID: "testListBookContacts",
		Method:      http.MethodGet,
		Path:        "/api/v1/address-books/{id}/contacts",
	}, func(_ context.Context, in *struct {
		ID string `path:"id"`
	}) (*listOut, error) {
		errorHits.Add(1)
		if in.ID == "missing" {
			return nil, NewProblem(http.StatusNotFound, "not_found", "address book not found")
		}
		out := &listOut{}
		out.Body.Items = []string{in.ID}
		return out, nil
	})

	// Excluded time-dependent endpoint (reminders).
	huma.Register(authed, huma.Operation{
		OperationID: "testReminders",
		Method:      http.MethodGet,
		Path:        "/api/v1/calendar/reminders",
	}, func(_ context.Context, _ *struct{}) (*listOut, error) {
		reminderHits.Add(1)
		out := &listOut{}
		out.Body.Items = []string{"rem_1"}
		return out, nil
	})

	// Single-item endpoint with its own strong ETag (must not be replaced or weakened).
	type singleOut struct {
		ETag string `header:"ETag"`
		Body struct {
			ID string `json:"id"`
		}
	}
	huma.Register(authed, huma.Operation{
		OperationID: "testGetNote",
		Method:      http.MethodGet,
		Path:        "/api/v1/notes/{id}",
	}, func(_ context.Context, in *struct {
		ID string `path:"id"`
	}) (*singleOut, error) {
		out := &singleOut{ETag: `"strong-note-etag"`}
		out.Body.ID = in.ID
		return out, nil
	})

	// Endpoint explicitly setting Cache-Control: no-store (must preserve exact no-store).
	type noStoreOut struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			OK bool `json:"ok"`
		}
	}
	huma.Register(authed, huma.Operation{
		OperationID: "testDevices",
		Method:      http.MethodGet,
		Path:        "/api/v1/me/devices",
	}, func(_ context.Context, _ *struct{}) (*noStoreOut, error) {
		out := &noStoreOut{CacheControl: "no-store"}
		out.Body.OK = true
		return out, nil
	})

	doReq := func(target, ifNoneMatch string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, target, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		if ifNoneMatch != "" {
			req.Header.Set("If-None-Match", ifNoneMatch)
		}
		rec := httptest.NewRecorder()
		root.ServeHTTP(rec, req)
		return rec
	}

	// 1. Initial GET returns 200, weak ETag, Cache-Control: private, no-store, and invokes handler.
	r1 := doReq("/api/v1/drive/items?limit=10", "")
	if r1.Code != http.StatusOK {
		t.Fatalf("r1 status = %d, want 200", r1.Code)
	}
	etag1 := r1.Header().Get("ETag")
	if !strings.HasPrefix(etag1, `W/"`) || !strings.HasSuffix(etag1, `"`) {
		t.Fatalf("r1 ETag = %q, want weak ETag W/\"...\"", etag1)
	}
	if got := r1.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("r1 Cache-Control = %q, want private, no-store", got)
	}
	if got := r1.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("r1 Content-Encoding = %q, want gzip", got)
	}
	if listHits.Load() != 1 {
		t.Fatalf("listHits = %d, want 1", listHits.Load())
	}

	// 2. Matching If-None-Match short-circuits with 304 BEFORE invoking the handler.
	r2 := doReq("/api/v1/drive/items?limit=10", etag1)
	if r2.Code != http.StatusNotModified {
		t.Fatalf("r2 status = %d, want 304", r2.Code)
	}
	if r2.Body.Len() != 0 {
		t.Fatalf("r2 body len = %d, want 0", r2.Body.Len())
	}
	if got := r2.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("r2 Cache-Control = %q, want private, no-store", got)
	}
	if got := r2.Header().Get("ETag"); got != etag1 {
		t.Fatalf("r2 ETag = %q, want %q", got, etag1)
	}
	if got := r2.Header().Get("Content-Encoding"); got != "" {
		t.Fatalf("r2 Content-Encoding = %q, want empty on 304", got)
	}
	if listHits.Load() != 1 {
		t.Fatalf("listHits after 304 = %d, want 1 (handler must be short-circuited)", listHits.Load())
	}
	if driveHook.touched.Load() != 1 {
		t.Fatalf("driveHook.touched after Drive 304 = %d, want 1", driveHook.touched.Load())
	}

	// 2b. When Drive is unavailable/indexing, conditional GET must bypass 304 so
	// handlers can surface 503/unavailable instead of hiding behind cached state.
	driveHook.ready = false
	rUnready := doReq("/api/v1/drive/items?limit=10", etag1)
	if rUnready.Code != http.StatusOK {
		t.Fatalf("unready Drive status = %d, want 200 (handler executed, not 304)", rUnready.Code)
	}
	if got := rUnready.Header().Get("ETag"); got != "" {
		t.Fatalf("unready Drive ETag = %q, want empty", got)
	}
	if listHits.Load() != 2 {
		t.Fatalf("listHits when Drive unready = %d, want 2", listHits.Load())
	}
	driveHook.ready = true

	// 3. Comma-separated If-None-Match list matches weak ETag.
	r3 := doReq("/api/v1/drive/items?limit=10", `W/"stale", `+etag1+`, "other"`)
	if r3.Code != http.StatusNotModified || listHits.Load() != 2 {
		t.Fatalf("r3 status=%d hits=%d, want 304 and hits=2", r3.Code, listHits.Load())
	}

	// 4. Wildcard If-None-Match: * must NOT short-circuit (so 404/422 routes never return false 304).
	rStar := doReq("/api/v1/address-books/missing/contacts", "*")
	if rStar.Code != http.StatusNotFound {
		t.Fatalf("404 route with If-None-Match:* status = %d, want 404", rStar.Code)
	}
	if got := rStar.Header().Get("ETag"); got != "" {
		t.Fatalf("404 response ETag = %q, want empty", got)
	}

	// 5. Different query string produces a distinct weak ETag and does not 304 against limit=10.
	rDiffQuery := doReq("/api/v1/drive/items?limit=20", etag1)
	if rDiffQuery.Code != http.StatusOK {
		t.Fatalf("different query status = %d, want 200", rDiffQuery.Code)
	}
	if got := rDiffQuery.Header().Get("ETag"); got == "" || got == etag1 {
		t.Fatalf("different query ETag = %q, want distinct non-empty ETag != %q", got, etag1)
	}
	if listHits.Load() != 3 {
		t.Fatalf("listHits = %d, want 3", listHits.Load())
	}

	// 6. Different User/Workspace produces a distinct weak ETag even at the same latest_seq.
	currentPrincipal = &authctx.Principal{
		UserID:      "usr_bob",
		WorkspaceID: "ws_bob",
		AuthKind:    authctx.AuthKindSession,
	}
	rBob := doReq("/api/v1/drive/items?limit=10", etag1)
	if rBob.Code != http.StatusOK {
		t.Fatalf("other workspace status = %d, want 200", rBob.Code)
	}
	if got := rBob.Header().Get("ETag"); got == "" || got == etag1 {
		t.Fatalf("other workspace ETag = %q, want distinct ETag != %q", got, etag1)
	}
	currentPrincipal = &authctx.Principal{
		UserID:      "usr_alice",
		WorkspaceID: "ws_alice",
		AuthKind:    authctx.AuthKindSession,
	}

	// 7. Advancing latest_seq invalidates the ETag immediately.
	seqProvider.seqByWorkspace["ws_alice"] = 43
	rAfterMutation := doReq("/api/v1/drive/items?limit=10", etag1)
	if rAfterMutation.Code != http.StatusOK {
		t.Fatalf("after latest_seq bump status = %d, want 200", rAfterMutation.Code)
	}
	etagAfterSeq := rAfterMutation.Header().Get("ETag")
	if etagAfterSeq == "" || etagAfterSeq == etag1 {
		t.Fatalf("after latest_seq bump ETag = %q, want new ETag != %q", etagAfterSeq, etag1)
	}

	// 8. Changing ServerVersion invalidates the ETag immediately.
	serverVer = "1.2.4"
	rAfterVer := doReq("/api/v1/drive/items?limit=10", etagAfterSeq)
	if rAfterVer.Code != http.StatusOK {
		t.Fatalf("after server version bump status = %d, want 200", rAfterVer.Code)
	}
	if got := rAfterVer.Header().Get("ETag"); got == "" || got == etagAfterSeq {
		t.Fatalf("after server version bump ETag = %q, want new ETag != %q", got, etagAfterSeq)
	}

	// 9. Excluded time-dependent endpoint (reminders) emits no weak ETag and never 304s.
	rRem := doReq("/api/v1/calendar/reminders", etagAfterSeq)
	if rRem.Code != http.StatusOK {
		t.Fatalf("reminders status = %d, want 200", rRem.Code)
	}
	if got := rRem.Header().Get("ETag"); got != "" {
		t.Fatalf("reminders ETag = %q, want empty", got)
	}
	if got := rRem.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("reminders Cache-Control = %q, want private, no-store", got)
	}
	if reminderHits.Load() != 1 {
		t.Fatalf("reminderHits = %d, want 1", reminderHits.Load())
	}

	// 10. Single-item strong ETag and explicit Cache-Control: no-store remain untouched.
	rNote := doReq("/api/v1/notes/itm_1", `"strong-note-etag"`)
	if rNote.Code != http.StatusOK {
		t.Fatalf("note status = %d, want 200", rNote.Code)
	}
	if got := rNote.Header().Get("ETag"); got != `"strong-note-etag"` {
		t.Fatalf("note ETag = %q, want strong ETag preserved", got)
	}
	if got := rNote.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("note Cache-Control = %q, want private, no-store", got)
	}

	rDev := doReq("/api/v1/me/devices", "")
	if rDev.Code != http.StatusOK {
		t.Fatalf("devices status = %d, want 200", rDev.Code)
	}
	if got := rDev.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("devices Cache-Control = %q, want preserved no-store", got)
	}

	// 11. Per-boot nonce changes invalidate ETags across server restarts/restores
	// even with identical User, Workspace, route, server version, and latest_seq.
	tagBootA := computeWeakCollectionETag("boot-a", "usr_alice", "ws_alice", "/api/v1/drive/items", "limit=10", "1.2.3", 42)
	tagBootB := computeWeakCollectionETag("boot-b", "usr_alice", "ws_alice", "/api/v1/drive/items", "limit=10", "1.2.3", 42)
	if tagBootA == tagBootB {
		t.Fatalf("boot nonce did not change weak ETag: %q", tagBootA)
	}
	if _, ok := conditionalGETAllowlist["/api/v1/mail/folders"]; ok {
		t.Fatal("/api/v1/mail/folders must not be on conditionalGETAllowlist because idle sync updates last_synced_at without workspace_changes")
	}
}

func TestIfNoneMatchWeakComparisonEdgeCases(t *testing.T) {
	t.Parallel()

	target := `W/"abcdef0123456789"`
	cases := []struct {
		name   string
		header []string
		want   bool
	}{
		{"exact weak match", []string{`W/"abcdef0123456789"`}, true},
		{"strong equivalent matches under weak comparison", []string{`"abcdef0123456789"`}, true},
		{"list match", []string{`W/"111", "222", W/"abcdef0123456789"`}, true},
		{"multiple headers", []string{`W/"111"`, `W/"abcdef0123456789"`}, true},
		{"comma inside quoted tag", []string{`"a,b,c", W/"abcdef0123456789"`}, true},
		{"lowercase w/ rejected per RFC 9110", []string{`w/"abcdef0123456789"`}, false},
		{"wildcard rejected for middleware short-circuit", []string{"*"}, false},
		{"mismatch", []string{`W/"0000000000000000"`}, false},
		{"empty", nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ifNoneMatchMatchesWeakETag(tc.header, target); got != tc.want {
				t.Fatalf("ifNoneMatchMatchesWeakETag(%v, %q) = %v, want %v", tc.header, target, got, tc.want)
			}
		})
	}
}
