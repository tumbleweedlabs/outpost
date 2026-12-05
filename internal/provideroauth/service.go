// Package provideroauth owns Outpost's external Provider OAuth client flow for
// both Sync Connections (Google, Fastmail, generic CalDAV/CardDAV) and Mail
// Accounts (Gmail via Google, Microsoft 365). It is separate from Outpost's
// own OAuth 2.0 server in internal/auth.
//
// It owns OAuth application CRUD, purpose-scoped provider eligibility, PKCE
// authorization start, single-use grant storage and claim, SSRF-safe token
// exchange and refresh, a keyed refresh lock, and the per-purpose callback
// completer registry. Consumers keep encrypted token storage inside their own
// credential stores.
package provideroauth

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// CallbackPath is the one redirect URI path an Admin registers with an
	// external OAuth provider. Sync Connections and Mail Accounts share it.
	CallbackPath = "/api/v1/sync/oauth/callback"

	// External OAuth application provider identifiers stored in
	// sync_oauth_applications.provider.
	ProviderFastmail     = "fastmail"
	ProviderGeneric      = "generic"
	ProviderGoogle       = "google"
	ProviderMicrosoft365 = "microsoft365"

	// GrantTTL is how long a started authorization grant waits before expiring.
	GrantTTL = 15 * time.Minute

	// DefaultRenewMargin refreshes an access token this long before expiry so a
	// connection never presents a token about to lapse.
	DefaultRenewMargin = time.Minute

	// DefaultTokenTimeout bounds one HTTP request to a provider token endpoint.
	DefaultTokenTimeout = 10 * time.Second

	// Persisted AEAD purposes. These MUST remain byte-identical across releases
	// so existing Databases decrypt cleanly without migration.
	ClientSecretPurpose      = "sync_oauth_client_secret"
	SyncGrantVerifierPurpose = "sync_oauth_grant_verifier"
	SyncGrantTokenPurpose    = "sync_oauth_grant_token"
	MailGrantVerifierPurpose = "mail_oauth_grant_verifier"
	MailGrantTokenPurpose    = "mail_oauth_grant_token"
)

// Purpose identifies which subsystem started an external OAuth grant.
type Purpose string

const (
	PurposeSync Purpose = "sync"
	PurposeMail Purpose = "mail"
)

// VerifierPurpose returns the persisted AEAD purpose string for sealing a
// grant's PKCE verifier.
func (p Purpose) VerifierPurpose() (string, error) {
	switch p {
	case PurposeSync:
		return SyncGrantVerifierPurpose, nil
	case PurposeMail:
		return MailGrantVerifierPurpose, nil
	default:
		return "", fmt.Errorf("provideroauth: unknown purpose %q", p)
	}
}

// TokenPurpose returns the persisted AEAD purpose string for sealing a
// completed grant's token payload.
func (p Purpose) TokenPurpose() (string, error) {
	switch p {
	case PurposeSync:
		return SyncGrantTokenPurpose, nil
	case PurposeMail:
		return MailGrantTokenPurpose, nil
	default:
		return "", fmt.Errorf("provideroauth: unknown purpose %q", p)
	}
}

var allProviders = []string{
	ProviderFastmail,
	ProviderGeneric,
	ProviderGoogle,
	ProviderMicrosoft365,
}

// ValidProvider reports whether provider is a recognized external OAuth
// application provider.
func ValidProvider(provider string) bool {
	return slices.Contains(allProviders, provider)
}

// EligibleForPurpose reports whether an OAuth application for provider can be
// used for purpose. Microsoft 365 is Mail-only; Fastmail and generic DAV are
// Sync-only; Google serves both Sync and Mail.
func EligibleForPurpose(purpose Purpose, provider string) bool {
	switch purpose {
	case PurposeSync:
		return provider == ProviderFastmail || provider == ProviderGeneric || provider == ProviderGoogle
	case PurposeMail:
		return provider == ProviderGoogle || provider == ProviderMicrosoft365
	default:
		return false
	}
}

