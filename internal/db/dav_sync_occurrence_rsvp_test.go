package db_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// explainPlanDB wraps *sql.DB as a sqlcgen.DBTX and captures the real SQLite
// EXPLAIN QUERY PLAN for sqlc-generated queries executed through it.
type explainPlanDB struct {
	db    *sql.DB
	plans []string
	err   error
}

func (e *explainPlanDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return e.db.ExecContext(ctx, query, args...)
}

func (e *explainPlanDB) PrepareContext(ctx context.Context, query string) (*sql.Stmt, error) {
	return e.db.PrepareContext(ctx, query)
}

func (e *explainPlanDB) capturePlan(ctx context.Context, query string, args ...any) error {
	planRows, err := e.db.QueryContext(ctx, "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		return err
	}
	defer func() { _ = planRows.Close() }()

	var details []string
	for planRows.Next() {
		var rowID, parent, notUsed int
		var detail string
		if err := planRows.Scan(&rowID, &parent, &notUsed, &detail); err != nil {
			return err
		}
		details = append(details, detail)
	}
	if err := planRows.Err(); err != nil {
		return err
	}
	e.plans = append(e.plans, strings.Join(details, "\n"))
	return nil
}

func (e *explainPlanDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := e.capturePlan(ctx, query, args...); err != nil {
		return nil, err
	}
	return e.db.QueryContext(ctx, query, args...) //nolint:sqlclosecheck // sqlcgen.DBTX wrapper returns rows to caller, which defers Close.
}

func (e *explainPlanDB) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	if err := e.capturePlan(ctx, query, args...); err != nil && e.err == nil {
		e.err = err
	}
	return e.db.QueryRowContext(ctx, query, args...)
}

func seedDAVSyncFixture(t *testing.T, ctx context.Context, store *db.Store, nowStr string) (wsID, connID, col1ID, col2ID, trash1ID, trash2ID string, extraCols []string) {
	t.Helper()

	userID := id.MustNew(id.PrefixUser)
	wsID = "wsp_" + userID[4:]
	connID = id.MustNew(id.PrefixSyncConnection)
	col1ID = id.MustNew(id.PrefixSyncCollection)
	col2ID = id.MustNew(id.PrefixSyncCollection)
	calID := id.MustNew(id.PrefixCalendar)
	trash1ID = id.MustNew(id.PrefixEvent)
	trash2ID = id.MustNew(id.PrefixEvent)
	extraCols = make([]string, 8)
	for i := range extraCols {
		extraCols[i] = id.MustNew(id.PrefixSyncCollection)
	}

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
		for i, colID := range extraCols {
			if _, err := q.UpsertDAVCollection(txCtx, sqlcgen.UpsertDAVCollectionParams{
				ID:             colID,
				ConnectionID:   connID,
				WorkspaceID:    wsID,
				Pillar:         "calendar",
				Href:           fmt.Sprintf("/cal/small-%d/", i),
				RemoteName:     fmt.Sprintf("Small %d", i),
				RemoteWritable: true,
			}); err != nil {
				return err
			}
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
	return wsID, connID, col1ID, col2ID, trash1ID, trash2ID, extraCols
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

	wsID, connID, col1ID, col2ID, trash1ID, trash2ID, extraCols := seedDAVSyncFixture(t, ctx, store, nowStr)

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
	// and still uses idx_dav_objects_trash_event after Store.Optimize on uneven
	// collections where most rows have trash_event_id = NULL.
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
				CollectionID: col2ID,
				Href:         "/cal/two/other-collection.ics",
				Etag:         `"etag-other-col"`,
				Kind:         "event",
				TrashEventID: sql.NullString{String: trash1ID, Valid: true},
			},
		}
		// Seed a large collection (col1) of mostly live (trash_event_id IS NULL)
		// rows alongside many small collections so sqlite_stat1 skews toward
		// collection_id unless the query forces idx_dav_objects_trash_event.
		for i := range 200 {
			rows = append(rows, sqlcgen.UpsertDAVObjectParams{
				CollectionID: col1ID,
				Href:         fmt.Sprintf("/cal/one/live-%03d.ics", i),
				Etag:         fmt.Sprintf(`"etag-live-%03d"`, i),
				Kind:         "event",
			})
		}
		for i, smallColID := range extraCols {
			rows = append(rows, sqlcgen.UpsertDAVObjectParams{
				CollectionID: smallColID,
				Href:         fmt.Sprintf("/cal/small-%d/live.ics", i),
				Etag:         fmt.Sprintf(`"etag-small-%d"`, i),
				Kind:         "event",
			})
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

	// Run a query and call Store.Optimize so sqlite_stat1 captures the skewed
	// distribution on dav_objects before inspecting the real sqlc query plan.
	if _, err := store.Queries().GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: col1ID,
		TrashEventID: sql.NullString{String: trash1ID, Valid: true},
	}); err != nil {
		t.Fatalf("warm GetDAVObjectForTrashEvent: %v", err)
	}
	if err := store.Optimize(ctx); err != nil {
		t.Fatalf("store.Optimize: %v", err)
	}

	var statRows int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_stat1 WHERE tbl = 'dav_objects'`).Scan(&statRows); err != nil {
		t.Fatalf("check sqlite_stat1 for dav_objects: %v", err)
	}
	if statRows == 0 {
		t.Fatal("expected store.Optimize to populate sqlite_stat1 for dav_objects")
	}

	recorder := &explainPlanDB{db: store.Reader()}
	recordedQueries := sqlcgen.New(recorder)

	gotObj, err := recordedQueries.GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: col1ID,
		TrashEventID: sql.NullString{String: trash1ID, Valid: true},
	})
	if err != nil {
		t.Fatalf("GetDAVObjectForTrashEvent(col1, trash1): %v", err)
	}
	if recorder.err != nil {
		t.Fatalf("capture EXPLAIN QUERY PLAN: %v", recorder.err)
	}
	if gotObj.Href != "/cal/one/trashed-event.ics" || gotObj.Etag != `"etag-trash-1"` {
		t.Fatalf("unexpected dav_object for col1/trash1: %+v", gotObj)
	}
	if len(recorder.plans) != 1 {
		t.Fatalf("captured %d query plans, want 1", len(recorder.plans))
	}
	plan := recorder.plans[0]
	if !strings.Contains(plan, "idx_dav_objects_trash_event") {
		t.Fatalf("GetDAVObjectForTrashEvent plan did not use idx_dav_objects_trash_event after Optimize:\n%s", plan)
	}
	if strings.Contains(plan, "SCAN ") {
		t.Fatalf("GetDAVObjectForTrashEvent plan performed a full-table scan:\n%s", plan)
	}

	if _, err := store.Queries().GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: col1ID,
		TrashEventID: sql.NullString{String: trash2ID, Valid: true},
	}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("GetDAVObjectForTrashEvent(ignored kind): err = %v, want sql.ErrNoRows", err)
	}

	gotOtherCol, err := store.Queries().GetDAVObjectForTrashEvent(ctx, sqlcgen.GetDAVObjectForTrashEventParams{
		CollectionID: col2ID,
		TrashEventID: sql.NullString{String: trash1ID, Valid: true},
	})
	if err != nil {
		t.Fatalf("GetDAVObjectForTrashEvent(col2, trash1): %v", err)
	}
	if gotOtherCol.Href != "/cal/two/other-collection.ics" {
		t.Fatalf("unexpected dav_object for col2/trash1: %+v", gotOtherCol)
	}
}
