package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const calendarImportsPath = "/api/v1/calendar/imports"

// CalendarImportFile identifies the destination and carries the source .ics data.
type CalendarImportFile struct {
	CalendarID      string `json:"calendar_id,omitempty" doc:"Existing writable Calendar. Supply either this ID or new_calendar_name."`
	NewCalendarName string `json:"new_calendar_name,omitempty" maxLength:"128"`
	ICalendar       string `json:"icalendar" minLength:"1" doc:"UTF-8 iCalendar file contents, up to 5 MiB."`
}

type calendarImportRequest struct {
	CalendarImportFile
	DuplicatePolicy string            `json:"duplicate_policy,omitempty" enum:"skip,update,duplicate" default:"skip"`
	ExpectedETags   map[string]string `json:"expected_etags,omitempty" doc:"For update, ETags keyed by each colliding UID from the preview."`
}

type calendarImportCollision struct {
	Entry int    `json:"entry"`
	UID   string `json:"uid"`
	ETag  string `json:"etag"`
}

type calendarImportPreview struct {
	Components int                       `json:"components" doc:"Number of VEVENT components, including recurrence exceptions."`
	Events     int                       `json:"events" doc:"Number of valid events and recurrence series."`
	Collisions []calendarImportCollision `json:"collisions"`
	Warnings   []calendar.ImportWarning  `json:"warnings"`
}

type calendarImportAccepted struct {
	Location string `header:"Location"`
	Body     struct {
		JobID string `json:"job_id"`
	}
}

func registerCalendarImport(api huma.API, deps Dependencies) {
	preview := calendarOperation("previewCalendarImport", http.MethodPost, calendarImportsPath+"/preview", "Preview an iCalendar import")
	preview.MaxBodyBytes = 3 * calendar.MaxImportBytes
	huma.Register(api, preview, func(ctx context.Context, in *struct{ Body CalendarImportFile }) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         calendarImportPreview
	}, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.PreviewImport(ctx, p.WorkspaceID, calendar.ImportFile{
			CalendarID:      in.Body.CalendarID,
			NewCalendarName: in.Body.NewCalendarName,
			ICalendar:       in.Body.ICalendar,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		collisions := make([]calendarImportCollision, len(res.Collisions))
		for i, c := range res.Collisions {
			collisions[i] = calendarImportCollision{Entry: c.Entry, UID: c.UID, ETag: c.ETag}
		}
		return &struct {
			CacheControl string `header:"Cache-Control"`
			Body         calendarImportPreview
		}{privateCalendar, calendarImportPreview{res.Components, res.Events, collisions, res.Warnings}}, nil
	})

	commit := calendarOperation("commitCalendarImport", http.MethodPost, calendarImportsPath, "Queue an iCalendar import")
	commit.MaxBodyBytes = preview.MaxBodyBytes
	commit.DefaultStatus = http.StatusAccepted
	commit.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, commit, func(ctx context.Context, in *struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false"`
		Body           calendarImportRequest
	}) (*calendarImportAccepted, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		job, err := svc.CommitImportTx(ctx, q, p.WorkspaceID, p.UserID, calendar.ImportRequest{
			ImportFile: calendar.ImportFile{
				CalendarID:      in.Body.CalendarID,
				NewCalendarName: in.Body.NewCalendarName,
				ICalendar:       in.Body.ICalendar,
			},
			DuplicatePolicy: in.Body.DuplicatePolicy,
			ExpectedETags:   in.Body.ExpectedETags,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &calendarImportAccepted{Location: "/api/v1/jobs/" + job.ID}
		out.Body.JobID = job.ID
		return out, nil
	})
}
