package syncconn

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

// RegisterOAuthCompleter registers the Sync Connections callback completer on
// the Service's provideroauth.Service for provideroauth.PurposeSync.
func (s *Service) RegisterOAuthCompleter() {
	s.oauth.RegisterCompleter(provideroauth.PurposeSync, syncOAuthCompleter{svc: s})
}

// StartOAuth begins a provider OAuth authorization for creating or
// reauthorizing a Sync Connection, returning the provider authorization URL.
func (s *Service) StartOAuth(ctx context.Context, p *authctx.Principal, applicationID, connectionID string) (string, error) {
	var authURL string
	err := s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		app, err := s.oauth.GetApplicationTx(ctx, q, applicationID)
		if errors.Is(err, provideroauth.ErrApplicationNotFound) || (err == nil && !provideroauth.EligibleForPurpose(provideroauth.PurposeSync, app.Provider)) {
			return httpx.NewProblem(422, "invalid_oauth_application", "Choose a configured sign-in option.")
		}
		if err != nil {
			return err
		}
		if connectionID != "" {
			row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: connectionID})
			if err != nil {
				return err
			}
			if row.AuthKind != AuthOAuth || row.Provider != app.Provider {
				return httpx.NewProblem(409, "reauthorize_with_password", "This connection signs in with an app password.")
			}
			// A token from this application must belong to the connection's server.
			if server, err := OAuthServer(app); err != nil || outbound.Origin(server) != row.Origin {
				return httpx.NewProblem(409, "oauth_application_mismatch", "This sign-in option belongs to a different server.")
			}
		}
		res, err := s.oauth.StartAuthorizationTx(ctx, q, provideroauth.StartRequest{
			Purpose:       provideroauth.PurposeSync,
			WorkspaceID:   workspace,
			UserID:        p.UserID,
			ApplicationID: app.ID,
			ConnectionID:  connectionID,
		})
		if err != nil {
			switch {
			case errors.Is(err, provideroauth.ErrApplicationNotFound), errors.Is(err, provideroauth.ErrProviderIneligible):
				return httpx.NewProblem(422, "invalid_oauth_application", "Choose a configured sign-in option.")
			case errors.Is(err, provideroauth.ErrSecretUnreadable):
				return httpx.NewProblem(409, "oauth_application_unavailable", err.Error())
			default:
				return err
			}
		}
		authURL = res.AuthorizationURL
		return nil
	})
	return authURL, err
}

type syncOAuthCompleter struct {
	svc *Service
}

func (c syncOAuthCompleter) FailureRedirect(reason string) string {
	return SyncSettingsPage + "?" + url.Values{"oauth_error": {reason}}.Encode()
}

func (c syncOAuthCompleter) ExchangeScopes(_ provideroauth.Grant, app provideroauth.Application) ([]string, error) {
	if !provideroauth.EligibleForPurpose(provideroauth.PurposeSync, app.Provider) {
		return nil, provideroauth.ErrProviderIneligible
	}
	return strings.Fields(app.Scopes), nil
}

func (c syncOAuthCompleter) Complete(ctx context.Context, cb provideroauth.CompletedCallback) string {
	back := func(params url.Values) string { return SyncSettingsPage + "?" + params.Encode() }
	fail := c.FailureRedirect

	if cb.Grant.ConnectionID != "" && cb.Application.Provider == providersync.ProviderGoogle {
		if bridge := c.svc.googleBridge(); bridge != nil {
			if reason := bridge.AccountChangedOnReauth(ctx, cb.Policy, cb.Application, cb.Grant, cb.Token.AccessToken); reason != "" {
				return fail(reason)
			}
		}
	}

	credential := CredentialFromToken(cb.Token)
	reauthorized := false
	err := c.svc.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := c.svc.authorize(ctx, q, cb.Principal, false, false); err != nil {
			return err
		}
		if cb.Grant.ConnectionID == "" {
			return c.svc.oauth.CompleteGrantTx(ctx, q, provideroauth.PurposeSync, cb.Grant.WorkspaceID, cb.Principal.UserID, cb.Grant.ID, cb.Grant.StateHash, cb.Token)
		}
		if err := c.svc.oauth.ConsumePendingGrantTx(ctx, q, provideroauth.PurposeSync, cb.Grant.WorkspaceID, cb.Grant.ID, cb.Grant.StateHash); err != nil {
			return err
		}
		row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: cb.Grant.WorkspaceID, ID: cb.Grant.ConnectionID})
		if err != nil {
			return err
		}
		cipher, err := c.svc.SealCredential(ctx, cb.Principal.UserID, row.ID, CredentialPurpose, credential)
		if err != nil {
			return err
		}
		reauthorized = true
		label := cb.Application.Name
		if row.Kind == KindGoogle {
			label = row.AccountLabel // The next sync confirms the Google account.
		}
		if _, err := c.svc.reauthorizedDAVTx(ctx, q, row, cipher, sql.NullString{String: cb.Application.ID, Valid: true}, label, GoogleGrantReadOnly(row.Kind, credential)); err != nil {
			return err
		}
		if row.Kind != KindGoogle {
			return nil
		}
		// A sign-in that asked for Contacts is taken as granted until the
		// next sync, which it queues, says otherwise.
		return q.SetDAVContactsScopeMissing(ctx, sqlcgen.SetDAVContactsScopeMissingParams{
			ContactsScopeMissing: !GoogleAppAsksForContacts(cb.Application.Scopes),
			ConnectionID:         row.ID,
		})
	})
	if err != nil {
		return fail("expired")
	}
	if reauthorized {
		return back(url.Values{"reauthorized": {cb.Grant.ConnectionID}})
	}
	return back(url.Values{"oauth_grant": {cb.Grant.ID}, "provider": {cb.Application.Provider}})
}
