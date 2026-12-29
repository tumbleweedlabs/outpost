package db_test

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func seedDAVSyncFixture(t *testing.T, ctx context.Context, store *db.Store, nowStr string) (wsID, connID, col1ID, col2ID, trash1ID, trash2ID string) {
	t.Helper()

	userID := id.MustNew(id.PrefixUser)
	wsID = "wsp_" + userID[4:]
	connID = id.MustNew(id.PrefixSyncConnection)
	col1ID = id.MustNew(id.PrefixSyncCollection)
	col2ID = id.MustNew(id.PrefixSyncCollection)
	calID := id.MustNew(id.PrefixCalendar)
	trash1ID = id.MustNew(id.PrefixEvent)
	trash2ID = id.MustNew(id.PrefixEvent)

	err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(txCtx, sqlcgen.InsertUserParams{
			ID:           userID,
			Email:        "dav-rsvp@example.test",
			Username:     "davrsvp",
			DisplayName:  "DAV RSVP",
			PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin:      1,
			Status:       "active",
			StorageSlug:  "davrsvp",
			CreatedAt:    nowStr,
			UpdatedAt:    nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(txCtx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(txCtx, sqlcgen.CreateCalendarParams{
			ID:          calID,
			WorkspaceID: wsID,
			Slug:        "personal",
			Name:        "Personal",
			Color:       "#3b82f6",
		}); err != nil {
			return err
		}
		if err := q.CreateSyncConnection(txCtx, sqlcgen.CreateSyncConnectionParams{
			ID:          connID,
			WorkspaceID: wsID,
			Kind:        "caldav",
		}); err != nil {
			return err
		}
		if err := q.CreateDAVConnection(txCtx, sqlcgen.CreateDAVConnectionParams{
			ConnectionID:     connID,
			Provider:         "caldav",
			AccountLabel:     "user@example.test",
			ServerUrl:        "https://dav.example.test/",
			Origin:           "https://dav.example.test",
			AuthKind:         "basic",
			CredentialCipher: "cipher",
		}); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(txCtx, sqlcgen.UpsertDAVCollectionParams{
			ID:             col1ID,
			ConnectionID:   connID,
			WorkspaceID:    wsID,
			Pillar:         "calendar",
			Href:           "/cal/one/",
			RemoteName:     "One",
			RemoteWritable: true,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(txCtx, sqlcgen.UpsertDAVCollectionParams{
			ID:             col2ID,
			ConnectionID:   connID,
			WorkspaceID:    wsID,
			Pillar:         "calendar",
			Href:           "/cal/two/",
			RemoteName:     "Two",
			RemoteWritable: true,
		}); err != nil {
			return err
		}
		for _, tr := range []struct {
			id  string
			uid string
		}{
			{trash1ID, "uid-trash-1@example.test"},
			{trash2ID, "uid-trash-2@example.test"},
		} {
			if _, err := q.InsertCalendarEventTrash(txCtx, sqlcgen.InsertCalendarEventTrashParams{
				ID:                 tr.id,
				WorkspaceID:        wsID,
				CalendarID:         sql.NullString{String: calID, Valid: true},
				OriginalCalendarID: calID,
				CalendarName:       "Personal",
				CalendarColor:      "#3b82f6",
				Uid:                tr.uid,
				Ical:               "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
				Summary:            "Declined Event",
				StartsAt:           nowStr,
				EndsAt:             nowStr,
				DeletedAt:          nowStr,
				TrashKind:          "event",
				TrashReason:        "decline",
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("seed DAV sync fixture: %v", err)
	}
	return wsID, connID, col1ID, col2ID, trash1ID, trash2ID
}

func TestDAVSyncOccurrenceRSVPQueriesAndTrashIndex(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(now)
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(now),
	})

	wsID, connID, col1ID, col2ID, trash1ID, trash2ID := seedDAVSyncFixture(t, ctx, store, nowStr)

	occMeta1 := `{"2026-05-01T10:00:00Z":{"notify":false,"comment":"busy"}}`
	occMeta2 := `{"2026-05-08T10:00:00Z":{"notify":true,"comment":"traveling"}}`

	// 1. UpsertDAVPush persists occurrence_rsvp_json and overwrites it on conflict.
	const editHref = "/cal/one/series-edit.ics"
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return q.UpsertDAVPush(txCtx, sqlcgen.UpsertDAVPushParams{
			CollectionID:       col1ID,
			Href:               editHref,
			WorkspaceID:        wsID,
			ConnectionID:       connID,
			ItemKind:           "event",
			EventID:            "evt_series",
			Op:                 "put",
			BaseEtag:           `"etag-1"`,
			Ical:               "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
			Summary:            "Weekly Standup",
			Notify:             false,
			Comment:            "busy",
			IsDecline:          true,
			RecurrenceID:       "2026-05-01T10:00:00Z",
			OccurrenceRsvpJson: occMeta1,
			Now:                nowStr,
		})
	}); err != nil {
		t.Fatalf("UpsertDAVPush(decline): %v", err)
	}

	gotPush, err := store.Queries().GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: col1ID, Href: editHref})
	if err != nil {
		t.Fatalf("GetDAVPush(decline): %v", err)
	}
	if gotPush.OccurrenceRsvpJson != occMeta1 || !gotPush.IsDecline || gotPush.Revision != 1 {
		t.Fatalf("after decline upsert: got OccurrenceRsvpJson=%q IsDecline=%v Revision=%d",
			gotPush.OccurrenceRsvpJson, gotPush.IsDecline, gotPush.Revision)
	}

	// Subsequent ordinary edit on the same href must overwrite occurrence_rsvp_json to "{}".
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return q.UpsertDAVPush(txCtx, sqlcgen.UpsertDAVPushParams{
			CollectionID:       col1ID,
			Href:               editHref,
			WorkspaceID:        wsID,
			ConnectionID:       connID,
			ItemKind:           "event",
			EventID:            "evt_series",
			Op:                 "put",
			BaseEtag:           `"etag-1"`,
			Ical:               "BEGIN:VCALENDAR\r\nSUMMARY:Renamed\r\nEND:VCALENDAR\r\n",
			Summary:            "Renamed",
			Notify:             true,
			Comment:            "",
			IsDecline:          false,
			RecurrenceID:       "",
			OccurrenceRsvpJson: "{}",
			Now:                db.FormatTime(now.Add(time.Minute)),
		})
	}); err != nil {
		t.Fatalf("UpsertDAVPush(ordinary edit): %v", err)
	}

	gotPush, err = store.Queries().GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: col1ID, Href: editHref})
	if err != nil {
		t.Fatalf("GetDAVPush(ordinary edit): %v", err)
	}
	if gotPush.OccurrenceRsvpJson != "{}" || gotPush.IsDecline || gotPush.Revision != 2 {
		t.Fatalf("after ordinary edit upsert: got OccurrenceRsvpJson=%q IsDecline=%v Revision=%d",
			gotPush.OccurrenceRsvpJson, gotPush.IsDecline, gotPush.Revision)
	}

	// RebaseDeclineDAVPush must not touch a non-decline push.
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		_, err := q.RebaseDeclineDAVPush(txCtx, sqlcgen.RebaseDeclineDAVPushParams{
			BaseEtag:           `"etag-2"`,
			Ical:               "rebased",
			Summary:            "Should Not Apply",
			Notify:             false,
			Comment:            "ignored",
			RecurrenceID:       "2026-05-08T10:00:00Z",
			OccurrenceRsvpJson: occMeta2,
			Now:                db.FormatTime(now.Add(2 * time.Minute)),
			CollectionID:       col1ID,
			Href:               editHref,
			Revision:           gotPush.Revision,
		})
		return err
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("RebaseDeclineDAVPush on non-decline push: err = %v, want sql.ErrNoRows", err)
	}

	// 2. RebaseDeclineDAVPush updates occurrence_rsvp_json, notify, comment, and recurrence_id
	// alongside base_etag, ical, and summary, while enforcing the revision guard.
	const declineHref = "/cal/one/decline-rebase.ics"
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return q.UpsertDAVPush(txCtx, sqlcgen.UpsertDAVPushParams{
			CollectionID:       col1ID,
			Href:               declineHref,
			WorkspaceID:        wsID,
			ConnectionID:       connID,
			ItemKind:           "event",
			EventID:            "evt_decline",
			Op:                 "put",
			BaseEtag:           `"etag-old"`,
			Ical:               "old-ical",
			Summary:            "Old Summary",
			Notify:             false,
			Comment:            "busy",
			IsDecline:          true,
			RecurrenceID:       "2026-05-01T10:00:00Z",
			OccurrenceRsvpJson: occMeta1,
			Now:                nowStr,
		})
	}); err != nil {
		t.Fatalf("UpsertDAVPush(decline rebase seed): %v", err)
	}

	// Wrong revision must return sql.ErrNoRows.
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		_, err := q.RebaseDeclineDAVPush(txCtx, sqlcgen.RebaseDeclineDAVPushParams{
			BaseEtag:           `"etag-new"`,
			Ical:               "new-ical",
			Summary:            "New Summary",
			Notify:             true,
			Comment:            "traveling",
			RecurrenceID:       "2026-05-08T10:00:00Z",
			OccurrenceRsvpJson: occMeta2,
			Now:                db.FormatTime(now.Add(2 * time.Minute)),
			CollectionID:       col1ID,
			Href:               declineHref,
			Revision:           99,
		})
		return err
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("RebaseDeclineDAVPush with stale revision: err = %v, want sql.ErrNoRows", err)
	}

	var overrides int64
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		var err error
		overrides, err = q.RebaseDeclineDAVPush(txCtx, sqlcgen.RebaseDeclineDAVPushParams{
			BaseEtag:           `"etag-new"`,
			Ical:               "new-ical",
			Summary:            "New Summary",
			Notify:             true,
			Comment:            "traveling",
			RecurrenceID:       "2026-05-08T10:00:00Z",
			OccurrenceRsvpJson: occMeta2,
			Now:                db.FormatTime(now.Add(3 * time.Minute)),
			CollectionID:       col1ID,
			Href:               declineHref,
			Revision:           1,
		})
		return err
	}); err != nil {
		t.Fatalf("RebaseDeclineDAVPush(matching revision): %v", err)
	}
	if overrides != 1 {
		t.Fatalf("RebaseDeclineDAVPush overrides = %d, want 1", overrides)
	}

	rebased, err := store.Queries().GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: col1ID, Href: declineHref})
	if err != nil {
		t.Fatalf("GetDAVPush(rebased): %v", err)
	}
	if rebased.BaseEtag != `"etag-new"` || rebased.Ical != "new-ical" || rebased.Summary != "New Summary" ||
		!rebased.Notify || rebased.Comment != "traveling" || rebased.RecurrenceID != "2026-05-08T10:00:00Z" ||
		rebased.OccurrenceRsvpJson != occMeta2 {
		t.Fatalf("unexpected rebased push: %+v", rebased)
	}

	// 3. CreateSyncConflict persists occurrence_rsvp_json.
	conflictID := id.MustNew(id.PrefixSyncConflict)
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return q.CreateSyncConflict(txCtx, sqlcgen.CreateSyncConflictParams{
			ID:                 conflictID,
			WorkspaceID:        wsID,
			ConnectionID:       connID,
			CollectionID:       col1ID,
			Href:               declineHref,
			ItemKind:           "event",
			EventID:            "evt_decline",
			Summary:            "New Summary",
			Reason:             "rejected",
			Detail:             "provider rejected",
			LocalOp:            "put",
			LocalIcal:          "local-ical",
			RemoteIcal:         "remote-ical",
			RemoteEtag:         `"etag-remote"`,
			Notify:             true,
			Comment:            "traveling",
			IsDecline:          true,
			RecurrenceID:       "2026-05-08T10:00:00Z",
			OccurrenceRsvpJson: occMeta2,
			CreatedAt:          nowStr,
		})
	}); err != nil {
		t.Fatalf("CreateSyncConflict: %v", err)
	}

	gotConflict, err := store.Queries().GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{
		WorkspaceID: wsID,
		ID:          conflictID,
	})
	if err != nil {
		t.Fatalf("GetSyncConflict: %v", err)
	}
	if gotConflict.OccurrenceRsvpJson != occMeta2 || !gotConflict.IsDecline || gotConflict.RecurrenceID != "2026-05-08T10:00:00Z" {
		t.Fatalf("unexpected sync conflict: %+v", gotConflict)
	}

	// 4. GetDAVObjectForTrashEvent matches (collection_id, trash_event_id, kind='event')
	// and uses idx_dav_objects_trash_event.
	if err := store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		rows := []sqlcgen.UpsertDAVObjectParams{
			{
				CollectionID: col1ID,
				Href:         "/cal/one/trashed-event.ics",
				Etag:         `"etag-trash-1"`,
				Kind:         "event",
				TrashEventID: sql.NullString{String: trash1ID, Valid: true},
			},
			{
				CollectionID: col1ID,
				Href:         "/cal/one/ignored-item.ics",
				Etag:         `"etag-ignored"`,
				Kind:         "ignored",
				TrashEventID: sql.NullString{String: trash2ID, Valid: true},
			},
			{
				CollectionID: col1ID,
				Href:         "/cal/one/unlinked.ics",
				Etag:         `"etag-unlinked"`,
				Kind:         "event",
			},
			{
				CollectionID: col2ID,
				Href:         "/cal/two/other-collection.ics",
				Etag:         `"etag-other-col"`,
				Kind:         "event",
				TrashEventID: sql.NullString{String: trash1ID, Valid: true},
			},
		}
		for _, row := range rows {
			if err := q.UpsertDAVObject(txCtx, row); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed dav_objects: %v", err)
	}

	gotObj, err := store.Queries().GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: col1ID,
		TrashEventID: sql.NullString{String: trash1ID, Valid: true},
	})
	if err != nil {
		t.Fatalf("GetDAVObjectForTrashEvent(col1, trash1): %v", err)
	}
	if gotObj.Href != "/cal/one/trashed-event.ics" || gotObj.Etag != `"etag-trash-1"` {
		t.Fatalf("unexpected dav_object for col1/trash1: %+v", gotObj)
	}

	if _, err := store.Queries().GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: col1ID,
		TrashEventID: sql.NullString{String: trash2ID, Valid: true},
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("GetDAVObjectForTrashEvent(ignored kind): err = %v, want sql.ErrNoRows", err)
	}

	if _, err := store.Queries().GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: col2ID,
		TrashEventID: sql.NullString{String: trash1ID, Valid: true},
	}); err != nil {
		t.Fatalf("GetDAVObjectForTrashEvent(col2, trash1): %v", err)
	}

	planRows, err := store.Reader().QueryContext(ctx,
		`EXPLAIN QUERY PLAN SELECT collection_id, href, etag, kind, event_id, trash_event_id FROM dav_objects WHERE collection_id = ? AND trash_event_id = ? AND kind = 'event' LIMIT 1`,
		col1ID, trash1ID,
	)
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN: %v", err)
	}
	defer planRows.Close()

	var plans []string
	for planRows.Next() {
		var idCol, parentCol, notUsed int
		var detail string
		if err := planRows.Scan(&idCol, &parentCol, &notUsed, &detail); err != nil {
			t.Fatalf("scan EXPLAIN QUERY PLAN: %v", err)
		}
		plans = append(plans, detail)
	}
	if err := planRows.Err(); err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN rows: %v", err)
	}
	joinedPlan := strings.Join(plans, "\n")
	if !strings.Contains(joinedPlan, "idx_dav_objects_trash_event") {
		t.Fatalf("expected GetDAVObjectForTrashEvent query plan to use idx_dav_objects_trash_event, got:\n%s", joinedPlan)
	}
}

