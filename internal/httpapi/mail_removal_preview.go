package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// The removal-preview route lives in httpapi, alongside mail_invitations.go and
// calendar_organizer.go, because it spans Mail Accounts/Identities and Calendar
// events and reuses calendar_organizer.go's address matching without reversing
// the httpapi -> mail dependency.
const mailAccountRemovalPreviewPath = "/api/v1/mail/accounts/{id}/removal-preview"

// MailAccountRemovalPreview summarizes what removing a Mail Account affects
// outside the Mail Account's own rows.
type MailAccountRemovalPreview struct {
	UpcomingOrganizedEvents int `json:"upcoming_organized_events" doc:"Upcoming local Calendar events in this Workspace organized from a From address that only this Mail Account provides."`
}

type mailAccountRemovalPreviewInput struct {
	ID string `path:"id" doc:"Mail Account identifier (mac_...)."`
}

type mailAccountRemovalPreviewOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailAccountRemovalPreview
}

func registerMailAccountRemovalPreview(api huma.API, deps Dependencies) {
	op := accountOperation(
		"getMailAccountRemovalPreview",
		http.MethodGet,
		mailAccountRemovalPreviewPath,
		"Preview upcoming organized events affected by removing a Mail Account",
		"Mail",
	)
	op.Description = "Returns how many upcoming local Calendar events in the authenticated Workspace are organized from a From address that only this Mail Account provides. Returns 404 for an unknown or cross-Workspace Mail Account."
	op.Errors = []int{400, 401, 403, 404, 500, 503}
	huma.Register(api, op, func(ctx context.Context, in *mailAccountRemovalPreviewInput) (*mailAccountRemovalPreviewOutput, error) {
		count, err := countUpcomingOrganizedEventsForAccount(ctx, deps, in.ID)
		if err != nil {
			return nil, err
		}
		return &mailAccountRemovalPreviewOutput{
			CacheControl: privateCalendar,
			Body:         MailAccountRemovalPreview{UpcomingOrganizedEvents: count},
		}, nil
	})
}

func countUpcomingOrganizedEventsForAccount(ctx context.Context, deps Dependencies, accountID string) (int, error) {
	store, p, err := calendarStore(ctx, deps)
	if err != nil {
		return 0, err
	}
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return 0, NewProblem(http.StatusNotFound, "not_found", mail.ErrAccountNotFound.Error())
	}
	now := deps.Clock.Now().UTC()
	var (
		lost     map[string]bool
		payloads []string
	)
	err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: p.WorkspaceID,
			ID:          accountID,
		}); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return NewProblem(http.StatusNotFound, "not_found", mail.ErrAccountNotFound.Error())
			}
			return err
		}
		identities, err := q.ListMailIdentities(ctx, p.WorkspaceID)
		if err != nil {
			return err
		}
		lost = lostIdentityAddressKeys(identities, accountID)
		if len(lost) == 0 {
			return nil
		}
		payloads, err = q.ListUpcomingLocalCalendarEventPayloads(ctx, sqlcgen.ListUpcomingLocalCalendarEventPayloadsParams{
			WorkspaceID: p.WorkspaceID,
			EarliestEnd: now.AddDate(0, 0, -2).Format(time.DateOnly),
		})
		return err
	})
	if err != nil {
		return 0, calendarError(ctx, deps, err)
	}
	count := 0
	for _, raw := range payloads {
		key := organizerAddressKey(raw)
		if key == "" || !lost[key] || !calendar.HasGuests(raw) {
			continue
		}
		upcoming, err := calendar.HasUpcomingOccurrence(ctx, raw, now)
		if err != nil {
			return 0, calendarError(ctx, deps, err)
		}
		if upcoming {
			count++
		}
	}
	return count, nil
}
