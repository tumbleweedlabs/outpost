package provideroauth

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"strings"

	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const defaultFailurePage = "/settings/sync-dav"

// Grant is the domain view of a pending or completed external OAuth grant.
type Grant struct {
	ID            string
	WorkspaceID   string
	ApplicationID string
	Purpose       Purpose
	StateHash     string
	ConnectionID  string
	MailProvider  string
	MailAccountID string
	ExpiresAt     string
}

func toGrant(row sqlcgen.SyncOauthGrant) Grant {
	return Grant{
		ID:            row.ID,
		WorkspaceID:   row.WorkspaceID,
		ApplicationID: row.ApplicationID,
		Purpose:       Purpose(row.Purpose),
		StateHash:     row.StateHash,
		ConnectionID:  row.ConnectionID.String,
		MailProvider:  row.MailProvider,
		MailAccountID: row.MailAccountID.String,
		ExpiresAt:     row.ExpiresAt,
	}
}

// StartRequest configures a PKCE authorization start for Sync or Mail.
type StartRequest struct {
	Purpose       Purpose
	WorkspaceID   string
	UserID        string
	ApplicationID string
	// Scopes overrides the application's configured scopes when non-empty.
	Scopes []string
	// ConnectionID links a PurposeSync grant to an existing Sync Connection for
	// reauthorization.
	ConnectionID string
	// MailProvider and MailAccountID link a PurposeMail grant to a Mail
	// provider and optional Reconnect account.
	MailProvider  string
	MailAccountID string
	// LoginHint optionally sets the provider login_hint query parameter (up to
	// 320 characters).
	LoginHint string
	// RequireAbsoluteRedirect rejects starting when RedirectURI has no http(s)
	// scheme.
	RequireAbsoluteRedirect bool
	// BeforeWrite optionally runs inside StartAuthorization's WriteTx before
	// inserting the grant row (ignored by StartAuthorizationTx).
	BeforeWrite func(ctx context.Context, q *sqlcgen.Queries) error
}

// StartResult is returned when a PKCE authorization flow has been persisted.
type StartResult struct {
	GrantID          string
	AuthorizationURL string
	Application      Application
}

// StartAuthorization creates a pending PKCE OAuth grant in its own write
// transaction and returns the provider authorization URL.
func (s *Service) StartAuthorization(ctx context.Context, req StartRequest) (StartResult, error) {
	verifierPurpose, err := req.Purpose.VerifierPurpose()
	if err != nil {
		return StartResult{}, err
	}
	appRow, cfg, err := s.prepareStart(ctx, s.store.Queries(), req)
	if err != nil {
		return StartResult{}, err
	}
	state, verifier, grantID, verifierCipher, err := s.generateGrantSecrets(ctx, req.UserID, verifierPurpose)
	if err != nil {
		return StartResult{}, err
	}
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if req.BeforeWrite != nil {
			if err := req.BeforeWrite(ctx, q); err != nil {
				return err
			}
		}
		return s.insertGrantTx(ctx, q, req, grantID, appRow.ID, StateHash(state), verifierCipher)
	})
	if err != nil {
		return StartResult{}, err
	}
	return StartResult{
		GrantID:          grantID,
		AuthorizationURL: buildAuthCodeURL(cfg, appRow.Provider, state, verifier, req.LoginHint),
		Application:      s.toApplication(appRow),
	}, nil
}

// StartAuthorizationTx creates a pending PKCE OAuth grant inside the caller's
// write transaction and returns the provider authorization URL.
func (s *Service) StartAuthorizationTx(ctx context.Context, q *sqlcgen.Queries, req StartRequest) (StartResult, error) {
	verifierPurpose, err := req.Purpose.VerifierPurpose()
	if err != nil {
		return StartResult{}, err
	}
	appRow, cfg, err := s.prepareStart(ctx, q, req)
	if err != nil {
		return StartResult{}, err
	}
	state, verifier, grantID, verifierCipher, err := s.generateGrantSecrets(ctx, req.UserID, verifierPurpose)
	if err != nil {
		return StartResult{}, err
	}
	if err := s.insertGrantTx(ctx, q, req, grantID, appRow.ID, StateHash(state), verifierCipher); err != nil {
		return StartResult{}, err
	}
	return StartResult{
		GrantID:          grantID,
		AuthorizationURL: buildAuthCodeURL(cfg, appRow.Provider, state, verifier, req.LoginHint),
		Application:      s.toApplication(appRow),
	}, nil
}

