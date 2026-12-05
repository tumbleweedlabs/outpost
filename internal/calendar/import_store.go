package calendar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// ImportJobKind is the durable job kind for asynchronous .ics imports.
	ImportJobKind   = "calendar.import"
	importBatchSize = 20
)

// ImportFile identifies the destination Calendar and carries the source .ics.
type ImportFile struct {
	CalendarID      string `json:"calendar_id,omitempty"`
	NewCalendarName string `json:"new_calendar_name,omitempty"`
	ICalendar       string `json:"icalendar"`
}

// ImportRequest specifies a full iCalendar import job request.
type ImportRequest struct {
	ImportFile
	DuplicatePolicy string            `json:"duplicate_policy,omitempty"`
	ExpectedETags   map[string]string `json:"expected_etags,omitempty"`
}

// ImportCollision describes an existing event whose UID collides with an
// imported entry.
type ImportCollision struct {
	Entry int
	UID   string
	ETag  string
}

// ImportPreview summarizes a parsed .ics file and its collisions.
type ImportPreview struct {
	Components int
	Events     int
	Collisions []ImportCollision
	Warnings   []ImportWarning
}

type importJobPayload struct {
	Request ImportRequest
	UserID  string
}

type importProgress struct {
	CalendarID string `json:"calendar_id"`
	Total      int    `json:"total"`
	Processed  int    `json:"processed"`
	Created    int    `json:"created"`
	Updated    int    `json:"updated"`
	Skipped    int    `json:"skipped"`
	Conflicts  int    `json:"conflicts"`
	Warnings   int    `json:"warnings"`
}

// PreviewImport parses an iCalendar file and lists any UID collisions in an
// existing destination Calendar.
func (s *Service) PreviewImport(ctx context.Context, workspaceID string, file ImportFile) (ImportPreview, error) {
	parsed, err := parseImportFile(file)
	if err != nil {
		return ImportPreview{}, err
	}
	collisions := []ImportCollision{}
	if file.CalendarID != "" {
		err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := RequireWritableCalendarTx(ctx, q, workspaceID, file.CalendarID); err != nil {
				return err
			}
			for _, event := range parsed.Events {
				row, err := findImportCollisionTx(ctx, q, workspaceID, file.CalendarID, event.UID)
				if err != nil {
					return err
				}
				if row.ID != "" {
					collisions = append(collisions, ImportCollision{
						Entry: event.Entry,
						UID:   event.UID,
						ETag:  CollectionETag(row.ID, row.Version),
					})
				}
			}
			return nil
		})
		if err != nil {
			return ImportPreview{}, MapError(err)
		}
	}
	return ImportPreview{
		Components: parsed.Components,
		Events:     len(parsed.Events),
		Collisions: collisions,
		Warnings:   parsed.Warnings,
	}, nil
}

// CommitImportTx validates an iCalendar import and enqueues a durable import
// job inside the caller's write transaction.
func (s *Service) CommitImportTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, userID string, req ImportRequest) (jobs.Job, error) {
	if req.CalendarID != "" {
		if err := RequireWritableCalendarTx(ctx, q, workspaceID, req.CalendarID); err != nil {
			return jobs.Job{}, MapError(err)
		}
	}
	parsed, err := parseImportFile(req.ImportFile)
	if err != nil {
		return jobs.Job{}, err
	}
	if len(parsed.Events) == 0 {
		return jobs.Job{}, httpx.NewProblem(422, "empty_calendar_import", "The file contains no valid events.")
	}
	if req.DuplicatePolicy == "update" && req.CalendarID != "" {
		for _, event := range parsed.Events {
			row, err := findImportCollisionTx(ctx, q, workspaceID, req.CalendarID, event.UID)
			if err != nil {
				return jobs.Job{}, MapError(err)
			}
			expected := req.ExpectedETags[event.UID]
			if row.ID != "" {
				if expected == "" {
					return jobs.Job{}, httpx.NewProblem(428, "precondition_required", "Preview the file again and supply expected_etags for its matching UIDs.")
				}
				if err := CheckETag(expected, CollectionETag(row.ID, row.Version)); err != nil {
					return jobs.Job{}, err
				}
			} else if expected != "" {
				return jobs.Job{}, httpx.NewProblem(412, "version_conflict", "An event in the preview was removed. Preview the file again.")
			}
		}
	}
	raw, err := json.Marshal(importJobPayload{Request: req, UserID: userID})
	if err != nil {
		return jobs.Job{}, MapError(err)
	}
	job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Kind:        ImportJobKind,
		Payload:     raw,
	})
	return job, MapError(err)
}