var (
	// ErrApplicationNotFound indicates the named OAuth application does not exist.
	ErrApplicationNotFound = errors.New("provideroauth: oauth application not found")
	// ErrProviderIneligible indicates the OAuth application's provider is not
	// allowed for the requested purpose (for example Microsoft 365 for Sync).
	ErrProviderIneligible = errors.New("provideroauth: provider is not eligible for purpose")
	// ErrRedirectURLRequired indicates PublicURL has no http(s) origin for
	// constructing the OAuth callback redirect URI.
	ErrRedirectURLRequired = errors.New("provideroauth: instance public URL is required for OAuth redirect")
	// ErrSecretUnreadable indicates an application's sealed client secret could
	// not be decrypted (for example after Master Key recovery).
	ErrSecretUnreadable = errors.New("The OAuth application secret could not be read. Ask an Admin to enter it again.")
	// ErrGrantExpired indicates a grant is missing, expired, already used,
	// belongs to another Workspace, or does not match the expected purpose.
	ErrGrantExpired = errors.New("provideroauth: oauth grant expired")
	// ErrGrantUnreadable indicates a completed grant's sealed token could not be
	// decrypted or decoded.
	ErrGrantUnreadable = errors.New("provideroauth: oauth grant token unreadable")
	// ErrProviderMismatch indicates a claimed grant belongs to a different
	// provider than requested.
	ErrProviderMismatch = errors.New("provideroauth: oauth grant belongs to another provider")
	// ErrGrantRevoked indicates the provider permanently refused the refresh
	// token (HTTP 4xx excluding 429 with error="invalid_grant"), or no refresh
	// token / application exists to renew with.
	ErrGrantRevoked = errors.New("provideroauth: oauth grant revoked")
	// ErrTokenRefreshFailed indicates a transient refresh failure (network
	// error, 5xx, 429 rate limit, non-revocation error, or empty access token).
	ErrTokenRefreshFailed = errors.New("provideroauth: oauth token refresh failed")
	// ErrEmptyAccessToken indicates a token endpoint succeeded without an access
	// token.
	ErrEmptyAccessToken = errors.New("provideroauth: provider returned no access token")
)

// AuthorizeMutationFunc rechecks authentication, Admin role, and Step-up
// Re-authentication inside the same SQLite transaction as a mutation or check.
type AuthorizeMutationFunc func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error

