package calendar

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// ExportEvent returns the canonical iCalendar text for a single event.
func (s *Service) ExportEvent(ctx context.Context, workspaceID, eventID string) (string, error) {
	row, err := s.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
		WorkspaceID: workspaceID,
		ID:          eventID,
	})
	if err != nil {
		return "", MapError(err)
	}
	return row.Ical, nil
}

// ExportCalendar exports all events in calendarID as one iCalendar document.
func (s *Service) ExportCalendar(ctx context.Context, workspaceID, calendarID string) (string, error) {
	var payloads []string
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: calendarID}); err != nil {
			return err
		}
		var err error
		payloads, err = q.ListCalendarExportPayloads(ctx, sqlcgen.ListCalendarExportPayloadsParams{
			WorkspaceID: workspaceID,
			CalendarID:  calendarID,
		})
		return err
	})
	if err != nil {
		return "", MapError(err)
	}
	return Export(payloads), nil
}
