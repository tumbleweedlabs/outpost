package calendar

import (
	"context"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const occurrenceSourceBatch = 16

// OccurrencePage is a cursor-paginated page of expanded Calendar occurrences.
type OccurrencePage struct {
	pagination.Page[EventSummary]
	Incomplete bool
}

// ListOccurrences expands Calendar occurrences overlapping [start, end) in
// timezone.
func (s *Service) ListOccurrences(ctx context.Context, workspaceID, start, end, timezone, after string, limit int) (OccurrencePage, error) {
	window, err := NewOccurrenceWindow(start, end, timezone)
	if err != nil {
		return OccurrencePage{}, httpx.NewProblem(422, "invalid_calendar_range", err.Error())
	}
	cursor, err := ReadCursor(after, id.PrefixEvent)
	if err != nil {
		return OccurrencePage{}, err
	}
	rows, err := s.store.Queries().ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
		WorkspaceID:  workspaceID,
		AfterID:      cursor.ID,
		ResumeSeries: cursor.ID != "" && cursor.Timestamp != "end",
		// The indexed projection may be UTC, a floating wall time, or a legacy
		// end. The exact overlap test uses canonical data and the viewer zone
		// below.
		LatestStart: window.End.AddDate(0, 0, 2).Format(time.DateOnly),
		EarliestEnd: window.Start.AddDate(0, 0, -2).Format(time.DateOnly),
		PageSize:    occurrenceSourceBatch + 1,
	})
	if err != nil {
		return OccurrencePage{}, MapError(err)
	}
	page, err := projectOccurrencePage(ctx, window, rows, cursor, limit)
	return page, MapError(err)
}

// GetOccurrence finds one specific occurrence of eventID on date matching
// recurrenceID.
func (s *Service) GetOccurrence(ctx context.Context, workspaceID, eventID, dateStr, recurrenceID string) (EventSummary, error) {
	row, err := s.store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
		WorkspaceID: workspaceID,
		ID:          eventID,
	})
	if err != nil {
		return EventSummary{}, MapError(err)
	}
	date, err := time.Parse(time.DateOnly, dateStr)
	if err != nil || date.Year() < 1 {
		return EventSummary{}, httpx.NewProblem(422, "invalid_calendar_range", "Supply the date of the occurrence as YYYY-MM-DD.")
	}
	occurrence, found, err := FindOccurrence(ctx, row.Ical, date, recurrenceID)
	if err != nil {
		return EventSummary{}, MapError(err)
	}
	if !found {
		return EventSummary{}, httpx.NewProblem(404, "not_found", "Calendar occurrence not found.")
	}
	return OccurrenceSummary(row, occurrence), nil
}

// OccurrenceSummary projects one expanded Occurrence and its source row into
// an EventSummary.
func OccurrenceSummary(row sqlcgen.CalendarEvent, occurrence Occurrence) EventSummary {
	item := EventSummary{
		ID:            row.ID,
		CalendarID:    row.CalendarID,
		Summary:       occurrence.Summary,
		Start:         occurrence.Start,
		StartZone:     occurrence.StartZone,
		End:           occurrence.End,
		EndZone:       occurrence.EndZone,
		Recurring:     row.Recurring,
		EditableStart: row.EditableStart,
		ETag:          CollectionETag(row.ID, row.Version),
		RecurrenceID:  occurrence.RecurrenceID,
	}
	if occurrence.RecurrenceID != "" {
		details := occurrence.Details
		item.OccurrenceDetails = &details
	}
	return item
}

func projectOccurrencePage(ctx context.Context, window OccurrenceWindow, rows []sqlcgen.CalendarEvent, cursor pagination.Cursor, limit int) (OccurrencePage, error) {
	page := OccurrencePage{Page: pagination.Page[EventSummary]{Items: make([]EventSummary, 0, limit)}}
	position := cursor
	for i, row := range rows {
		if i == occurrenceSourceBatch || len(page.Items) == limit {
			page.HasMore = true
			break
		}
		expansion, err := ExpandOccurrences(ctx, row.Ical, window)
		if err != nil && ctx.Err() != nil {
			return page, ctx.Err()
		}
		page.Incomplete = page.Incomplete || err != nil || expansion.Incomplete
		position = pagination.Cursor{ID: row.ID, Timestamp: "end"}
		for _, occurrence := range expansion.Occurrences {
			if row.ID == cursor.ID && occurrence.RecurrenceID <= cursor.Timestamp {
				continue
			}
			if len(page.Items) == limit {
				page.HasMore = true
				return occurrencePageCursor(page, position)
			}
			page.Items = append(page.Items, OccurrenceSummary(row, occurrence))
			position.Timestamp = occurrence.RecurrenceID
		}
		position.Timestamp = "end"
	}
	return occurrencePageCursor(page, position)
}

func occurrencePageCursor(page OccurrencePage, position pagination.Cursor) (OccurrencePage, error) {
	if page.HasMore {
		encoded, err := pagination.EncodeCursor(position)
		if err != nil {
			return page, err
		}
		page.NextCursor = &encoded
	}
	return page, nil
}
