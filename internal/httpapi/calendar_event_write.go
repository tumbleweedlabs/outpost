package httpapi

import (
	"context"
	"database/sql"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func createCalendarEventTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspaceID, calendarID, id, davName string, payload calendar.Payload) (sqlcgen.CalendarEvent, error) {
	messages, payload, err := organizeWriteTx(ctx, q, calendarID, "", "", "", payload)
	if err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	row, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
		ID: id, WorkspaceID: workspaceID, CalendarID: calendarID, DavName: sql.NullString{String: davName, Valid: davName != ""},
		Uid: payload.UID, Ical: payload.Raw, Summary: payload.Summary, StartsAt: payload.Start,
		UnresolvedStartZone: payload.StartZone, EndsAt: payload.End, UnresolvedEndZone: payload.EndZone,
		EditableStart: payload.EditableStart, Recurring: payload.Recurring,
	})
	if err != nil {
		return row, err
	}
	if err := noteDAVPut(ctx, deps, q, row); err != nil {
		return row, err
	}
	if err := messages.queueTx(ctx, q, row.ID, eventVersionKey(row), row.Summary); err != nil {
		return row, err
	}
	return row, recordCalendarEventUpsert(ctx, deps, q, row)
}

// replaceCalendarEventTx is the shared update path. On a synced Calendar it
// also records the upload in the same transaction; moving an event between
// Calendars removes it from the provider it leaves.
func replaceCalendarEventTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, current sqlcgen.CalendarEvent, calendarID string, payload calendar.Payload) (sqlcgen.CalendarEvent, error) {
	if calendarID != current.CalendarID {
		if err := requireEventCalendar(ctx, q, current.WorkspaceID, calendarID); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		taken, err := q.HasDAVCalendarEventName(ctx, sqlcgen.HasDAVCalendarEventNameParams{
			WorkspaceID: current.WorkspaceID, CalendarID: calendarID, Name: davEventName(current.ID, current.DavName),
		})
		if err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
		if taken {
			return sqlcgen.CalendarEvent{}, NewProblem(409, "duplicate_event_name", "The destination Calendar already contains an event at this DAV URL.")
		}
	}
	if calendarID != current.CalendarID {
		if err := noteDAVDelete(ctx, deps, q, current); err != nil {
			return sqlcgen.CalendarEvent{}, err
		}
	}
	messages, payload, err := organizeWriteTx(ctx, q, calendarID, current.CalendarID, current.ID, current.Ical, payload)
	if err != nil {
		return sqlcgen.CalendarEvent{}, err
	}
	row, err := q.EditCalendarEvent(ctx, sqlcgen.EditCalendarEventParams{
		WorkspaceID: current.WorkspaceID, ID: current.ID, CalendarID: calendarID, Ical: payload.Raw, Summary: payload.Summary,
		StartsAt: payload.Start, UnresolvedStartZone: payload.StartZone, EndsAt: payload.End, UnresolvedEndZone: payload.EndZone,
		EditableStart: payload.EditableStart, Recurring: payload.Recurring,
	})
	if err != nil {
		return row, err
	}
	if err := noteDAVPut(ctx, deps, q, row); err != nil {
		return row, err
	}
	if err := messages.queueTx(ctx, q, row.ID, eventVersionKey(row), row.Summary); err != nil {
		return row, err
	}
	return row, recordCalendarEventUpsert(ctx, deps, q, row)
}

func recordCalendarEventUpsert(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	return recordCalendarChange(ctx, deps, q, row.WorkspaceID, "event", row.ID, row.CalendarID, calendarETag(row.ID, row.Version), wsync.OpUpsert)
}

func deleteCalendarEventTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	if err := organizeDeleteTx(ctx, q, row); err != nil {
		return err
	}
	if err := noteDAVDelete(ctx, deps, q, row); err != nil {
		return err
	}
	if err := q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: row.WorkspaceID, ID: row.ID}); err != nil {
		return err
	}
	return recordCalendarChange(ctx, deps, q, row.WorkspaceID, "event", row.ID, row.CalendarID, "", wsync.OpDelete)
}
