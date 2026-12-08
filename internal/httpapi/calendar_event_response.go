package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
)

func registerCalendarEventResponse(api huma.API, deps Dependencies) {
	op := calendarOperation("respondToCalendarEvent", http.MethodPost, eventsPath+"/{id}/response",
		"Answer an invitation as the synced Calendar's account, or by email for one received by email, for the whole series")
	huma.Register(api, op, func(ctx context.Context, in *struct {
		CalendarConditional
		Body struct {
			Status string `json:"status" enum:"accepted,tentative,declined" doc:"The account's answer. It applies to every occurrence, and the provider tells the organizer."`
		}
	}) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.RespondToEvent(ctx, p, calendar.OriginInvitation(), in.ID, in.IfMatch, in.Body.Status)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := eventJSON(detail.Row)
		out.Body.SyncState = detail.SyncState
		out.Body.SyncDetail = detail.SyncDetail
		out.Body.Participation = detail.Participation
		out.Body.LinkedEmail = detail.LinkedEmail
		return out, nil
	})
}
