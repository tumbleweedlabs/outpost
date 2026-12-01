package mail

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const mailRecipientSuggestionsPath = "/api/v1/mail/recipient-suggestions"

type suggestMailRecipientsInput struct {
	Query string `query:"q" maxLength:"256" required:"false" doc:"What the User has typed so far. An empty query suggests nobody."`
	Limit int    `query:"limit" minimum:"1" maximum:"20" default:"8" doc:"Maximum suggestions (default 8, max 20)."`
}

type suggestMailRecipientsBody struct {
	Items []RecipientSuggestion `json:"items" nullable:"false" doc:"Saved Contacts first, then recent correspondents. Each address appears once."`
}

type suggestMailRecipientsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         suggestMailRecipientsBody
}

// registerRecipientRoutes mounts recipient autocomplete for the composer.
func registerRecipientRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"suggestMailRecipients",
		http.MethodGet,
		mailRecipientSuggestionsPath,
		"Suggest recipients from saved Contacts and recent correspondents of the authenticated Workspace",
	), func(ctx context.Context, in *suggestMailRecipientsInput) (*suggestMailRecipientsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.SuggestRecipients(ctx, principal.WorkspaceID, in.Query, in.Limit)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &suggestMailRecipientsOutput{CacheControl: privateNoStore, Body: suggestMailRecipientsBody{Items: items}}, nil
	})
}
