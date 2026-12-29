package sse_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type sseFrame struct {
	ID      string
	Event   string
	Data    string
	Comment string
}

func readNextFrame(t *testing.T, r *bufio.Reader) (sseFrame, error) {
	t.Helper()
	var frame sseFrame
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return frame, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			if frame.ID != "" || frame.Event != "" || frame.Data != "" || frame.Comment != "" {
				if frame.ID == "" && frame.Event == "" && frame.Data == "" && frame.Comment == "connected" {
					frame = sseFrame{}
					continue
				}
				return frame, nil
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			frame.Comment = strings.TrimSpace(strings.TrimPrefix(line, ":"))
		} else if strings.HasPrefix(line, "id:") {
			frame.ID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		} else if strings.HasPrefix(line, "event:") {
			frame.Event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		} else if strings.HasPrefix(line, "data:") {
			frame.Data = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		}
	}
}

func newTestSSEServer(t *testing.T, opts sse.HubOptions, principalFn func(*http.Request) *authctx.Principal) (*sse.Hub, *httptest.Server) {
	t.Helper()
	hub := sse.NewHub(opts)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := principalFn(r)
		if p != nil {
			r = r.WithContext(authctx.WithPrincipal(r.Context(), p))
		}
		hub.ServeHTTP(w, r)
	}))
	t.Cleanup(func() {
		hub.Shutdown()
		srv.Close()
	})
	return hub, srv
}

func waitUntil(t *testing.T, fn func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		runtime.Gosched()
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestSSEHeadersPingThinEventsAndPillarFiltering(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	hub, srv := newTestSSEServer(t, sse.HubOptions{Clock: fc}, func(r *http.Request) *authctx.Principal {
		ws := r.Header.Get("X-Workspace")
		return &authctx.Principal{
			UserID:      "usr_" + ws,
			WorkspaceID: ws,
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_" + ws,
		}
	})

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"?pillars=notes", nil)
	req.Header.Set("X-Workspace", "ws_a")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET SSE: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/event-stream" {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("Cache-Control = %q, want no-cache", cc)
	}
	if xab := resp.Header.Get("X-Accel-Buffering"); xab != "no" {
		t.Fatalf("X-Accel-Buffering = %q, want no", xab)
	}

	reader := bufio.NewReader(resp.Body)

	// Wait until the 25s ping ticker is registered, then advance FakeClock by 25s.
	waitUntil(t, func() bool { return fc.ActiveTimers() >= 1 }, "ping ticker registration")
	fc.Advance(25 * time.Second)

	pingFrame, err := readNextFrame(t, reader)
	if err != nil {
		t.Fatalf("read ping frame: %v", err)
	}
	if pingFrame.Comment != "ping" {
		t.Fatalf("expected ': ping' comment, got %+v", pingFrame)
	}

	// Publish changes: mail (filtered out), ws_b notes (wrong workspace), ws_a notes (delivered).
	hub.PublishChange(wsync.Change{Seq: 1, WorkspaceID: "ws_a", Pillar: "mail", ResourceType: "message", ResourceID: "msg_1", Op: wsync.OpUpsert})
	hub.PublishChange(wsync.Change{Seq: 2, WorkspaceID: "ws_b", Pillar: "notes", ResourceType: "note", ResourceID: "itm_b", Op: wsync.OpUpsert})
	etag := "v1"
	hub.PublishChange(wsync.Change{Seq: 3, WorkspaceID: "ws_a", Pillar: "notes", ResourceType: "note", ResourceID: "itm_a", Op: wsync.OpUpsert, ETag: &etag})

	evFrame, err := readNextFrame(t, reader)
	if err != nil {
		t.Fatalf("read item.changed frame: %v", err)
	}
	if evFrame.ID != "3" || evFrame.Event != sse.EventItemChanged {
		t.Fatalf("unexpected item.changed frame: %+v", evFrame)
	}
	var payload sse.ItemChangedEvent
	if err := json.Unmarshal([]byte(evFrame.Data), &payload); err != nil {
		t.Fatalf("unmarshal item.changed: %v", err)
	}
	if payload.Seq != 3 || payload.Pillar != "notes" || payload.ResourceID != "itm_a" || payload.ETag == nil || *payload.ETag != "v1" {
		t.Fatalf("unexpected item.changed payload: %+v", payload)
	}

	// Operational events (job.updated & sync.status) are delivered regardless of pillar filter.
	hub.PublishJobUpdated(jobs.Job{ID: "job_1", WorkspaceID: "ws_a", Kind: "drive.move", Status: jobs.StatusRunning})
	jobFrame, err := readNextFrame(t, reader)
	if err != nil {
		t.Fatalf("read job.updated: %v", err)
	}
	if jobFrame.Event != sse.EventJobUpdated {
		t.Fatalf("expected job.updated, got %+v", jobFrame)
	}
}

func TestSSELastEventIDReplayAndResyncRequired(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	_, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:     fc,
		Replayer:  syncSvc,
		MaxReplay: 3, // small cap to test >maxReplay cleanly
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{UserID: "usr_1", WorkspaceID: "ws_1", AuthKind: authctx.AuthKindSession, TokenID: "ses_1"}
	})

	// Seed 5 changes.
	var seqs []int64
	for i := 0; i < 5; i++ {
		ch, err := syncSvc.AppendChange(ctx, wsync.AppendInput{
			WorkspaceID:  "ws_1",
			Pillar:       "notes",
			ResourceType: "note",
			ResourceID:   "itm_" + strconv.Itoa(i),
			Op:           wsync.OpUpsert,
		})
		if err != nil {
			t.Fatalf("AppendChange(%d): %v", i, err)
		}
		seqs = append(seqs, ch.Seq)
	}

	// 1. Short gap (Last-Event-ID = seqs[2], 2 events missing <= MaxReplay 3) -> replays seqs[3], seqs[4].
	reqShort, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	reqShort.Header.Set("Last-Event-ID", strconv.FormatInt(seqs[2], 10))
	respShort, err := srv.Client().Do(reqShort)
	if err != nil {
		t.Fatalf("GET short replay: %v", err)
	}
	rShort := bufio.NewReader(respShort.Body)
	f1, err := readNextFrame(t, rShort)
	if err != nil || f1.ID != strconv.FormatInt(seqs[3], 10) || f1.Event != sse.EventItemChanged {
		t.Fatalf("replay frame 1 = (%+v, %v), want id=%d", f1, err, seqs[3])
	}
	f2, err := readNextFrame(t, rShort)
	if err != nil || f2.ID != strconv.FormatInt(seqs[4], 10) || f2.Event != sse.EventItemChanged {
		t.Fatalf("replay frame 2 = (%+v, %v), want id=%d", f2, err, seqs[4])
	}
	_ = respShort.Body.Close()

	// 2. Large gap (Last-Event-ID = 0, 5 events > MaxReplay 3) -> emits resync.required (gap_too_large).
	reqLarge, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	reqLarge.Header.Set("Last-Event-ID", "0")
	respLarge, err := srv.Client().Do(reqLarge)
	if err != nil {
		t.Fatalf("GET large replay: %v", err)
	}
	fLarge, err := readNextFrame(t, bufio.NewReader(respLarge.Body))
	_ = respLarge.Body.Close()
	if err != nil || fLarge.Event != sse.EventResyncRequired {
		t.Fatalf("large gap frame = (%+v, %v), want resync.required", fLarge, err)
	}
	var resyncLarge sse.ResyncRequiredEvent
	if err := json.Unmarshal([]byte(fLarge.Data), &resyncLarge); err != nil || resyncLarge.Reason != "gap_too_large" {
		t.Fatalf("unexpected resyncLarge: %+v (%v)", resyncLarge, err)
	}

	// 3. Expired cursor after pruning -> emits resync.required (cursor_expired).
	fc.Advance(31 * 24 * time.Hour)
	if _, err := syncSvc.PruneBefore(ctx, fc.Now().Add(-30*24*time.Hour)); err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	reqExp, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	reqExp.Header.Set("Last-Event-ID", strconv.FormatInt(seqs[0], 10))
	respExp, err := srv.Client().Do(reqExp)
	if err != nil {
		t.Fatalf("GET expired replay: %v", err)
	}
	fExp, err := readNextFrame(t, bufio.NewReader(respExp.Body))
	_ = respExp.Body.Close()
	if err != nil || fExp.Event != sse.EventResyncRequired {
		t.Fatalf("expired frame = (%+v, %v), want resync.required", fExp, err)
	}
	var resyncExp sse.ResyncRequiredEvent
	if err := json.Unmarshal([]byte(fExp.Data), &resyncExp); err != nil || resyncExp.Reason != "cursor_expired" {
		t.Fatalf("unexpected resyncExp: %+v (%v)", resyncExp, err)
	}

	// 4. Invalid Last-Event-ID reports resync.required with real latest_seq (N4).
	reqBad, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	reqBad.Header.Set("Last-Event-ID", "not-a-number")
	respBad, err := srv.Client().Do(reqBad)
	if err != nil {
		t.Fatalf("GET invalid Last-Event-ID: %v", err)
	}
	fBad, err := readNextFrame(t, bufio.NewReader(respBad.Body))
	_ = respBad.Body.Close()
	if err != nil || fBad.Event != sse.EventResyncRequired {
		t.Fatalf("invalid Last-Event-ID frame = (%+v, %v), want resync.required", fBad, err)
	}
	var resyncBad sse.ResyncRequiredEvent
	if err := json.Unmarshal([]byte(fBad.Data), &resyncBad); err != nil || resyncBad.Reason != "invalid_last_event_id" || resyncBad.LatestSeq != seqs[len(seqs)-1] {
		t.Fatalf("unexpected resyncBad: %+v (want latest_seq=%d, err=%v)", resyncBad, seqs[len(seqs)-1], err)
	}
}

