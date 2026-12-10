package virtualdav_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

func openTestStore(t *testing.T) (*db.Store, string) {
	t.Helper()
	ctx := t.Context()
	clk := clock.NewFake(time.Date(2027, 5, 1, 10, 0, 0, 0, time.UTC))
	store, err := db.Open(ctx, db.OpenOptions{DataDir: t.TempDir(), Clock: clk})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}
	now := db.FormatTime(clk.Now())
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:          userID,
			Email:       "alice@example.test",
			Username:    "alice",
			DisplayName: "Alice",
			Status:      "active",
			StorageSlug: "alice",
			CreatedAt:   now,
			UpdatedAt:   now,
		}); err != nil {
			return err
		}
		_, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: now,
		})
		return err
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	return store, wsID
}

func TestVirtualDAVLifecycleAndEpochRotation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, wsID := openTestStore(t)
	now := "2027-05-01T10:00:00.000000Z"

	// Uninitialized collection reads cleanly inside ReadTx without writing.
	var state virtualdav.State
	if err := store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		state, err = virtualdav.ReadStateTx(ctx, q, wsID, virtualdav.KindBirthdays)
		return err
	}); err != nil {
		t.Fatalf("ReadStateTx: %v", err)
	}
	if state.Revision != 0 || state.TokenEpoch != virtualdav.DefaultEpoch {
		t.Fatalf("default state = %+v, want rev=0 epoch=1", state)
	}

	etagA := virtualdav.ContentETag("BEGIN:VCALENDAR\r\nSUMMARY:A\r\nEND:VCALENDAR\r\n")
	etagA2 := virtualdav.ContentETag("BEGIN:VCALENDAR\r\nSUMMARY:A2\r\nEND:VCALENDAR\r\n")

	// Insert live member -> rev=1.
	var changed bool
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = virtualdav.UpsertMemberTx(ctx, q, wsID, virtualdav.KindBirthdays, "cnt_1.ics", etagA, now)
		return err
	}); err != nil || !changed {
		t.Fatalf("first upsert: changed=%v err=%v", changed, err)
	}

	// Repeating with identical ETag is a no-op (no revision bump).
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = virtualdav.UpsertMemberTx(ctx, q, wsID, virtualdav.KindBirthdays, "cnt_1.ics", etagA, now)
		if err != nil {
			return err
		}
		state, err = virtualdav.ReadStateTx(ctx, q, wsID, virtualdav.KindBirthdays)
		return err
	}); err != nil || changed || state.Revision != 1 {
		t.Fatalf("idempotent upsert: changed=%v state=%+v err=%v", changed, state, err)
	}

	// Changing ETag bumps rev -> 2.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = virtualdav.UpsertMemberTx(ctx, q, wsID, virtualdav.KindBirthdays, "cnt_1.ics", etagA2, now)
		if err != nil {
			return err
		}
		state, err = virtualdav.ReadStateTx(ctx, q, wsID, virtualdav.KindBirthdays)
		return err
	}); err != nil || !changed || state.Revision != 2 {
		t.Fatalf("changed upsert: changed=%v state=%+v err=%v", changed, state, err)
	}

	// Deleting a never-seen member is a no-op.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = virtualdav.MarkDeletedTx(ctx, q, wsID, virtualdav.KindBirthdays, "cnt_never.ics", now)
		if err != nil {
			return err
		}
		state, err = virtualdav.ReadStateTx(ctx, q, wsID, virtualdav.KindBirthdays)
		return err
	}); err != nil || changed || state.Revision != 2 {
		t.Fatalf("delete absent: changed=%v state=%+v err=%v", changed, state, err)
	}

	// Deleting live member writes tombstone and bumps rev -> 3.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = virtualdav.MarkDeletedTx(ctx, q, wsID, virtualdav.KindBirthdays, "cnt_1.ics", now)
		if err != nil {
			return err
		}
		state, err = virtualdav.ReadStateTx(ctx, q, wsID, virtualdav.KindBirthdays)
		return err
	}); err != nil || !changed || state.Revision != 3 {
		t.Fatalf("delete live: changed=%v state=%+v err=%v", changed, state, err)
	}

	// Second delete of already-tombstoned member is a no-op.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		changed, err = virtualdav.MarkDeletedTx(ctx, q, wsID, virtualdav.KindBirthdays, "cnt_1.ics", now)
		if err != nil {
			return err
		}
		state, err = virtualdav.ReadStateTx(ctx, q, wsID, virtualdav.KindBirthdays)
		return err
	}); err != nil || changed || state.Revision != 3 {
		t.Fatalf("second delete: changed=%v state=%+v err=%v", changed, state, err)
	}

	// Add a second live member (rev 4), then rotate epoch -> epoch 2, rev 5, tombstones pruned.
	oldToken := virtualdav.SyncToken("urn:outpost:caldav:sync:", virtualdav.KindBirthdays, wsID, state.TokenEpoch, state.Revision)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := virtualdav.UpsertMemberTx(ctx, q, wsID, virtualdav.KindBirthdays, "cnt_2.ics", etagA, now); err != nil {
			return err
		}
		var err error
		state, err = virtualdav.RotateEpochTx(ctx, q, wsID, virtualdav.KindBirthdays, now)
		return err
	}); err != nil {
		t.Fatalf("RotateEpochTx: %v", err)
	}
	if state.TokenEpoch != 2 || state.Revision != 5 {
		t.Fatalf("after rotate: state=%+v, want epoch=2 rev=5", state)
	}

	// Old token is rejected after epoch rotation; new token is accepted.
	if _, ok := virtualdav.ParseSyncToken(oldToken, "urn:outpost:caldav:sync:", virtualdav.KindBirthdays, wsID, state.TokenEpoch, state.Revision); ok {
		t.Fatalf("stale epoch token %q unexpectedly accepted", oldToken)
	}
	newToken := virtualdav.SyncToken("urn:outpost:caldav:sync:", virtualdav.KindBirthdays, wsID, state.TokenEpoch, state.Revision)
	if rev, ok := virtualdav.ParseSyncToken(newToken, "urn:outpost:caldav:sync:", virtualdav.KindBirthdays, wsID, state.TokenEpoch, state.Revision); !ok || rev != 5 {
		t.Fatalf("new token %q parse = (%d, %v), want (5, true)", newToken, rev, ok)
	}

	// Tombstone for cnt_1.ics was pruned on epoch rotation while live cnt_2.ics remains.
	rows, err := store.Queries().ListVirtualDAVChanges(ctx, sqlcgen.ListVirtualDAVChangesParams{
		WorkspaceID:   wsID,
		Kind:          virtualdav.KindBirthdays,
		AfterRevision: 0,
		Initial:       false,
		PageSize:      10,
	})
	if err != nil {
		t.Fatalf("ListVirtualDAVChanges: %v", err)
	}
	if len(rows) != 1 || rows[0].Name != "cnt_2.ics" || rows[0].Deleted {
		t.Fatalf("changes after rotate = %+v, want only live cnt_2.ics", rows)
	}
}

