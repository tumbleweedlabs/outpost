package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	sqlite "modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	agenda "github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const calendarsPath = "/api/v1/calendars"
const eventsPath = "/api/v1/calendar/events"

type CalendarResource struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Slug             string `json:"slug"`
	Color            string `json:"color" doc:"Local display color as #RRGGBB."`
	Hidden           bool   `json:"hidden" doc:"Whether this Calendar is hidden in the User's views."`
	ReadOnly         bool   `json:"read_only" doc:"Whether this Calendar rejects local event mutations."`
	DAVExposed       bool   `json:"dav_exposed" doc:"Whether this Calendar is available to DAV clients."`
	SyncConnectionID string `json:"sync_connection_id,omitempty"`
	Order            int64  `json:"order" doc:"Display order shared with native Calendar clients. Lower values appear first."`
	ETag             string `json:"etag"`
}

type CalendarEventResource struct {
	ID                string          `json:"id"`
	CalendarID        string          `json:"calendar_id"`
	Summary           string          `json:"summary"`
	Start             string          `json:"start" doc:"All-day date, floating wall time, or RFC3339 UTC instant."`
	StartZone         string          `json:"start_zone,omitempty" doc:"Source time zone if the start could not be converted to an instant."`
	End               string          `json:"end" doc:"Exclusive end as an all-day date, floating wall time, or RFC3339 UTC instant. For a timed event without a duration, equals start."`
	EndZone           string          `json:"end_zone,omitempty" doc:"Source time zone if the end could not be converted to an instant."`
	EditableStart     bool            `json:"editable_start"`
	Recurring         bool            `json:"recurring"`
	RecurrenceID      string          `json:"recurrence_id,omitempty" doc:"Original instance start in the occurrence feed, even for moved exceptions."`
	OccurrenceDetails *agenda.Details `json:"occurrence_details,omitempty"`
	ETag              string          `json:"etag"`
}

type CalendarEventDocument struct {
	CalendarEventResource
	ICalendar         string                 `json:"icalendar"`
	Recurrence        *agenda.RecurrenceRule `json:"recurrence,omitempty"`
	RecurrenceSummary string                 `json:"recurrence_summary,omitempty"`
	SyncState         string                 `json:"sync_state,omitempty" enum:"pending,failed" doc:"On a synced Calendar: the latest local change is waiting to upload, or its last upload failed and will be retried."`
	SyncDetail        string                 `json:"sync_detail,omitempty" doc:"Why the last upload failed."`
	Participation     string                 `json:"participation,omitempty" enum:"accepted,tentative,declined,needs_action" doc:"On a synced Calendar whose account is invited: that account's response to the invitation."`
	agenda.Details
}

type calendarOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         CalendarResource
}

type calendarEventOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         CalendarEventDocument
}

type calendarName struct {
	Name  string `json:"name" minLength:"1" maxLength:"128"`
	Color string `json:"color,omitempty" pattern:"^#[0-9a-fA-F]{6}$" doc:"Display colour. Omit it to take the next palette colour no other Calendar uses."`
}

type calendarPatch struct {
	DAVExposed *bool   `json:"dav_exposed,omitempty"`
	Name       *string `json:"name,omitempty" minLength:"1" maxLength:"128"`
	Color      *string `json:"color,omitempty" pattern:"^#[0-9a-fA-F]{6}$"`
	Hidden     *bool   `json:"hidden,omitempty"`
}

type CalendarPath struct {
	ID string `path:"id"`
}
type CalendarConditional struct {
	CalendarPath
	IfMatch string `header:"If-Match" required:"false"`
}
type CalendarPageInput struct {
	After string `query:"after" maxLength:"256"`
	Limit int    `query:"limit" minimum:"1" maximum:"200" default:"50"`
}
type calendarPage[T any] struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[T]
}

type CalendarEventConditional struct {
	CalendarConditional
	Scope        string `query:"scope" enum:"series,occurrence,following" doc:"Required for changing a recurring event."`
	RecurrenceID string `query:"recurrence_id" maxLength:"64" doc:"Original occurrence identity from the occurrence list. Required for occurrence and following scopes."`
}

func readCalendarCursor(after string, prefix id.Prefix) (pagination.Cursor, error) {
	if after == "" {
		return pagination.Cursor{}, nil
	}
	cursor, err := pagination.DecodeCursor(after)
	if err == nil {
		_, err = id.Parse(prefix, cursor.ID)
	}
	if err != nil {
		return pagination.Cursor{}, NewProblem(422, "invalid_cursor", "Invalid Calendar cursor.")
	}
	return cursor, nil
}