func TestSSEAuthExpiredAndStalledConsumerAndTargetedDisconnect(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	exp := start.Add(15 * time.Minute)

	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:      fc,
		BufferSize: 2, // tiny bounded buffer to deterministically trigger stalled-consumer disconnect
	}, func(r *http.Request) *authctx.Principal {
		mode := r.URL.Query().Get("mode")
		p := &authctx.Principal{
			UserID:      "usr_1",
			WorkspaceID: "ws_1",
			AuthKind:    authctx.AuthKindOAuthBearer,
			TokenID:     "tok_" + mode,
		}
		if mode == "expiring" {
			p.ExpiresAt = &exp
		}
		return p
	})

	// 1. Bearer token expiry emits auth.expired and closes stream.
	respExp, err := srv.Client().Get(srv.URL + "?mode=expiring")
	if err != nil {
		t.Fatalf("GET expiring: %v", err)
	}
	waitUntil(t, func() bool { return fc.ActiveTimers() >= 2 }, "expiry timer + ping ticker")
	fc.Advance(15 * time.Minute)

	rExp := bufio.NewReader(respExp.Body)
	var sawAuthExpired bool
	for {
		f, err := readNextFrame(t, rExp)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("read expiring stream: %v", err)
		}
		if f.Event == sse.EventAuthExpired {
			sawAuthExpired = true
		}
	}
	_ = respExp.Body.Close()
	if !sawAuthExpired {
		t.Fatal("expected auth.expired event before stream closed")
	}

	// 2. Targeted DisconnectToken disconnects only the matching stream.
	respTokA, err := srv.Client().Get(srv.URL + "?mode=tokA")
	if err != nil {
		t.Fatalf("GET tokA: %v", err)
	}
	defer respTokA.Body.Close()
	respTokB, err := srv.Client().Get(srv.URL + "?mode=tokB")
	if err != nil {
		t.Fatalf("GET tokB: %v", err)
	}
	defer respTokB.Body.Close()

	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_1") == 2 }, "2 active connections")
	hub.DisconnectToken("tok_tokA", "session_revoked")
	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_1") == 1 }, "tokA disconnected while tokB stays")

	rTokA := bufio.NewReader(respTokA.Body)
	revFrame, err := readNextFrame(t, rTokA)
	if err != nil {
		t.Fatalf("read revoked frame on tokA: %v", err)
	}
	if revFrame.Event != sse.EventAuthRevoked {
		t.Fatalf("tokA terminal event = %q, want %q", revFrame.Event, sse.EventAuthRevoked)
	}
	var revPayload sse.AuthRevokedEvent
	if err := json.Unmarshal([]byte(revFrame.Data), &revPayload); err != nil || revPayload.Reason != "session_revoked" {
		t.Fatalf("tokA auth.revoked payload = (%+v, %v), want reason=session_revoked", revPayload, err)
	}
	if _, err := readNextFrame(t, rTokA); !errors.Is(err, io.EOF) {
		t.Fatalf("expected EOF after auth.revoked on tokA, got %v", err)
	}

	// 3. Stalled consumer whose bounded send buffer fills is disconnected cleanly.
	// Use a blocking ResponseWriter directly via hub.ServeHTTP so the write blocks deterministically.
	blockWrite := make(chan struct{})
	releaseWrite := sync.OnceFunc(func() { close(blockWrite) })
	stalledCtx, cancelStalled := context.WithCancel(context.Background())
	defer func() {
		cancelStalled()
		releaseWrite()
	}()
	// Keep the notification if the writer arrives before the test starts waiting.
	inWrite := make(chan struct{}, 1)
	bw := &blockingResponseWriter{
		header: make(http.Header),
		onWrite: func() {
			select {
			case inWrite <- struct{}{}:
			default:
			}
			<-blockWrite
		},
	}

	handlerDone := make(chan struct{})
	go func() {
		defer close(handlerDone)
		req := httptest.NewRequestWithContext(stalledCtx, http.MethodGet, "/api/v1/events", nil)
		req = req.WithContext(authctx.WithPrincipal(req.Context(), &authctx.Principal{
			UserID:      "usr_stalled",
			WorkspaceID: "ws_stalled",
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_stalled",
		}))
		hub.ServeHTTP(bw, req)
	}()

	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_stalled") == 1 }, "stalled subscriber connected")

	// First publish enters write and blocks; next 2 fill buffer (size 2); 4th overflows and disconnects.
	for i := int64(1); i <= 5; i++ {
		hub.PublishChange(wsync.Change{
			Seq:          i,
			WorkspaceID:  "ws_stalled",
			Pillar:       "notes",
			ResourceType: "note",
			ResourceID:   "itm_" + strconv.FormatInt(i, 10),
			Op:           wsync.OpUpsert,
		})
		if i == 1 {
			select {
			case <-inWrite:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for the stalled subscriber to enter a write")
			}
		}
	}

	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_stalled") == 0 }, "stalled subscriber evicted on buffer overflow")
	releaseWrite()
	select {
	case <-handlerDone:
	case <-time.After(5 * time.Second):
		t.Fatal("stalled subscriber handler did not exit after eviction and write release")
	}
}

func TestSSERejectsEmptyWorkspaceWithRFC9457AndConcurrentShutdownIsRaceFree(t *testing.T) {
	t.Parallel()

	hub := sse.NewHub(sse.HubOptions{Clock: clock.NewFake(time.Now().UTC())})

	// L7: Direct ServeHTTP with empty WorkspaceID returns RFC 9457 Problem JSON.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/events", nil)
	req = req.WithContext(authctx.WithPrincipal(req.Context(), &authctx.Principal{
		UserID:      "usr_no_ws",
		WorkspaceID: "",
	}))
	hub.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/problem+json") {
		t.Fatalf("Content-Type = %q, want application/problem+json", ct)
	}

	// L1: Racing concurrent ServeHTTP registrations against Shutdown must not trigger WaitGroup race.
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r := httptest.NewRequest(http.MethodGet, "/api/v1/events", nil)
			r = r.WithContext(authctx.WithPrincipal(r.Context(), &authctx.Principal{
				UserID:      "usr_race",
				WorkspaceID: "ws_race",
				TokenID:     "tok_" + strconv.Itoa(idx),
			}))
			hub.ServeHTTP(httptest.NewRecorder(), r)
		}(i)
	}
	hub.Shutdown()
	wg.Wait()
}

type blockingResponseWriter struct {
	header  http.Header
	status  int
	onWrite func()
}

func (b *blockingResponseWriter) Header() http.Header         { return b.header }
func (b *blockingResponseWriter) WriteHeader(statusCode int)  { b.status = statusCode }
func (b *blockingResponseWriter) Flush()                      {}
func (b *blockingResponseWriter) Write(p []byte) (int, error) { b.onWrite(); return len(p), nil }

