package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	calendarImportsPath = "/api/v1/calendar/imports"
	calendarImportKind  = "calendar.import"
	importBatchSize     = 20
)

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

type calendarImportJob struct {
	Request calendarImportRequest
	UserID  string
}

type calendarImportProgress struct {
	CalendarID string `json:"calendar_id"`
	Total      int    `json:"total"`
	Processed  int    `json:"processed"`
	Created    int    `json:"created"`
	Updated    int    `json:"updated"`
	Skipped    int    `json:"skipped"`
	Conflicts  int    `json:"conflicts"`
	Warnings   int    `json:"warnings"`
}

func registerCalendarImport(api huma.API, deps Dependencies) {
	preview := calendarOperation("previewCalendarImport", http.MethodPost, calendarImportsPath+"/preview", "Preview an iCalendar import")
	preview.MaxBodyBytes = 3 * calendar.MaxImportBytes
	huma.Register(api, preview, func(ctx context.Context, in *struct{ Body CalendarImportFile }) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         calendarImportPreview
	}, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		parsed, err := parseCalendarImport(in.Body)
		if err != nil {
			return nil, err
		}
		collisions := []calendarImportCollision{}
		if in.Body.CalendarID != "" {
			err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				if err := requireEventCalendar(ctx, q, p.WorkspaceID, in.Body.CalendarID); err != nil {
					return err
				}
				for _, event := range parsed.Events {
					row, err := findImportCollision(ctx, q, p.WorkspaceID, in.Body.CalendarID, event.UID)
					if err != nil {
						return err
					}
					if row.ID != "" {
						collisions = append(collisions, calendarImportCollision{
							Entry: event.Entry, UID: event.UID, ETag: calendarETag(row.ID, row.Version),
						})
					}
				}
				return nil
			})
			if err != nil {
				return nil, calendarError(ctx, deps, err)
			}
		}
		return &struct {
			CacheControl string `header:"Cache-Control"`
			Body         calendarImportPreview
		}{privateCalendar, calendarImportPreview{parsed.Components, len(parsed.Events), collisions, parsed.Warnings}}, nil
	})

	commit := calendarOperation("commitCalendarImport", http.MethodPost, calendarImportsPath, "Queue an iCalendar import")
	commit.MaxBodyBytes = preview.MaxBodyBytes
	commit.DefaultStatus = http.StatusAccepted
	commit.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, commit, func(ctx context.Context, in *struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false"`
		Body           calendarImportRequest
	}) (*calendarImportAccepted, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		if deps.Jobs == nil || deps.Jobs() == nil {
			return nil, NewProblem(503, "service_unavailable", "Calendar jobs unavailable.")
		}
		q := creationQueries(ctx)
		if in.Body.CalendarID != "" {
			if err := requireEventCalendar(ctx, q, p.WorkspaceID, in.Body.CalendarID); err != nil {
				return nil, calendarError(ctx, deps, err)
			}
		}
		parsed, err := parseCalendarImport(in.Body.CalendarImportFile)
		if err != nil {
			return nil, err
		}
		if len(parsed.Events) == 0 {
			return nil, NewProblem(422, "empty_calendar_import", "The file contains no valid events.")
		}
		if in.Body.DuplicatePolicy == "update" && in.Body.CalendarID != "" {
			for _, event := range parsed.Events {
				row, err := findImportCollision(ctx, q, p.WorkspaceID, in.Body.CalendarID, event.UID)
				if err != nil {
					return nil, calendarError(ctx, deps, err)
				}
				expected := in.Body.ExpectedETags[event.UID]
				if row.ID != "" {
					if expected == "" {
						return nil, NewProblem(428, "precondition_required", "Preview the file again and supply expected_etags for its matching UIDs.")
					}
					if err := calendarMatch(expected, calendarETag(row.ID, row.Version)); err != nil {
						return nil, err
					}
				} else if expected != "" {
					return nil, NewProblem(412, "version_conflict", "An event in the preview was removed. Preview the file again.")
				}
			}
		}
		raw, err := json.Marshal(calendarImportJob{in.Body, p.UserID})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		job, err := deps.Jobs().EnqueueTx(ctx, q, jobs.EnqueueInput{WorkspaceID: p.WorkspaceID, Kind: calendarImportKind, Payload: raw})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &calendarImportAccepted{Location: "/api/v1/jobs/" + job.ID}
		out.Body.JobID = job.ID
		return out, nil
	})
}

func parseCalendarImport(file CalendarImportFile) (calendar.Import, error) {
	name := strings.TrimSpace(file.NewCalendarName)
	if (file.CalendarID == "") == (name == "") {
		return calendar.Import{}, NewProblem(422, "invalid_import_target", "Choose an existing Calendar or enter a new Calendar name.")
	}
	if len(file.ICalendar) > calendar.MaxImportBytes {
		return calendar.Import{}, NewProblem(413, "body_too_large", "The iCalendar file exceeds 5 MiB.")
	}
	result, err := calendar.ParseImport(file.ICalendar)
	if err != nil {
		return calendar.Import{}, NewProblem(422, "invalid_calendar_import", err.Error())
	}
	return result, nil
}