const privateCalendar = "private, no-store"

var calendarSlugSeparator = regexp.MustCompile("[^a-z0-9]+")

func calendarJSON(row sqlcgen.Calendar) *calendarOutput {
	tag := calendarETag(row.ID, row.Version)
	return &calendarOutput{ETag: tag, CacheControl: privateCalendar, Body: CalendarResource{
		ID: row.ID, Name: row.Name, Slug: row.Slug, Color: row.Color, Hidden: row.Hidden, Order: row.DavOrder, ETag: tag,
		ReadOnly: row.ReadOnly, SyncConnectionID: row.SyncConnectionID.String, DAVExposed: row.DavExposed,
	}}
}

func eventJSON(row sqlcgen.CalendarEvent) *calendarEventOutput {
	tag := calendarETag(row.ID, row.Version)
	payload, err := agenda.Inspect(row.Ical)
	if err != nil {
		payload.Details = agenda.Details{WallStart: row.StartsAt, Availability: "busy", Attendees: []string{}}
	}
	end, zone := row.EndsAt, row.UnresolvedEndZone
	if end == "" {
		end, zone = payload.End, payload.EndZone
		if end == "" {
			end, zone = row.StartsAt, row.UnresolvedStartZone
		}
	}
	return &calendarEventOutput{ETag: tag, CacheControl: privateCalendar, Body: CalendarEventDocument{
		CalendarEventResource: CalendarEventResource{ID: row.ID, CalendarID: row.CalendarID, Summary: row.Summary, Start: row.StartsAt, StartZone: row.UnresolvedStartZone, End: end, EndZone: zone, EditableStart: row.EditableStart, Recurring: row.Recurring, ETag: tag},
		ICalendar:             row.Ical, Details: payload.Details, Recurrence: payload.Recurrence, RecurrenceSummary: payload.RecurrenceSummary,
	}}
}

func calendarEnd(start, startZone, end, zone, raw string) (string, string) {
	if end != "" {
		return end, zone
	}
	// Project pre-existing events on read until an edit stores their end.
	payload, err := agenda.Inspect(raw)
	if err != nil || payload.End == "" {
		return start, startZone
	}
	return payload.End, payload.EndZone
}

func calendarETag(id string, version int64) string {
	return agenda.CollectionETag(id, version)
}

func calendarMatch(match, current string) error {
	if match == "" {
		return NewProblem(428, "precondition_required", "Supply the current ETag in If-Match.")
	}
	if match != current {
		return NewProblem(412, "precondition_failed", "This item changed. Reload it and try again.")
	}
	return nil
}

func calendarError(ctx context.Context, deps Dependencies, err error) error {
	if err == nil {
		return nil
	}
	var p *Problem
	if errors.As(err, &p) {
		return p
	}
	if errors.Is(err, sql.ErrNoRows) {
		return NewProblem(404, "not_found", "Calendar item not found.")
	}
	var sqlErr *sqlite.Error
	if errors.As(err, &sqlErr) && sqlErr.Code() == sqlite3.SQLITE_CONSTRAINT_UNIQUE {
		return NewProblem(409, "duplicate_event_uid", "The Calendar already contains an event with this UID.")
	}
	return mapAuthError(ctx, deps.Logger, err)
}

func calendarFieldsError(err error) error {
	if errors.Is(err, agenda.ErrRecurring) {
		return NewProblem(409, "recurring_event", err.Error())
	}
	return NewProblem(422, "invalid_calendar_event", err.Error())
}

func calendarStore(ctx context.Context, deps Dependencies) (*db.Store, *authctx.Principal, error) {
	p, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.Store != nil {
		if store := deps.Store(); store != nil {
			return store, p, nil
		}
	}
	return nil, nil, NewProblem(503, "service_unavailable", "Calendar storage unavailable.")
}

func recordCalendarChange(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspaceID, kind, resourceID, parent, etag string, op wsync.Op) error {
	change, err := wsync.AppendChangeTx(ctx, q, deps.Clock, wsync.AppendInput{
		WorkspaceID: workspaceID, Pillar: "calendar", ResourceType: kind, ResourceID: resourceID, ParentID: parent, ETag: etag, Op: op,
	})
	if err != nil {
		return err
	}
	db.AfterCommit(ctx, func() {
		if deps.SSE != nil {
			if hub := deps.SSE(); hub != nil {
				hub.PublishChange(change)
			}
		}
	})
	return nil
}