func (s *Service) prepareStart(ctx context.Context, q *sqlcgen.Queries, req StartRequest) (sqlcgen.SyncOauthApplication, *oauth2.Config, error) {
	appRow, err := q.GetSyncOAuthApplication(ctx, req.ApplicationID)
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.SyncOauthApplication{}, nil, ErrApplicationNotFound
	}
	if err != nil {
		return sqlcgen.SyncOauthApplication{}, nil, err
	}
	if !EligibleForPurpose(req.Purpose, appRow.Provider) {
		return sqlcgen.SyncOauthApplication{}, nil, ErrProviderIneligible
	}
	scopes := req.Scopes
	if len(scopes) == 0 {
		scopes = strings.Fields(appRow.Scopes)
	}
	cfg, err := s.oauthConfig(ctx, req.Purpose, appRow, scopes)
	if err != nil {
		return sqlcgen.SyncOauthApplication{}, nil, err
	}
	if req.RequireAbsoluteRedirect && (cfg.RedirectURL == "" || !strings.HasPrefix(cfg.RedirectURL, "http")) {
		return sqlcgen.SyncOauthApplication{}, nil, ErrRedirectURLRequired
	}
	return appRow, cfg, nil
}

func (s *Service) generateGrantSecrets(ctx context.Context, userID, verifierPurpose string) (state, verifier, grantID, verifierCipher string, err error) {
	stateBytes := make([]byte, 32)
	if _, err = rand.Read(stateBytes); err != nil {
		return "", "", "", "", err
	}
	state = base64.RawURLEncoding.EncodeToString(stateBytes)
	verifier = oauth2.GenerateVerifier()
	grantID, err = id.New(id.PrefixOAuthGrant)
	if err != nil {
		return "", "", "", "", err
	}
	verifierCipher, err = s.crypto.EncryptWithExistingUserDEK(ctx, userID, grantID, verifierPurpose, []byte(verifier))
	if err != nil {
		return "", "", "", "", err
	}
	return state, verifier, grantID, verifierCipher, nil
}

func (s *Service) insertGrantTx(ctx context.Context, q *sqlcgen.Queries, req StartRequest, grantID, appID, stateHash, verifierCipher string) error {
	expiresAt := db.FormatTime(s.clock.Now().Add(GrantTTL).UTC())
	switch req.Purpose {
	case PurposeSync:
		var conn sql.NullString
		if req.ConnectionID != "" {
			conn = sql.NullString{String: req.ConnectionID, Valid: true}
		}
		return q.CreateSyncOAuthGrant(ctx, sqlcgen.CreateSyncOAuthGrantParams{
			ID:             grantID,
			WorkspaceID:    req.WorkspaceID,
			ApplicationID:  appID,
			ConnectionID:   conn,
			StateHash:      stateHash,
			VerifierCipher: verifierCipher,
			ExpiresAt:      expiresAt,
		})
	case PurposeMail:
		var account sql.NullString
		if req.MailAccountID != "" {
			account = sql.NullString{String: req.MailAccountID, Valid: true}
		}
		return q.CreateMailOAuthGrant(ctx, sqlcgen.CreateMailOAuthGrantParams{
			ID:             grantID,
			WorkspaceID:    req.WorkspaceID,
			ApplicationID:  appID,
			MailProvider:   req.MailProvider,
			MailAccountID:  account,
			StateHash:      stateHash,
			VerifierCipher: verifierCipher,
			ExpiresAt:      expiresAt,
		})
	default:
		return ErrGrantExpired
	}
}