func TestSyncTokenValidation(t *testing.T) {
	t.Parallel()
	const scheme = "urn:outpost:caldav:sync:"
	ws := "ws_abc"
	tok := virtualdav.SyncToken(scheme, virtualdav.KindBirthdays, ws, 3, 7)
	if tok != "urn:outpost:caldav:sync:virtual-birthdays-ws_abc:3:7" {
		t.Fatalf("SyncToken = %q", tok)
	}
	if rev, ok := virtualdav.ParseSyncToken("", scheme, virtualdav.KindBirthdays, ws, 3, 7); !ok || rev != 0 {
		t.Fatalf("empty token = (%d, %v)", rev, ok)
	}
	if rev, ok := virtualdav.ParseSyncToken(tok, scheme, virtualdav.KindBirthdays, ws, 3, 10); !ok || rev != 7 {
		t.Fatalf("valid token = (%d, %v)", rev, ok)
	}
	for _, bad := range []string{
		"urn:outpost:caldav:sync:virtual-birthdays-ws_abc:2:7",  // stale epoch
		"urn:outpost:caldav:sync:virtual-birthdays-ws_abc:4:7",  // future epoch
		"urn:outpost:caldav:sync:virtual-birthdays-ws_abc:3:11", // future rev
		"urn:outpost:caldav:sync:virtual-birthdays-ws_abc:3:-1", // negative rev
		"urn:outpost:caldav:sync:virtual-birthdays-ws_abc:3:07", // non-canonical
		"urn:outpost:caldav:sync:virtual-tasks-ws_abc:3:7",      // wrong kind
		"urn:outpost:caldav:sync:virtual-birthdays-ws_other:3:7", // wrong workspace
		"urn:outpost:carddav:sync:virtual-birthdays-ws_abc:3:7", // wrong scheme
		"garbage",
	} {
		if _, ok := virtualdav.ParseSyncToken(bad, scheme, virtualdav.KindBirthdays, ws, 3, 10); ok {
			t.Errorf("ParseSyncToken(%q) = true, want false", bad)
		}
	}
}

func TestICalEscapingAndFolding(t *testing.T) {
	t.Parallel()
	escaped := virtualdav.EscapeICalText("Ada, O\\Brien; Jr.\r\nLine2")
	if escaped != `Ada\, O\\Brien\; Jr.\nLine2` {
		t.Fatalf("EscapeICalText = %q", escaped)
	}
	var b strings.Builder
	longSummary := "SUMMARY:" + strings.Repeat("é", 45) // 90 UTF-8 bytes (>75 octets)
	virtualdav.WriteICalLine(&b, longSummary)
	out := b.String()
	if !strings.Contains(out, "\r\n ") {
		t.Fatalf("expected RFC 5545 folding in %q", out)
	}
	// Unfolding reproduces the exact input line.
	unfolded := strings.TrimSuffix(strings.ReplaceAll(out, "\r\n ", ""), "\r\n")
	if unfolded != longSummary {
		t.Fatalf("unfolded = %q, want %q", unfolded, longSummary)
	}
}