func calendarWrite[T any](ctx context.Context, deps Dependencies, work func(context.Context, *sqlcgen.Queries, string) (T, error)) (T, error) {
	var result T
	store, p, err := calendarStore(ctx, deps)
	if err != nil {
		return result, err
	}
	accounts, err := availableAuth(deps)
	if err != nil {
		return result, err
	}
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := accounts.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		var err error
		result, err = work(ctx, q, p.WorkspaceID)
		return err
	})
	return result, calendarError(ctx, deps, err)
}

func calendarOperation(name, method, path, summary string) huma.Operation {
	op := accountOperation(name, method, path, summary, "Calendar")
	op.Errors = []int{400, 401, 403, 404, 409, 412, 413, 422, 428, 500, 503}
	return op
}

func registerCalendar(api huma.API, deps Dependencies) {
	registerCalendars(api, deps)
	registerCalendarEvents(api, deps)
	registerCalendarOccurrences(api, deps)
	registerCalendarReminders(api, deps)
	registerCalendarSearch(api, deps)
	registerCalendarOccurrenceLookup(api, deps)
	registerCalendarEventDuplicate(api, deps)
	registerCalendarEventResponse(api, deps)
	registerMailInvitations(api, deps)
	registerMailAccountRemovalPreview(api, deps)
	registerBirthdayOccurrences(api, deps)
	registerCalendarImport(api, deps)
	registerCalendarExport(api, deps)
}

func registerCalendars(api huma.API, deps Dependencies) {
	huma.Register(api, calendarOperation("listCalendars", http.MethodGet, calendarsPath, "List Calendars"), func(ctx context.Context, in *CalendarPageInput) (*calendarPage[CalendarResource], error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		cursor, err := readCalendarCursor(in.After, id.PrefixCalendar)
		if err != nil {
			return nil, err
		}
		rows, err := store.Queries().ListCalendars(ctx, sqlcgen.ListCalendarsParams{WorkspaceID: p.WorkspaceID, AfterID: cursor.ID, PageSize: int64(in.Limit + 1)})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]CalendarResource, 0, len(rows))
		for _, row := range rows {
			items = append(items, calendarJSON(row).Body)
		}
		page, err := pagination.BuildPage(items, in.Limit, func(row CalendarResource) pagination.Cursor {
			// The UUIDv7 ID is itself the sortable key for collection listing.
			return pagination.Cursor{Timestamp: row.ID, ID: row.ID}
		})
		return &calendarPage[CalendarResource]{CacheControl: privateCalendar, Body: page}, calendarError(ctx, deps, err)
	})
	create := calendarOperation("createCalendar", http.MethodPost, calendarsPath, "Create a local Calendar")
	create.DefaultStatus = http.StatusCreated
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, create, func(ctx context.Context, in *struct {
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
		Body           calendarName
	}) (*calendarOutput, error) {
		name := strings.TrimSpace(in.Body.Name)
		if name == "" {
			return nil, NewProblem(422, "invalid_calendar_name", "Enter a Calendar name.")
		}
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		entityID, err := id.New(id.PrefixCalendar)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		row, err := createCalendar(ctx, q, p.WorkspaceID, entityID, name, strings.ToLower(in.Body.Color))
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := calendarJSON(row)
		err = recordCalendarChange(ctx, deps, q, p.WorkspaceID, "calendar", row.ID, "", out.ETag, wsync.OpUpsert)
		return out, calendarError(ctx, deps, err)
	})
	huma.Register(api, calendarOperation("getCalendar", http.MethodGet, calendarsPath+"/{id}", "Read a Calendar"), func(ctx context.Context, in *CalendarPath) (*calendarOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := store.Queries().GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return calendarJSON(row), nil
	})
	huma.Register(api, calendarOperation("renameCalendar", http.MethodPatch, calendarsPath+"/{id}", "Update a Calendar's local display or DAV settings"), func(ctx context.Context, in *struct {
		CalendarConditional
		Body calendarPatch
	}) (*calendarOutput, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*calendarOutput, error) {
			row, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if err := calendarMatch(in.IfMatch, calendarETag(row.ID, row.Version)); err != nil {
				return nil, err
			}
			if in.Body.Name != nil {
				row.Name = strings.TrimSpace(*in.Body.Name)
				if row.Name == "" {
					return nil, NewProblem(422, "invalid_calendar_name", "Enter a Calendar name.")
				}
			}
			if in.Body.Color != nil {
				row.Color = strings.ToLower(*in.Body.Color)
			}
			if in.Body.Hidden != nil {
				row.Hidden = *in.Body.Hidden
			}
			if in.Body.DAVExposed != nil {
				row.DavExposed = *in.Body.DAVExposed
			}
			if in.Body.Name == nil && in.Body.Color == nil && in.Body.Hidden == nil && in.Body.DAVExposed == nil {
				return nil, NewProblem(422, "invalid_calendar_settings", "Supply a Calendar name, color, visibility, or DAV access setting.")
			}
			before, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspace, ID: row.ID})
			if err != nil {
				return nil, err
			}
			row, err = q.UpdateCalendar(ctx, sqlcgen.UpdateCalendarParams{
				WorkspaceID: workspace, ID: row.ID, Name: row.Name, Color: row.Color, Hidden: row.Hidden, DavExposed: row.DavExposed,
			})
			if err != nil {
				return nil, err
			}
			if row.SyncConnectionID.Valid && (row.Name != before.Name || row.Color != before.Color) {
				// A synced collection keeps the User's name and color as Outpost
				// preferences instead of following later provider changes.
				if err := q.SetDAVCollectionPreferences(ctx, sqlcgen.SetDAVCollectionPreferencesParams{
					WorkspaceID: workspace, CalendarID: sql.NullString{String: row.ID, Valid: true},
					NamePreference: row.Name != before.Name, ColorPreference: row.Color != before.Color,
				}); err != nil {
					return nil, err
				}
			}
			if row.SyncConnectionID.Valid && row.DavExposed != before.DavExposed {
				// Settings shows the same switch with the provider account.
				if err := recordCalendarChange(ctx, deps, q, workspace, "sync_connection", row.SyncConnectionID.String, "", "", wsync.OpUpsert); err != nil {
					return nil, err
				}
			}
			out := calendarJSON(row)
			err = recordCalendarChange(ctx, deps, q, workspace, "calendar", row.ID, "", out.ETag, wsync.OpUpsert)
			return out, err
		})
	})
}

