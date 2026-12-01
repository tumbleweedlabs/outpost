package mail

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

type mailOAuthApplicationsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []OAuthApplicationChoice `json:"items" doc:"OAuth applications an Admin set up for Gmail and Microsoft 365 sign-in."`
	}
}

type startMailOAuthInput struct {
	Body struct {
		Provider      string `json:"provider,omitempty" enum:"gmail,microsoft365" doc:"Mail provider to sign in to. Required unless account_id is set."`
		ApplicationID string `json:"application_id,omitempty" maxLength:"64" doc:"OAuth application to sign in through. Defaults to the account's own, or the first one set up for the provider."`
		AccountID     string `json:"account_id,omitempty" maxLength:"64" doc:"Mail Account to sign in again (Reconnect). Leave it out to sign in for a new account."`
		LoginHint     string `json:"login_hint,omitempty" maxLength:"320" doc:"Email address to suggest on the provider's sign-in page."`
	}
}

type startMailOAuthOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		AuthorizationURL string `json:"authorization_url" doc:"Provider sign-in page to send the User to. The provider returns them to Settings → Mail."`
	}
}

// registerOAuthRoutes adds the endpoints that sign a Mail Account in with
// Google or Microsoft: which applications an Admin set up, and starting a
// sign-in. The provider returns to the shared OAuth callback.
func registerOAuthRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailOAuthApplications",
		http.MethodGet,
		"/api/v1/mail/oauth-applications",
		"List the OAuth applications Mail Accounts can sign in with",
	), func(ctx context.Context, _ *struct{}) (*mailOAuthApplicationsOutput, error) {
		svc, _, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.OAuthApplicationsForMail(ctx)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		out := &mailOAuthApplicationsOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	startOp := mailOperation(
		"startMailOAuth",
		http.MethodPost,
		"/api/v1/mail/oauth/authorizations",
		"Start a Sign in with Google or Microsoft for a new or existing Mail Account",
	)
	startOp.DefaultStatus = http.StatusCreated
	huma.Register(deps.AuthedAPI, startOp, func(ctx context.Context, in *startMailOAuthInput) (*startMailOAuthOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		authURL, err := svc.StartOAuth(ctx, principal.WorkspaceID, principal.UserID, OAuthStartParams{
			Provider:      in.Body.Provider,
			ApplicationID: in.Body.ApplicationID,
			AccountID:     in.Body.AccountID,
			LoginHint:     in.Body.LoginHint,
		})
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		out := &startMailOAuthOutput{CacheControl: privateNoStore}
		out.Body.AuthorizationURL = authURL
		return out, nil
	})
}