type disconnectReplay struct {
	started chan struct{}
}

func (r disconnectReplay) ReplayChanges(ctx context.Context, _ string, _ int64, _ []string, _ int) (wsync.ReplayResult, error) {
	close(r.started)
	<-ctx.Done()
	// Simulate a result that becomes available just as the stream is revoked.
	return wsync.ReplayResult{Items: []wsync.Change{{Seq: 1, ResourceID: "itm_replay"}}}, nil
}

func TestWorkspaceDisconnectStopsSSEReplay(t *testing.T) {
	replay := disconnectReplay{started: make(chan struct{})}
	hub, srv := newTestSSEServer(t, sse.HubOptions{Replayer: replay}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{WorkspaceID: "ws_1", TokenID: "ses_1"}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Last-Event-ID", "0")
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	select {
	case <-replay.started:
	case <-ctx.Done():
		t.Fatal("replay did not start")
	}
	hub.DisconnectWorkspace("ws_1")
	raw, err := io.ReadAll(res.Body)
	if err != nil || len(raw) != 0 {
		t.Fatalf("revoked stream did not close without replaying data: bytes=%d, err=%v", len(raw), err)
	}
}

func TestWorkspacePresenceNotifications(t *testing.T) {
	t.Parallel()

	hub, srv := newTestSSEServer(t, sse.HubOptions{}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{WorkspaceID: "ws_presence", TokenID: "ses_1"}
	})

	events := make(chan string, 8)
	hub.OnWorkspacePresence(func(workspaceID string) {
		events <- workspaceID
	})

	open := func() (*http.Response, context.CancelFunc) {
		ctx, cancel := context.WithCancel(t.Context())
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res, cancel
	}

	// Opening the first stream fires presence once.
	res1, cancel1 := open()
	defer res1.Body.Close()
	defer cancel1()
	select {
	case ws := <-events:
		if ws != "ws_presence" {
			t.Fatalf("presence workspace = %q, want ws_presence", ws)
		}
	case <-t.Context().Done():
		t.Fatal("did not receive presence event on first stream")
	}

	// Opening a second stream for the same workspace must not fire presence again.
	res2, cancel2 := open()
	defer res2.Body.Close()
	defer cancel2()
	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_presence") == 2 }, "two connections")
	select {
	case ws := <-events:
		t.Fatalf("unexpected presence event %q on second stream", ws)
	default:
	}

	// Closing one of two streams must not fire presence.
	cancel1()
	_ = res1.Body.Close()
	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_presence") == 1 }, "one connection remaining")
	select {
	case ws := <-events:
		t.Fatalf("unexpected presence event %q while another stream is open", ws)
	default:
	}

	// Closing the last stream fires presence once.
	cancel2()
	_ = res2.Body.Close()
	select {
	case ws := <-events:
		if ws != "ws_presence" {
			t.Fatalf("presence workspace = %q, want ws_presence", ws)
		}
	case <-t.Context().Done():
		t.Fatal("did not receive presence event when last stream closed")
	}
	if hub.WorkspaceConnected("ws_presence") {
		t.Fatal("WorkspaceConnected = true after last stream closed")
	}
}

type hookLatestSeqReplayer struct {
	onLatestSeq func(ctx context.Context, workspaceID string) (int64, error)
}

func (r hookLatestSeqReplayer) ReplayChanges(_ context.Context, _ string, _ int64, _ []string, _ int) (wsync.ReplayResult, error) {
	return wsync.ReplayResult{}, nil
}

func (r hookLatestSeqReplayer) LatestSeq(ctx context.Context, workspaceID string) (int64, error) {
	return r.onLatestSeq(ctx, workspaceID)
}

func TestSSELatestSeqHeaderOnOpenAndOrdering(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	_, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: syncSvc,
	}, func(r *http.Request) *authctx.Principal {
		ws := r.Header.Get("X-Workspace")
		return &authctx.Principal{UserID: "usr_" + ws, WorkspaceID: ws, AuthKind: authctx.AuthKindSession, TokenID: "ses_" + ws}
	})

	getLatestSeqHeader := func(ws string) string {
		t.Helper()
		reqCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL, nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("X-Workspace", ws)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET SSE(%s): %v", ws, err)
		}
		got := resp.Header.Get(wsync.HeaderLatestSeq)
		cancel()
		_ = resp.Body.Close()
		return got
	}

	// Empty workspace emits "0".
	if got := getLatestSeqHeader("ws_a"); got != "0" {
		t.Fatalf("empty workspace %s = %q, want %q", wsync.HeaderLatestSeq, got, "0")
	}

	// Changes are strictly scoped per workspace.
	chA, err := syncSvc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID: "ws_a", Pillar: "drive", ResourceType: "item", ResourceID: "itm_a1", Op: wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(ws_a): %v", err)
	}
	chB, err := syncSvc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID: "ws_b", Pillar: "drive", ResourceType: "item", ResourceID: "itm_b1", Op: wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(ws_b): %v", err)
	}
	if chB.Seq <= chA.Seq {
		t.Fatalf("expected chB.Seq (%d) > chA.Seq (%d)", chB.Seq, chA.Seq)
	}
	if got := getLatestSeqHeader("ws_a"); got != strconv.FormatInt(chA.Seq, 10) {
		t.Fatalf("ws_a %s = %q, want %d", wsync.HeaderLatestSeq, got, chA.Seq)
	}
	if got := getLatestSeqHeader("ws_b"); got != strconv.FormatInt(chB.Seq, 10) {
		t.Fatalf("ws_b %s = %q, want %d", wsync.HeaderLatestSeq, got, chB.Seq)
	}

	// LatestSeq remains monotonic after pruning all historical rows.
	fc.Advance(31 * 24 * time.Hour)
	if _, err := syncSvc.PruneBefore(ctx, fc.Now().Add(-30*24*time.Hour)); err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	if got := getLatestSeqHeader("ws_a"); got != strconv.FormatInt(chA.Seq, 10) {
		t.Fatalf("ws_a after prune %s = %q, want %d", wsync.HeaderLatestSeq, got, chA.Seq)
	}

	// LatestSeq must run AFTER subscriber registration so any change published
	// concurrently with or after LatestSeq is delivered on the newly opened stream.
	var hub *sse.Hub
	var regChecked bool
	replayer := hookLatestSeqReplayer{
		onLatestSeq: func(_ context.Context, workspaceID string) (int64, error) {
			if hub.WorkspaceConnections(workspaceID) != 1 {
				t.Errorf("subscriber not registered before LatestSeq: active=%d", hub.WorkspaceConnections(workspaceID))
			}
			regChecked = true
			hub.PublishChange(wsync.Change{
				Seq:          11,
				WorkspaceID:  workspaceID,
				Pillar:       "drive",
				ResourceType: "item",
				ResourceID:   "itm_after_seq",
				Op:           wsync.OpUpsert,
			})
			return 10, nil
		},
	}
	hub, orderedSrv := newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: replayer,
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{UserID: "usr_ord", WorkspaceID: "ws_ord", AuthKind: authctx.AuthKindSession, TokenID: "ses_ord"}
	})

	reqCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, orderedSrv.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	resp, err := orderedSrv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET ordered SSE: %v", err)
	}
	defer resp.Body.Close()
	if !regChecked {
		t.Fatal("LatestSeq hook was not invoked")
	}
	if got := resp.Header.Get(wsync.HeaderLatestSeq); got != "10" {
		t.Fatalf("ordered SSE %s = %q, want 10", wsync.HeaderLatestSeq, got)
	}
	frame, err := readNextFrame(t, bufio.NewReader(resp.Body))
	if err != nil || frame.Event != sse.EventItemChanged || frame.ID != "11" {
		t.Fatalf("expected live item.changed seq=11 after registration, got (%+v, %v)", frame, err)
	}
}

