package calendar

import (
	"context"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	reminderSourceFetchBatch  = 256
	maxReminderSourcesPerPage = 2048
	maxReminderWindowLength   = 48 * time.Hour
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
	if !from.Before(through) || through.Sub(from) > maxReminderWindowLength || from.Year() < 2 || through.Year() > 9998 {
		return pagination.Page[ReminderItem]{}, httpx.NewProblem(422, "invalid_calendar_range", "Supply a nonempty reminder window of at most 48 hours.")
	}
	cursor, err := ReadCursor(after, id.PrefixEvent)
	if err != nil {
		return pagination.Page[ReminderItem]{}, err
	}
	window := ReminderWindow{From: from, Through: through, Zone: zone}
	earliest, latest := window.SourceDateBounds()
	page := pagination.Page[ReminderItem]{Items: make([]ReminderItem, 0, limit)}
	position := cursor
	afterID := cursor.ID
	resumeSeries := cursor.ID != "" && cursor.Timestamp != "end"
	sourcesProcessed := 0

	// Fetch each source batch with a standalone read query and expand
	// reminders outside any transaction so reader connections and WAL
	// snapshots are never held across Go recurrence/alarm work.
	for {
		remainingSources := maxReminderSourcesPerPage - sourcesProcessed
		if remainingSources <= 0 {
			probe, err := s.store.Queries().ListCalendarReminderSources(ctx, sqlcgen.ListCalendarReminderSourcesParams{
				WorkspaceID:  workspaceID,
				AfterID:      afterID,
				ResumeSeries: resumeSeries,
				LatestStart:  latest,
				EarliestEnd:  earliest,
				PageSize:     1,
			})
			if err != nil {
				return pagination.Page[ReminderItem]{}, MapError(err)
			}
			if len(probe) > 0 {
				page.HasMore = true
			}
			break
		}
		pageSize := min(reminderSourceFetchBatch, remainingSources)
		rows, err := s.store.Queries().ListCalendarReminderSources(ctx, sqlcgen.ListCalendarReminderSourcesParams{
			WorkspaceID:  workspaceID,
			AfterID:      afterID,
			ResumeSeries: resumeSeries,
			LatestStart:  latest,
			EarliestEnd:  earliest,
			PageSize:     int64(pageSize),
		})
		if err != nil {
			return pagination.Page[ReminderItem]{}, MapError(err)
		}
		if len(rows) == 0 {
			break
		}
		done := false
		for _, row := range rows {
			sourcesProcessed++
			afterID = row.ID
			resumeSeries = false

			reminders, err := DueReminders(ctx, row.Ical, window)
			if err != nil && ctx.Err() != nil {
				return pagination.Page[ReminderItem]{}, MapError(ctx.Err())
			}
			for _, reminder := range reminders {
				if row.ID == cursor.ID && reminder.RecurrenceID <= cursor.Timestamp {
					continue
				}
				if len(page.Items) == limit {
					page.HasMore = true
					done = true
					break
				}
				page.Items = append(page.Items, ReminderItem{EventID: row.ID, Reminder: reminder})
				position = pagination.Cursor{ID: row.ID, Timestamp: reminder.RecurrenceID}
			}
			if done {
				break
			}
			position = pagination.Cursor{ID: row.ID, Timestamp: "end"}
		}
		if done || len(rows) < pageSize {
			break
		}
	}
	if page.HasMore {
		encoded, err := pagination.EncodeCursor(position)
		if err != nil {
			return page, MapError(err)
		}
		page.NextCursor = &encoded
	}
	return page, nil
}
