package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

const (
	syncOAuthCallbackPath = mail.OAuthCallbackPath
	syncOAuthAppsPath     = "/api/v1/admin/sync/oauth-applications"
	syncOAuthGrantTTL     = 15 * time.Minute
	syncSettingsPage      = "/settings/sync-dav"
)

// OAuth applications are shared by every OAuth provider connector: Fastmail
// and generic DAV servers over CalDAV, Google over its Calendar API and Gmail,
// and Microsoft 365, which only Mail uses.
var oauthProviders = []string{providersync.ProviderFastmail, providersync.ProviderGeneric, providersync.ProviderGoogle, mail.OAuthProviderMicrosoft365}

// syncOAuthProvider reports whether Calendar and Address Book sync can sign in
// with an application for provider. Microsoft 365 applications are for Mail.
func syncOAuthProvider(provider string) bool { return provider != mail.OAuthProviderMicrosoft365 }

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

func oauthApplicationJSON(deps Dependencies, row sqlcgen.SyncOauthApplication) SyncOAuthApplication {
	redirect := syncOAuthCallbackPath
	if deps.Config != nil {
		if cfg := deps.Config(); cfg != nil {
			redirect = cfg.PublicURL + syncOAuthCallbackPath
		}
	}
	return SyncOAuthApplication{
		ID: row.ID, Provider: row.Provider, Name: row.Name, AuthorizationURL: row.AuthorizationUrl, TokenURL: row.TokenUrl,
		ClientID: row.ClientID, ClientSecretSet: row.ClientSecretCipher != "", Scopes: row.Scopes, ServerURL: row.ServerUrl,
		RedirectURI: redirect, ETag: calendarETag(row.ID, row.Revision),
	}
}

func validOAuthApplication(in syncOAuthApplicationInput) (syncOAuthApplicationInput, error) {
	if !slices.Contains(oauthProviders, in.Provider) {
		return in, NewProblem(422, "invalid_provider", "Choose Google, Microsoft 365, Fastmail, or another CalDAV server.")
	}
	in.Name, in.ClientID, in.Scopes = strings.TrimSpace(in.Name), strings.TrimSpace(in.ClientID), strings.Join(strings.Fields(in.Scopes), " ")
	if in.Name == "" || in.ClientID == "" {
		return in, NewProblem(422, "invalid_oauth_application", "Enter a name and client ID.")
	}
	// The browser visits the authorization URL; the Instance calls the token URL.
	authorize, err := url.Parse(strings.TrimSpace(in.AuthorizationURL))
	if err != nil || authorize.Scheme != "https" || authorize.Host == "" || authorize.User != nil || authorize.Fragment != "" {
		return in, NewProblem(422, "invalid_oauth_application", "Enter an HTTPS authorization URL.")
	}
	in.AuthorizationURL = authorize.String()
	// Plain HTTP stays available for DAV servers on an approved private origin.
	token, err := outbound.URL(strings.TrimSpace(in.TokenURL))
	if err != nil {
		return in, NewProblem(422, "invalid_oauth_application", "Enter a token URL that the Instance outbound policy allows.")
	}
	in.TokenURL = token.String()
	switch {
	case in.Provider == providersync.ProviderGoogle:
		if strings.TrimSpace(in.ServerURL) == "" {
			in.ServerURL = ""
			break
		}
		server, err := googleAPIBase(in.ServerURL)
		if err != nil {
			return in, err
		}
		in.ServerURL = server.String()
	case in.Provider == providersync.ProviderGeneric || strings.TrimSpace(in.ServerURL) != "":
		server, err := davServer(providersync.ProviderGeneric, in.ServerURL)
		if err != nil {
			return in, err
		}
		in.ServerURL = server.String()
	}
	if in.Provider != providersync.ProviderGeneric && in.Provider != providersync.ProviderGoogle {
		in.ServerURL = ""
	}
	return in, nil
}