func TestSSEDisconnectOAuthFamilyEmitsAuthRevokedWhileShutdownClosesQuietly(t *testing.T) {
	t.Parallel()

	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock: clock.NewFake(time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)),
	}, func(r *http.Request) *authctx.Principal {
		fam := r.URL.Query().Get("family")
		return &authctx.Principal{
			UserID:        "usr_1",
			WorkspaceID:   "ws_1",
			AuthKind:      authctx.AuthKindOAuthBearer,
			TokenID:       "tok_" + fam,
			OAuthFamilyID: fam,
		}
	})

	respA, err := srv.Client().Get(srv.URL + "?family=oaf_mobile_a")
	if err != nil {
		t.Fatalf("GET family A: %v", err)
	}
	defer respA.Body.Close()

	respB, err := srv.Client().Get(srv.URL + "?family=oaf_mobile_b")
	if err != nil {
		t.Fatalf("GET family B: %v", err)
	}
	defer respB.Body.Close()

	// Both GET responses only return after register(sub) and flushing 200 OK.
	if got := hub.WorkspaceConnections("ws_1"); got != 2 {
		t.Fatalf("WorkspaceConnections = %d, want 2", got)
	}

	// Revoking family A synchronously unregisters A, emits auth.revoked with the real reason, and closes only A.
	hub.DisconnectToken("oaf_mobile_a", "device_revoked")
	if got := hub.WorkspaceConnections("ws_1"); got != 1 {
		t.Fatalf("WorkspaceConnections after DisconnectToken = %d, want 1", got)
	}

	rA := bufio.NewReader(respA.Body)
	fA, err := readNextFrame(t, rA)
	if err != nil || fA.Event != sse.EventAuthRevoked {
		t.Fatalf("family A frame = (%+v, %v), want event=%q", fA, err, sse.EventAuthRevoked)
	}
	var payload sse.AuthRevokedEvent
	if err := json.Unmarshal([]byte(fA.Data), &payload); err != nil || payload.Reason != "device_revoked" {
		t.Fatalf("family A payload = (%+v, %v), want reason=device_revoked", payload, err)
	}
	if _, err := readNextFrame(t, rA); !errors.Is(err, io.EOF) {
		t.Fatalf("family A expected EOF after auth.revoked, got %v", err)
	}

	// Graceful Shutdown closes family B cleanly WITHOUT emitting auth.revoked.
	hub.Shutdown()
	bodyB, err := io.ReadAll(respB.Body)
	if err != nil {
		t.Fatalf("read family B after shutdown: %v", err)
	}
	if strings.Contains(string(bodyB), sse.EventAuthRevoked) {
		t.Fatalf("Shutdown emitted unexpected auth.revoked on family B: %q", string(bodyB))
	}
}

func TestSSEDisconnectTokenDuringReplayAbortsReplayAndEmitsAuthRevoked(t *testing.T) {
	t.Parallel()

	replay := disconnectReplay{started: make(chan struct{})}
	hub, srv := newTestSSEServer(t, sse.HubOptions{Replayer: replay}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{
			WorkspaceID:   "ws_1",
			TokenID:       "tok_1",
			OAuthFamilyID: "oaf_replay_revoke",
		}
	})
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Last-Event-ID", "0")
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()

	select {
	case <-replay.started:
	case <-t.Context().Done():
		t.Fatal("replay did not start")
	}

	hub.DisconnectToken("oaf_replay_revoke", "password_changed")

	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read body after DisconnectToken during replay: %v", err)
	}
	body := string(raw)
	if strings.Contains(body, "itm_replay") {
		t.Fatalf("revoked stream leaked replayed item: %q", body)
	}
	want := "event: " + sse.EventAuthRevoked + "\ndata: {\"reason\":\"password_changed\"}\n\n"
	if body != want {
		t.Fatalf("body = %q, want %q", body, want)
	}
}

func TestSSEDriveScopedEnforcesDrivePillarAndFiltersOperationalEvents(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	// Seed pre-connect changes across pillars to verify Last-Event-ID replay filtering.
	if _, err := syncSvc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: "mail", ResourceType: "message", ResourceID: "msg_old", Op: wsync.OpUpsert}); err != nil {
		t.Fatalf("AppendChange(mail): %v", err)
	}
	driveOld, err := syncSvc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: "drive", ResourceType: "item", ResourceID: "itm_old", Op: wsync.OpUpsert})
	if err != nil {
		t.Fatalf("AppendChange(drive): %v", err)
	}
	if _, err := syncSvc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: "calendar", ResourceType: "event", ResourceID: "evt_old", Op: wsync.OpUpsert}); err != nil {
		t.Fatalf("AppendChange(calendar): %v", err)
	}

	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: syncSvc,
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{
			UserID:        "usr_1",
			WorkspaceID:   "ws_1",
			AuthKind:      authctx.AuthKindOAuthBearer,
			TokenID:       "tok_drive",
			OAuthFamilyID: "oaf_drive",
			OAuthClientID: "outpost-drive",
			Scopes:        []string{"drive:read"},
		}
	})

	// Test both explicit non-Drive ?pillars= and omitted ?pillars= (both must enforce pillars=drive).
	for _, query := range []string{"?pillars=mail,calendar,notes", ""} {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+query, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Last-Event-ID", "0")
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET SSE (%q): %v", query, err)
		}

		reader := bufio.NewReader(resp.Body)

		// 1. Replay delivers ONLY the Drive change, never mail or calendar.
		replayFrame, err := readNextFrame(t, reader)
		if err != nil {
			_ = resp.Body.Close()
			t.Fatalf("read replay frame (%q): %v", query, err)
		}
		if replayFrame.Event != sse.EventItemChanged || replayFrame.ID != strconv.FormatInt(driveOld.Seq, 10) {
			_ = resp.Body.Close()
			t.Fatalf("replayFrame (%q) = %+v, want drive item.changed seq=%d", query, replayFrame, driveOld.Seq)
		}

		// 2. Publish a mix of suppressed non-Drive events followed by allowed Drive events.
		hub.PublishChange(wsync.Change{Seq: 100, WorkspaceID: "ws_1", Pillar: "mail", ResourceType: "message", ResourceID: "msg_live", Op: wsync.OpUpsert})
		hub.PublishChange(wsync.Change{Seq: 101, WorkspaceID: "ws_1", Pillar: "notes", ResourceType: "note", ResourceID: "itm_note", Op: wsync.OpUpsert})
		hub.PublishJobUpdated(jobs.Job{ID: "job_mail", WorkspaceID: "ws_1", Kind: "mail.send_message", Status: jobs.StatusRunning})
		hub.PublishJobUpdated(jobs.Job{ID: "job_cal", WorkspaceID: "ws_1", Kind: "calendar.import", Status: jobs.StatusRunning})
		hub.PublishSyncStatus("ws_1", sse.SyncStatusEvent{Pillar: "mail", State: "syncing"})
		hub.PublishSyncStatus("ws_1", sse.SyncStatusEvent{Pillar: "calendar", State: "ready"})
		hub.PublishSyncStatus("ws_1", sse.SyncStatusEvent{Pillar: "", State: "syncing"})
		hub.PublishMailCountsUpdated("ws_1", sse.MailCountsUpdatedEvent{
			AccountID: "mac_1",
			Folders:   []sse.MailFolderCounts{{FolderID: "mfl_1", UnreadCount: 3, TotalCount: 10}},
		})

		// Allowed Drive events:
		hub.PublishChange(wsync.Change{Seq: 102, WorkspaceID: "ws_1", Pillar: "drive", ResourceType: "item", ResourceID: "itm_live", Op: wsync.OpUpsert})
		hub.PublishJobUpdated(jobs.Job{ID: "job_drive", WorkspaceID: "ws_1", Kind: "drive.s3_mutation", Status: jobs.StatusRunning})
		hub.PublishSyncStatus("ws_1", sse.SyncStatusEvent{Pillar: "drive", State: "idle"})
		hub.PublishPreviewReady("ws_1", "itm_live", "thumb")

		f1, err := readNextFrame(t, reader)
		if err != nil || f1.Event != sse.EventItemChanged || f1.ID != "102" {
			_ = resp.Body.Close()
			t.Fatalf("frame 1 (%q) = (%+v, %v), want drive item.changed id=102", query, f1, err)
		}
		f2, err := readNextFrame(t, reader)
		if err != nil || f2.Event != sse.EventJobUpdated || !strings.Contains(f2.Data, `"job_drive"`) {
			_ = resp.Body.Close()
			t.Fatalf("frame 2 (%q) = (%+v, %v), want drive job.updated job_drive", query, f2, err)
		}
		f3, err := readNextFrame(t, reader)
		if err != nil || f3.Event != sse.EventSyncStatus || !strings.Contains(f3.Data, `"pillar":"drive"`) {
			_ = resp.Body.Close()
			t.Fatalf("frame 3 (%q) = (%+v, %v), want drive sync.status", query, f3, err)
		}
		f4, err := readNextFrame(t, reader)
		if err != nil || f4.Event != sse.EventPreviewReady || !strings.Contains(f4.Data, `"itm_live"`) {
			_ = resp.Body.Close()
			t.Fatalf("frame 4 (%q) = (%+v, %v), want preview.ready itm_live", query, f4, err)
		}
		_ = resp.Body.Close()
	}
}

