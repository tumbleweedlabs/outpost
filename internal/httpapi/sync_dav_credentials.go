package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

const (
	davKind              = "caldav"
	googleKind           = "google"
	davCredentialPurpose = "dav_connection_credentials"
	authBasic            = "basic"
	authOAuth            = "oauth"
	stateReauthorize     = "reauthorization_required"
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

func (c davCredential) oauthToken() provideroauth.Token {
	return provideroauth.Token{
		AccessToken:  c.AccessToken,
		RefreshToken: c.RefreshToken,
		TokenType:    c.TokenType,
		Expiry:       c.Expiry,
		Scope:        c.Scope,
	}
}

func davCredentialFromToken(tok provideroauth.Token) davCredential {
	return davCredential{
		AccessToken:  tok.AccessToken,
		RefreshToken: tok.RefreshToken,
		TokenType:    tok.TokenType,
		Expiry:       tok.Expiry,
		Scope:        tok.Scope,
	}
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
func oauthServer(app provideroauth.Application) (*url.URL, error) {
	if app.Provider == providersync.ProviderGoogle {
		return googleAPIBase(app.ServerURL)
	}
	return davServer(app.Provider, app.ServerURL)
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

// refreshDAVToken renews an expired or rejected access token via provideroauth
// without acquiring a refresh lock (DAV refresh locking is tracked separately).
// It returns providersync.ErrUnauthorized when the provider refuses the refresh
// token.
func refreshDAVToken(ctx context.Context, deps Dependencies, policy outbound.Policy, app provideroauth.Application, credential davCredential) (davCredential, error) {
	oauthSvc, err := availableProviderOAuth(deps)
	if err != nil {
		return credential, errors.New("Could not reach the OAuth provider to renew access.")
	}
	renewed, err := oauthSvc.RefreshToken(ctx, provideroauth.RefreshRequest{
		Purpose:       provideroauth.PurposeSync,
		ApplicationID: app.ID,
		Token:         credential.oauthToken(),
		Policy:        &policy,
	})
	if err != nil {
		switch {
		case errors.Is(err, provideroauth.ErrGrantRevoked):
			return credential, providersync.ErrUnauthorized
		case errors.Is(err, provideroauth.ErrSecretUnreadable):
			return credential, err
		default:
			return credential, errors.New("Could not reach the OAuth provider to renew access.")
		}
	}
	return davCredentialFromToken(renewed), nil
}

func davAuthorizer(kind string, credential davCredential) providersync.Authorizer {
	if kind == authOAuth {
		return providersync.BearerToken(credential.AccessToken)
	}
	return providersync.BasicAuth{Username: credential.Username, Password: credential.Password}
}
