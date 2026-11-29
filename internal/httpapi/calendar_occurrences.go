package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const occurrenceSourceBatch = 16

type calendarOccurrenceInput struct {
	CalendarPageInput
	Start    string `query:"start" required:"true" maxLength:"10" doc:"First date of the Calendar range, as YYYY-MM-DD."`
	End      string `query:"end" required:"true" maxLength:"10" doc:"Exclusive end date of the Calendar range, at most 93 days after start."`
	Timezone string `query:"timezone" maxLength:"128" default:"UTC" doc:"IANA time zone in which the range dates are interpreted."`
}

type CalendarOccurrencePage struct {
	pagination.Page[CalendarEventResource]
	Incomplete bool `json:"incomplete" doc:"An imported series could not be expanded fully on this page."`
}

func registerCalendarOccurrences(api huma.API, deps Dependencies) {
	huma.Register(api, calendarOperation("listCalendarOccurrences", http.MethodGet, "/api/v1/calendar/occurrences", "List Calendar occurrences in a date range"), func(ctx context.Context, in *calendarOccurrenceInput) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         CalendarOccurrencePage
	}, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		window, err := calendar.NewOccurrenceWindow(in.Start, in.End, in.Timezone)
		if err != nil {
			return nil, NewProblem(422, "invalid_calendar_range", err.Error())
		}
		cursor, err := readCalendarCursor(in.After, id.PrefixEvent)
		if err != nil {
			return nil, err
		}
		rows, err := store.Queries().ListCalendarOccurrenceSources(ctx, sqlcgen.ListCalendarOccurrenceSourcesParams{
			WorkspaceID: p.WorkspaceID, AfterID: cursor.ID,
			ResumeSeries: cursor.ID != "" && cursor.Timestamp != "end",
			// The indexed projection may be UTC, a floating wall time, or a
			// legacy end. The exact overlap test uses canonical data and the
			// viewer zone below.
			LatestStart: window.End.AddDate(0, 0, 2).Format(time.DateOnly),
			EarliestEnd: window.Start.AddDate(0, 0, -2).Format(time.DateOnly),
			PageSize:    occurrenceSourceBatch + 1,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		page, err := projectOccurrencePage(ctx, window, rows, cursor, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &struct {
			CacheControl string `header:"Cache-Control"`
			Body         CalendarOccurrencePage
		}{privateCalendar, page}, nil
	})
}

func projectOccurrencePage(ctx context.Context, window calendar.OccurrenceWindow, rows []sqlcgen.CalendarEvent, cursor pagination.Cursor, limit int) (CalendarOccurrencePage, error) {
	page := CalendarOccurrencePage{Page: pagination.Page[CalendarEventResource]{Items: make([]CalendarEventResource, 0, limit)}}
	position := cursor
	for i, row := range rows {
		if i == occurrenceSourceBatch || len(page.Items) == limit {
			page.HasMore = true
			break
		}
		expansion, err := calendar.ExpandOccurrences(ctx, row.Ical, window)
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
			page.Items = append(page.Items, calendarOccurrenceResource(row, occurrence))
			position.Timestamp = occurrence.RecurrenceID
		}
		position.Timestamp = "end"
	}
	return occurrencePageCursor(page, position)
}

func occurrencePageCursor(page CalendarOccurrencePage, position pagination.Cursor) (CalendarOccurrencePage, error) {
	if page.HasMore {
		encoded, err := pagination.EncodeCursor(position)
		if err != nil {
			return page, err
		}
		page.NextCursor = &encoded
	}
	return page, nil
}

func registerCalendarOccurrenceLookup(api huma.API, deps Dependencies) {
	type input struct {
		CalendarPath
		RecurrenceID string `query:"recurrence_id" required:"true" maxLength:"64" doc:"Original occurrence identity from search, reminders or the occurrence list."`
		Date         string `query:"date" required:"true" maxLength:"10" doc:"Day of the actual occurrence start (YYYY-MM-DD), in the event's or the viewer's time zone. A moved exception uses its new day."`
	}
	type output struct {
		CacheControl string `header:"Cache-Control"`
		Body         CalendarEventResource
	}
	op := calendarOperation("getCalendarOccurrence", http.MethodGet, eventsPath+"/{id}/occurrence", "Read a specific event occurrence")
	huma.Register(api, op, func(ctx context.Context, in *input) (*output, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		date, err := time.Parse(time.DateOnly, in.Date)
		if err != nil || date.Year() < 1 {
			return nil, NewProblem(422, "invalid_calendar_range", "Supply the date of the occurrence as YYYY-MM-DD.")
		}
		occurrence, found, err := calendar.FindOccurrence(ctx, row.Ical, date, in.RecurrenceID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if !found {
			return nil, NewProblem(404, "not_found", "Calendar occurrence not found.")
		}
		return &output{privateCalendar, calendarOccurrenceResource(row, occurrence)}, nil
	})
}

func calendarOccurrenceResource(row sqlcgen.CalendarEvent, occurrence calendar.Occurrence) CalendarEventResource {
	item := CalendarEventResource{
		ID: row.ID, CalendarID: row.CalendarID, Summary: occurrence.Summary,
		Start: occurrence.Start, StartZone: occurrence.StartZone, End: occurrence.End, EndZone: occurrence.EndZone,
		Recurring: row.Recurring, EditableStart: row.EditableStart,
		ETag: calendarETag(row.ID, row.Version), RecurrenceID: occurrence.RecurrenceID,
	}
	if occurrence.RecurrenceID != "" {
		item.OccurrenceDetails = &occurrence.Details
	}
	return item
}