func buildAuthCodeURL(cfg *oauth2.Config, provider, state, verifier, loginHint string) string {
	options := []oauth2.AuthCodeOption{oauth2.AccessTypeOffline, oauth2.S256ChallengeOption(verifier)}
	if provider == ProviderGoogle {
		// Google returns a refresh token only when the User is asked to consent.
		options = append(options, oauth2.SetAuthURLParam("prompt", "consent"))
	}
	if hint := strings.TrimSpace(loginHint); hint != "" && len(hint) <= 320 {
		options = append(options, oauth2.SetAuthURLParam("login_hint", hint))
	}
	return cfg.AuthCodeURL(state, options...)
}

// CallbackInput carries the validated query fields from GET /api/v1/sync/oauth/callback.
type CallbackInput struct {
	State string
	Code  string
	Error string
}

// CompletedCallback is handed to a registered per-purpose Completer once the
// callback has verified the session, Workspace ownership, grant expiry,
// provider eligibility, and exchanged the authorization code for a Token.
type CompletedCallback struct {
	Principal   *authctx.Principal
	Grant       Grant
	Application Application
	Token       Token
	Policy      outbound.Policy
}

// Completer implements the purpose-specific finishing steps for a provider
// OAuth callback (registered once per Purpose: sync and mail).
type Completer interface {
	// FailureRedirect returns the Settings URL to redirect the browser to on error.
	FailureRedirect(reason string) string
	// ExchangeScopes validates the application for grant and returns the OAuth
	// scopes requested during code exchange.
	ExchangeScopes(grant Grant, app Application) ([]string, error)
	// Complete performs the domain completion action (saving the completed grant
	// or reauthorizing/reconnecting an existing account) and returns the redirect
	// URL.
	Complete(ctx context.Context, cb CompletedCallback) string
}

func (s *Service) defaultFailureRedirect(reason string) string {
	if c, ok := s.lookupCompleter(PurposeSync); ok {
		return c.FailureRedirect(reason)
	}
	return defaultFailurePage + "?" + url.Values{"oauth_error": {reason}}.Encode()
}

// CompleteCallback verifies the pending grant for the authenticated principal,
// exchanges the provider's authorization code for a token through the SSRF-safe
// outbound policy, and dispatches to the registered per-purpose Completer.
// It always returns the redirect URL to send the browser to.
func (s *Service) CompleteCallback(ctx context.Context, p *authctx.Principal, in CallbackInput) string {
	var (
		grantRow sqlcgen.SyncOauthGrant
		appRow   sqlcgen.SyncOauthApplication
		settings sqlcgen.SyncProviderSetting
	)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	lookupErr := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		var err error
		grantRow, err = q.GetSyncOAuthGrantByState(ctx, StateHash(in.State))
		if err != nil {
			return err
		}
		if grantRow.WorkspaceID != p.WorkspaceID || grantRow.ExpiresAt <= nowStr {
			return sql.ErrNoRows
		}
		appRow, err = q.GetSyncOAuthApplication(ctx, grantRow.ApplicationID)
		if err != nil {
			return err
		}
		settings, err = q.GetSyncProviderSettings(ctx)
		return err
	})

	purpose := Purpose(grantRow.Purpose)
	completer, hasCompleter := s.lookupCompleter(purpose)
	fail := func(reason string) string {
		if hasCompleter {
			return completer.FailureRedirect(reason)
		}
		return s.defaultFailureRedirect(reason)
	}

	if lookupErr != nil || !hasCompleter {
		return fail("expired")
	}

	grant := toGrant(grantRow)
	if in.Error != "" || in.Code == "" {
		s.DeleteGrant(ctx, purpose, grant.WorkspaceID, grant.ID)
		return fail("denied")
	}

	if !EligibleForPurpose(purpose, appRow.Provider) {
		return fail("unavailable")
	}
	app := s.toApplication(appRow)
	scopes, err := completer.ExchangeScopes(grant, app)
	if err != nil {
		return fail("unavailable")
	}

	verifierPurpose, err := purpose.VerifierPurpose()
	if err != nil {
		return fail("expired")
	}
	verifier, err := s.crypto.DecryptForUser(ctx, p.UserID, grant.ID, verifierPurpose, grantRow.VerifierCipher)
	if err != nil {
		return fail("expired")
	}
	defer clear(verifier)

	cfg, err := s.oauthConfig(ctx, purpose, appRow, scopes)
	policy, policyErr := s.policyFromSettings(settings)
	if err != nil || policyErr != nil {
		return fail("unavailable")
	}

	exchangeCtx, cancel := context.WithTimeout(ctx, s.tokenTimeout)
	defer cancel()
	httpCtx := context.WithValue(exchangeCtx, oauth2.HTTPClient, policy.Client())
	issued, err := cfg.Exchange(httpCtx, in.Code, oauth2.VerifierOption(string(verifier)))
	clear(verifier)
	if err != nil || issued.AccessToken == "" {
		// The response body may echo the code or secrets, so only the fact is logged.
		s.logger.Warn("provideroauth: authorization code exchange failed", "purpose", purpose, "grant_id", grant.ID)
		return fail("exchange")
	}
	token := TokenFromOAuth2(issued, scopes, s.clock.Now())

	return completer.Complete(ctx, CompletedCallback{
		Principal:   p,
		Grant:       grant,
		Application: app,
		Token:       token,
		Policy:      policy,
	})
}

