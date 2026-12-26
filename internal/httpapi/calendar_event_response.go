package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

func calendarEventResponseOutput(detail calendar.EventDetail) *calendarEventOutput {
	out := eventJSON(detail.Row)
	out.Body.HasGuests = detail.HasGuests
	out.Body.SyncState = detail.SyncState
	out.Body.SyncDetail = detail.SyncDetail
	out.Body.Participation = detail.Participation
	out.Body.AttendeeStatuses = detail.AttendeeStatuses
	out.Body.CanCounter = detail.CanCounter
	out.Body.CounterBlockedReason = detail.CounterBlockedReason
	out.Body.FollowingTaskCount = detail.FollowingTaskCount
	out.Body.LinkedEmail = detail.LinkedEmail
	return out
}

type calendarEventRespondOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	TrashID      string `header:"X-Outpost-Trash-Id" doc:"Calendar Trash entry ID created when declining a local Received Invitation moved the event or single occurrence to Calendar Trash."`
	Body         CalendarEventDocument
}

func calendarEventRespondResult(detail calendar.EventDetail) *calendarEventRespondOutput {
	base := calendarEventResponseOutput(detail)
	return &calendarEventRespondOutput{
		ETag:         base.ETag,
		CacheControl: base.CacheControl,
		TrashID:      detail.TrashID,
		Body:         base.Body,
	}
}

