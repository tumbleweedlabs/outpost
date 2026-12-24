package settings

import (
	"context"
	"encoding/base64"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type manualCoalesceTimer struct {
	mu      sync.Mutex
	pending []func()
	calls   int
	stopped int
}

func (m *manualCoalesceTimer) schedule(_ time.Duration, fn func()) func() bool {
	m.mu.Lock()
	m.calls++
	idx := len(m.pending)
	m.pending = append(m.pending, fn)
	m.mu.Unlock()
	return func() bool {
		m.mu.Lock()
		defer m.mu.Unlock()
		if idx >= len(m.pending) || m.pending[idx] == nil {
			return false
		}
		m.pending[idx] = nil
		m.stopped++
		return true
	}
}

func (m *manualCoalesceTimer) fireAll() int {
	m.mu.Lock()
	fns := m.pending
	m.pending = nil
	m.mu.Unlock()
	fired := 0
	for _, fn := range fns {
		if fn != nil {
			fn()
			fired++
		}
	}
	return fired
}

func (m *manualCoalesceTimer) scheduleCalls() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.calls
}

func newStorageEventsUnitFixture(t *testing.T) (*Service, *db.Store, *manualCoalesceTimer, string, string, string, string, *[]WorkspaceStorageUsageEvent, *[]QuotaWarningEvent, *[]AdminStorageUsageEvent, *sync.Mutex) {
	t.Helper()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC))

	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_DATA_DIR":   dataDir,
		"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
		"OUTPOST_MASTER_KEY": base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef")),
	}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	var cfgPtr atomic.Pointer[config.Config]
	cfgPtr.Store(cfg)

	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir, Clock: fc})
	ring, err := crypto.LoadKeyRing(cfg.MasterKey, "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)

	nowStr := db.FormatTime(fc.Now())
	seedUser := func(userID, wsID, username string, isAdmin int64) {
		t.Helper()
		_, err := store.Writer().ExecContext(ctx,
			`INSERT INTO users (id, username, email, display_name, storage_slug, password_hash, is_admin, status, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, 'hash', ?, 'active', ?, ?)`,
			userID, username, username+"@example.test", username, username, isAdmin, nowStr, nowStr,
		)
		if err != nil {
			t.Fatalf("seed user %s: %v", userID, err)
		}
		_, err = store.Writer().ExecContext(ctx,
			`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
			wsID, userID, nowStr,
		)
		if err != nil {
			t.Fatalf("seed workspace %s: %v", wsID, err)
		}
	}
	const (
		adminUserID = "usr_admin"
		adminWSID   = "ws_admin"
		aliceUserID = "usr_alice"
		aliceWSID   = "ws_alice"
		bobUserID   = "usr_bob"
		bobWSID     = "ws_bob"
	)
	seedUser(adminUserID, adminWSID, "admin", 1)
	seedUser(aliceUserID, aliceWSID, "alice", 0)
	seedUser(bobUserID, bobWSID, "bob", 0)

	var evMu sync.Mutex
	var wsEvents []WorkspaceStorageUsageEvent
	var quotaEvents []QuotaWarningEvent
	var adminEvents []AdminStorageUsageEvent

	svc, err := NewService(Options{
		Store:       store,
		Crypto:      cryptoSvc,
		Clock:       fc,
		Config:      func() *config.Config { return cfgPtr.Load() },
		ApplyConfig: func(next *config.Config) { cfgPtr.Store(next) },
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error {
			return nil
		},
		OnStorageUsageChanged: func(ev WorkspaceStorageUsageEvent) {
			evMu.Lock()
			wsEvents = append(wsEvents, ev)
			evMu.Unlock()
		},
		OnQuotaWarning: func(ev QuotaWarningEvent) {
			evMu.Lock()
			quotaEvents = append(quotaEvents, ev)
			evMu.Unlock()
		},
		OnAdminStorageUsageChanged: func(ev AdminStorageUsageEvent) {
			evMu.Lock()
			adminEvents = append(adminEvents, ev)
			evMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	timer := &manualCoalesceTimer{}
	svc.coalesceSchedule = timer.schedule
	t.Cleanup(svc.Close)

	return svc, store, timer, adminUserID, aliceUserID, aliceWSID, bobWSID, &wsEvents, &quotaEvents, &adminEvents, &evMu
}

func TestCoalescedStorageUsageChangedIndependentOfWarningEarlyExitAndQuotaThresholds(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	svc, store, timer, adminUserID, aliceUserID, aliceWSID, bobWSID, wsEvents, quotaEvents, adminEvents, evMu := newStorageEventsUnitFixture(t)
	adminPrin := &authctx.Principal{UserID: adminUserID, WorkspaceID: "ws_admin", IsAdmin: true}

	setUsage := func(wsID string, n int64) {
		t.Helper()
		_, err := store.Writer().ExecContext(ctx,
			`INSERT INTO indexed_storage_usage (workspace_id, folder, bytes) VALUES (?, 'Files', ?)
			 ON CONFLICT(workspace_id, folder) DO UPDATE SET bytes = excluded.bytes`,
			wsID, n,
		)
		if err != nil {
			t.Fatalf("setUsage(%s, %d): %v", wsID, n, err)
		}
	}

	// 1. Admin sets Instance default threshold to 100 bytes while usage is 0 (no warning flags change).
	if _, err := svc.UpdateDefaultStorageThreshold(ctx, adminPrin, 100, "127.0.0.1"); err != nil {
		t.Fatalf("UpdateDefaultStorageThreshold: %v", err)
	}
	if timer.fireAll() != 1 {
		t.Fatalf("expected 1 coalesced flush after default threshold update")
	}
	evMu.Lock()
	if len(*wsEvents) != 3 {
		t.Fatalf("workspace events after default threshold = %+v, want 3 workspaces", *wsEvents)
	}
	for _, ev := range *wsEvents {
		if ev.ThresholdBytes != 100 || ev.Status != config.StorageNormal {
			t.Fatalf("unexpected workspace event after default threshold: %+v", ev)
		}
	}
	if len(*adminEvents) != 1 || !(*adminEvents)[0].PolicyChanged || (*adminEvents)[0].WarningWorkspaces != 0 || (*adminEvents)[0].ExceededWorkspaces != 0 {
		t.Fatalf("admin events after default threshold = %+v", *adminEvents)
	}
	if len(*quotaEvents) != 0 {
		t.Fatalf("unexpected quota.warning below 85%%: %+v", *quotaEvents)
	}
	*wsEvents, *adminEvents = nil, nil
	evMu.Unlock()

	// 2. Burst of 20 rapid Drive mutations below 85% (storage_warnings exits early every time)
	// must coalesce into 1 Workspace event and 1 Admin event carrying the final usage.
	beforeSchedules := timer.scheduleCalls()
	for i := int64(1); i <= 20; i++ {
		setUsage(aliceWSID, i*2) // ends at 40/100 (40%, normal)
		svc.OnWorkspaceChange(wsync.Change{
			WorkspaceID:  aliceWSID,
			Pillar:       "drive",
			ResourceType: "item",
			ResourceID:   "itm_burst",
			Op:           wsync.OpUpsert,
		})
	}
	if got := timer.scheduleCalls() - beforeSchedules; got != 1 {
		t.Fatalf("20 rapid mutations scheduled %d timers, want 1 coalesced timer", got)
	}
	timer.fireAll()

	evMu.Lock()
	if len(*wsEvents) != 1 || (*wsEvents)[0] != (WorkspaceStorageUsageEvent{
		WorkspaceID:    aliceWSID,
		TotalBytes:     40,
		ThresholdBytes: 100,
		Status:         config.StorageNormal,
	}) {
		t.Fatalf("coalesced workspace events = %+v, want 1 event at 40/100 normal", *wsEvents)
	}
	if len(*adminEvents) != 1 || (*adminEvents)[0].TotalBytes != 40 || (*adminEvents)[0].PolicyChanged || !slices.Equal((*adminEvents)[0].UserIDs, []string{aliceUserID}) {
		t.Fatalf("coalesced admin events = %+v, want 1 event total=40 user_ids=[%s]", *adminEvents, aliceUserID)
	}
	if len(*quotaEvents) != 0 {
		t.Fatalf("unexpected quota.warning at 40%%: %+v", *quotaEvents)
	}
	*wsEvents, *adminEvents = nil, nil
	evMu.Unlock()

	// 3. Crossing 85% emits quota.warning (85%) even with NO mailer configured, plus coalesced storage.usage_changed.
	setUsage(aliceWSID, 85)
	svc.OnWorkspaceChange(wsync.Change{
		WorkspaceID: aliceWSID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_85", Op: wsync.OpUpsert,
	})
	timer.fireAll()

	evMu.Lock()
	if len(*quotaEvents) != 1 || (*quotaEvents)[0] != (QuotaWarningEvent{
		WorkspaceID:      aliceWSID,
		ThresholdPercent: 85,
		TotalBytes:       85,
		ThresholdBytes:   100,
		Status:           config.StorageWarning,
	}) {
		t.Fatalf("85%% quota events = %+v", *quotaEvents)
	}
	if len(*wsEvents) != 1 || (*wsEvents)[0].Status != config.StorageWarning || (*wsEvents)[0].TotalBytes != 85 {
		t.Fatalf("85%% workspace usage events = %+v", *wsEvents)
	}
	if len(*adminEvents) != 1 || (*adminEvents)[0].WarningWorkspaces != 1 || (*adminEvents)[0].ExceededWorkspaces != 0 {
		t.Fatalf("85%% admin usage events = %+v", *adminEvents)
	}
	*wsEvents, *quotaEvents, *adminEvents = nil, nil, nil
	evMu.Unlock()

	// 4. Subsequent upload staying inside warning band (90%) does NOT re-emit quota.warning,
	// but STILL emits storage.usage_changed independent of storage_warnings early exit.
	setUsage(aliceWSID, 90)
	svc.OnWorkspaceChange(wsync.Change{
		WorkspaceID: aliceWSID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_90", Op: wsync.OpUpsert,
	})
	timer.fireAll()

	evMu.Lock()
	if len(*quotaEvents) != 0 {
		t.Fatalf("duplicate quota.warning while staying in warning band: %+v", *quotaEvents)
	}
	if len(*wsEvents) != 1 || (*wsEvents)[0].TotalBytes != 90 || (*wsEvents)[0].Status != config.StorageWarning {
		t.Fatalf("90%% workspace usage events = %+v", *wsEvents)
	}
	if len(*adminEvents) != 1 || (*adminEvents)[0].TotalBytes != 90 || (*adminEvents)[0].WarningWorkspaces != 1 {
		t.Fatalf("90%% admin usage events = %+v", *adminEvents)
	}
	*wsEvents, *adminEvents = nil, nil
	evMu.Unlock()

	// 5. Crossing 100% emits quota.warning (100%) and updates Admin exceeded count.
	setUsage(aliceWSID, 100)
	svc.OnWorkspaceChange(wsync.Change{
		WorkspaceID: aliceWSID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_100", Op: wsync.OpUpsert,
	})
	timer.fireAll()

	evMu.Lock()
	if len(*quotaEvents) != 1 || (*quotaEvents)[0] != (QuotaWarningEvent{
		WorkspaceID:      aliceWSID,
		ThresholdPercent: 100,
		TotalBytes:       100,
		ThresholdBytes:   100,
		Status:           config.StorageExceeded,
	}) {
		t.Fatalf("100%% quota events = %+v", *quotaEvents)
	}
	if len(*adminEvents) != 1 || (*adminEvents)[0].WarningWorkspaces != 0 || (*adminEvents)[0].ExceededWorkspaces != 1 {
		t.Fatalf("100%% admin usage events = %+v", *adminEvents)
	}
	*wsEvents, *quotaEvents, *adminEvents = nil, nil, nil
	evMu.Unlock()

	// 6. Admin storage policy update (PATCH local_root) emits policy_changed even when usage is unchanged.
	nextRoot := t.TempDir()
	if _, err := svc.UpdateStorageSettings(ctx, adminPrin, StorageSettingsPatch{LocalRoot: &nextRoot}, "127.0.0.1"); err != nil {
		t.Fatalf("UpdateStorageSettings: %v", err)
	}
	timer.fireAll()
	evMu.Lock()
	if len(*adminEvents) != 1 || !(*adminEvents)[0].PolicyChanged {
		t.Fatalf("admin events after UpdateStorageSettings = %+v, want policy_changed=true", *adminEvents)
	}
	// Bob also gets notified on policy change.
	sawBob := false
	for _, ev := range *wsEvents {
		if ev.WorkspaceID == bobWSID {
			sawBob = true
		}
	}
	if !sawBob {
		t.Fatalf("expected Bob workspace storage event on policy change, got %+v", *wsEvents)
	}
	evMu.Unlock()
}

func TestStorageUsageCoalescerCloseStopsPendingTimer(t *testing.T) {
	t.Parallel()

	svc, _, timer, _, _, aliceWSID, _, wsEvents, _, adminEvents, evMu := newStorageEventsUnitFixture(t)
	svc.OnWorkspaceChange(wsync.Change{
		WorkspaceID: aliceWSID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_close", Op: wsync.OpUpsert,
	})
	svc.Close()
	if timer.fireAll() != 0 {
		t.Fatal("expected Close() to stop pending coalescer timer")
	}
	evMu.Lock()
	defer evMu.Unlock()
	if len(*wsEvents) != 0 || len(*adminEvents) != 0 {
		t.Fatalf("events emitted after Close(): ws=%+v admin=%+v", *wsEvents, *adminEvents)
	}
}

func TestStorageUsageCoalescerSerializesOverlappingFlushesInMonotonicOrder(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	svc, store, timer, _, _, aliceWSID, _, wsEvents, _, adminEvents, evMu := newStorageEventsUnitFixture(t)

	setUsage := func(n int64) {
		t.Helper()
		_, err := store.Writer().ExecContext(ctx,
			`INSERT INTO indexed_storage_usage (workspace_id, folder, bytes) VALUES (?, 'Files', ?)
			 ON CONFLICT(workspace_id, folder) DO UPDATE SET bytes = excluded.bytes`,
			aliceWSID, n,
		)
		if err != nil {
			t.Fatalf("setUsage(%d): %v", n, err)
		}
	}

	// Pause the first flush mid-publish while a second mutation arrives (10 -> 20).
	enteredFirstPublish := make(chan struct{})
	releaseFirstPublish := make(chan struct{})
	var paused atomic.Bool
	origWS := svc.onStorageUsageChanged
	svc.onStorageUsageChanged = func(ev WorkspaceStorageUsageEvent) {
		if paused.CompareAndSwap(false, true) {
			close(enteredFirstPublish)
			<-releaseFirstPublish
		}
		origWS(ev)
	}

	setUsage(10)
	svc.OnWorkspaceChange(wsync.Change{
		WorkspaceID: aliceWSID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_10", Op: wsync.OpUpsert,
	})

	flush1Done := make(chan struct{})
	go func() {
		defer close(flush1Done)
		timer.fireAll()
	}()

	<-enteredFirstPublish

	// While flush 1 is paused mid-publish, usage advances to 20 and triggers another change.
	// Single-flight must NOT schedule an overlapping flush while flush 1 is in flight.
	beforeSchedules := timer.scheduleCalls()
	setUsage(20)
	svc.OnWorkspaceChange(wsync.Change{
		WorkspaceID: aliceWSID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_20", Op: wsync.OpUpsert,
	})
	if got := timer.scheduleCalls(); got != beforeSchedules {
		t.Fatalf("overlapping timer scheduled while flush 1 in flight: got %d, want %d", got, beforeSchedules)
	}

	close(releaseFirstPublish)
	<-flush1Done

	// Flush 1 finishing must schedule flush 2 for the accumulated update.
	if fired := timer.fireAll(); fired != 1 {
		t.Fatalf("expected 1 follow-up flush after flush 1 completed, fired %d", fired)
	}

	evMu.Lock()
	defer evMu.Unlock()
	if len(*wsEvents) != 2 || (*wsEvents)[0].TotalBytes != 10 || (*wsEvents)[1].TotalBytes != 20 {
		t.Fatalf("workspace events out of monotonic order: %+v, want [10, 20]", *wsEvents)
	}
	if len(*adminEvents) != 2 || (*adminEvents)[0].TotalBytes != 10 || (*adminEvents)[1].TotalBytes != 20 {
		t.Fatalf("admin events out of monotonic order: %+v, want [10, 20]", *adminEvents)
	}
}

func TestStorageUsageCoalescerRetriesOnceOnTransientSnapshotFailure(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	svc, store, timer, _, _, aliceWSID, _, wsEvents, _, adminEvents, evMu := newStorageEventsUnitFixture(t)
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO indexed_storage_usage (workspace_id, folder, bytes) VALUES (?, 'Files', 33)`,
		aliceWSID,
	); err != nil {
		t.Fatalf("seed usage: %v", err)
	}

	// Simulate a transient deadline-exceeded failure on the first flush attempt.
	expiredCtx, expiredCancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer expiredCancel()
	svc.coalesceMu.Lock()
	origCtx := svc.coalesceCtx
	svc.coalesceCtx = expiredCtx
	svc.coalesceMu.Unlock()

	svc.OnWorkspaceChange(wsync.Change{
		WorkspaceID: aliceWSID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_retry", Op: wsync.OpUpsert,
	})
	if fired := timer.fireAll(); fired != 1 {
		t.Fatalf("initial flush fired = %d, want 1", fired)
	}
	evMu.Lock()
	if len(*wsEvents) != 0 || len(*adminEvents) != 0 {
		evMu.Unlock()
		t.Fatalf("expected 0 events on failed snapshot, got ws=%+v admin=%+v", *wsEvents, *adminEvents)
	}
	evMu.Unlock()

	// Restore healthy context and run the scheduled retry -> recovers the lost update.
	svc.coalesceMu.Lock()
	svc.coalesceCtx = origCtx
	svc.coalesceMu.Unlock()
	if fired := timer.fireAll(); fired != 1 {
		t.Fatalf("expected 1 retry timer scheduled after transient failure, fired %d", fired)
	}
	evMu.Lock()
	if len(*wsEvents) != 1 || (*wsEvents)[0].TotalBytes != 33 || len(*adminEvents) != 1 || (*adminEvents)[0].TotalBytes != 33 {
		evMu.Unlock()
		t.Fatalf("retry did not recover update: ws=%+v admin=%+v", *wsEvents, *adminEvents)
	}
	*wsEvents, *adminEvents = nil, nil
	evMu.Unlock()

	// Two consecutive failures must stop after the single bounded retry (no infinite retry loop).
	svc.coalesceMu.Lock()
	svc.coalesceCtx = expiredCtx
	svc.coalesceMu.Unlock()
	svc.OnWorkspaceChange(wsync.Change{
		WorkspaceID: aliceWSID, Pillar: "drive", ResourceType: "item", ResourceID: "itm_retry_cap", Op: wsync.OpUpsert,
	})
	if fired := timer.fireAll(); fired != 1 {
		t.Fatalf("first failing flush fired = %d, want 1", fired)
	}
	if fired := timer.fireAll(); fired != 1 {
		t.Fatalf("bounded retry flush fired = %d, want 1", fired)
	}
	if fired := timer.fireAll(); fired != 0 {
		t.Fatalf("expected no further retries after bounded retry failed, fired %d", fired)
	}
	svc.coalesceMu.Lock()
	svc.coalesceCtx = origCtx
	svc.coalesceMu.Unlock()
}

func TestNotifyAdminStorageUsageChangedRefreshesAdminOnly(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	svc, store, timer, _, _, aliceWSID, _, wsEvents, _, adminEvents, evMu := newStorageEventsUnitFixture(t)
	if _, err := store.Writer().ExecContext(ctx,
		`INSERT INTO indexed_storage_usage (workspace_id, folder, bytes) VALUES (?, 'Files', 42)`,
		aliceWSID,
	); err != nil {
		t.Fatalf("seed usage: %v", err)
	}

	svc.NotifyAdminStorageUsageChanged()
	if fired := timer.fireAll(); fired != 1 {
		t.Fatalf("expected 1 admin refresh flush, fired %d", fired)
	}
	evMu.Lock()
	defer evMu.Unlock()
	if len(*wsEvents) != 0 {
		t.Fatalf("NotifyAdminStorageUsageChanged unexpectedly emitted workspace events: %+v", *wsEvents)
	}
	if len(*adminEvents) != 1 || (*adminEvents)[0].TotalBytes != 42 {
		t.Fatalf("admin events = %+v, want 1 event with total_bytes=42", *adminEvents)
	}
}