// SealGrantToken encrypts token for storage on a completed grant using the
// purpose-keyed AEAD purpose string.
func (s *Service) SealGrantToken(ctx context.Context, purpose Purpose, userID, grantID string, token Token) (string, error) {
	tokenPurpose, err := purpose.TokenPurpose()
	if err != nil {
		return "", err
	}
	raw, err := json.Marshal(token)
	if err != nil {
		return "", err
	}
	defer clear(raw)
	return s.crypto.EncryptWithExistingUserDEK(ctx, userID, grantID, tokenPurpose, raw)
}

// CompleteGrant seals token onto grantID and atomically retires stateHash in
// its own write transaction. Returns ErrGrantExpired if the grant was already
// consumed or retired by a concurrent callback.
func (s *Service) CompleteGrant(ctx context.Context, purpose Purpose, workspaceID, userID, grantID, stateHash string, token Token) error {
	sealed, err := s.SealGrantToken(ctx, purpose, userID, grantID, token)
	if err != nil {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return s.completeGrantCipherTx(ctx, q, purpose, workspaceID, grantID, stateHash, sealed)
	})
}

// CompleteGrantTx seals token onto grantID and retires stateHash inside the
// caller's write transaction. Returns ErrGrantExpired if the grant was already
// consumed or retired.
func (s *Service) CompleteGrantTx(ctx context.Context, q *sqlcgen.Queries, purpose Purpose, workspaceID, userID, grantID, stateHash string, token Token) error {
	sealed, err := s.SealGrantToken(ctx, purpose, userID, grantID, token)
	if err != nil {
		return err
	}
	return s.completeGrantCipherTx(ctx, q, purpose, workspaceID, grantID, stateHash, sealed)
}

// RetireGrantState atomically marks a pending grant's state as used without
// storing a token cipher, preventing callback replay while an existing account
// is being reconnected. Returns ErrGrantExpired if already retired.
func (s *Service) RetireGrantState(ctx context.Context, purpose Purpose, workspaceID, grantID, stateHash string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return s.completeGrantCipherTx(ctx, q, purpose, workspaceID, grantID, stateHash, "")
	})
}

