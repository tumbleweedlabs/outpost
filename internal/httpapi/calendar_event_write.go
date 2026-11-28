package httpapi

import (
	"context"
	"database/sql"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func createCalendarEventTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspaceID, calendarID, id, davName string, payload calendar.Payload) (sqlcgen.CalendarEvent, error) {
	row, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
		ID: id, WorkspaceID: workspaceID, CalendarID: calendarID, DavName: sql.NullString{String: davName, Valid: davName != ""},
		Uid: payload.UID, Ical: payload.Raw, Summary: payload.Summary, StartsAt: payload.Start,
		UnresolvedStartZone: payload.StartZone, EndsAt: payload.End, UnresolvedEndZone: payload.EndZone,
		EditableStart: payload.EditableStart, Recurring: payload.Recurring,
	})
	if err != nil {
		return row, err
	}
	return row, recordCalendarEventUpsert(ctx, deps, q, row)
}

func replaceCalendarEventTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.CalendarEvent, payload calendar.Payload) (sqlcgen.CalendarEvent, error) {
	row, err := q.EditCalendarEvent(ctx, sqlcgen.EditCalendarEventParams{
		WorkspaceID: current.WorkspaceID, ID: current.ID, Ical: payload.Raw, Summary: payload.Summary,
		StartsAt: payload.Start, UnresolvedStartZone: payload.StartZone, EndsAt: payload.End, UnresolvedEndZone: payload.EndZone,
		EditableStart: payload.EditableStart, Recurring: payload.Recurring,
	})
	if err != nil {
		return row, err
	}
	return row, recordCalendarEventUpsert(ctx, deps, q, row)
}

func recordCalendarEventUpsert(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	return recordCalendarChange(ctx, deps, q, row.WorkspaceID, "event", row.ID, row.CalendarID, calendarETag(row.ID, row.Version), wsync.OpUpsert)
}

func deleteCalendarEventTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	if err := q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: row.WorkspaceID, ID: row.ID}); err != nil {
		return err
	}
	return recordCalendarChange(ctx, deps, q, row.WorkspaceID, "event", row.ID, row.CalendarID, "", wsync.OpDelete)
}