func findImportCollision(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, uid string) (sqlcgen.CalendarEvent, error) {
	row, err := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{WorkspaceID: workspaceID, CalendarID: calendarID, Uid: uid})
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return row, err
}

// RegisterCalendarImportJob connects the existing durable jobs manager to the
// same Calendar mutation functions used from HTTP and CalDAV.
func RegisterCalendarImportJob(manager *jobs.Manager, deps Dependencies) error {
	return manager.Register(calendarImportKind, jobs.PoolIO, func(ctx context.Context, run jobs.RunContext) error {
		return runCalendarImport(ctx, deps, run)
	})
}

func runCalendarImport(ctx context.Context, deps Dependencies, run jobs.RunContext) error {
	var progress calendarImportProgress
	if len(run.Job.Progress) > 0 {
		if err := json.Unmarshal(run.Job.Progress, &progress); err != nil {
			return jobs.Permanent(errors.New("invalid Calendar import checkpoint"))
		}
		if progress.Processed == progress.Total {
			return nil
		}
	}
	var input calendarImportJob
	if err := json.Unmarshal(run.Job.Payload, &input); err != nil {
		return jobs.Permanent(errors.New("invalid Calendar import job"))
	}
	parsed, err := parseCalendarImport(input.Request.CalendarImportFile)
	if err != nil || len(parsed.Events) == 0 {
		return jobs.Permanent(errors.New("invalid Calendar import file"))
	}
	progress.Total = len(parsed.Events)
	progress.Warnings = len(parsed.Warnings)
	workspace := run.Job.WorkspaceID
	for progress.Processed < progress.Total {
		err := deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			user, err := q.GetUserWithWorkspaceByID(ctx, input.UserID)
			if errors.Is(err, sql.ErrNoRows) || (err == nil && (user.Status != "active" || user.WorkspaceID != workspace)) {
				return jobs.Permanent(errors.New("the Workspace is unavailable"))
			}
			if err != nil {
				return err
			}
			if progress.CalendarID == "" {
				progress.CalendarID = input.Request.CalendarID
				if progress.CalendarID == "" {
					entityID, err := id.New(id.PrefixCalendar)
					if err != nil {
						return err
					}
					row, err := createCalendar(ctx, q, workspace, entityID, strings.TrimSpace(input.Request.NewCalendarName))
					if err != nil {
						return err
					}
					progress.CalendarID = row.ID
					if err = recordCalendarChange(ctx, deps, q, workspace, "calendar", row.ID, "", calendarETag(row.ID, row.Version), wsync.OpUpsert); err != nil {
						return err
					}
				}
			}
			if err := requireEventCalendar(ctx, q, workspace, progress.CalendarID); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					return jobs.Permanent(errors.New("the destination Calendar is unavailable"))
				}
				return err
			}
			next := min(progress.Processed+importBatchSize, progress.Total)
			for _, event := range parsed.Events[progress.Processed:next] {
				if err := importCalendarEventTx(ctx, deps, q, workspace, input.Request, event.Payload, &progress); err != nil {
					return err
				}
			}
			progress.Processed = next
			checkpoint, err := json.Marshal(progress)
			if err != nil {
				return err
			}
			if err := run.UpdateProgressTx(ctx, q, checkpoint); err != nil {
				return err
			}
			if next == progress.Total {
				return q.ClearCalendarImportPayload(ctx, sqlcgen.ClearCalendarImportPayloadParams{
					ID: run.Job.ID, LeaseOwner: sql.NullString{String: run.Job.LeaseOwner, Valid: true},
				})
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func importCalendarEventTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace string, input calendarImportRequest, event calendar.Payload, progress *calendarImportProgress) error {
	row, err := findImportCollision(ctx, q, workspace, progress.CalendarID, event.UID)
	if err != nil {
		return err
	}
	switch input.DuplicatePolicy {
	case "update":
		expected := input.ExpectedETags[event.UID]
		if (row.ID != "" && expected != calendarETag(row.ID, row.Version)) || (row.ID == "" && expected != "") {
			progress.Conflicts++
			return nil
		}
		if row.ID != "" {
			if row.Ical == event.Raw {
				progress.Skipped++
				return nil
			}
			_, err := replaceCalendarEventTx(ctx, deps, q, row, progress.CalendarID, event)
			progress.Updated++
			return err
		}
	case "duplicate":
		// Keep the original UID for first-time imports.
	default:
		if row.ID != "" {
			progress.Skipped++
			return nil
		}
	}
	entityID, err := id.New(id.PrefixEvent)
	if err != nil {
		return err
	}
	if row.ID != "" {
		event, err = calendar.Duplicate(event.Raw, entityID)
		if err != nil {
			return err
		}
	}
	_, err = createCalendarEventTx(ctx, deps, q, workspace, progress.CalendarID, entityID, "", event)
	progress.Created++
	return err
}