func parseImportFile(file ImportFile) (Import, error) {
	name := strings.TrimSpace(file.NewCalendarName)
	if (file.CalendarID == "") == (name == "") {
		return Import{}, httpx.NewProblem(422, "invalid_import_target", "Choose an existing Calendar or enter a new Calendar name.")
	}
	if len(file.ICalendar) > MaxImportBytes {
		return Import{}, httpx.NewProblem(413, "body_too_large", "The iCalendar file exceeds 5 MiB.")
	}
	result, err := ParseImport(file.ICalendar)
	if err != nil {
		return Import{}, httpx.NewProblem(422, "invalid_calendar_import", err.Error())
	}
	return result, nil
}

func findImportCollisionTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, uid string) (sqlcgen.CalendarEvent, error) {
	row, err := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{
		WorkspaceID: workspaceID,
		CalendarID:  calendarID,
		Uid:         uid,
	})
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return row, err
}

// RegisterImportJob registers the durable calendar.import worker on manager.
func (s *Service) RegisterImportJob(manager *jobs.Manager) error {
	if manager == nil {
		return errors.New("calendar: jobs manager is required")
	}
	return manager.Register(ImportJobKind, jobs.PoolIO, func(ctx context.Context, run jobs.RunContext) error {
		return s.runImportJob(ctx, run)
	})
}

func (s *Service) runImportJob(ctx context.Context, run jobs.RunContext) error {
	var progress importProgress
	if len(run.Job.Progress) > 0 {
		if err := json.Unmarshal(run.Job.Progress, &progress); err != nil {
			return jobs.Permanent(errors.New("invalid Calendar import checkpoint"))
		}
		if progress.Processed == progress.Total {
			return nil
		}
	}
	var input importJobPayload
	if err := json.Unmarshal(run.Job.Payload, &input); err != nil {
		return jobs.Permanent(errors.New("invalid Calendar import job"))
	}
	parsed, err := parseImportFile(input.Request.ImportFile)
	if err != nil || len(parsed.Events) == 0 {
		return jobs.Permanent(errors.New("invalid Calendar import file"))
	}
	progress.Total = len(parsed.Events)
	progress.Warnings = len(parsed.Warnings)
	workspace := run.Job.WorkspaceID
	for progress.Processed < progress.Total {
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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
					row, err := CreateCalendarRowTx(ctx, q, workspace, entityID, strings.TrimSpace(input.Request.NewCalendarName), "")
					if err != nil {
						return err
					}
					progress.CalendarID = row.ID
					if err = s.RecordChangeTx(ctx, q, workspace, "calendar", row.ID, "", CollectionETag(row.ID, row.Version), wsync.OpUpsert); err != nil {
						return err
					}
				}
			}
			if err := RequireWritableCalendarTx(ctx, q, workspace, progress.CalendarID); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					return jobs.Permanent(errors.New("the destination Calendar is unavailable"))
				}
				return err
			}
			next := min(progress.Processed+importBatchSize, progress.Total)
			for _, event := range parsed.Events[progress.Processed:next] {
				if err := s.importEventTx(ctx, q, workspace, input.Request, event.Payload, &progress); err != nil {
					return err
				}
			}
			progress.Processed = next
			checkpoint, err := json.Marshal(progress)
			if err != nil {
				return err
			}
			if next == progress.Total {
				return run.CompleteTx(ctx, q, checkpoint)
			}
			return run.UpdateProgressTx(ctx, q, checkpoint)
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) importEventTx(ctx context.Context, q *sqlcgen.Queries, workspace string, input ImportRequest, event Payload, progress *importProgress) error {
	row, err := findImportCollisionTx(ctx, q, workspace, progress.CalendarID, event.UID)
	if err != nil {
		return err
	}
	switch input.DuplicatePolicy {
	case "update":
		expected := input.ExpectedETags[event.UID]
		if (row.ID != "" && expected != CollectionETag(row.ID, row.Version)) || (row.ID == "" && expected != "") {
			progress.Conflicts++
			return nil
		}
		if row.ID != "" {
			if row.Ical == event.Raw {
				progress.Skipped++
				return nil
			}
			_, err := s.ReplaceEventTx(ctx, q, OriginImport(), row, progress.CalendarID, event)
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
		event, err = Duplicate(event.Raw, entityID)
		if err != nil {
			return err
		}
	}
	_, err = s.InsertEventTx(ctx, q, OriginImport(), workspace, progress.CalendarID, entityID, "", event)
	progress.Created++
	return err
}
