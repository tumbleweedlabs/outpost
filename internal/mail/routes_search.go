package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const mailSearchPath = "/api/v1/mail/search"

type searchMailInput struct {
	Query    string `query:"q" maxLength:"1024" doc:"Search subjects, senders, recipients, attachment names and message text. Supports prefixes, quoted phrases, exclusions and the operators from:, to:, with:, has:attachment, is:unread, is:read, is:flagged, account:, folder:, in:, before: and after:. Trash and Spam are searched only with in:trash, in:spam, in:anywhere or folder:. with:address finds mail from that address or sent to it in To or Cc; repeat it to find mail with any of several addresses."`
	Timezone string `query:"timezone" maxLength:"128" default:"UTC" doc:"IANA time zone in which before: and after: dates are read."`
	Cursor   string `query:"cursor" maxLength:"512" required:"false" doc:"Opaque cursor from the previous page."`
	Limit    int    `query:"limit" minimum:"1" maximum:"100" default:"25" doc:"Maximum results per page (default 25, max 100)."`
}

type searchMailOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailSearchResults
}

func registerSearchRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"searchMail",
		http.MethodGet,
		mailSearchPath,
		"Search synced mail in the authenticated Workspace",
	), func(ctx context.Context, in *searchMailInput) (*searchMailOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		results, err := svc.Search(ctx, principal.WorkspaceID, SearchParams{
			Query:    in.Query,
			Timezone: in.Timezone,
			Cursor:   in.Cursor,
			Limit:    in.Limit,
		})
		if err != nil {
			return nil, mapSearchError(ctx, deps, err)
		}
		return &searchMailOutput{CacheControl: privateNoStore, Body: results}, nil
	})
}

func mapSearchError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrInvalidSearchCursor):
		return newProblem(ctx, http.StatusBadRequest, "invalid_cursor", "Invalid pagination cursor")
	case errors.Is(err, ErrInvalidSearch):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}
