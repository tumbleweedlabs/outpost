package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// The removal-preview route lives in httpapi, alongside mail_invitations.go,
// because it spans Mail Accounts/Identities and Calendar events without
// coupling internal/mail to internal/calendar.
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
	calSvc, p, err := calendarService(ctx, deps)
	if err != nil {
		return 0, err
	}
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return 0, NewProblem(http.StatusNotFound, "not_found", mail.ErrAccountNotFound.Error())
	}
	count, err := calSvc.CountUpcomingOrganizedEventsForMailAccount(ctx, p.WorkspaceID, accountID)
	if errors.Is(err, calendar.ErrAccountNotFound) {
		return 0, NewProblem(http.StatusNotFound, "not_found", mail.ErrAccountNotFound.Error())
	}
	if err != nil {
		return 0, calendarError(ctx, deps, err)
	}
	return count, nil
}
