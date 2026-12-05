package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func registerCalendarEventDuplicate(api huma.API, deps Dependencies) {
	op := calendarOperation("duplicateCalendarEvent", http.MethodPost, eventsPath+"/{id}/duplicate", "Duplicate an event or whole series into a local Calendar")
	op.DefaultStatus = http.StatusCreated
	op.Middlewares = huma.Middlewares{transactionalCreation(deps, false, false)}
	huma.Register(api, op, func(ctx context.Context, in *struct {
		CalendarConditional
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key, retained for 24 hours."`
		Body           struct {
			CalendarID string `json:"calendar_id"`
		}
	}) (*calendarEventOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		source, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: p.WorkspaceID, ID: in.ID})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if err := calendarMatch(in.IfMatch, calendarETag(source.ID, source.Version)); err != nil {
			return nil, err
		}
		if err := requireEventCalendar(ctx, q, p.WorkspaceID, in.Body.CalendarID); err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		entityID, err := id.New(id.PrefixEvent)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		payload, err := calendar.Duplicate(source.Ical, entityID)
		if err != nil {
			return nil, calendarFieldsError(err)
		}
		row, err := createCalendarEventTx(ctx, deps, q, p.WorkspaceID, in.Body.CalendarID, entityID, "", payload)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return eventJSON(row), nil
	})
}