func (s *Service) completeGrantCipherTx(ctx context.Context, q *sqlcgen.Queries, purpose Purpose, workspaceID, grantID, stateHash, cipher string) error {
	switch purpose {
	case PurposeSync:
		current, err := q.GetSyncOAuthGrant(ctx, sqlcgen.GetSyncOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		if err != nil || current.StateHash != stateHash {
			return ErrGrantExpired
		}
		return q.CompleteSyncOAuthGrant(ctx, sqlcgen.CompleteSyncOAuthGrantParams{
			TokenCipher: cipher,
			WorkspaceID: workspaceID,
			ID:          grantID,
		})
	case PurposeMail:
		n, err := q.CompleteMailOAuthGrant(ctx, sqlcgen.CompleteMailOAuthGrantParams{
			TokenCipher: cipher,
			WorkspaceID: workspaceID,
			ID:          grantID,
			StateHash:   stateHash,
		})
		if err != nil {
			return err
		}
		if n != 1 {
			return ErrGrantExpired
		}
		return nil
	default:
		return ErrGrantExpired
	}
}

// DeleteGrant removes a finished or abandoned grant in its own write
// transaction. Failures are ignored because leftover grants expire naturally.
func (s *Service) DeleteGrant(ctx context.Context, purpose Purpose, workspaceID, grantID string) {
	_ = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return s.DeleteGrantTx(ctx, q, purpose, workspaceID, grantID)
	})
}