func TestOccurrenceRSVPStartupColumnsUpgradeHarness(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	dataDir := t.TempDir()
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	nowStr := db.FormatTime(now)
	clk := clock.NewFake(now)

	olderFS := testutil.MigrationsBefore(t, "dav_pushes_occurrence_rsvp_json")
	testutil.LendStartupColumns(t, dataDir, olderFS, clk)

	older, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: olderFS, Clock: clk})
	if err != nil {
		t.Fatalf("open lent older db: %v", err)
	}
	wsID, connID, col1ID, _, _, _ := seedDAVSyncFixture(t, ctx, older, nowStr)

	// Today's sqlcgen queries must work against the lent older schema without "no such column".
	conflictID := id.MustNew(id.PrefixSyncConflict)
	if err := older.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		if err := q.UpsertDAVPush(txCtx, sqlcgen.UpsertDAVPushParams{
			CollectionID:       col1ID,
			Href:               "/cal/one/pre-upgrade.ics",
			WorkspaceID:        wsID,
			ConnectionID:       connID,
			ItemKind:           "event",
			EventID:            "evt_pre",
			Op:                 "put",
			BaseEtag:           `"e1"`,
			Ical:               "pre-ical",
			Summary:            "Pre Upgrade",
			Notify:             true,
			OccurrenceRsvpJson: "{}",
			Now:                nowStr,
		}); err != nil {
			return err
		}
		return q.CreateSyncConflict(txCtx, sqlcgen.CreateSyncConflictParams{
			ID:                 conflictID,
			WorkspaceID:        wsID,
			ConnectionID:       connID,
			CollectionID:       col1ID,
			Href:               "/cal/one/pre-upgrade.ics",
			ItemKind:           "event",
			EventID:            "evt_pre",
			Summary:            "Pre Upgrade",
			Reason:             "changed_remotely",
			LocalOp:            "put",
			LocalIcal:          "local",
			RemoteIcal:         "remote",
			RemoteEtag:         `"e2"`,
			Notify:             true,
			OccurrenceRsvpJson: "{}",
			CreatedAt:          nowStr,
		})
	}); err != nil {
		_ = older.Close()
		t.Fatalf("write dav_pushes/sync_conflicts on lent older schema: %v", err)
	}
	if err := older.Close(); err != nil {
		t.Fatalf("close older db: %v", err)
	}

	// Take back lent columns and run the real migration.
	testutil.LendStartupColumns(t, dataDir, db.MigrationsFS(), clk)

	upgraded, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: clk})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer func() { _ = upgraded.Close() }()
	if err := upgraded.Migrate(ctx); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	push, err := upgraded.Queries().GetDAVPush(ctx, sqlcgen.GetDAVPushParams{
		CollectionID: col1ID,
		Href:         "/cal/one/pre-upgrade.ics",
	})
	if err != nil {
		t.Fatalf("GetDAVPush after upgrade: %v", err)
	}
	if push.OccurrenceRsvpJson != "{}" {
		t.Fatalf("upgraded push OccurrenceRsvpJson = %q, want \"{}\"", push.OccurrenceRsvpJson)
	}

	conflict, err := upgraded.Queries().GetSyncConflict(ctx, sqlcgen.GetSyncConflictParams{
		WorkspaceID: wsID,
		ID:          conflictID,
	})
	if err != nil {
		t.Fatalf("GetSyncConflict after upgrade: %v", err)
	}
	if conflict.OccurrenceRsvpJson != "{}" {
		t.Fatalf("upgraded conflict OccurrenceRsvpJson = %q, want \"{}\"", conflict.OccurrenceRsvpJson)
	}
}
