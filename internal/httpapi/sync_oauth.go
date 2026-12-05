package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

const (
	syncOAuthCallbackPath = provideroauth.CallbackPath
	syncOAuthAppsPath     = "/api/v1/admin/sync/oauth-applications"
	syncSettingsPage      = "/settings/sync-dav"
)

type SyncOAuthApplication struct {
	ID               string `json:"id"`
	Provider         string `json:"provider" enum:"fastmail,generic,google,microsoft365"`
	Name             string `json:"name"`
	AuthorizationURL string `json:"authorization_url"`
	TokenURL         string `json:"token_url"`
	ClientID         string `json:"client_id"`
	ClientSecretSet  bool   `json:"client_secret_set"`
	Scopes           string `json:"scopes" doc:"Space-separated OAuth scopes."`
	ServerURL        string `json:"server_url" doc:"CalDAV discovery URL for accounts signed in with this application. For Google, an optional Calendar API address that replaces Google's own."`
	RedirectURI      string `json:"redirect_uri" doc:"Callback URL to register with the provider."`
	ETag             string `json:"etag"`
}

type syncOAuthApplicationInput struct {
	Provider         string  `json:"provider" enum:"fastmail,generic,google,microsoft365"`
	Name             string  `json:"name" minLength:"1" maxLength:"64"`
	AuthorizationURL string  `json:"authorization_url" minLength:"1" maxLength:"2048"`
	TokenURL         string  `json:"token_url" minLength:"1" maxLength:"2048"`
	ClientID         string  `json:"client_id" minLength:"1" maxLength:"512"`
	ClientSecret     *string `json:"client_secret,omitempty" maxLength:"2048" writeOnly:"true" doc:"Omit to keep the stored secret. An empty string removes it."`
	Scopes           string  `json:"scopes" maxLength:"1024"`
	ServerURL        string  `json:"server_url,omitempty" maxLength:"2048" doc:"Required for generic DAV servers. Optional for Google, where it replaces the Calendar API address."`
}

type syncOAuthApplicationOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         SyncOAuthApplication
}

// SyncOAuthChoice is what a User sees of an OAuth application.
type SyncOAuthChoice struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	Name     string `json:"name"`
}

func availableProviderOAuth(deps Dependencies) (*provideroauth.Service, error) {
	if deps.ProviderOAuth == nil || deps.ProviderOAuth() == nil {
		return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "provider oauth service unavailable")
	}
	return deps.ProviderOAuth(), nil
}

func oauthApplicationJSON(app provideroauth.Application) SyncOAuthApplication {
	return SyncOAuthApplication{
		ID:               app.ID,
		Provider:         app.Provider,
		Name:             app.Name,
		AuthorizationURL: app.AuthorizationURL,
		TokenURL:         app.TokenURL,
		ClientID:         app.ClientID,
		ClientSecretSet:  app.ClientSecretSet,
		Scopes:           app.Scopes,
		ServerURL:        app.ServerURL,
		RedirectURI:      app.RedirectURI,
		ETag:             app.ETag,
	}
}

func toProviderOAuthInput(in syncOAuthApplicationInput) provideroauth.ApplicationInput {
	return provideroauth.ApplicationInput{
		Provider:         in.Provider,
		Name:             in.Name,
		AuthorizationURL: in.AuthorizationURL,
		TokenURL:         in.TokenURL,
		ClientID:         in.ClientID,
		ClientSecret:     in.ClientSecret,
		Scopes:           in.Scopes,
		ServerURL:        in.ServerURL,
	}
}

func oauthAppError(ctx context.Context, deps Dependencies, err error) error {
	if errors.Is(err, provideroauth.ErrApplicationNotFound) {
		return NewProblem(http.StatusNotFound, "not_found", "Calendar item not found.")
	}
	return calendarError(ctx, deps, err)
}

