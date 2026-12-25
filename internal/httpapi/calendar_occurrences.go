package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type calendarOccurrenceInput struct {
	After    string `query:"after" maxLength:"256"`
	Limit    int    `query:"limit" minimum:"1" maximum:"1000" default:"200" doc:"Maximum occurrences per page (default 200, max 1000; limits above 200 require the calendar_occurrence_batch capability)."`
	Start    string `query:"start" required:"true" maxLength:"10" doc:"First date of the Calendar range, as YYYY-MM-DD."`
	End      string `query:"end" required:"true" maxLength:"10" doc:"Exclusive end date of the Calendar range, at most 370 days after start."`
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
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListOccurrences(ctx, p.WorkspaceID, in.Start, in.End, in.Timezone, in.After, in.Limit)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]CalendarEventResource, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, eventSummaryResource(item))
		}
		return &struct {
			CacheControl string `header:"Cache-Control"`
			Body         CalendarOccurrencePage
		}{privateCalendar, CalendarOccurrencePage{
			Page: pagination.Page[CalendarEventResource]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
			Incomplete: page.Incomplete,
		}}, nil
	})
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
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		item, err := svc.GetOccurrence(ctx, p.WorkspaceID, in.ID, in.Date, in.RecurrenceID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return &output{privateCalendar, eventSummaryResource(item)}, nil
	})
}
