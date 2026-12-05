package calendar

import (
	"context"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// ReminderItem pairs a due Reminder with its owning event ID.
type ReminderItem struct {
	EventID string
	Reminder
}

// ListReminders returns due Calendar reminders in (from, through] evaluated in
// timezone.
func (s *Service) ListReminders(ctx context.Context, workspaceID string, from, through time.Time, timezone, after string, limit int) (pagination.Page[ReminderItem], error) {
	zone, zoneErr := time.LoadLocation(timezone)
	if zoneErr != nil || timezone == "Local" {
		return pagination.Page[ReminderItem]{}, httpx.NewProblem(422, "invalid_calendar_range", "Supply an IANA Calendar time zone.")
	}
	if !from.Before(through) || through.Sub(from) > time.Hour || from.Year() < 2 || through.Year() > 9998 {
		return pagination.Page[ReminderItem]{}, httpx.NewProblem(422, "invalid_calendar_range", "Supply a nonempty reminder window of at most one hour.")
	}
	cursor, err := ReadCursor(after, id.PrefixEvent)
	if err != nil {
		return pagination.Page[ReminderItem]{}, err
	}
	window := ReminderWindow{From: from, Through: through, Zone: zone}
	earliest, latest := window.SourceDateBounds()
	rows, err := s.store.Queries().ListCalendarReminderSources(ctx, sqlcgen.ListCalendarReminderSourcesParams{
		WorkspaceID:  workspaceID,
		AfterID:      cursor.ID,
		ResumeSeries: cursor.ID != "" && cursor.Timestamp != "end",
		LatestStart:  latest,
		EarliestEnd:  earliest,
		PageSize:     occurrenceSourceBatch + 1,
	})
	if err != nil {
		return pagination.Page[ReminderItem]{}, MapError(err)
	}
	page, err := projectReminderPage(ctx, window, rows, cursor, limit)
	return page, MapError(err)
}

func projectReminderPage(ctx context.Context, window ReminderWindow, rows []sqlcgen.CalendarEvent, cursor pagination.Cursor, limit int) (pagination.Page[ReminderItem], error) {
	page := pagination.Page[ReminderItem]{Items: make([]ReminderItem, 0, limit)}
	position := cursor
sources:
	for i, row := range rows {
		if i == occurrenceSourceBatch || len(page.Items) == limit {
			page.HasMore = true
			break
		}
		reminders, err := DueReminders(ctx, row.Ical, window)
		if err != nil && ctx.Err() != nil {
			return page, ctx.Err()
		}
		position = pagination.Cursor{ID: row.ID, Timestamp: "end"}
		for _, reminder := range reminders {
			if row.ID == cursor.ID && reminder.RecurrenceID <= cursor.Timestamp {
				continue
			}
			if len(page.Items) == limit {
				page.HasMore = true
				break sources
			}
			page.Items = append(page.Items, ReminderItem{EventID: row.ID, Reminder: reminder})
			position.Timestamp = reminder.RecurrenceID
		}
		position.Timestamp = "end"
	}
	if page.HasMore {
		encoded, err := pagination.EncodeCursor(position)
		if err != nil {
			return page, err
		}
		page.NextCursor = &encoded
	}
	return page, nil
}
