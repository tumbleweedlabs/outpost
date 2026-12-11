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
		out.Body.CanCounter = detail.CanCounter
		out.Body.CounterBlockedReason = detail.CounterBlockedReason
		out.Body.LinkedEmail = detail.LinkedEmail
		return out, nil
	})

	counterOp := calendarOperation("counterCalendarEvent", http.MethodPost, eventsPath+"/{id}/counter",
		"Propose a new time for a local emailed invitation, for the whole series or a single occurrence")
	huma.Register(api, counterOp, func(ctx context.Context, in *struct {
		CalendarConditional
		Body struct {
			Start        string `json:"start" minLength:"1" maxLength:"64" doc:"Proposed start as YYYY-MM-DD (all_day), YYYY-MM-DDTHH:MM[:SS], or RFC 3339 instant."`
			End          string `json:"end" minLength:"1" maxLength:"64" doc:"Proposed exclusive end in a matching format."`
			AllDay       bool   `json:"all_day,omitempty" doc:"Whether the proposed time is an all-day date range."`
			Timezone     string `json:"timezone,omitempty" maxLength:"64" doc:"Optional IANA time zone (or UTC) for a timed proposal."`
			Status       string `json:"status,omitempty" enum:"tentative,declined" default:"tentative" doc:"Your availability for the original slot: tentative (default) or declined."`
			Comment      string `json:"comment,omitempty" maxLength:"2000" doc:"Optional note to the organizer explaining the proposed time."`
			RecurrenceID string `json:"recurrence_id,omitempty" maxLength:"64" doc:"Optional occurrence identity to propose a new time for one occurrence of a recurring invitation."`
		}
	}) (*calendarEventOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}
		detail, err := svc.CounterEvent(ctx, p, calendar.OriginInvitation(), in.ID, in.IfMatch, calendar.CounterProposal{
			Start:        in.Body.Start,
			End:          in.Body.End,
			AllDay:       in.Body.AllDay,
			Timezone:     in.Body.Timezone,
			Status:       in.Body.Status,
			Comment:      in.Body.Comment,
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
		out.Body.CanCounter = detail.CanCounter
		out.Body.CounterBlockedReason = detail.CounterBlockedReason
		out.Body.LinkedEmail = detail.LinkedEmail
		return out, nil
	})
}
