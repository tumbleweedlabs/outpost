package sync_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func newTestSyncService(t *testing.T) (*wsync.Service, *db.Store, *clock.FakeClock) {
	t.Helper()
	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   fc,
	})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}
	return wsync.NewService(store, fc), store, fc
}

func TestDeltaSyncOrderingFilteringPaginationAndIsolation(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	svc, store, fc := newTestSyncService(t)

	// Append inside a caller-managed WriteTx via AppendChangeTx.
	var c1 wsync.Change
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		c1, err = wsync.AppendChangeTx(ctx, q, fc, wsync.AppendInput{
			WorkspaceID:  "ws_a",
			Pillar:       "notes",
			ResourceType: "note",
			ResourceID:   "itm_1",
			ParentID:     "itm_folder",
			Op:           wsync.OpUpsert,
			ETag:         "etag-1",
		})
		return err
	})
	if err != nil {
		t.Fatalf("AppendChangeTx: %v", err)
	}

	// Interleave a second workspace change to verify strict workspace isolation.
	if _, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_b",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_other",
		Op:           wsync.OpUpsert,
	}); err != nil {
		t.Fatalf("AppendChange(ws_b): %v", err)
	}

	c2, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "mail",
		ResourceType: "message",
		ResourceID:   "msg_1",
		Op:           wsync.OpUpsert,
		ETag:         "etag-2",
	})
	if err != nil {
		t.Fatalf("AppendChange(c2): %v", err)
	}

	c3, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_1",
		Op:           wsync.OpDelete,
	})
	if err != nil {
		t.Fatalf("AppendChange(c3): %v", err)
	}

	// Paginate ws_a with limit=2.
	page1, err := svc.ListChanges(ctx, wsync.ListParams{
		WorkspaceID: "ws_a",
		Since:       0,
		Limit:       2,
	})
	if err != nil {
		t.Fatalf("ListChanges(page1): %v", err)
	}
	if len(page1.Items) != 2 || !page1.HasMore || page1.LatestSeq != c3.Seq {
		t.Fatalf("unexpected page1: %+v", page1)
	}
	if page1.Items[0].Seq != c1.Seq || page1.Items[1].Seq != c2.Seq {
		t.Fatalf("unexpected ordering on page1: %+v", page1.Items)
	}

	page2, err := svc.ListChanges(ctx, wsync.ListParams{
		WorkspaceID: "ws_a",
		Since:       page1.Items[1].Seq,
		Limit:       2,
	})
	if err != nil {
		t.Fatalf("ListChanges(page2): %v", err)
	}
	if len(page2.Items) != 1 || page2.HasMore || page2.Items[0].Seq != c3.Seq || page2.Items[0].Op != wsync.OpDelete {
		t.Fatalf("unexpected page2: %+v", page2)
	}

	// Filter by pillar=notes.
	notesOnly, err := svc.ListChanges(ctx, wsync.ListParams{
		WorkspaceID: "ws_a",
		Since:       0,
		Pillars:     []string{"notes"},
	})
	if err != nil {
		t.Fatalf("ListChanges(notes): %v", err)
	}
	if len(notesOnly.Items) != 2 || notesOnly.Items[0].Seq != c1.Seq || notesOnly.Items[1].Seq != c3.Seq {
		t.Fatalf("unexpected pillar-filtered result: %+v", notesOnly.Items)
	}
}

func TestPruneAdvancesHorizonAtomicallyAndTriggersCursorExpired(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	svc, _, fc := newTestSyncService(t)

	// Day 0: two changes for ws_a.
	c1, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_1",
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(1): %v", err)
	}
	c2, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_2",
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(2): %v", err)
	}

	// Advance 31 days and append a fresh change c3.
	fc.Advance(31 * 24 * time.Hour)
	c3, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_3",
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(3): %v", err)
	}

	// Prune changes older than 30 days.
	deleted, err := svc.PruneBefore(ctx, fc.Now().Add(-30*24*time.Hour))
	if err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	if deleted != 2 {
		t.Fatalf("deleted = %d, want 2", deleted)
	}

	// Cursors before c2.Seq (0 and c1.Seq) must fail with ErrCursorExpired.
	for _, stale := range []int64{0, c1.Seq} {
		_, err := svc.ListChanges(ctx, wsync.ListParams{
			WorkspaceID: "ws_a",
			Since:       stale,
		})
		var expErr *wsync.CursorExpiredError
		if !errors.As(err, &expErr) || !errors.Is(err, wsync.ErrCursorExpired) {
			t.Fatalf("ListChanges(since=%d) err = %v, want ErrCursorExpired", stale, err)
		}
		if expErr.PrunedBeforeSeq != c2.Seq {
			t.Fatalf("PrunedBeforeSeq = %d, want %d", expErr.PrunedBeforeSeq, c2.Seq)
		}
	}

	// Cursor at exact pruned boundary c2.Seq did NOT miss any pruned rows and receives c3.
	res, err := svc.ListChanges(ctx, wsync.ListParams{
		WorkspaceID: "ws_a",
		Since:       c2.Seq,
	})
	if err != nil {
		t.Fatalf("ListChanges(since=c2.Seq) error = %v", err)
	}
	if len(res.Items) != 1 || res.Items[0].Seq != c3.Seq {
		t.Fatalf("expected only c3 after c2.Seq, got %+v", res.Items)
	}

	// ReplayChanges reports ResyncRequired for expired cursor and for gaps > maxReplay.
	repExpired, err := svc.ReplayChanges(ctx, "ws_a", c1.Seq, nil, 200)
	if err != nil {
		t.Fatalf("ReplayChanges(expired): %v", err)
	}
	if !repExpired.ResyncRequired || repExpired.ResyncReason != "cursor_expired" {
		t.Fatalf("expected cursor_expired resync, got %+v", repExpired)
	}

	if _, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_4",
		Op:           wsync.OpUpsert,
	}); err != nil {
		t.Fatalf("AppendChange(4): %v", err)
	}
	repTooLarge, err := svc.ReplayChanges(ctx, "ws_a", c2.Seq, nil, 1)
	if err != nil {
		t.Fatalf("ReplayChanges(too large): %v", err)
	}
	if !repTooLarge.ResyncRequired || repTooLarge.ResyncReason != "gap_too_large" {
		t.Fatalf("expected gap_too_large resync, got %+v", repTooLarge)
	}
}