func registerSyncOAuthApplications(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	huma.Register(adminAPI, accountOperation("listSyncOAuthApplications", http.MethodGet, syncOAuthAppsPath, "List provider OAuth applications", adminTag), func(ctx context.Context, _ *struct{}) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			Items []SyncOAuthApplication `json:"items"`
		}
	}, error) {
		store, _, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		rows, err := store.Queries().ListSyncOAuthApplications(ctx)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &struct {
			CacheControl string `header:"Cache-Control"`
			Body         struct {
				Items []SyncOAuthApplication `json:"items"`
			}
		}{CacheControl: privateCalendar}
		out.Body.Items = make([]SyncOAuthApplication, 0, len(rows))
		for _, row := range rows {
			out.Body.Items = append(out.Body.Items, oauthApplicationJSON(deps, row))
		}
		return out, nil
	})

	adminWrite := func(ctx context.Context, work func(context.Context, *sqlcgen.Queries) (*syncOAuthApplicationOutput, error)) (*syncOAuthApplicationOutput, error) {
		store, p, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		var out *syncOAuthApplicationOutput
		err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := accounts.AuthorizeMutation(ctx, q, p, true, true); err != nil {
				return err
			}
			out, err = work(ctx, q)
			return err
		})
		return out, calendarError(ctx, deps, err)
	}
	sealSecret := func(ctx context.Context, appID string, secret *string, current string) (string, error) {
		if secret == nil {
			return current, nil
		}
		if *secret == "" {
			return "", nil
		}
		return deps.Crypto().EncryptForInstance(ctx, appID, oauthClientSecretPurpose, []byte(*secret))
	}

	create := accountOperation("createSyncOAuthApplication", http.MethodPost, syncOAuthAppsPath, "Add a provider OAuth application", adminTag)
	create.DefaultStatus = http.StatusCreated
	create.Errors = []int{http.StatusUnprocessableEntity}
	huma.Register(adminStepUpAPI, create, func(ctx context.Context, in *struct{ Body syncOAuthApplicationInput }) (*syncOAuthApplicationOutput, error) {
		body, err := validOAuthApplication(in.Body)
		if err != nil {
			return nil, err
		}
		appID, err := id.New(id.PrefixOAuthApp)
		if err != nil {
			return nil, err
		}
		cipher, err := sealSecret(ctx, appID, body.ClientSecret, "")
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		return adminWrite(ctx, func(ctx context.Context, q *sqlcgen.Queries) (*syncOAuthApplicationOutput, error) {
			row, err := q.CreateSyncOAuthApplication(ctx, sqlcgen.CreateSyncOAuthApplicationParams{
				ID: appID, Provider: body.Provider, Name: body.Name, AuthorizationUrl: body.AuthorizationURL, TokenUrl: body.TokenURL,
				ClientID: body.ClientID, ClientSecretCipher: cipher, Scopes: body.Scopes, ServerUrl: body.ServerURL,
			})
			if err != nil {
				return nil, err
			}
			resource := oauthApplicationJSON(deps, row)
			return &syncOAuthApplicationOutput{ETag: resource.ETag, CacheControl: privateCalendar, Body: resource}, nil
		})
	})

	update := accountOperation("updateSyncOAuthApplication", http.MethodPut, syncOAuthAppsPath+"/{id}", "Replace a provider OAuth application", adminTag)
	update.Errors = []int{http.StatusNotFound, http.StatusPreconditionFailed, http.StatusPreconditionRequired, http.StatusUnprocessableEntity}
	huma.Register(adminStepUpAPI, update, func(ctx context.Context, in *struct {
		CalendarConditional
		Body syncOAuthApplicationInput
	}) (*syncOAuthApplicationOutput, error) {
		body, err := validOAuthApplication(in.Body)
		if err != nil {
			return nil, err
		}
		cipher := ""
		if body.ClientSecret != nil {
			if cipher, err = sealSecret(ctx, in.ID, body.ClientSecret, ""); err != nil {
				return nil, calendarError(ctx, deps, err)
			}
		}
		return adminWrite(ctx, func(ctx context.Context, q *sqlcgen.Queries) (*syncOAuthApplicationOutput, error) {
			current, err := q.GetSyncOAuthApplication(ctx, in.ID)
			if err != nil {
				return nil, err
			}
			if err := calendarMatch(in.IfMatch, calendarETag(current.ID, current.Revision)); err != nil {
				return nil, err
			}
			if current.Provider != body.Provider {
				return nil, NewProblem(422, "invalid_provider", "An OAuth application cannot change provider.")
			}
			if body.ClientSecret == nil {
				cipher = current.ClientSecretCipher
			}
			row, err := q.UpdateSyncOAuthApplication(ctx, sqlcgen.UpdateSyncOAuthApplicationParams{
				ID: current.ID, Name: body.Name, AuthorizationUrl: body.AuthorizationURL, TokenUrl: body.TokenURL,
				ClientID: body.ClientID, ClientSecretCipher: cipher, Scopes: body.Scopes, ServerUrl: body.ServerURL,
			})
			if err != nil {
				return nil, err
			}
			resource := oauthApplicationJSON(deps, row)
			return &syncOAuthApplicationOutput{ETag: resource.ETag, CacheControl: privateCalendar, Body: resource}, nil
		})
	})

	remove := accountOperation("deleteSyncOAuthApplication", http.MethodDelete, syncOAuthAppsPath+"/{id}", "Remove a provider OAuth application", adminTag)
	remove.DefaultStatus = http.StatusNoContent
	remove.Errors = []int{http.StatusNotFound}
	huma.Register(adminStepUpAPI, remove, func(ctx context.Context, in *CalendarPath) (*struct{}, error) {
		_, err := adminWrite(ctx, func(ctx context.Context, q *sqlcgen.Queries) (*syncOAuthApplicationOutput, error) {
			if _, err := q.GetSyncOAuthApplication(ctx, in.ID); err != nil {
				return nil, err
			}
			return nil, q.DeleteSyncOAuthApplication(ctx, in.ID)
		})
		return nil, err
	})
}

