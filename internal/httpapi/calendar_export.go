package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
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
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarAttachment("event.ics", row.Ical), nil
	})
	huma.Register(api, operation("exportCalendar", calendarsPath+"/{id}", "Download a Calendar as iCalendar"), func(ctx context.Context, in *CalendarPath) (*calendarExportOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		var payloads []string
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: p.WorkspaceID, ID: in.ID}); err != nil {
				return err
			}
			payloads, err = q.ListCalendarExportPayloads(ctx, sqlcgen.ListCalendarExportPayloadsParams{WorkspaceID: p.WorkspaceID, CalendarID: in.ID})
			return err
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarAttachment("calendar.ics", calendar.Export(payloads)), nil
	})
}

func calendarAttachment(filename, raw string) *calendarExportOutput {
	return &calendarExportOutput{
		ContentType: "text/calendar; charset=utf-8", CacheControl: privateCalendar,
		Disposition: "attachment; filename=" + filename, NoSniff: "nosniff", Body: []byte(raw),
	}
}