func registerSyncOAuthApplications(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	huma.Register(adminAPI, accountOperation("listSyncOAuthApplications", http.MethodGet, syncOAuthAppsPath, "List provider OAuth applications", adminTag), func(ctx context.Context, _ *struct{}) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			Items []SyncOAuthApplication `json:"items"`
		}
	}, error) {
		if _, err := requirePrincipal(ctx); err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		apps, err := oauthSvc.ListApplications(ctx)
		if err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		out := &struct {
			CacheControl string `header:"Cache-Control"`
			Body         struct {
				Items []SyncOAuthApplication `json:"items"`
			}
		}{CacheControl: privateCalendar}
		out.Body.Items = make([]SyncOAuthApplication, 0, len(apps))
		for _, app := range apps {
			out.Body.Items = append(out.Body.Items, oauthApplicationJSON(app))
		}
		return out, nil
	})

	create := accountOperation("createSyncOAuthApplication", http.MethodPost, syncOAuthAppsPath, "Add a provider OAuth application", adminTag)
	create.DefaultStatus = http.StatusCreated
	create.Errors = []int{http.StatusUnprocessableEntity}
	huma.Register(adminStepUpAPI, create, func(ctx context.Context, in *struct{ Body syncOAuthApplicationInput }) (*syncOAuthApplicationOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		app, err := oauthSvc.CreateApplication(ctx, p, toProviderOAuthInput(in.Body))
		if err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		resource := oauthApplicationJSON(app)
		return &syncOAuthApplicationOutput{ETag: resource.ETag, CacheControl: privateCalendar, Body: resource}, nil
	})

	update := accountOperation("updateSyncOAuthApplication", http.MethodPut, syncOAuthAppsPath+"/{id}", "Replace a provider OAuth application", adminTag)
	update.Errors = []int{http.StatusNotFound, http.StatusPreconditionFailed, http.StatusPreconditionRequired, http.StatusUnprocessableEntity}
	huma.Register(adminStepUpAPI, update, func(ctx context.Context, in *struct {
		CalendarConditional
		Body syncOAuthApplicationInput
	}) (*syncOAuthApplicationOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		app, err := oauthSvc.UpdateApplication(ctx, p, in.ID, in.IfMatch, toProviderOAuthInput(in.Body))
		if err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		resource := oauthApplicationJSON(app)
		return &syncOAuthApplicationOutput{ETag: resource.ETag, CacheControl: privateCalendar, Body: resource}, nil
	})

	remove := accountOperation("deleteSyncOAuthApplication", http.MethodDelete, syncOAuthAppsPath+"/{id}", "Remove a provider OAuth application", adminTag)
	remove.DefaultStatus = http.StatusNoContent
	remove.Errors = []int{http.StatusNotFound}
	huma.Register(adminStepUpAPI, remove, func(ctx context.Context, in *CalendarPath) (*struct{}, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		if err := oauthSvc.DeleteApplication(ctx, p, in.ID); err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		return nil, nil
	})
}

// RegisterSyncOAuthCompleter registers the Sync Connections callback completer
// on svc for provideroauth.PurposeSync.
func RegisterSyncOAuthCompleter(svc *provideroauth.Service, deps Dependencies) {
	if svc == nil {
		return
	}
	svc.RegisterCompleter(provideroauth.PurposeSync, syncOAuthCompleter{deps: deps})
}

type syncOAuthCompleter struct {
	deps Dependencies
}

func (c syncOAuthCompleter) FailureRedirect(reason string) string {
	return syncSettingsPage + "?" + url.Values{"oauth_error": {reason}}.Encode()
}

func (c syncOAuthCompleter) ExchangeScopes(_ provideroauth.Grant, app provideroauth.Application) ([]string, error) {
	if !provideroauth.EligibleForPurpose(provideroauth.PurposeSync, app.Provider) {
		return nil, provideroauth.ErrProviderIneligible
	}
	return strings.Fields(app.Scopes), nil
}

