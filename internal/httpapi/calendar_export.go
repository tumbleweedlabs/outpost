package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type calendarExportOutput struct {
	ContentType  string `header:"Content-Type"`
	CacheControl string `header:"Cache-Control"`
	Disposition  string `header:"Content-Disposition"`
	NoSniff      string `header:"X-Content-Type-Options"`
	Body         []byte
}

func registerCalendarExport(api huma.API, deps Dependencies) {
	operation := func(name, path, summary string) huma.Operation {
		op := calendarOperation(name, http.MethodGet, path+"/export", summary)
		op.Responses = map[string]*huma.Response{
			"200": {
				Description: "iCalendar attachment",
				Content: map[string]*huma.MediaType{
					"text/calendar": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}},
				},
			},
		}
		return op
	}
	huma.Register(api, operation("exportCalendarEvent", eventsPath+"/{id}", "Download an event or series as iCalendar"), func(ctx context.Context, in *CalendarPath) (*calendarExportOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		raw, err := svc.ExportEvent(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarAttachment("event.ics", raw), nil
	})
	huma.Register(api, operation("exportCalendar", calendarsPath+"/{id}", "Download a Calendar as iCalendar"), func(ctx context.Context, in *CalendarPath) (*calendarExportOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		raw, err := svc.ExportCalendar(ctx, p.WorkspaceID, in.ID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarAttachment("calendar.ics", raw), nil
	})
}

func calendarAttachment(filename, raw string) *calendarExportOutput {
	return &calendarExportOutput{
		ContentType: "text/calendar; charset=utf-8", CacheControl: privateCalendar,
		Disposition: "attachment; filename=" + filename, NoSniff: "nosniff", Body: []byte(raw),
	}
}