func TestSSEDefaultMaxReplay500AgainstDefaultBufferSize(t *testing.T) {
	t.Parallel()

	if sse.DefaultMaxReplay != 500 {
		t.Fatalf("DefaultMaxReplay = %d, want 500", sse.DefaultMaxReplay)
	}
	if sse.DefaultBufferSize != 64 {
		t.Fatalf("DefaultBufferSize = %d, want 64", sse.DefaultBufferSize)
	}

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	// Seed 500 changes in one WriteTx so the test stays fast while exercising real SQLite replay.
	var seqs []int64
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		for i := 0; i < sse.DefaultMaxReplay; i++ {
			ch, err := wsync.AppendChangeTx(txCtx, q, fc, wsync.AppendInput{
				WorkspaceID:  "ws_replay500",
				Pillar:       "notes",
				ResourceType: "note",
				ResourceID:   "itm_" + strconv.Itoa(i),
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			seqs = append(seqs, ch.Seq)
		}
		return nil
	}); err != nil {
		t.Fatalf("seed 500 changes: %v", err)
	}

	// Use default BufferSize (64) and default MaxReplay (500).
	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: syncSvc,
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{
			UserID:      "usr_replay500",
			WorkspaceID: "ws_replay500",
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_replay500",
		}
	})

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Last-Event-ID", "0")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET SSE 500-event replay: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	reader := bufio.NewReader(resp.Body)
	for i, wantSeq := range seqs {
		frame, err := readNextFrame(t, reader)
		if err != nil {
			t.Fatalf("replay frame %d/%d read error: %v", i+1, len(seqs), err)
		}
		if frame.Event != sse.EventItemChanged || frame.ID != strconv.FormatInt(wantSeq, 10) {
			t.Fatalf("replay frame %d = (%+v), want item.changed id=%d", i+1, frame, wantSeq)
		}
	}

	// Stream must remain healthy and deliver subsequent live events without buffer eviction.
	liveSeq := seqs[len(seqs)-1] + 1
	hub.PublishChange(wsync.Change{
		Seq:          liveSeq,
		WorkspaceID:  "ws_replay500",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_live_after_500",
		Op:           wsync.OpUpsert,
	})
	liveFrame, err := readNextFrame(t, reader)
	if err != nil || liveFrame.Event != sse.EventItemChanged || liveFrame.ID != strconv.FormatInt(liveSeq, 10) {
		t.Fatalf("live frame after 500 replay = (%+v, %v), want id=%d", liveFrame, err, liveSeq)
	}
	_ = resp.Body.Close()

	// 501st event exceeds DefaultMaxReplay (500) -> emits resync.required (gap_too_large).
	ch501, err := syncSvc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_replay500",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_501",
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(501): %v", err)
	}
	reqOver, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest(501): %v", err)
	}
	reqOver.Header.Set("Last-Event-ID", "0")
	respOver, err := srv.Client().Do(reqOver)
	if err != nil {
		t.Fatalf("GET SSE 501 gap: %v", err)
	}
	defer respOver.Body.Close()
	overFrame, err := readNextFrame(t, bufio.NewReader(respOver.Body))
	if err != nil || overFrame.Event != sse.EventResyncRequired {
		t.Fatalf("501-gap frame = (%+v, %v), want resync.required", overFrame, err)
	}
	var resyncPayload sse.ResyncRequiredEvent
	if err := json.Unmarshal([]byte(overFrame.Data), &resyncPayload); err != nil {
		t.Fatalf("unmarshal resync.required: %v", err)
	}
	if resyncPayload.Reason != "gap_too_large" || resyncPayload.LatestSeq != ch501.Seq {
		t.Fatalf("resync payload = %+v, want reason=gap_too_large latest_seq=%d", resyncPayload, ch501.Seq)
	}
}

type hookReplayChanges struct {
	inner    sse.Replayer
	onReplay func(workspaceID string)
}

func (r hookReplayChanges) ReplayChanges(ctx context.Context, workspaceID string, since int64, pillars []string, maxReplay int) (wsync.ReplayResult, error) {
	res, err := r.inner.ReplayChanges(ctx, workspaceID, since, pillars, maxReplay)
	if err == nil && r.onReplay != nil {
		r.onReplay(workspaceID)
	}
	return res, err
}

func TestSSE500EventReplayDeduplicatesConcurrentLiveBurstWithinDefaultBuffer(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	var maxReplayedSeq int64
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		for i := 0; i < sse.DefaultMaxReplay; i++ {
			ch, err := wsync.AppendChangeTx(txCtx, q, fc, wsync.AppendInput{
				WorkspaceID:  "ws_replay_live",
				Pillar:       "notes",
				ResourceType: "note",
				ResourceID:   "itm_" + strconv.Itoa(i),
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			maxReplayedSeq = ch.Seq
		}
		return nil
	}); err != nil {
		t.Fatalf("seed 500 changes: %v", err)
	}

	var hub *sse.Hub
	replayer := hookReplayChanges{
		inner: syncSvc,
		onReplay: func(workspaceID string) {
			// Simulate overlapping live publishes arriving during the 500-event replay:
			// 2 already-replayed seqs (must be deduplicated) + 10 fresh live seqs
			// (well within DefaultBufferSize = 64, must arrive right after replay).
			for seq := maxReplayedSeq - 1; seq <= maxReplayedSeq+10; seq++ {
				hub.PublishChange(wsync.Change{
					Seq:          seq,
					WorkspaceID:  workspaceID,
					Pillar:       "notes",
					ResourceType: "note",
					ResourceID:   "itm_overlap_" + strconv.FormatInt(seq, 10),
					Op:           wsync.OpUpsert,
				})
			}
		},
	}

	var srv *httptest.Server
	hub, srv = newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: replayer,
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{
			UserID:      "usr_replay_live",
			WorkspaceID: "ws_replay_live",
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_replay_live",
		}
	})

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Last-Event-ID", "0")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET SSE: %v", err)
	}
	defer resp.Body.Close()

	reader := bufio.NewReader(resp.Body)
	for wantSeq := int64(1); wantSeq <= maxReplayedSeq+10; wantSeq++ {
		frame, err := readNextFrame(t, reader)
		if err != nil {
			t.Fatalf("read frame seq=%d: %v", wantSeq, err)
		}
		if frame.Event != sse.EventItemChanged || frame.ID != strconv.FormatInt(wantSeq, 10) {
			t.Fatalf("frame = %+v, want item.changed id=%d", frame, wantSeq)
		}
	}
}