func oauthStateHash(state string) string {
	sum := sha256.Sum256([]byte(state))
	return hex.EncodeToString(sum[:])
}

func registerSyncOAuthFlow(root chi.Router, api huma.API, deps Dependencies) {
	huma.Register(api, syncOperation("listSyncOAuthChoices", http.MethodGet, "/api/v1/sync/oauth-applications", "List the OAuth sign-in options an Admin configured"), func(ctx context.Context, _ *struct{}) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			Items []SyncOAuthChoice `json:"items"`
		}
	}, error) {
		store, _, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		rows, err := store.Queries().ListSyncOAuthApplications(ctx)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &struct {
			CacheControl string `header:"Cache-Control"`
			Body         struct {
				Items []SyncOAuthChoice `json:"items"`
			}
		}{CacheControl: privateCalendar}
		out.Body.Items = make([]SyncOAuthChoice, 0, len(rows))
		for _, row := range rows {
			if !syncOAuthProvider(row.Provider) {
				continue
			}
			out.Body.Items = append(out.Body.Items, SyncOAuthChoice{ID: row.ID, Provider: row.Provider, Name: row.Name})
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
		state := make([]byte, 32)
		_, _ = rand.Read(state)
		stateText := base64.RawURLEncoding.EncodeToString(state)
		verifier := oauth2.GenerateVerifier()
		grantID, err := id.New(id.PrefixOAuthGrant)
		if err != nil {
			return nil, err
		}
		var authURL string
		_, err = calendarWrite(ctx, deps, func(ctx context.Context, q *sqlcgen.Queries, workspace string) (struct{}, error) {
			p, _ := requirePrincipal(ctx)
			app, err := q.GetSyncOAuthApplication(ctx, in.Body.ApplicationID)
			if errors.Is(err, sql.ErrNoRows) || (err == nil && !syncOAuthProvider(app.Provider)) {
				return struct{}{}, NewProblem(422, "invalid_oauth_application", "Choose a configured sign-in option.")
			}
			if err != nil {
				return struct{}{}, err
			}
			var connection sql.NullString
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
				connection = sql.NullString{String: row.ID, Valid: true}
			}
			cfg, err := oauthConfig(ctx, deps, app)
			if err != nil {
				return struct{}{}, NewProblem(409, "oauth_application_unavailable", err.Error())
			}
			cipher, err := deps.Crypto().EncryptWithExistingUserDEK(ctx, p.UserID, grantID, oauthGrantVerifierPurpose, []byte(verifier))
			if err != nil {
				return struct{}{}, err
			}
			if err := q.CreateSyncOAuthGrant(ctx, sqlcgen.CreateSyncOAuthGrantParams{
				ID: grantID, WorkspaceID: workspace, ApplicationID: app.ID, ConnectionID: connection,
				StateHash: oauthStateHash(stateText), VerifierCipher: cipher,
				ExpiresAt: deps.Clock.Now().Add(syncOAuthGrantTTL).UTC().Format(db.TimestampFormat),
			}); err != nil {
				return struct{}{}, err
			}
			options := []oauth2.AuthCodeOption{oauth2.AccessTypeOffline, oauth2.S256ChallengeOption(verifier)}
			if app.Provider == providersync.ProviderGoogle {
				// Google only returns a refresh token when the User is asked to consent.
				options = append(options, oauth2.SetAuthURLParam("prompt", "consent"))
			}
			authURL = cfg.AuthCodeURL(stateText, options...)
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
		back := func(params url.Values) { http.Redirect(w, r, syncSettingsPage+"?"+params.Encode(), http.StatusFound) }
		fail := func(reason string) { back(url.Values{"oauth_error": {reason}}) }
		svc := routeAuthService(deps)
		store := deps.Store()
		if svc == nil || store == nil {
			fail("unavailable")
			return
		}
		p, err := svc.AuthenticateSession(r.Context(), r)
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
		ctx := r.Context()
		var grant sqlcgen.SyncOauthGrant
		var app sqlcgen.SyncOauthApplication
		var settings sqlcgen.SyncProviderSetting
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := svc.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				return err
			}
			grant, err = q.GetSyncOAuthGrantByState(ctx, oauthStateHash(state))
			if err != nil {
				return err
			}
			if grant.WorkspaceID != p.WorkspaceID || grant.ExpiresAt <= davNow(deps) {
				return sql.ErrNoRows
			}
			app, err = q.GetSyncOAuthApplication(ctx, grant.ApplicationID)
			if err != nil {
				return err
			}
			settings, err = q.GetSyncProviderSettings(ctx)
			return err
		})
		if grant.Purpose == mailOAuthGrantPurpose {
			// A Mail Account sign-in shares this callback, so an Admin
			// registers one redirect URI per application.
			http.Redirect(w, r, completeMailOAuth(ctx, deps, p, grant, err, query), http.StatusFound)
			return
		}
		if err != nil {
			fail("expired")
			return
		}
		if query.Get("error") != "" || query.Get("code") == "" {
			fail("denied")
			return
		}
		verifier, err := deps.Crypto().DecryptForUser(ctx, p.UserID, grant.ID, oauthGrantVerifierPurpose, grant.VerifierCipher)
		if err != nil {
			fail("expired")
			return
		}
		cfg, err := oauthConfig(ctx, deps, app)
		policy, policyErr := providerPolicy(settings, deps.ProviderNetwork)
		if err != nil || policyErr != nil {
			fail("unavailable")
			return
		}
		token, err := cfg.Exchange(oauthContext(ctx, policy), query.Get("code"), oauth2.VerifierOption(string(verifier)))
		clear(verifier)
		if err != nil || token.AccessToken == "" {
			fail("exchange")
			return
		}
		if grant.ConnectionID.Valid && app.Provider == providersync.ProviderGoogle {
			if reason := googleAccountChanged(ctx, deps, policy, app, grant, token.AccessToken); reason != "" {
				fail(reason)
				return
			}
		}
		credential := credentialFromToken(token, cfg.Scopes, deps.Clock.Now())
		reauthorized := false
		err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := svc.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				return err
			}
			current, err := q.GetSyncOAuthGrant(ctx, sqlcgen.GetSyncOAuthGrantParams{WorkspaceID: grant.WorkspaceID, ID: grant.ID})
			if err != nil || current.StateHash != grant.StateHash {
				return sql.ErrNoRows // Used by a concurrent callback.
			}
			if !grant.ConnectionID.Valid {
				cipher, err := sealDAVCredential(ctx, deps, p.UserID, grant.ID, oauthGrantTokenPurpose, credential)
				if err != nil {
					return err
				}
				return q.CompleteSyncOAuthGrant(ctx, sqlcgen.CompleteSyncOAuthGrantParams{TokenCipher: cipher, WorkspaceID: grant.WorkspaceID, ID: grant.ID})
			}
			row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: grant.WorkspaceID, ID: grant.ConnectionID.String})
			if err != nil {
				return err
			}
			cipher, err := sealDAVCredential(ctx, deps, p.UserID, row.ID, davCredentialPurpose, credential)
			if err != nil {
				return err
			}
			if err := q.DeleteSyncOAuthGrant(ctx, sqlcgen.DeleteSyncOAuthGrantParams{WorkspaceID: grant.WorkspaceID, ID: grant.ID}); err != nil {
				return err
			}
			reauthorized = true
			label := app.Name
			if row.Kind == googleKind {
				label = row.AccountLabel // The next sync confirms the Google account.
			}
			if _, err := reauthorizedDAV(ctx, deps, q, row, cipher, sql.NullString{String: app.ID, Valid: true}, label, googleGrantReadOnly(row.Kind, credential)); err != nil {
				return err
			}
			if row.Kind != googleKind {
				return nil
			}
			// A sign-in that asked for Contacts is taken as granted until the
			// next sync, which it queues, says otherwise.
			return q.SetDAVContactsScopeMissing(ctx, sqlcgen.SetDAVContactsScopeMissingParams{
				ContactsScopeMissing: !googleAppAsksForContacts(app.Scopes), ConnectionID: row.ID,
			})
		})
		if err != nil {
			fail("expired")
			return
		}
		if reauthorized {
			back(url.Values{"reauthorized": {grant.ConnectionID.String}})
			return
		}
		back(url.Values{"oauth_grant": {grant.ID}, "provider": {app.Provider}})
	})
}

// googleAccountChanged checks that reauthorizing a Google connection signed in
// to the account it already follows. Google's account chooser lets a User pick
// another account, which would mix two accounts' Calendars in one connection.
// The account is known once a sync has named it after the primary calendar.
func googleAccountChanged(ctx context.Context, deps Dependencies, policy outbound.Policy,
	app sqlcgen.SyncOauthApplication, grant sqlcgen.SyncOauthGrant, accessToken string) string {
	row, err := deps.Store().Queries().GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: grant.WorkspaceID, ID: grant.ConnectionID.String})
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
