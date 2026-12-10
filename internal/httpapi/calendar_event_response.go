package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
)

func registerCalendarEventResponse(api huma.API, deps Dependencies) {
	op := calendarOperation("respondToCalendarEvent", http.MethodPost, eventsPath+"/{id}/response",
		"Answer an invitation as the synced Calendar's account, or by email for one received by email, for the whole series or a single occurrence")
	huma.Register(api, op, func(ctx context.Context, in *struct {
		CalendarConditional
		Body struct {
			Status       string `json:"status" enum:"accepted,tentative,declined" doc:"The account's answer."`
			Scope        string `json:"scope,omitempty" enum:"series,occurrence" doc:"Whether the answer applies to the whole series (default) or a single occurrence."`
			RecurrenceID string `json:"recurrence_id,omitempty" maxLength:"64" doc:"Original occurrence identity from the occurrence list. Required when scope is occurrence."`
		}
	}) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.RespondToEvent(ctx, p, calendar.OriginInvitation(), in.ID, in.IfMatch, in.Body.Status, calendar.EventScope{
			Scope:        in.Body.Scope,
			RecurrenceID: in.Body.RecurrenceID,
		})
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := eventJSON(detail.Row)
		out.Body.SyncState = detail.SyncState
		out.Body.SyncDetail = detail.SyncDetail
		out.Body.Participation = detail.Participation
		out.Body.AttendeeStatuses = detail.AttendeeStatuses
		out.Body.LinkedEmail = detail.LinkedEmail
		return out, nil
	})
}