func (c syncOAuthCompleter) Complete(ctx context.Context, cb provideroauth.CompletedCallback) string {
	back := func(params url.Values) string { return syncSettingsPage + "?" + params.Encode() }
	fail := c.FailureRedirect

	store := c.deps.Store()
	authSvc := routeAuthService(c.deps)
	oauthSvc, err := availableProviderOAuth(c.deps)
	if store == nil || authSvc == nil || err != nil {
		return fail("unavailable")
	}

	if cb.Grant.ConnectionID != "" && cb.Application.Provider == providersync.ProviderGoogle {
		if reason := googleAccountChanged(ctx, c.deps, cb.Policy, cb.Application, cb.Grant, cb.Token.AccessToken); reason != "" {
			return fail(reason)
		}
	}

	credential := davCredentialFromToken(cb.Token)
	reauthorized := false
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authSvc.AuthorizeMutation(ctx, q, cb.Principal, false, false); err != nil {
			return err
		}
		if cb.Grant.ConnectionID == "" {
			return oauthSvc.CompleteGrantTx(ctx, q, provideroauth.PurposeSync, cb.Grant.WorkspaceID, cb.Principal.UserID, cb.Grant.ID, cb.Grant.StateHash, cb.Token)
		}
		if err := oauthSvc.ConsumePendingGrantTx(ctx, q, provideroauth.PurposeSync, cb.Grant.WorkspaceID, cb.Grant.ID, cb.Grant.StateHash); err != nil {
			return err
		}
		row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: cb.Grant.WorkspaceID, ID: cb.Grant.ConnectionID})
		if err != nil {
			return err
		}
		cipher, err := sealDAVCredential(ctx, c.deps, cb.Principal.UserID, row.ID, davCredentialPurpose, credential)
		if err != nil {
			return err
		}
		reauthorized = true
		label := cb.Application.Name
		if row.Kind == googleKind {
			label = row.AccountLabel // The next sync confirms the Google account.
		}
		if _, err := reauthorizedDAV(ctx, c.deps, q, row, cipher, sql.NullString{String: cb.Application.ID, Valid: true}, label, googleGrantReadOnly(row.Kind, credential)); err != nil {
			return err
		}
		if row.Kind != googleKind {
			return nil
		}
		// A sign-in that asked for Contacts is taken as granted until the
		// next sync, which it queues, says otherwise.
		return q.SetDAVContactsScopeMissing(ctx, sqlcgen.SetDAVContactsScopeMissingParams{
			ContactsScopeMissing: !googleAppAsksForContacts(cb.Application.Scopes), ConnectionID: row.ID,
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

func registerSyncOAuthFlow(root chi.Router, api huma.API, deps Dependencies) {
	if deps.ProviderOAuth != nil && deps.ProviderOAuth() != nil {
		RegisterSyncOAuthCompleter(deps.ProviderOAuth(), deps)
	}

	huma.Register(api, syncOperation("listSyncOAuthChoices", http.MethodGet, "/api/v1/sync/oauth-applications", "List the OAuth sign-in options an Admin configured"), func(ctx context.Context, _ *struct{}) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			Items []SyncOAuthChoice `json:"items"`
		}
	}, error) {
		if _, err := requirePrincipal(ctx); err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		apps, err := oauthSvc.ListApplicationsForPurpose(ctx, provideroauth.PurposeSync)
		if err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		out := &struct {
			CacheControl string `header:"Cache-Control"`
			Body         struct {
				Items []SyncOAuthChoice `json:"items"`
			}
		}{CacheControl: privateCalendar}
		out.Body.Items = make([]SyncOAuthChoice, 0, len(apps))
		for _, app := range apps {
			out.Body.Items = append(out.Body.Items, SyncOAuthChoice{ID: app.ID, Provider: app.Provider, Name: app.Name})
		}
		return out, nil
	})

	start := syncOperation("startSyncOAuth", http.MethodPost, "/api/v1/sync/oauth/authorizations", "Start a provider OAuth sign-in")
	start.DefaultStatus = http.StatusCreated
	huma.Register(api, start, func(ctx context.Context, in *struct {
		Body struct {
			ApplicationID string `json:"application_id" maxLength:"64"`
			ConnectionID  string `json:"connection_id,omitempty" maxLength:"64" doc:"Reauthorize this existing connection instead of starting a new one."`
		}
	}) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			AuthorizationURL string `json:"authorization_url"`
		}
	}, error) {
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		var authURL string
		_, err = calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (struct{}, error) {
			p, _ := requirePrincipal(ctx)
			app, err := oauthSvc.GetApplicationTx(ctx, q, in.Body.ApplicationID)
			if errors.Is(err, provideroauth.ErrApplicationNotFound) || (err == nil && !provideroauth.EligibleForPurpose(provideroauth.PurposeSync, app.Provider)) {
				return struct{}{}, NewProblem(422, "invalid_oauth_application", "Choose a configured sign-in option.")
			}
			if err != nil {
				return struct{}{}, err
			}
			if in.Body.ConnectionID != "" {
				row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: in.Body.ConnectionID})
				if err != nil {
					return struct{}{}, err
				}
				if row.AuthKind != authOAuth || row.Provider != app.Provider {
					return struct{}{}, NewProblem(409, "reauthorize_with_password", "This connection signs in with an app password.")
				}
				// A token from this application must belong to the connection's server.
				if server, err := oauthServer(app); err != nil || outbound.Origin(server) != row.Origin {
					return struct{}{}, NewProblem(409, "oauth_application_mismatch", "This sign-in option belongs to a different server.")
				}
			}
			res, err := oauthSvc.StartAuthorizationTx(ctx, q, provideroauth.StartRequest{
				Purpose:       provideroauth.PurposeSync,
				WorkspaceID:   workspace,
				UserID:        p.UserID,
				ApplicationID: app.ID,
				ConnectionID:  in.Body.ConnectionID,
			})
			if err != nil {
				switch {
				case errors.Is(err, provideroauth.ErrApplicationNotFound), errors.Is(err, provideroauth.ErrProviderIneligible):
					return struct{}{}, NewProblem(422, "invalid_oauth_application", "Choose a configured sign-in option.")
				case errors.Is(err, provideroauth.ErrSecretUnreadable):
					return struct{}{}, NewProblem(409, "oauth_application_unavailable", err.Error())
				default:
					return struct{}{}, err
				}
			}
			authURL = res.AuthorizationURL
			return struct{}{}, nil
		})
		if err != nil {
			return nil, err
		}
		out := &struct {
			CacheControl string `header:"Cache-Control"`
			Body         struct {
				AuthorizationURL string `json:"authorization_url"`
			}
		}{CacheControl: privateCalendar}
		out.Body.AuthorizationURL = authURL
		return out, nil
	})

	root.Get(syncOAuthCallbackPath, func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		fail := func(reason string) {
			http.Redirect(w, r, syncSettingsPage+"?"+url.Values{"oauth_error": {reason}}.Encode(), http.StatusFound)
		}
		authSvc := routeAuthService(deps)
		oauthSvc, err := availableProviderOAuth(deps)
		if authSvc == nil || err != nil {
			fail("unavailable")
			return
		}
		p, err := authSvc.AuthenticateSession(r.Context(), r)
		if err != nil || p == nil {
			http.Redirect(w, r, "/login", http.StatusFound)
			return
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		state := query.Get("state")
		if err != nil || !singleFormValues(query) || state == "" || len(state) > 128 {
			fail("invalid")
			return
		}
		redirect := oauthSvc.CompleteCallback(r.Context(), p, provideroauth.CallbackInput{
			State: state,
			Code:  query.Get("code"),
			Error: query.Get("error"),
		})
		http.Redirect(w, r, redirect, http.StatusFound)
	})
}

// googleAccountChanged checks that reauthorizing a Google connection signed in
// to the account it already follows. Google's account chooser lets a User pick
// another account, which would mix two accounts' Calendars in one connection.
// The account is known once a sync has named it after the primary calendar.
func googleAccountChanged(ctx context.Context, deps Dependencies, policy outbound.Policy,
	app provideroauth.Application, grant provideroauth.Grant, accessToken string) string {
	row, err := deps.Store().Queries().GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: grant.WorkspaceID, ID: grant.ConnectionID})
	if err != nil {
		return "expired"
	}
	if row.Kind != googleKind || row.LastSuccessAt == "" || !strings.Contains(row.AccountLabel, "@") {
		return ""
	}
	server, err := oauthServer(app)
	if err != nil {
		return "unavailable"
	}
	calendars, err := providersync.NewGoogleClient(policy, server, providersync.BearerToken(accessToken)).Calendars(ctx)
	if err != nil {
		return "unavailable"
	}
	for _, c := range calendars {
		if c.Primary {
			if c.ID == row.AccountLabel {
				return ""
			}
			break
		}
	}
	return "account"
}