func TestSSE500EventReplayOverflowReconnectsWithoutMissingSequence(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	const overflowBurst = sse.DefaultBufferSize + 5 // 69 live events > DefaultBufferSize (64)
	var maxReplayedSeq int64
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		for i := 0; i < sse.DefaultMaxReplay; i++ {
			ch, err := wsync.AppendChangeTx(txCtx, q, fc, wsync.AppendInput{
				WorkspaceID:  "ws_overflow",
				Pillar:       "notes",
				ResourceType: "note",
				ResourceID:   "itm_" + strconv.Itoa(i),
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			maxReplayedSeq = ch.Seq
		}
		return nil
	}); err != nil {
		t.Fatalf("seed 500 changes: %v", err)
	}

	var hub *sse.Hub
	var burstPublished atomic.Bool
	var finalSeq atomic.Int64
	replayer := hookReplayChanges{
		inner: syncSvc,
		onReplay: func(workspaceID string) {
			if !burstPublished.CompareAndSwap(false, true) {
				return
			}
			// Persist and publish >64 live events while the first 500-event replay
			// is still running, overflowing sub.send (DefaultBufferSize = 64).
			var burst []wsync.Change
			if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
				for i := 0; i < overflowBurst; i++ {
					ch, err := wsync.AppendChangeTx(txCtx, q, fc, wsync.AppendInput{
						WorkspaceID:  workspaceID,
						Pillar:       "notes",
						ResourceType: "note",
						ResourceID:   "itm_burst_" + strconv.Itoa(i),
						Op:           wsync.OpUpsert,
					})
					if err != nil {
						return err
					}
					burst = append(burst, ch)
				}
				return nil
			}); err != nil {
				t.Errorf("append overflow burst: %v", err)
				return
			}
			finalSeq.Store(burst[len(burst)-1].Seq)
			for _, ch := range burst {
				hub.PublishChange(ch)
			}
		},
	}

	var srv *httptest.Server
	hub, srv = newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: replayer,
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{
			UserID:      "usr_overflow",
			WorkspaceID: "ws_overflow",
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_overflow",
		}
	})

	// 1. First connection overflows DefaultBufferSize (64) during the 500-event replay
	// and is cleanly evicted (EOF) without hanging or dropping ordering.
	req1, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest 1: %v", err)
	}
	req1.Header.Set("Last-Event-ID", "0")
	resp1, err := srv.Client().Do(req1)
	if err != nil {
		t.Fatalf("GET SSE 1: %v", err)
	}
	r1 := bufio.NewReader(resp1.Body)
	var lastSeq int64
	for {
		frame, err := readNextFrame(t, r1)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			_ = resp1.Body.Close()
			t.Fatalf("read frame on overflowing stream: %v", err)
		}
		if frame.Event != sse.EventItemChanged {
			_ = resp1.Body.Close()
			t.Fatalf("unexpected frame before eviction: %+v", frame)
		}
		seq, err := strconv.ParseInt(frame.ID, 10, 64)
		if err != nil || seq != lastSeq+1 {
			_ = resp1.Body.Close()
			t.Fatalf("non-contiguous seq on first stream: got %q after %d (%v)", frame.ID, lastSeq, err)
		}
		lastSeq = seq
	}
	_ = resp1.Body.Close()

	wantFinal := finalSeq.Load()
	if wantFinal != maxReplayedSeq+overflowBurst {
		t.Fatalf("finalSeq = %d, want %d", wantFinal, maxReplayedSeq+overflowBurst)
	}
	if lastSeq >= wantFinal {
		t.Fatalf("expected buffer overflow eviction before seq %d, but got all up to %d", wantFinal, lastSeq)
	}

	// 2. Reconnecting with Last-Event-ID = lastSeq catches up every remaining change.
	// If remaining gap exceeds DefaultMaxReplay (500), reconnect emits resync.required
	// and client catches up via Sync.ListChanges; otherwise SSE replays directly.
	req2, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest 2: %v", err)
	}
	req2.Header.Set("Last-Event-ID", strconv.FormatInt(lastSeq, 10))
	resp2, err := srv.Client().Do(req2)
	if err != nil {
		t.Fatalf("GET SSE 2: %v", err)
	}
	defer resp2.Body.Close()
	r2 := bufio.NewReader(resp2.Body)

	if wantFinal-lastSeq > sse.DefaultMaxReplay {
		frame, err := readNextFrame(t, r2)
		if err != nil || frame.Event != sse.EventResyncRequired {
			t.Fatalf("reconnect frame for >500 gap = (%+v, %v), want resync.required", frame, err)
		}
		// Verify paginated delta catch-up recovers every single missing sequence.
		cursor := lastSeq
		for cursor < wantFinal {
			page, err := syncSvc.ListChanges(ctx, wsync.ListParams{
				WorkspaceID: "ws_overflow",
				Since:       cursor,
				Limit:       wsync.MaxLimit,
			})
			if err != nil {
				t.Fatalf("ListChanges(since=%d): %v", cursor, err)
			}
			for _, ch := range page.Items {
				if ch.Seq != cursor+1 {
					t.Fatalf("delta catch-up gap: got seq %d after %d", ch.Seq, cursor)
				}
				cursor = ch.Seq
			}
			if !page.HasMore {
				break
			}
		}
		if cursor != wantFinal {
			t.Fatalf("delta catch-up ended at seq %d, want %d", cursor, wantFinal)
		}
		return
	}

	for wantSeq := lastSeq + 1; wantSeq <= wantFinal; wantSeq++ {
		frame, err := readNextFrame(t, r2)
		if err != nil {
			t.Fatalf("reconnect replay seq=%d: %v", wantSeq, err)
		}
		if frame.Event != sse.EventItemChanged || frame.ID != strconv.FormatInt(wantSeq, 10) {
			t.Fatalf("reconnect frame = %+v, want item.changed id=%d", frame, wantSeq)
		}
	}
}

func TestSSEPollingReplacementEventsAndDriveScope(t *testing.T) {
	t.Parallel()

	checkedAt := time.Date(2026, 12, 24, 14, 0, 0, 0, time.UTC)
	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock: clock.NewFake(checkedAt),
	}, func(r *http.Request) *authctx.Principal {
		ws := r.Header.Get("X-Workspace")
		p := &authctx.Principal{
			UserID:      "usr_" + ws,
			WorkspaceID: ws,
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_" + ws,
		}
		if r.Header.Get("X-Drive-Only") == "1" {
			p.AuthKind = authctx.AuthKindOAuthBearer
			p.OAuthClientID = "outpost-drive"
			p.Scopes = []string{"drive:read"}
		}
		return p
	})

	open := func(ws, query string, driveOnly bool) (*http.Response, *bufio.Reader) {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+query, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Workspace", ws)
		if driveOnly {
			req.Header.Set("X-Drive-Only", "1")
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET SSE: %v", err)
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		return resp, bufio.NewReader(resp.Body)
	}

	_, rAlice := open("ws_a", "", false)
	_, rAliceMailOnly := open("ws_a", "?pillars=mail", false)
	_, rAliceDriveOnly := open("ws_a", "", true)
	_, rBob := open("ws_b", "", false)

	// Publish all three polling-replacement events to ws_a.
	hub.PublishStorageUsageChanged("ws_a", sse.StorageUsageChangedEvent{
		TotalBytes:     4096,
		ThresholdBytes: 10000,
		Status:         "normal",
	})
	hub.PublishQuotaWarning("ws_a", sse.QuotaWarningEvent{
		ThresholdPercent: 85,
		TotalBytes:       8500,
		ThresholdBytes:   10000,
		Status:           "warning",
	})
	hub.PublishDriveWatchChanged("ws_a", sse.DriveWatchChangedEvent{
		Mode:        "polling",
		State:       "failed",
		LastChecked: &checkedAt,
	})
	// Sentinel for Bob so we prove Bob received none of Alice's events.
	hub.PublishStorageUsageChanged("ws_b", sse.StorageUsageChangedEvent{
		TotalBytes:     12,
		ThresholdBytes: 0,
		Status:         "unlimited",
	})

	// 1. Unfiltered Alice stream gets all three events in order.
	f1, err := readNextFrame(t, rAlice)
	if err != nil || f1.Event != sse.EventStorageUsageChanged {
		t.Fatalf("alice frame 1 = (%+v, %v), want storage.usage_changed", f1, err)
	}
	var usageEv sse.StorageUsageChangedEvent
	if err := json.Unmarshal([]byte(f1.Data), &usageEv); err != nil || usageEv.TotalBytes != 4096 || usageEv.ThresholdBytes != 10000 || usageEv.Status != "normal" {
		t.Fatalf("storage.usage_changed payload = (%+v, %v)", usageEv, err)
	}

	f2, err := readNextFrame(t, rAlice)
	if err != nil || f2.Event != sse.EventQuotaWarning {
		t.Fatalf("alice frame 2 = (%+v, %v), want quota.warning", f2, err)
	}
	var quotaEv sse.QuotaWarningEvent
	if err := json.Unmarshal([]byte(f2.Data), &quotaEv); err != nil || quotaEv.ThresholdPercent != 85 || quotaEv.TotalBytes != 8500 || quotaEv.ThresholdBytes != 10000 || quotaEv.Status != "warning" {
		t.Fatalf("quota.warning payload = (%+v, %v)", quotaEv, err)
	}

	f3, err := readNextFrame(t, rAlice)
	if err != nil || f3.Event != sse.EventDriveWatchChanged {
		t.Fatalf("alice frame 3 = (%+v, %v), want drive.watch_changed", f3, err)
	}
	var watchEv sse.DriveWatchChangedEvent
	if err := json.Unmarshal([]byte(f3.Data), &watchEv); err != nil || watchEv.Mode != "polling" || watchEv.State != "failed" || watchEv.LastChecked == nil || !watchEv.LastChecked.Equal(checkedAt) {
		t.Fatalf("drive.watch_changed payload = (%+v, %v)", watchEv, err)
	}

	// 2. Mail-only subscriber gets operational storage/quota events, skips drive.watch_changed.
	m1, err := readNextFrame(t, rAliceMailOnly)
	if err != nil || m1.Event != sse.EventStorageUsageChanged {
		t.Fatalf("mail-only frame 1 = (%+v, %v), want storage.usage_changed", m1, err)
	}
	m2, err := readNextFrame(t, rAliceMailOnly)
	if err != nil || m2.Event != sse.EventQuotaWarning {
		t.Fatalf("mail-only frame 2 = (%+v, %v), want quota.warning", m2, err)
	}

	// 3. Drive-scoped OAuth subscriber receives drive.watch_changed and suppresses non-Drive storage/quota UI events.
	d1, err := readNextFrame(t, rAliceDriveOnly)
	if err != nil || d1.Event != sse.EventDriveWatchChanged {
		t.Fatalf("drive-only frame 1 = (%+v, %v), want drive.watch_changed", d1, err)
	}

	// 4. Bob only sees Bob's sentinel event, never Alice's.
	b1, err := readNextFrame(t, rBob)
	if err != nil || b1.Event != sse.EventStorageUsageChanged || !strings.Contains(b1.Data, `"total_bytes":12`) {
		t.Fatalf("bob frame 1 = (%+v, %v), want bob's sentinel storage.usage_changed", b1, err)
	}
}

