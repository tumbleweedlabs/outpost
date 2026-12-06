package syncconn

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

// Credential is the sealed secret of one provider Sync Connection. It never
// leaves the server. JSON field names MUST remain unchanged so persisted
// credentials decrypt identically across upgrades.
type Credential struct {
	Username     string    `json:"username,omitempty"`
	Password     string    `json:"password,omitempty"`
	AccessToken  string    `json:"access_token,omitempty"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	TokenType    string    `json:"token_type,omitempty"`
	Expiry       time.Time `json:"expiry,omitzero"`
	// Scope is what the User granted, as the provider reported it.
	Scope string `json:"scope,omitempty"`
}

// OAuthToken projects Credential onto provideroauth.Token.
func (c Credential) OAuthToken() provideroauth.Token {
	return provideroauth.Token{
		AccessToken:  c.AccessToken,
		RefreshToken: c.RefreshToken,
		TokenType:    c.TokenType,
		Expiry:       c.Expiry,
		Scope:        c.Scope,
	}
}

// CredentialFromToken constructs an OAuth Credential from provideroauth.Token.
func CredentialFromToken(tok provideroauth.Token) Credential {
	return Credential{
		AccessToken:  tok.AccessToken,
		RefreshToken: tok.RefreshToken,
		TokenType:    tok.TokenType,
		Expiry:       tok.Expiry,
		Scope:        tok.Scope,
	}
}

// GoogleGrantReadOnly reports whether a Google sign-in only lets Outpost read.
func GoogleGrantReadOnly(kind string, credential Credential) bool {
	return kind == KindGoogle && !providersync.GoogleGrantWrites(credential.Scope)
}

// GoogleAppAsksForContacts reports whether a Google sign-in option asks for a
// Contacts scope.
func GoogleAppAsksForContacts(scopes string) bool {
	return providersync.GoogleAsksForContacts(scopes)
}

// GoogleConnectionContactsAccess summarizes what Settings shows about a Google
// connection's contacts, from its sign-in option and its last sync.
func GoogleConnectionContactsAccess(kind, appScopes string, scopeMissing bool) string {
	switch {
	case kind != KindGoogle:
		return ""
	case !GoogleAppAsksForContacts(appScopes):
		return ContactsAdminRequired
	case scopeMissing:
		return ContactsSignInAgain
	}
	return ContactsAvailable
}

// Authorizer returns the providersync.Authorizer for authKind and credential.
func Authorizer(authKind string, credential Credential) providersync.Authorizer {
	if authKind == AuthOAuth {
		return providersync.BearerToken(credential.AccessToken)
	}
	return providersync.BasicAuth{Username: credential.Username, Password: credential.Password}
}

// DAVServer resolves the discovery URL for a CalDAV/CardDAV provider.
func DAVServer(provider, raw string) (*url.URL, error) {
	if preset, ok := providersync.Presets[provider]; ok {
		raw = preset.ServerURL
	} else if provider != providersync.ProviderGeneric {
		return nil, httpx.NewProblem(422, "invalid_provider", "Choose iCloud, Fastmail, or another CalDAV server.")
	}
	server, err := outbound.URL(strings.TrimSpace(raw))
	if err != nil {
		return nil, httpx.NewProblem(422, "invalid_server_url", err.Error())
	}
	return server, nil
}

// OAuthServer resolves where tokens from an OAuth application may be used:
// the provider's CalDAV server, or the Google Calendar API.
func OAuthServer(app provideroauth.Application) (*url.URL, error) {
	if app.Provider == providersync.ProviderGoogle {
		return GoogleAPIBase(app.ServerURL)
	}
	return DAVServer(app.Provider, app.ServerURL)
}

// GoogleAPIBase resolves the Google Calendar API address, defaulting to
// providersync.GoogleAPI.
func GoogleAPIBase(raw string) (*url.URL, error) {
	if strings.TrimSpace(raw) == "" {
		raw = providersync.GoogleAPI
	}
	server, err := outbound.URL(strings.TrimSpace(raw))
	if err != nil {
		return nil, httpx.NewProblem(422, "invalid_server_url", err.Error())
	}
	if server.RawQuery != "" || server.Fragment != "" {
		return nil, httpx.NewProblem(422, "invalid_server_url", "Enter the API address without a query.")
	}
	if !strings.HasSuffix(server.Path, "/") {
		server.Path += "/"
		server.RawPath = ""
	}
	return server, nil
}

// SealCredential encrypts credential with the User's DEK under purpose.
func (s *Service) SealCredential(ctx context.Context, userID, recordID, purpose string, credential Credential) (string, error) {
	data, err := json.Marshal(credential)
	if err != nil {
		return "", err
	}
	defer clear(data)
	return s.crypto.EncryptWithExistingUserDEK(ctx, userID, recordID, purpose, data)
}

// OpenCredential decrypts credential sealed under purpose.
func (s *Service) OpenCredential(ctx context.Context, userID, recordID, purpose, cipher string) (Credential, error) {
	var credential Credential
	if cipher == "" {
		return credential, errors.New("no credentials")
	}
	data, err := s.crypto.DecryptForUser(ctx, userID, recordID, purpose, cipher)
	if err != nil {
		return credential, err
	}
	defer clear(data)
	return credential, json.Unmarshal(data, &credential)
}

// refreshDAVToken renews an expired or rejected access token via provideroauth
// without acquiring a refresh lock (DAV refresh locking is tracked separately
// in #514). It returns providersync.ErrUnauthorized when the provider refuses
// the refresh token.
func (s *Service) refreshDAVToken(ctx context.Context, policy outbound.Policy, app provideroauth.Application, credential Credential) (Credential, error) {
	renewed, err := s.oauth.RefreshToken(ctx, provideroauth.RefreshRequest{
		Purpose:       provideroauth.PurposeSync,
		ApplicationID: app.ID,
		Token:         credential.OAuthToken(),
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
	return CredentialFromToken(renewed), nil
}

// saveRenewedDAVCredential stores a refreshed OAuth credential unless the
// connection was removed or its credentials were replaced meanwhile. It returns
// the stored cipher, or "" when nothing was saved.
func (s *Service) saveRenewedDAVCredential(ctx context.Context, row sqlcgen.GetDAVConnectionRow, credential Credential) (string, error) {
	cipher, err := s.SealCredential(ctx, row.UserID, row.ID, CredentialPurpose, credential)
	if err != nil {
		return "", err
	}
	saved := ""
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: row.WorkspaceID, ID: row.ID})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if fresh.CredentialCipher != row.CredentialCipher || fresh.AuthKind != AuthOAuth {
			return nil
		}
		if err := q.UpdateDAVCredentials(ctx, sqlcgen.UpdateDAVCredentialsParams{
			ConnectionID:       fresh.ID,
			WorkspaceID:        fresh.WorkspaceID,
			CredentialCipher:   cipher,
			OauthApplicationID: fresh.OauthApplicationID,
			AccountLabel:       fresh.AccountLabel,
			GrantReadOnly:      GoogleGrantReadOnly(fresh.Kind, credential),
		}); err != nil {
			return err
		}
		saved = cipher
		return nil
	})
	return saved, err
}

// Session holds one sync's provider credentials. A renewed OAuth token is saved
// at once, because providers that rotate refresh tokens revoke the old one;
// Cipher is the stored credential every write of the sync requires.
type Session struct {
	svc        *Service
	Row        sqlcgen.GetDAVConnectionRow
	Policy     outbound.Policy
	Server     *url.URL
	App        provideroauth.Application
	Credential Credential
	Cipher     string
	renewed    bool
	// GoogleData caches per-run Google account info across pushes (used by
	// Google sync until #501 moves it inside syncconn).
	GoogleData any
}

// OpenSession decrypts row's credentials, resolves the outbound policy and
// OAuth application (renewing an expiring access token if needed), and returns
// a Session ready for provider requests.
func (s *Service) OpenSession(ctx context.Context, settings sqlcgen.SyncProviderSetting, row sqlcgen.GetDAVConnectionRow) (*Session, error) {
	sess := &Session{svc: s, Row: row, Cipher: row.CredentialCipher}
	credential, err := s.OpenCredential(ctx, row.UserID, row.ID, CredentialPurpose, row.CredentialCipher)
	if err != nil {
		return sess, providersync.ErrUnauthorized
	}
	sess.Credential = credential
	if sess.Server, err = outbound.URL(row.ServerUrl); err != nil {
		return sess, err
	}
	if sess.Policy, err = calendar.ProviderPolicy(settings, s.providerNetwork); err != nil {
		return sess, errors.New("The Instance outbound policy is unavailable.")
	}
	if row.AuthKind == AuthOAuth {
		if !row.OauthApplicationID.Valid {
			return sess, providersync.ErrUnauthorized
		}
		if sess.App, err = s.oauth.GetApplication(ctx, row.OauthApplicationID.String); err != nil {
			if errors.Is(err, provideroauth.ErrApplicationNotFound) {
				return sess, providersync.ErrUnauthorized
			}
			return sess, err
		}
		if credential.OAuthToken().ExpiresSoon(s.clock.Now(), oauthRenewMargin) {
			if err := sess.renew(ctx); err != nil {
				return sess, err
			}
		}
	}
	return sess, nil
}

func (s *Session) renew(ctx context.Context) error {
	renewed, err := s.svc.refreshDAVToken(ctx, s.Policy, s.App, s.Credential)
	if err != nil {
		return err
	}
	s.Credential, s.renewed = renewed, true
	row := s.Row
	row.CredentialCipher = s.Cipher
	saved, err := s.svc.saveRenewedDAVCredential(ctx, row, renewed)
	if err != nil {
		return err
	}
	if saved != "" {
		s.Cipher = saved
	}
	return nil
}

// Do runs CalDAV/CardDAV provider requests, renewing an OAuth access token the
// provider revoked before its expiry once.
func (s *Session) Do(ctx context.Context, fn func(*providersync.DAVClient) error) error {
	return s.retry(ctx, func() error {
		return fn(providersync.NewDAVClient(s.Policy, providersync.ScopeFor(s.Row.Provider, s.Server), Authorizer(s.Row.AuthKind, s.Credential)))
	})
}

// DoGoogle runs Google API requests, renewing an OAuth access token the
// provider revoked before its expiry once.
func (s *Session) DoGoogle(ctx context.Context, fn func(*providersync.GoogleClient) error) error {
	return s.retry(ctx, func() error {
		return fn(providersync.NewGoogleClient(s.Policy, s.Server, Authorizer(s.Row.AuthKind, s.Credential)))
	})
}

func (s *Session) retry(ctx context.Context, attempt func() error) error {
	err := attempt()
	if errors.Is(err, providersync.ErrUnauthorized) && s.Row.AuthKind == AuthOAuth && !s.renewed {
		if err := s.renew(ctx); err != nil {
			return err
		}
		err = attempt()
	}
	return err
}
