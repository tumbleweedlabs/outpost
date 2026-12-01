package httpapi

import (
	"context"
	"net/url"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// mailOAuthGrantPurpose marks a provider sign-in started from Settings → Mail.
const mailOAuthGrantPurpose = "mail"

// completeMailOAuth hands a Mail Account's provider sign-in to Mail and
// returns the Settings → Mail address to send the browser back to. lookupErr
// is the callback's own check of the grant: a grant from another Workspace,
// or one that expired, ends the sign-in without reaching Mail.
func completeMailOAuth(ctx context.Context, deps Dependencies, p *authctx.Principal, grant sqlcgen.SyncOauthGrant,
	lookupErr error, query url.Values) string {
	if lookupErr != nil || deps.Mail == nil || deps.Mail() == nil {
		return mail.OAuthFailurePage("expired")
	}
	return deps.Mail().CompleteOAuth(ctx, mail.OAuthCallback{
		WorkspaceID: p.WorkspaceID,
		UserID:      p.UserID,
		GrantID:     grant.ID,
		StateHash:   grant.StateHash,
		Code:        query.Get("code"),
		Error:       query.Get("error"),
	})
}