func TestSSEBrowserCacheInvalidatedSingleAndMultiWorkspaceFanOut(t *testing.T) {
	t.Parallel()

	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock: clock.NewFake(time.Date(2026, 12, 24, 15, 0, 0, 0, time.UTC)),
	}, func(r *http.Request) *authctx.Principal {
		ws := r.Header.Get("X-Workspace")
		p := &authctx.Principal{
			UserID:      "usr_" + ws,
			WorkspaceID: ws,
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_" + ws,
		}
		if r.Header.Get("X-Drive-Only") == "1" {
			p.AuthKind = authctx.AuthKindOAuthBearer
			p.OAuthClientID = "outpost-drive"
			p.Scopes = []string{"drive:read"}
		}
		return p
	})

	open := func(ws, query string, driveOnly bool) *bufio.Reader {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+query, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Workspace", ws)
		if driveOnly {
			req.Header.Set("X-Drive-Only", "1")
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET SSE: %v", err)
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		return bufio.NewReader(resp.Body)
	}

	rAlice1 := open("ws_a", "", false)
	rAliceMail := open("ws_a", "?pillars=mail", false)
	rAliceDriveOnly := open("ws_a", "", true)
	rBob := open("ws_b", "", false)

	// 1. User-scoped disable delivers to all of Alice's non-Drive streams (ignoring pillars),
	// never to Drive-only OAuth streams, and never to Bob.
	hub.PublishBrowserCacheInvalidated("ws_a", sse.BrowserCacheInvalidatedEvent{
		Reason: sse.BrowserCacheInvalidatedUserDisabled,
	})

	for name, r := range map[string]*bufio.Reader{"alice1": rAlice1, "aliceMail": rAliceMail} {
		frame, err := readNextFrame(t, r)
		if err != nil || frame.Event != sse.EventBrowserCacheInvalidated || frame.ID != "" {
			t.Fatalf("%s frame = (%+v, %v), want ephemeral browser_cache.invalidated", name, frame, err)
		}
		var ev sse.BrowserCacheInvalidatedEvent
		if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil || ev.Reason != sse.BrowserCacheInvalidatedUserDisabled {
			t.Fatalf("%s payload = (%+v, %v), want reason=%q", name, ev, err, sse.BrowserCacheInvalidatedUserDisabled)
		}
	}

	// 2. Instance-wide Admin disable fans out to ALL connected non-Drive streams (Alice AND Bob),
	// still skips Drive-only OAuth streams, and leaves all streams open.
	hub.PublishBrowserCacheInvalidatedAll(sse.BrowserCacheInvalidatedEvent{
		Reason: sse.BrowserCacheInvalidatedAdminDisabled,
	})

	// Bob's very first frame must be admin_disabled (proving Bob never saw Alice's user_disabled).
	for name, r := range map[string]*bufio.Reader{"alice1": rAlice1, "aliceMail": rAliceMail, "bob": rBob} {
		frame, err := readNextFrame(t, r)
		if err != nil || frame.Event != sse.EventBrowserCacheInvalidated || frame.ID != "" {
			t.Fatalf("%s admin-disable frame = (%+v, %v), want ephemeral browser_cache.invalidated", name, frame, err)
		}
		var ev sse.BrowserCacheInvalidatedEvent
		if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil || ev.Reason != sse.BrowserCacheInvalidatedAdminDisabled {
			t.Fatalf("%s admin-disable payload = (%+v, %v), want reason=%q", name, ev, err, sse.BrowserCacheInvalidatedAdminDisabled)
		}
	}

	// Drive-only stream never saw either browser_cache.invalidated frame; its first frame is a Drive sentinel.
	hub.PublishPreviewReady("ws_a", "itm_sentinel", "thumb")
	dFrame, err := readNextFrame(t, rAliceDriveOnly)
	if err != nil || dFrame.Event != sse.EventPreviewReady {
		t.Fatalf("drive-only first frame = (%+v, %v), want preview.ready sentinel", dFrame, err)
	}

	// Streams remain connected (users were not signed out).
	if got := hub.ActiveConnections(); got != 4 {
		t.Fatalf("ActiveConnections() = %d, want 4", got)
	}
}

func TestSSEBrowserCacheInvalidatedOnInitialConnect(t *testing.T) {
	t.Parallel()

	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock: clock.NewFake(time.Date(2026, 12, 24, 15, 30, 0, 0, time.UTC)),
		BrowserCacheInvalidatedReason: func(_ context.Context, workspaceID string) string {
			switch workspaceID {
			case "ws_admin_off":
				return sse.BrowserCacheInvalidatedAdminDisabled
			case "ws_user_off":
				return sse.BrowserCacheInvalidatedUserDisabled
			default:
				return ""
			}
		},
	}, func(r *http.Request) *authctx.Principal {
		ws := r.Header.Get("X-Workspace")
		p := &authctx.Principal{
			UserID:      "usr_" + ws,
			WorkspaceID: ws,
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_" + ws,
		}
		if r.Header.Get("X-Drive-Only") == "1" {
			p.AuthKind = authctx.AuthKindOAuthBearer
			p.OAuthClientID = "outpost-drive"
			p.Scopes = []string{"drive:read"}
		}
		return p
	})

	open := func(ws string, driveOnly bool) *bufio.Reader {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Workspace", ws)
		if driveOnly {
			req.Header.Set("X-Drive-Only", "1")
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET SSE: %v", err)
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		return bufio.NewReader(resp.Body)
	}

	// Non-Drive stream connecting when Admin disabled caching immediately receives admin_disabled.
	rAdminOff := open("ws_admin_off", false)
	f1, err := readNextFrame(t, rAdminOff)
	if err != nil || f1.Event != sse.EventBrowserCacheInvalidated || f1.ID != "" {
		t.Fatalf("admin_off initial frame = (%+v, %v), want browser_cache.invalidated", f1, err)
	}
	var ev1 sse.BrowserCacheInvalidatedEvent
	if err := json.Unmarshal([]byte(f1.Data), &ev1); err != nil || ev1.Reason != sse.BrowserCacheInvalidatedAdminDisabled {
		t.Fatalf("admin_off initial payload = (%+v, %v), want %q", ev1, err, sse.BrowserCacheInvalidatedAdminDisabled)
	}

	// Non-Drive stream connecting when User disabled caching immediately receives user_disabled.
	rUserOff := open("ws_user_off", false)
	f2, err := readNextFrame(t, rUserOff)
	if err != nil || f2.Event != sse.EventBrowserCacheInvalidated || f2.ID != "" {
		t.Fatalf("user_off initial frame = (%+v, %v), want browser_cache.invalidated", f2, err)
	}
	var ev2 sse.BrowserCacheInvalidatedEvent
	if err := json.Unmarshal([]byte(f2.Data), &ev2); err != nil || ev2.Reason != sse.BrowserCacheInvalidatedUserDisabled {
		t.Fatalf("user_off initial payload = (%+v, %v), want %q", ev2, err, sse.BrowserCacheInvalidatedUserDisabled)
	}

	// Drive-only OAuth stream connecting while caching is off does NOT receive browser_cache.invalidated.
	rDriveOnly := open("ws_admin_off", true)
	hub.PublishPreviewReady("ws_admin_off", "itm_drive_sentinel", "thumb")
	f3, err := readNextFrame(t, rDriveOnly)
	if err != nil || f3.Event != sse.EventPreviewReady {
		t.Fatalf("drive-only initial frame = (%+v, %v), want preview.ready sentinel", f3, err)
	}
}