// createCalendar adds a Calendar with a unique slug. An empty color takes the
// next unused palette colour.
func createCalendar(ctx context.Context, q *sqlcgen.Queries, workspace, entityID, name, color string) (sqlcgen.Calendar, error) {
	if color == "" {
		next, err := nextCalendarColor(ctx, q, workspace)
		if err != nil {
			return sqlcgen.Calendar{}, err
		}
		color = next
	}
	base := strings.Trim(calendarSlugSeparator.ReplaceAllString(strings.ToLower(name), "-"), "-")
	if base == "" {
		base = "calendar"
	}
	slug := base
	for suffix := 2; ; suffix++ {
		row, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{ID: entityID, WorkspaceID: workspace, Name: name, Slug: slug, Color: color})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = base + "-" + strconv.Itoa(suffix)
	}
}

type createCalendarEventInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
	CalendarInvitationQuery
	Body struct {
		CalendarID string `json:"calendar_id"`
		ICalendar  string `json:"icalendar,omitempty"`
		agenda.Fields
	}
}

func registerCalendarEvents(api huma.API, deps Dependencies) {
	huma.Register(api, calendarOperation("listCalendarEvents", http.MethodGet, eventsPath, "List Agenda events by start date (UTC for resolved times)"), func(ctx context.Context, in *CalendarPageInput) (*calendarPage[CalendarEventResource], error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		cursor, err := readCalendarCursor(in.After, id.PrefixEvent)
		if err != nil {
			return nil, err
		}
		rows, err := store.Queries().ListCalendarEvents(ctx, sqlcgen.ListCalendarEventsParams{WorkspaceID: p.WorkspaceID, AfterStart: cursor.Timestamp, AfterID: cursor.ID, PageSize: int64(in.Limit + 1)})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		items := make([]CalendarEventResource, 0, len(rows))
		for _, row := range rows {
			end, zone := calendarEnd(row.StartsAt, row.UnresolvedStartZone, row.EndsAt, row.UnresolvedEndZone, row.LegacyIcal)
			items = append(items, CalendarEventResource{
				ID: row.ID, CalendarID: row.CalendarID, Summary: row.Summary, Start: row.StartsAt,
				StartZone: row.UnresolvedStartZone, End: end, EndZone: zone, EditableStart: row.EditableStart,
				Recurring: row.Recurring, ETag: calendarETag(row.ID, row.Version),
			})
		}
		page, err := pagination.BuildPage(items, in.Limit, func(row CalendarEventResource) pagination.Cursor {
			return pagination.Cursor{Timestamp: row.Start, ID: row.ID}
		})
		return &calendarPage[CalendarEventResource]{CacheControl: privateCalendar, Body: page}, calendarError(ctx, deps, err)
	})
	create := calendarOperation("createCalendarEvent", http.MethodPost, eventsPath, "Create an event in a local Calendar")
	create.DefaultStatus = http.StatusCreated
	create.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, create, func(ctx context.Context, in *createCalendarEventInput) (*calendarEventOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		if err := requireEventCalendar(ctx, q, p.WorkspaceID, in.Body.CalendarID); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		entityID, err := id.New(id.PrefixEvent)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		payload, err := agenda.Create(in.Body.ICalendar, entityID, in.Body.Fields, deps.Clock.Now())
		if err != nil {
			return nil, calendarFieldsError(err)
		}
		ctx = withOrganizing(ctx, deps, p.WorkspaceID, p.UserID, in.CalendarInvitationQuery)
		row, err := createCalendarEventTx(ctx, deps, q, p.WorkspaceID, in.Body.CalendarID, entityID, "", payload)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return eventJSON(row), nil
	})
	huma.Register(api, calendarOperation("getCalendarEvent", http.MethodGet, eventsPath+"/{id}", "Read an event and its canonical iCalendar"), func(ctx context.Context, in *CalendarPath) (*calendarEventOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		var out *calendarEventOutput
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
			if err != nil {
				return err
			}
			out = eventJSON(row)
			out.Body.SyncState, out.Body.SyncDetail, err = eventSyncState(ctx, q, p.WorkspaceID, row.ID)
			if err != nil {
				return err
			}
			out.Body.Participation, err = eventParticipation(ctx, q, row)
			return err
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return out, nil
	})
	huma.Register(api, calendarOperation("editCalendarEvent", http.MethodPatch, eventsPath+"/{id}", "Edit an event at the selected recurrence scope"), func(ctx context.Context, in *struct {
		CalendarEventConditional
		CalendarInvitationQuery
		Body struct {
			agenda.Fields
			CalendarID *string `json:"calendar_id,omitempty" doc:"Move the event to this local Calendar."`
		}
	}) (*calendarEventOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*calendarEventOutput, error) {
			ctx = withOrganizing(ctx, deps, workspace, p.UserID, in.CalendarInvitationQuery)
			row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if err := requireEventCalendar(ctx, q, workspace, row.CalendarID); err != nil {
				return nil, err
			}
			if err := calendarMatch(in.IfMatch, calendarETag(row.ID, row.Version)); err != nil {
				return nil, err
			}
			result, err := changeCalendarEventTx(ctx, deps, q, row, in.CalendarEventConditional, &in.Body.Fields, in.Body.CalendarID)
			if err != nil {
				return nil, err
			}
			return eventJSON(result), nil
		})
	})
	remove := calendarOperation("deleteCalendarEvent", http.MethodDelete, eventsPath+"/{id}", "Delete an event at the selected recurrence scope")
	remove.DefaultStatus = http.StatusNoContent
	huma.Register(api, remove, func(ctx context.Context, in *struct {
		CalendarEventConditional
		CalendarInvitationQuery
	}) (*struct{}, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*struct{}, error) {
			ctx = withOrganizing(ctx, deps, workspace, p.UserID, in.CalendarInvitationQuery)
			row, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: in.ID})
			if err != nil {
				return nil, err
			}
			if err := requireEventCalendar(ctx, q, workspace, row.CalendarID); err != nil {
				return nil, err
			}
			if err := calendarMatch(in.IfMatch, calendarETag(row.ID, row.Version)); err != nil {
				return nil, err
			}
			_, err = changeCalendarEventTx(ctx, deps, q, row, in.CalendarEventConditional, nil, nil)
			return nil, err
		})
	})
}

func requireEventCalendar(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) error {
	if _, err := id.Parse(id.PrefixCalendar, calendarID); err != nil {
		return NewProblem(422, "invalid_calendar_event", "Supply a valid Calendar ID.")
	}
	row, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: calendarID})
	if err == nil && row.ReadOnly {
		return NewProblem(403, "read_only_calendar", "This Calendar is read-only.")
	}
	return err
}
