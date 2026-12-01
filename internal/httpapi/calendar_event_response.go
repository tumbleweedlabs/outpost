package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// calendarAccountAddress is the address of the provider account behind a
// synced Calendar, or "" for a local Calendar.
func calendarAccountAddress(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) (string, error) {
	address, err := q.GetCalendarAccountAddress(ctx, sqlcgen.GetCalendarAccountAddressParams{
		WorkspaceID: workspaceID, CalendarID: sql.NullString{String: calendarID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return address, err
}

// eventParticipation is the synced account's response to the event, or ""
// when the account is not invited.
func eventParticipation(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) (string, error) {
	address, err := calendarAccountAddress(ctx, q, row.WorkspaceID, row.CalendarID)
	if err != nil {
		return "", err
	}
	if address == "" {
		// A local copy saved from an email invitation answers as the
		// address it was invited as.
		invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{WorkspaceID: row.WorkspaceID, EventID: row.ID})
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		address = invited.AttendeeAddress
	}
	return calendar.Participation(row.Ical, address), nil
}

func registerCalendarEventResponse(api huma.API, deps Dependencies) {
	op := calendarOperation("respondToCalendarEvent", http.MethodPost, eventsPath+"/{id}/response",
		"Answer an invitation as the synced Calendar's account, or by email for one received by email, for the whole series")
	huma.Register(api, op, func(ctx context.Context, in *struct {
		CalendarConditional
		Body struct {
			Status string `json:"status" enum:"accepted,tentative,declined" doc:"The account's answer. It applies to every occurrence, and the provider tells the organizer."`
		}
	}) (*calendarEventOutput, error) {
		return calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (*calendarEventOutput, error) {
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
			address, err := calendarAccountAddress(ctx, q, workspace, row.CalendarID)
			if err != nil {
				return nil, err
			}
			var result sqlcgen.CalendarEvent
			if address == "" {
				// An email invitation saved to a local Calendar: the
				// answer is emailed to the organizer.
				var invited bool
				result, address, invited, err = localInvitationAnswer(ctx, deps, q, row, in.Body.Status)
				if err != nil {
					return nil, err
				}
				if !invited {
					return nil, NewProblem(409, "not_invited", "Only invitations on a synced Calendar or received by email can be answered.")
				}
			} else {
				payload, err := calendar.Respond(row.Ical, address, in.Body.Status)
				if errors.Is(err, calendar.ErrNotInvited) {
					return nil, NewProblem(409, "not_invited", "This Calendar's account is not invited to the event.")
				}
				if err != nil {
					return nil, calendarFieldsError(err)
				}
				if result, err = replaceCalendarEventTx(ctx, deps, q, row, row.CalendarID, payload); err != nil {
					return nil, err
				}
			}
			out := eventJSON(result)
			out.Body.SyncState, out.Body.SyncDetail, err = eventSyncState(ctx, q, workspace, result.ID)
			if err != nil {
				return nil, err
			}
			out.Body.Participation = calendar.Participation(result.Ical, address)
			return out, nil
		})
	})
}