func TestSSEExpireTokenAndConcurrentCancelFlushTerminalEvent(t *testing.T) {
	t.Parallel()

	t.Run("ExpireToken emits auth.expired with reason and closes", func(t *testing.T) {
		t.Parallel()
		fc := clock.NewFake(time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC))
		hub, srv := newTestSSEServer(t, sse.HubOptions{Clock: fc}, func(_ *http.Request) *authctx.Principal {
			return &authctx.Principal{
				WorkspaceID: "ws_1",
				TokenID:     "ses_expire_me",
				AuthKind:    authctx.AuthKindSession,
			}
		})

		resp, err := srv.Client().Get(srv.URL)
		if err != nil {
			t.Fatalf("GET SSE: %v", err)
		}
		defer resp.Body.Close()

		hub.ExpireToken("ses_expire_me", "shared_device_expired")

		r := bufio.NewReader(resp.Body)
		var f sseFrame
		for {
			next, err := readNextFrame(t, r)
			if err != nil {
				t.Fatalf("read terminal frame: %v", err)
			}
			if next.Event == "" && next.Comment != "" {
				continue
			}
			f = next
			break
		}
		if f.Event != sse.EventAuthExpired {
			t.Fatalf("terminal frame = %+v, want event=%q", f, sse.EventAuthExpired)
		}
		var payload sse.AuthExpiredEvent
		if err := json.Unmarshal([]byte(f.Data), &payload); err != nil || payload.Reason != "shared_device_expired" {
			t.Fatalf("auth.expired payload = (%+v, %v), want reason=shared_device_expired", payload, err)
		}
		if _, err := readNextFrame(t, r); !errors.Is(err, io.EOF) {
			t.Fatalf("expected EOF after auth.expired, got %v", err)
		}
	})

	t.Run("concurrent ExpireToken during SessionExpiresAt check still flushes auth.expired", func(t *testing.T) {
		t.Parallel()
		fc := clock.NewFake(time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC))
		inCheck := make(chan struct{}, 1)
		releaseCheck := make(chan struct{})
		var hub *sse.Hub
		var srv *httptest.Server
		hub, srv = newTestSSEServer(t, sse.HubOptions{
			Clock: fc,
			SessionExpiresAt: func(_ context.Context, _ *authctx.Principal) (time.Time, bool) {
				select {
				case inCheck <- struct{}{}:
				default:
				}
				<-releaseCheck
				return time.Time{}, false
			},
		}, func(_ *http.Request) *authctx.Principal {
			exp := fc.Now().Add(10 * time.Minute)
			return &authctx.Principal{
				WorkspaceID: "ws_1",
				TokenID:     "ses_race_expire",
				AuthKind:    authctx.AuthKindSession,
				ExpiresAt:   &exp,
			}
		})

		resp, err := srv.Client().Get(srv.URL)
		if err != nil {
			t.Fatalf("GET SSE: %v", err)
		}
		defer resp.Body.Close()

		waitUntil(t, func() bool { return fc.ActiveTimers() >= 2 }, "expiry timer + ping ticker")
		fc.Advance(10 * time.Minute)

		select {
		case <-inCheck:
		case <-t.Context().Done():
			t.Fatal("timed out waiting for SessionExpiresAt check")
		}

		// Cancel streamCtx via ExpireToken while ServeHTTP is inside the expiryCh branch.
		hub.ExpireToken("ses_race_expire", "shared_device_expired")
		close(releaseCheck)

		r := bufio.NewReader(resp.Body)
		var f sseFrame
		for {
			next, err := readNextFrame(t, r)
			if err != nil {
				t.Fatalf("read terminal frame: %v", err)
			}
			if next.Event == "" && next.Comment != "" {
				continue
			}
			f = next
			break
		}
		if f.Event != sse.EventAuthExpired {
			t.Fatalf("terminal frame = %+v, want event=%q", f, sse.EventAuthExpired)
		}
		var payload sse.AuthExpiredEvent
		if err := json.Unmarshal([]byte(f.Data), &payload); err != nil || payload.Reason != "shared_device_expired" {
			t.Fatalf("auth.expired payload = (%+v, %v), want reason=shared_device_expired", payload, err)
		}
		if _, err := readNextFrame(t, r); !errors.Is(err, io.EOF) {
			t.Fatalf("expected EOF after auth.expired, got %v", err)
		}
	})

	t.Run("concurrent DisconnectToken during SessionExpiresAt check still flushes auth.revoked", func(t *testing.T) {
		t.Parallel()
		fc := clock.NewFake(time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC))
		inCheck := make(chan struct{}, 1)
		releaseCheck := make(chan struct{})
		var hub *sse.Hub
		var srv *httptest.Server
		hub, srv = newTestSSEServer(t, sse.HubOptions{
			Clock: fc,
			SessionExpiresAt: func(_ context.Context, _ *authctx.Principal) (time.Time, bool) {
				select {
				case inCheck <- struct{}{}:
				default:
				}
				<-releaseCheck
				return time.Time{}, false
			},
		}, func(_ *http.Request) *authctx.Principal {
			exp := fc.Now().Add(10 * time.Minute)
			return &authctx.Principal{
				WorkspaceID: "ws_1",
				TokenID:     "ses_race_revoke",
				AuthKind:    authctx.AuthKindSession,
				ExpiresAt:   &exp,
			}
		})

		resp, err := srv.Client().Get(srv.URL)
		if err != nil {
			t.Fatalf("GET SSE: %v", err)
		}
		defer resp.Body.Close()

		waitUntil(t, func() bool { return fc.ActiveTimers() >= 2 }, "expiry timer + ping ticker")
		fc.Advance(10 * time.Minute)

		select {
		case <-inCheck:
		case <-t.Context().Done():
			t.Fatal("timed out waiting for SessionExpiresAt check")
		}

		hub.DisconnectToken("ses_race_revoke", "session_revoked")
		close(releaseCheck)

		r := bufio.NewReader(resp.Body)
		var f sseFrame
		for {
			next, err := readNextFrame(t, r)
			if err != nil {
				t.Fatalf("read terminal frame: %v", err)
			}
			if next.Event == "" && next.Comment != "" {
				continue
			}
			f = next
			break
		}
		if f.Event != sse.EventAuthRevoked {
			t.Fatalf("terminal frame = %+v, want event=%q", f, sse.EventAuthRevoked)
		}
		var payload sse.AuthRevokedEvent
		if err := json.Unmarshal([]byte(f.Data), &payload); err != nil || payload.Reason != "session_revoked" {
			t.Fatalf("auth.revoked payload = (%+v, %v), want reason=session_revoked", payload, err)
		}
		if _, err := readNextFrame(t, r); !errors.Is(err, io.EOF) {
			t.Fatalf("expected EOF after auth.revoked, got %v", err)
		}
	})
}
