package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

const (
	davKind                   = "caldav"
	googleKind                = "google"
	davCredentialPurpose      = "dav_connection_credentials"
	oauthGrantTokenPurpose    = "sync_oauth_grant_token"
	oauthGrantVerifierPurpose = "sync_oauth_grant_verifier"
	oauthClientSecretPurpose  = "sync_oauth_client_secret"
	authBasic                 = "basic"
	authOAuth                 = "oauth"
	stateReauthorize          = "reauthorization_required"
)

// davCredential is the sealed secret of one DAV Sync Connection. It never
// leaves the server.
type davCredential struct {
	Username     string    `json:"username,omitempty"`
	Password     string    `json:"password,omitempty"`
	AccessToken  string    `json:"access_token,omitempty"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	TokenType    string    `json:"token_type,omitempty"`
	Expiry       time.Time `json:"expiry,omitzero"`
	// Scope is what the User granted, as the provider reported it.
	Scope string `json:"scope,omitempty"`
}

func (c davCredential) token() *oauth2.Token {
	return &oauth2.Token{AccessToken: c.AccessToken, RefreshToken: c.RefreshToken, TokenType: c.TokenType, Expiry: c.Expiry}
}

// credentialFromToken keeps a token response, timing its expiry on now.
// requested is the scope Outpost asked for, which a provider that omits the
// granted scope gave in full. The oauth2 package times expiry on the wall
// clock, while renewal compares it with Dependencies.Clock; mixing the two
// renews a fresh token as already expired. A token without a lifetime keeps
// the package's expiry.
func credentialFromToken(token *oauth2.Token, requested []string, now time.Time) davCredential {
	scope, _ := token.Extra("scope").(string)
	if strings.TrimSpace(scope) == "" {
		scope = strings.Join(requested, " ")
	}
	expiry, seconds := token.Expiry, token.ExpiresIn
	if seconds == 0 {
		// A form-encoded response leaves ExpiresIn unset.
		seconds, _ = strconv.ParseInt(fmt.Sprint(token.Extra("expires_in")), 10, 64)
	}
	if seconds > 0 {
		expiry = now.Add(time.Duration(seconds) * time.Second)
	}
	return davCredential{AccessToken: token.AccessToken, RefreshToken: token.RefreshToken, TokenType: token.Type(), Expiry: expiry, Scope: scope}
}

// googleGrantReadOnly reports whether a Google sign-in only lets Outpost read.
func googleGrantReadOnly(kind string, credential davCredential) bool {
	return kind == googleKind && !providersync.GoogleGrantWrites(credential.Scope)
}

func sealDAVCredential(ctx context.Context, deps Dependencies, userID, recordID, purpose string, credential davCredential) (string, error) {
	data, err := json.Marshal(credential)
	if err != nil {
		return "", err
	}
	defer clear(data)
	return deps.Crypto().EncryptWithExistingUserDEK(ctx, userID, recordID, purpose, data)
}

func openDAVCredential(ctx context.Context, deps Dependencies, userID, recordID, purpose, cipher string) (davCredential, error) {
	var credential davCredential
	if cipher == "" {
		return credential, errors.New("no credentials")
	}
	data, err := deps.Crypto().DecryptForUser(ctx, userID, recordID, purpose, cipher)
	if err != nil {
		return credential, err
	}
	defer clear(data)
	return credential, json.Unmarshal(data, &credential)
}

// davServer resolves the discovery URL for a provider.
func davServer(provider, raw string) (*url.URL, error) {
	if preset, ok := providersync.Presets[provider]; ok {
		raw = preset.ServerURL
	} else if provider != providersync.ProviderGeneric {
		return nil, NewProblem(422, "invalid_provider", "Choose iCloud, Fastmail, or another CalDAV server.")
	}
	server, err := outbound.URL(strings.TrimSpace(raw))
	if err != nil {
		return nil, NewProblem(422, "invalid_server_url", err.Error())
	}
	return server, nil
}

// oauthServer is where tokens from an OAuth application may be used: the
// provider's CalDAV server, or the Google Calendar API.
func oauthServer(app sqlcgen.SyncOauthApplication) (*url.URL, error) {
	if app.Provider == providersync.ProviderGoogle {
		return googleAPIBase(app.ServerUrl)
	}
	return davServer(app.Provider, app.ServerUrl)
}

// googleAPIBase resolves the Calendar API address, which defaults to Google's.
func googleAPIBase(raw string) (*url.URL, error) {
	if strings.TrimSpace(raw) == "" {
		raw = providersync.GoogleAPI
	}
	server, err := outbound.URL(strings.TrimSpace(raw))
	if err != nil {
		return nil, NewProblem(422, "invalid_server_url", err.Error())
	}
	if server.RawQuery != "" || server.Fragment != "" {
		return nil, NewProblem(422, "invalid_server_url", "Enter the API address without a query.")
	}
	if !strings.HasSuffix(server.Path, "/") {
		server.Path += "/"
		server.RawPath = ""
	}
	return server, nil
}

func oauthConfig(ctx context.Context, deps Dependencies, app sqlcgen.SyncOauthApplication) (*oauth2.Config, error) {
	cfg := &oauth2.Config{
		ClientID: app.ClientID,
		Endpoint: oauth2.Endpoint{AuthURL: app.AuthorizationUrl, TokenURL: app.TokenUrl},
		Scopes:   strings.Fields(app.Scopes),
	}
	if deps.Config != nil {
		if current := deps.Config(); current != nil {
			cfg.RedirectURL = current.PublicURL + syncOAuthCallbackPath
		}
	}
	if app.ClientSecretCipher != "" {
		secret, err := deps.Crypto().DecryptForInstance(ctx, app.ID, oauthClientSecretPurpose, app.ClientSecretCipher)
		if err != nil {
			return nil, errors.New("The OAuth application secret could not be read. Ask an Admin to enter it again.")
		}
		cfg.ClientSecret = string(secret)
		clear(secret)
	}
	return cfg, nil
}

// oauthContext routes token requests through the Instance outbound policy.
func oauthContext(ctx context.Context, policy outbound.Policy) context.Context {
	return context.WithValue(ctx, oauth2.HTTPClient, policy.Client())
}

// refreshDAVToken renews an expired or rejected access token. It returns
// providersync.ErrUnauthorized when the provider refuses the refresh token.
func refreshDAVToken(ctx context.Context, deps Dependencies, policy outbound.Policy, app sqlcgen.SyncOauthApplication, credential davCredential) (davCredential, error) {
	if credential.RefreshToken == "" {
		return credential, providersync.ErrUnauthorized
	}
	cfg, err := oauthConfig(ctx, deps, app)
	if err != nil {
		return credential, err
	}
	expired := credential.token()
	expired.Expiry = time.Unix(1, 0)
	token, err := cfg.TokenSource(oauthContext(ctx, policy), expired).Token()
	if err != nil {
		var retrieve *oauth2.RetrieveError
		if errors.As(err, &retrieve) {
			return credential, providersync.ErrUnauthorized
		}
		return credential, errors.New("Could not reach the OAuth provider to renew access.")
	}
	renewed := credentialFromToken(token, nil, deps.Clock.Now())
	if renewed.RefreshToken == "" {
		renewed.RefreshToken = credential.RefreshToken
	}
	if _, reported := token.Extra("scope").(string); !reported {
		renewed.Scope = credential.Scope // A refresh keeps the granted scope.
	}
	return renewed, nil
}

func davAuthorizer(kind string, credential davCredential) providersync.Authorizer {
	if kind == authOAuth {
		return providersync.BearerToken(credential.AccessToken)
	}
	return providersync.BasicAuth{Username: credential.Username, Password: credential.Password}
}
