package calendar_test

import (
	"context"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func TestProvisionNewTxCreatesOneWritableLocalCalendar(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}

	var rows []sqlcgen.Calendar
	var returnedID, returnedETag string
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, workspace := range []string{"wsp_new", "wsp_other"} {
			const at = "2026-12-04T12:00:00Z"
			userID := "usr_" + workspace
			if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
				ID: userID, Email: workspace + "@example.test", Username: workspace, DisplayName: workspace,
				Status: "active", StorageSlug: workspace, CreatedAt: at, UpdatedAt: at,
			}); err != nil {
				return err
			}
			if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: workspace, UserID: userID, CreatedAt: at}); err != nil {
				return err
			}
		}
		if returnedID, returnedETag, err = calendar.ProvisionNewTx(ctx, q, "wsp_new"); err != nil {
			return err
		}
		rows, err = q.ListCalendars(ctx, sqlcgen.ListCalendarsParams{WorkspaceID: "wsp_new", PageSize: 10})
		if err != nil {
			return err
		}
		other, err := q.ListCalendars(ctx, sqlcgen.ListCalendarsParams{WorkspaceID: "wsp_other", PageSize: 10})
		if err == nil && len(other) != 0 {
			t.Errorf("another Workspace got %d Calendars", len(other))
		}
		return err
	})
	if err != nil {
		t.Fatalf("provision: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("got %d Calendars, want 1", len(rows))
	}
	got := rows[0]
	if returnedID != got.ID || returnedETag != `"`+got.ID+`-1"` {
		t.Errorf("returned ID %q and ETag %q, want the stored Calendar %q at its first version", returnedID, returnedETag, got.ID)
	}
	if !id.IsValid(id.PrefixCalendar, got.ID) {
		t.Errorf("Calendar ID %q is not a Calendar ID", got.ID)
	}
	if got.Name != "Calendar" || got.Slug != "calendar" {
		t.Errorf("got name %q and slug %q, want Calendar and calendar", got.Name, got.Slug)
	}
	if got.Color != "#3b82f6" {
		t.Errorf("got color %q, want the first palette colour #3b82f6", got.Color)
	}
	if got.ReadOnly || got.SyncConnectionID.Valid {
		t.Errorf("default Calendar is not a writable local Calendar: read_only=%v sync_connection=%v", got.ReadOnly, got.SyncConnectionID)
	}
	if !got.DavExposed || got.Hidden {
		t.Errorf("default Calendar must be shown and offered to CalDAV: dav_exposed=%v hidden=%v", got.DavExposed, got.Hidden)
	}
}