// DeleteGrantTx removes a grant inside the caller's write transaction.
func (s *Service) DeleteGrantTx(ctx context.Context, q *sqlcgen.Queries, purpose Purpose, workspaceID, grantID string) error {
	switch purpose {
	case PurposeSync:
		return q.DeleteSyncOAuthGrant(ctx, sqlcgen.DeleteSyncOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
	case PurposeMail:
		_, err := q.DeleteMailOAuthGrant(ctx, sqlcgen.DeleteMailOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		return err
	default:
		return ErrGrantExpired
	}
}

// ConsumePendingGrantTx verifies inside the caller's write transaction that a
// pending grant still holds stateHash and deletes it, preventing concurrent
// callbacks from replaying the same authorization response.
func (s *Service) ConsumePendingGrantTx(ctx context.Context, q *sqlcgen.Queries, purpose Purpose, workspaceID, grantID, stateHash string) error {
	switch purpose {
	case PurposeSync:
		current, err := q.GetSyncOAuthGrant(ctx, sqlcgen.GetSyncOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		if err != nil || current.StateHash != stateHash {
			return ErrGrantExpired
		}
		return q.DeleteSyncOAuthGrant(ctx, sqlcgen.DeleteSyncOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
	case PurposeMail:
		current, err := q.GetMailOAuthGrant(ctx, sqlcgen.GetMailOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		if err != nil || current.StateHash != stateHash {
			return ErrGrantExpired
		}
		n, err := q.DeleteMailOAuthGrant(ctx, sqlcgen.DeleteMailOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrGrantExpired
		}
		return nil
	default:
		return ErrGrantExpired
	}
}

// ClaimRequest identifies a completed OAuth grant to read before saving a new
// connection or Mail Account.
type ClaimRequest struct {
	Purpose      Purpose
	WorkspaceID  string
	UserID       string
	GrantID      string
	Provider     string
	MailProvider string
}

// ClaimedGrant contains the decrypted token and metadata of a completed grant.
type ClaimedGrant struct {
	Grant       Grant
	Application Application
	Token       Token
}

// ClaimGrant verifies and decrypts a completed grant without deleting it; the
// caller deletes it inside the write transaction that creates the connection
// or Mail Account via ConsumeGrantTx.
func (s *Service) ClaimGrant(ctx context.Context, q *sqlcgen.Queries, req ClaimRequest) (ClaimedGrant, error) {
	if q == nil {
		q = s.store.Queries()
	}
	tokenPurpose, err := req.Purpose.TokenPurpose()
	if err != nil || !id.IsValid(id.PrefixOAuthGrant, req.GrantID) {
		return ClaimedGrant{}, ErrGrantExpired
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var grantRow sqlcgen.SyncOauthGrant
	switch req.Purpose {
	case PurposeSync:
		grantRow, err = q.GetSyncOAuthGrant(ctx, sqlcgen.GetSyncOAuthGrantParams{WorkspaceID: req.WorkspaceID, ID: req.GrantID})
		if errors.Is(err, sql.ErrNoRows) {
			return ClaimedGrant{}, ErrGrantExpired
		}
		if err != nil {
			return ClaimedGrant{}, err
		}
		if grantRow.TokenCipher == "" || grantRow.ConnectionID.Valid || grantRow.ExpiresAt <= nowStr {
			return ClaimedGrant{}, ErrGrantExpired
		}
	case PurposeMail:
		grantRow, err = q.GetMailOAuthGrant(ctx, sqlcgen.GetMailOAuthGrantParams{WorkspaceID: req.WorkspaceID, ID: req.GrantID})
		if errors.Is(err, sql.ErrNoRows) {
			return ClaimedGrant{}, ErrGrantExpired
		}
		if err != nil {
			return ClaimedGrant{}, err
		}
		if grantRow.TokenCipher == "" || grantRow.MailAccountID.Valid || grantRow.ExpiresAt <= nowStr {
			return ClaimedGrant{}, ErrGrantExpired
		}
		if req.MailProvider != "" && grantRow.MailProvider != req.MailProvider {
			return ClaimedGrant{}, ErrGrantExpired
		}
	default:
		return ClaimedGrant{}, ErrGrantExpired
	}

	appRow, err := q.GetSyncOAuthApplication(ctx, grantRow.ApplicationID)
	if errors.Is(err, sql.ErrNoRows) {
		return ClaimedGrant{}, ErrGrantExpired
	}
	if err != nil {
		return ClaimedGrant{}, err
	}
	if req.Provider != "" && appRow.Provider != req.Provider {
		return ClaimedGrant{}, ErrProviderMismatch
	}

	raw, err := s.crypto.DecryptForUser(ctx, req.UserID, grantRow.ID, tokenPurpose, grantRow.TokenCipher)
	if err != nil {
		return ClaimedGrant{}, ErrGrantUnreadable
	}
	defer clear(raw)
	var token Token
	if err := json.Unmarshal(raw, &token); err != nil || token.AccessToken == "" {
		return ClaimedGrant{}, ErrGrantUnreadable
	}
	return ClaimedGrant{
		Grant:       toGrant(grantRow),
		Application: s.toApplication(appRow),
		Token:       token,
	}, nil
}

// ConsumeGrantTx atomically verifies and deletes a grant inside the caller's
// write transaction, ensuring single-use consumption. Returns ErrGrantExpired
// if the grant is missing or already consumed.
func (s *Service) ConsumeGrantTx(ctx context.Context, q *sqlcgen.Queries, purpose Purpose, workspaceID, grantID string) (Grant, error) {
	if !id.IsValid(id.PrefixOAuthGrant, grantID) {
		return Grant{}, ErrGrantExpired
	}
	switch purpose {
	case PurposeSync:
		grantRow, err := q.GetSyncOAuthGrant(ctx, sqlcgen.GetSyncOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		if errors.Is(err, sql.ErrNoRows) {
			return Grant{}, ErrGrantExpired
		}
		if err != nil {
			return Grant{}, err
		}
		if err := q.DeleteSyncOAuthGrant(ctx, sqlcgen.DeleteSyncOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID}); err != nil {
			return Grant{}, err
		}
		return toGrant(grantRow), nil
	case PurposeMail:
		grantRow, err := q.GetMailOAuthGrant(ctx, sqlcgen.GetMailOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		if errors.Is(err, sql.ErrNoRows) {
			return Grant{}, ErrGrantExpired
		}
		if err != nil {
			return Grant{}, err
		}
		n, err := q.DeleteMailOAuthGrant(ctx, sqlcgen.DeleteMailOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		if err != nil {
			return Grant{}, err
		}
		if n == 0 {
			return Grant{}, ErrGrantExpired
		}
		return toGrant(grantRow), nil
	default:
		return Grant{}, ErrGrantExpired
	}
}

// PruneExpiredGrantsTx deletes all expired OAuth grants inside an existing
// write transaction.
func (s *Service) PruneExpiredGrantsTx(ctx context.Context, q *sqlcgen.Queries) error {
	return q.DeleteExpiredSyncOAuthGrants(ctx, db.FormatTime(s.clock.Now().UTC()))
}

// PruneExpiredGrants deletes all expired OAuth grants in its own write
// transaction.
func (s *Service) PruneExpiredGrants(ctx context.Context) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return s.PruneExpiredGrantsTx(ctx, q)
	})
}