func registerCalendarEventResponse(api huma.API, deps Dependencies) {
	op := calendarOperation("respondToCalendarEvent", http.MethodPost, eventsPath+"/{id}/response",
		"Answer an invitation as the synced Calendar's account, or by email for one received by email, for the whole series or a single occurrence")
	op.Description = "Records the answer on the event. For an event on a synced Calendar, the provider notifies the organizer; " +
		"for a local event saved from an email invitation, Outpost emails the reply to the organizer. " +
		"With an Idempotency-Key, a retry within 24 hours returns the saved response (even when If-Match is stale after the event version bumped) and never sends a second email to the organizer."
	op.Middlewares = huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(hc)
		if r != nil && len(r.Header.Values("Idempotency-Key")) > 1 {
			p := NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
			p.RequestID = logging.RequestIDFromContext(hc.Context())
			_ = huma.WriteErr(api, hc, p.Status, p.Detail, p)
			return
		}
		next(hc)
	}}
	huma.Register(api, op, func(ctx context.Context, in *struct {
		CalendarConditional
		IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key kept for 24 hours. A retry returns the same response (even when If-Match is stale) and never sends a second email to the organizer."`
		Body           struct {
			Status       string `json:"status" enum:"accepted,tentative,declined" doc:"The account's answer."`
			Scope        string `json:"scope,omitempty" enum:"series,occurrence" doc:"Whether the answer applies to the whole series (default) or a single occurrence."`
			RecurrenceID string `json:"recurrence_id,omitempty" maxLength:"64" doc:"Original occurrence identity from the occurrence list. Required when scope is occurrence."`
			Notify       *bool  `json:"notify,omitempty" doc:"For declined answers: whether to notify the organizer (defaults to true). Set false to decline locally into Calendar Trash without emailing the organizer."`
			Comment      string `json:"comment,omitempty" maxLength:"2000" doc:"Optional plain-text note sent to the organizer when declining with notify=true."`
		}
	}) (*calendarEventRespondOutput, error) {
		svc, p, err := calendarService(ctx, deps)
		if err != nil {
			return nil, err
		}

		var (
			idemKey     string
			cacheKey    httpx.IdempotencyKey
			requestHash string
		)
		if in.IdempotencyKey != "" {
			parsed, valid := httpx.ParseIdempotencyKey([]string{in.IdempotencyKey})
			if !valid {
				prob := NewProblem(http.StatusUnprocessableEntity, "invalid_idempotency_key", "Supply one Idempotency-Key in UUID format.")
				prob.RequestID = logging.RequestIDFromContext(ctx)
				return nil, prob
			}
			idemKey = parsed
		}

		var (
			replayedOut *calendarEventRespondOutput
			opts        = calendar.RespondEventOptions{
				Decline: calendar.DeclineOptions{
					Supplied: in.Body.Notify != nil || in.Body.Comment != "",
					Notify:   in.Body.Notify,
					Comment:  in.Body.Comment,
				},
			}
		)
		if idemKey != "" {
			accounts, err := availableAuth(deps)
			if err != nil {
				return nil, err
			}
			if deps.Store == nil || deps.Store() == nil || deps.Crypto == nil || deps.Crypto() == nil {
				return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable")
			}
			// Omit absent notify and comment so retries spanning an upgrade
			// produce the exact same hash as pre-upgrade {status, scope, recurrence_id}.
			rawReq, err := json.Marshal(struct {
				Status       string `json:"status"`
				Scope        string `json:"scope"`
				RecurrenceID string `json:"recurrence_id"`
				Notify       *bool  `json:"notify,omitempty"`
				Comment      string `json:"comment,omitempty"`
			}{
				Status:       in.Body.Status,
				Scope:        in.Body.Scope,
				RecurrenceID: in.Body.RecurrenceID,
				Notify:       in.Body.Notify,
				Comment:      in.Body.Comment,
			})
			if err != nil {
				return nil, err
			}
			sum := sha256.Sum256(rawReq)
			requestHash = hex.EncodeToString(sum[:])
			cacheKey = httpx.IdempotencyKey{
				WorkspaceID: p.WorkspaceID,
				Method:      http.MethodPost,
				Path:        eventsPath + "/" + in.ID + "/response",
				Key:         idemKey,
			}
			engine := idempotencyEngine(deps)
			loadReplay := func(ctx context.Context, q *sqlcgen.Queries) (*calendarEventRespondOutput, error) {
				replay, err := engine.LoadReplay(ctx, q, httpx.ReplayRequest{
					UserID:      p.UserID,
					Key:         cacheKey,
					RequestHash: requestHash,
					ReuseDetail: "Idempotency-Key was already used with a different event response.",
					BeforeVerify: func(ctx context.Context) error {
						if err := accounts.AuthorizeMutation(ctx, q, p, false, false); err != nil {
							return mapAuthError(ctx, deps.Logger, err)
						}
						return nil
					},
				})
				if err != nil {
					return nil, err
				}
				if replay == nil {
					return nil, nil
				}
				out := &calendarEventRespondOutput{
					CacheControl: privateCalendar,
					TrashID:      replay.Headers.Get("X-Outpost-Trash-Id"),
				}
				if err := json.Unmarshal(replay.Body, &out.Body); err != nil {
					return nil, NewProblem(http.StatusConflict, "idempotency_response_unavailable", "The request completed, but its saved response could not be recovered.")
				}
				out.ETag = out.Body.ETag
				return out, nil
			}
			if replayed, err := loadReplay(ctx, deps.Store().Queries()); err != nil || replayed != nil {
				if err != nil {
					return nil, calendarError(ctx, deps, err)
				}
				return replayed, nil
			}
			opts.LoadReplay = func(ctx context.Context, q *sqlcgen.Queries) (bool, error) {
				hit, err := loadReplay(ctx, q)
				if err != nil {
					return false, err
				}
				if hit != nil {
					replayedOut = hit
					return true, nil
				}
				return false, nil
			}
			opts.Remember = func(ctx context.Context, q *sqlcgen.Queries, detail calendar.EventDetail) error {
				out := calendarEventRespondResult(detail)
				encoded, err := json.Marshal(out.Body)
				if err != nil {
					return err
				}
				var hdrs http.Header
				if out.TrashID != "" {
					hdrs = http.Header{"X-Outpost-Trash-Id": {out.TrashID}}
				}
				return engine.Remember(ctx, q, httpx.RememberRequest{
					UserID:             p.UserID,
					Key:                cacheKey,
					RequestHash:        requestHash,
					ProtectRequestHash: true,
					Status:             http.StatusOK,
					Headers:            hdrs,
					Body:               encoded,
				})
			}
		}

		detail, replayed, err := svc.RespondToEventWithOptions(ctx, p, calendar.OriginInvitation(), in.ID, in.IfMatch, in.Body.Status, calendar.EventScope{
			Scope:        in.Body.Scope,
			RecurrenceID: in.Body.RecurrenceID,
		}, opts)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		if replayed && replayedOut != nil {
			return replayedOut, nil
		}
		return calendarEventRespondResult(detail), nil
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
		return calendarEventResponseOutput(detail), nil
	})
}