// Token is an external provider OAuth token returned by code exchange or token
// refresh. Its JSON representation is shared by Sync and Mail grants and Mail's
// stored OAuth credentials.
type Token struct {
	AccessToken  string    `json:"access_token"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	TokenType    string    `json:"token_type,omitempty"`
	Expiry       time.Time `json:"expiry,omitzero"`
	Scope        string    `json:"scope,omitempty"`
}

// ExpiresSoon reports whether the token is empty or expires within margin of
// now. A zero Expiry means the provider did not report a token lifetime.
func (t Token) ExpiresSoon(now time.Time, margin time.Duration) bool {
	return t.AccessToken == "" || (!t.Expiry.IsZero() && !now.Add(margin).Before(t.Expiry))
}

// TokenFromOAuth2 converts an oauth2.Token into a Token, timing its expiry on
// now (the Instance clock) rather than the wall clock and parsing form-encoded
// expires_in values when token.ExpiresIn is unset.
func TokenFromOAuth2(token *oauth2.Token, requested []string, now time.Time) Token {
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
	return Token{
		AccessToken:  token.AccessToken,
		RefreshToken: token.RefreshToken,
		TokenType:    token.Type(),
		Expiry:       expiry,
		Scope:        scope,
	}
}

// StateHash returns the hex SHA-256 hash stored for a pending grant's OAuth
// state parameter, so a leaked database row cannot complete a sign-in.
func StateHash(state string) string {
	sum := sha256.Sum256([]byte(state))
	return hex.EncodeToString(sum[:])
}

// Options configures a provideroauth Service.
type Options struct {
	Store             *db.Store
	Crypto            *crypto.Service
	Clock             clock.Clock
	Config            func() *config.Config
	Logger            *slog.Logger
	ProviderNetwork   outbound.Network
	AuthorizeMutation AuthorizeMutationFunc
	TokenTimeout      time.Duration
}

// Service owns external Provider OAuth application management, PKCE start,
// callback dispatch, grant storage/claim, SSRF-safe token exchange/refresh,
// and keyed refresh locking.
type Service struct {
	store           *db.Store
	crypto          *crypto.Service
	clock           clock.Clock
	config          func() *config.Config
	logger          *slog.Logger
	providerNetwork outbound.Network
	authorize       AuthorizeMutationFunc
	tokenTimeout    time.Duration

	completersMu sync.RWMutex
	completers   map[Purpose]Completer

	refreshLocks sync.Map // key string -> chan struct{}
}

// NewService constructs a provideroauth Service.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("provideroauth: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("provideroauth: crypto service is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	timeout := opts.TokenTimeout
	if timeout <= 0 {
		timeout = DefaultTokenTimeout
	}
	return &Service{
		store:           opts.Store,
		crypto:          opts.Crypto,
		clock:           clk,
		config:          opts.Config,
		logger:          logger,
		providerNetwork: opts.ProviderNetwork,
		authorize:       opts.AuthorizeMutation,
		tokenTimeout:    timeout,
		completers:      make(map[Purpose]Completer),
	}, nil
}

// RedirectURI returns the shared callback URL registered with external
// providers, prefixed with the Instance PublicURL when configured.
func (s *Service) RedirectURI() string {
	if s.config != nil {
		if cfg := s.config(); cfg != nil && cfg.PublicURL != "" {
			return strings.TrimRight(cfg.PublicURL, "/") + CallbackPath
		}
	}
	return CallbackPath
}

// RegisterCompleter registers the callback completer for purpose (PurposeSync
// or PurposeMail).
func (s *Service) RegisterCompleter(purpose Purpose, completer Completer) {
	if completer == nil {
		return
	}
	s.completersMu.Lock()
	s.completers[purpose] = completer
	s.completersMu.Unlock()
}

func (s *Service) lookupCompleter(purpose Purpose) (Completer, bool) {
	s.completersMu.RLock()
	c, ok := s.completers[purpose]
	s.completersMu.RUnlock()
	return c, ok
}

func (s *Service) authorizeMutation(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
	if p == nil || s.authorize == nil {
		return authctx.ErrUnauthenticated
	}
	return s.authorize(ctx, q, p, admin, stepUp)
}

// OutboundPolicy builds the SSRF-safe outbound policy from SQLite's approved
// private origins and the Service's ProviderNetwork hook.
func (s *Service) OutboundPolicy(ctx context.Context) (outbound.Policy, error) {
	row, err := s.store.Queries().GetSyncProviderSettings(ctx)
	if err != nil {
		return outbound.Policy{}, err
	}
	return s.policyFromSettings(row)
}

func (s *Service) policyFromSettings(settings sqlcgen.SyncProviderSetting) (outbound.Policy, error) {
	policy := outbound.Policy{Network: s.providerNetwork}
	if err := json.Unmarshal([]byte(settings.PrivateOriginsJson), &policy.PrivateOrigins); err != nil {
		return outbound.Policy{}, err
	}
	return policy, nil
}

func authStyleForPurpose(purpose Purpose) oauth2.AuthStyle {
	if purpose == PurposeSync {
		return oauth2.AuthStyleAutoDetect
	}
	return oauth2.AuthStyleInParams
}

func (s *Service) oauthConfig(ctx context.Context, purpose Purpose, app sqlcgen.SyncOauthApplication, scopes []string) (*oauth2.Config, error) {
	cfg := &oauth2.Config{
		ClientID: app.ClientID,
		Endpoint: oauth2.Endpoint{
			AuthURL:   app.AuthorizationUrl,
			TokenURL:  app.TokenUrl,
			AuthStyle: authStyleForPurpose(purpose),
		},
		Scopes: scopes,
	}
	if s.config != nil {
		if current := s.config(); current != nil && current.PublicURL != "" {
			cfg.RedirectURL = strings.TrimRight(current.PublicURL, "/") + CallbackPath
		}
	}
	if app.ClientSecretCipher != "" {
		secret, err := s.crypto.DecryptForInstance(ctx, app.ID, ClientSecretPurpose, app.ClientSecretCipher)
		if err != nil {
			return nil, ErrSecretUnreadable
		}
		cfg.ClientSecret = string(secret)
		clear(secret)
	}
	return cfg, nil
}
