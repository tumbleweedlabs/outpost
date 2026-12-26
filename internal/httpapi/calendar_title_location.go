package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	agenda "github.com/tumbleweedlabs/outpost/internal/calendar"
)

const calendarTitleLocationPath = "/api/v1/calendar/locations/from-title"

type calendarTitleLocationInput struct {
	Title      string `query:"title" maxLength:"512" required:"false" doc:"Event title scanned deterministically on the Instance for an unambiguous place phrase."`
	CalendarID string `query:"calendar_id" maxLength:"64" required:"false" doc:"Optional Calendar ID to verify Workspace ownership against."`
}

// CalendarTitleLocationResponse is the response body of
// GET /api/v1/calendar/locations/from-title.
type CalendarTitleLocationResponse struct {
	Location string `json:"location,omitempty" doc:"Deterministically extracted place phrase from the event title, or omitted when no unambiguous place was detected."`
	Matched  bool   `json:"matched" doc:"True when a place phrase was extracted from the title."`
}

type calendarTitleLocationOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         CalendarTitleLocationResponse
}

func registerCalendarTitleLocation(api huma.API, deps Dependencies) {
	op := calendarOperation("extractCalendarTitleLocation", http.MethodGet, calendarTitleLocationPath, "Extract a location suggestion from an event title")
	op.Description = "Runs Outpost's deterministic, Instance-only title-to-location parser (zero external calls, zero LLM) to spot unambiguous place phrases inside an event title so editors can offer an opt-in location chip."
	huma.Register(api, op, func(ctx context.Context, in *calendarTitleLocationInput) (*calendarTitleLocationOutput, error) {
		svc, principal, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if in.CalendarID != "" {
			if _, err := svc.GetCalendar(ctx, principal.WorkspaceID, in.CalendarID); err != nil {
				return nil, calendarError(ctx, deps, err)
			}
		}
		location, matched := agenda.ExtractLocationFromTitle(in.Title)
		return &calendarTitleLocationOutput{
			CacheControl: privateCalendar,
			Body: CalendarTitleLocationResponse{
				Location: location,
				Matched:  matched,
			},
		}, nil
	})
}
