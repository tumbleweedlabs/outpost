package mail

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const (
	// mailOAuthGrantTTL is how long a started sign-in, and the token it
	// returns, waits for the account to be saved.
	mailOAuthGrantTTL = 15 * time.Minute
	// Purposes that bind a grant's sealed PKCE verifier and token to it.
	mailOAuthVerifierPurpose = "mail_oauth_grant_verifier"
	mailOAuthTokenPurpose    = "mail_oauth_grant_token"
	// mailSettingsPath is where a provider sign-in returns the User.
	mailSettingsPath = "/settings/mail"
)

// ErrOAuthGrantExpired means the sign-in the request names has expired, was
// already used, or belongs to someone else.
var ErrOAuthGrantExpired = fmt.Errorf("%w: the sign-in expired. Sign in again", ErrInvalidAccount)

// OAuthApplicationChoice is an OAuth application a User can sign in to a
// Mail provider with. It carries no client ID, secret or endpoint.
type OAuthApplicationChoice struct {
	ID       string `json:"id"`
	Provider string `json:"provider" enum:"gmail,microsoft365" doc:"Mail provider this application signs in to."`
	Name     string `json:"name"`
}

// OAuthApplicationsForMail lists the OAuth applications Mail Accounts can
// sign in through: Google ones for Gmail, Microsoft 365 ones for Microsoft.
func (s *Service) OAuthApplicationsForMail(ctx context.Context) ([]OAuthApplicationChoice, error) {
	apps, err := s.store.Queries().ListSyncOAuthApplications(ctx)
	if err != nil {
		return nil, err
	}
	choices := []OAuthApplicationChoice{}
	for _, app := range apps {
		for provider := range oauthMailScopes {
			if oauthAppProvider(provider) == app.Provider {
				choices = append(choices, OAuthApplicationChoice{ID: app.ID, Provider: provider, Name: app.Name})
			}
		}
	}
	return choices, nil
}

// OAuthStartParams starts a provider sign-in for a new Mail Account, or for
// Reconnect when AccountID is set.
type OAuthStartParams struct {
	Provider      string
	ApplicationID string
	AccountID     string
	LoginHint     string
}

// StartOAuth records a pending sign-in and returns the provider page to send
// the User to. The provider returns them to the shared OAuth callback.
func (s *Service) StartOAuth(ctx context.Context, workspaceID, userID string, in OAuthStartParams) (string, error) {
	provider := strings.ToLower(strings.TrimSpace(in.Provider))
	appID := strings.TrimSpace(in.ApplicationID)
	var account sql.NullString
	if in.AccountID != "" {
		if !id.IsValid(id.PrefixMailAccount, in.AccountID) {
			return "", ErrAccountNotFound
		}
		row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: in.AccountID})
		if errors.Is(err, sql.ErrNoRows) {
			return "", ErrAccountNotFound
		}
		if err != nil {
			return "", err
		}
		if row.AuthKind != authKindOAuth {
			return "", fmt.Errorf("%w: this account signs in with a password", ErrInvalidAccount)
		}
		if provider != "" && provider != row.Provider {
			return "", fmt.Errorf("%w: this account signs in through %s", ErrInvalidAccount, row.Provider)
		}
		provider = row.Provider
		if appID == "" && row.OauthApplicationID.Valid {
			appID = row.OauthApplicationID.String
		}
		account = sql.NullString{String: row.ID, Valid: true}
	}
	scopes, ok := oauthMailScopes[provider]
	if !ok {
		return "", fmt.Errorf("%w: choose Gmail or Microsoft 365 to sign in with OAuth", ErrInvalidAccount)
	}
	app, err := s.mailOAuthApplication(ctx, provider, appID)
	if err != nil {
		return "", err
	}
	cfg, err := s.oauthConfig(ctx, app, scopes)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidAccount, err)
	}
	if cfg.RedirectURL == "" || !strings.HasPrefix(cfg.RedirectURL, "http") {
		return "", fmt.Errorf("%w: the Instance has no public address for the provider to return to", ErrInvalidAccount)
	}

	stateBytes := make([]byte, 32)
	if _, err := rand.Read(stateBytes); err != nil {
		return "", err
	}
	state := base64.RawURLEncoding.EncodeToString(stateBytes)
	verifier := oauth2.GenerateVerifier()
	grantID, err := id.New(id.PrefixOAuthGrant)
	if err != nil {
		return "", err
	}
	verifierCipher, err := s.crypto.EncryptWithExistingUserDEK(ctx, userID, grantID, mailOAuthVerifierPurpose, []byte(verifier))
	if err != nil {
		return "", err
	}
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		return q.CreateMailOAuthGrant(ctx, sqlcgen.CreateMailOAuthGrantParams{
			ID:             grantID,
			WorkspaceID:    workspaceID,
			ApplicationID:  app.ID,
			MailProvider:   provider,
			MailAccountID:  account,
			StateHash:      OAuthStateHash(state),
			VerifierCipher: verifierCipher,
			ExpiresAt:      db.FormatTime(s.clock.Now().Add(mailOAuthGrantTTL).UTC()),
		})
	})
	if err != nil {
		return "", err
	}
	options := []oauth2.AuthCodeOption{oauth2.AccessTypeOffline, oauth2.S256ChallengeOption(verifier)}
	if provider == ProviderGmail {
		// Google returns a refresh token only when the User consents again.
		options = append(options, oauth2.SetAuthURLParam("prompt", "consent"))
	}
	if hint := strings.TrimSpace(in.LoginHint); hint != "" && len(hint) <= 320 {
		options = append(options, oauth2.SetAuthURLParam("login_hint", hint))
	}
	return cfg.AuthCodeURL(state, options...), nil
}

// mailOAuthApplication picks the OAuth application a sign-in to provider
// uses: the one named, or the first set up for that provider.
func (s *Service) mailOAuthApplication(ctx context.Context, provider, appID string) (sqlcgen.SyncOauthApplication, error) {
	want := oauthAppProvider(provider)
	if appID != "" {
		app, err := s.store.Queries().GetSyncOAuthApplication(ctx, appID)
		if err == nil && app.Provider == want {
			return app, nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return sqlcgen.SyncOauthApplication{}, err
		}
	} else {
		apps, err := s.store.Queries().ListSyncOAuthApplications(ctx)
		if err != nil {
			return sqlcgen.SyncOauthApplication{}, err
		}
		for _, app := range apps {
			if app.Provider == want {
				return app, nil
			}
		}
	}
	return sqlcgen.SyncOauthApplication{}, fmt.Errorf("%w: an Admin has not set up sign-in for %s yet", ErrInvalidAccount, providerDisplayName(provider))
}

func providerDisplayName(provider string) string {
	if preset, ok := LookupProviderPreset(provider); ok {
		return preset.Name
	}
	return provider
}

// OAuthStateHash is how a sign-in's state is stored: only its hash, so a
// leaked database row cannot complete a sign-in.
func OAuthStateHash(state string) string {
	sum := sha256.Sum256([]byte(state))
	return hex.EncodeToString(sum[:])
}

// OAuthCallback is a provider's return to the shared OAuth callback for a
// Mail Account sign-in. The callback has already matched the state to the
// grant and checked it belongs to the signed-in User's Workspace.
type OAuthCallback struct {
	WorkspaceID string
	UserID      string
	GrantID     string
	StateHash   string
	Code        string
	Error       string
}

// OAuthFailurePage is where a Mail Account sign-in that failed for reason
// returns the User.
func OAuthFailurePage(reason string) string {
	return mailSettingsPath + "?" + url.Values{"oauth_error": {reason}}.Encode()
}

// CompleteOAuth exchanges the provider's code for a token and returns the
// page to send the User to. A new account's token waits on the grant for
// the account to be created with it; Reconnect saves it on the account at
// once.
// completeMailOAuthGrant saves a sign-in's token on its grant and retires
// the state. It reports whether this call was the one that did.
func (s *Service) completeMailOAuthGrant(ctx context.Context, arg sqlcgen.CompleteMailOAuthGrantParams) bool {
	var n int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		n, err = q.CompleteMailOAuthGrant(ctx, arg)
		return err
	})
	return err == nil && n == 1
}

// deleteMailOAuthGrant removes a finished or abandoned sign-in. A grant left
// behind expires by itself, so a failure here is not reported.
func (s *Service) deleteMailOAuthGrant(ctx context.Context, workspaceID, grantID string) {
	_ = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DeleteMailOAuthGrant(ctx, sqlcgen.DeleteMailOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
		return err
	})
}

func (s *Service) CompleteOAuth(ctx context.Context, cb OAuthCallback) string {
	q := s.store.Queries()
	grant, err := q.GetMailOAuthGrant(ctx, sqlcgen.GetMailOAuthGrantParams{WorkspaceID: cb.WorkspaceID, ID: cb.GrantID})
	if err != nil || grant.StateHash != cb.StateHash || grant.ExpiresAt <= db.FormatTime(s.clock.Now().UTC()) {
		return OAuthFailurePage("expired")
	}
	if cb.Error != "" || cb.Code == "" {
		s.deleteMailOAuthGrant(ctx, cb.WorkspaceID, grant.ID)
		return OAuthFailurePage("denied")
	}
	verifier, err := s.crypto.DecryptForUser(ctx, cb.UserID, grant.ID, mailOAuthVerifierPurpose, grant.VerifierCipher)
	if err != nil {
		return OAuthFailurePage("expired")
	}
	defer clear(verifier)
	app, err := q.GetSyncOAuthApplication(ctx, grant.ApplicationID)
	if err != nil || app.Provider != oauthAppProvider(grant.MailProvider) {
		return OAuthFailurePage("unavailable")
	}
	scopes := oauthMailScopes[grant.MailProvider]
	cfg, err := s.oauthConfig(ctx, app, scopes)
	if err != nil {
		return OAuthFailurePage("unavailable")
	}
	exchangeCtx, cancel := context.WithTimeout(ctx, oauthTokenTimeout)
	defer cancel()
	httpCtx, err := s.oauthContext(exchangeCtx)
	if err != nil {
		return OAuthFailurePage("unavailable")
	}
	issued, err := cfg.Exchange(httpCtx, cb.Code, oauth2.VerifierOption(string(verifier)))
	if err != nil || issued.AccessToken == "" {
		// The response may echo the code or secrets, so only the fact is logged.
		s.logger.Warn("mail: provider sign-in could not be completed", "grant_id", grant.ID)
		return OAuthFailurePage("exchange")
	}
	token := oauthTokenFrom(issued, scopes, s.clock.Now())

	if !grant.MailAccountID.Valid {
		raw, err := json.Marshal(token)
		if err != nil {
			return OAuthFailurePage("unavailable")
		}
		sealed, err := s.crypto.EncryptWithExistingUserDEK(ctx, cb.UserID, grant.ID, mailOAuthTokenPurpose, raw)
		clear(raw)
		if err != nil {
			return OAuthFailurePage("unavailable")
		}
		if !s.completeMailOAuthGrant(ctx, sqlcgen.CompleteMailOAuthGrantParams{
			TokenCipher: sealed, WorkspaceID: cb.WorkspaceID, ID: grant.ID, StateHash: grant.StateHash,
		}) {
			return OAuthFailurePage("expired")
		}
		return mailSettingsPath + "?" + url.Values{"oauth_grant": {grant.ID}, "provider": {grant.MailProvider}}.Encode()
	}

	// Reconnect: retire the state first, so the same return cannot be
	// replayed while the new sign-in is checked.
	if !s.completeMailOAuthGrant(ctx, sqlcgen.CompleteMailOAuthGrantParams{
		WorkspaceID: cb.WorkspaceID, ID: grant.ID, StateHash: grant.StateHash,
	}) {
		return OAuthFailurePage("expired")
	}
	defer s.deleteMailOAuthGrant(context.WithoutCancel(ctx), cb.WorkspaceID, grant.ID)
	accountID := grant.MailAccountID.String
	if _, err := s.reconnectOAuthAccount(ctx, cb.WorkspaceID, cb.UserID, accountID, app.ID, token); err != nil {
		reason := "refused"
		switch {
		case errors.Is(err, ErrAccountNotFound):
			reason = "expired"
		case errors.Is(err, ErrMailConnectionFailed), errors.Is(err, ErrSMTPConnectionFailed), errors.Is(err, ErrMailDestinationBlocked):
			reason = "connection"
		case !errors.Is(err, ErrMailAuthFailed) && !errors.Is(err, ErrSMTPAuthFailed):
			reason = "unavailable"
		}
		return mailSettingsPath + "?" + url.Values{"oauth_error": {reason}, "account": {accountID}}.Encode()
	}
	return mailSettingsPath + "?" + url.Values{"reconnected": {accountID}}.Encode()
}

// claimOAuthGrant opens the token a completed sign-in left on grantID for a
// new account to provider. It does not use the grant up: the account's
// transaction deletes it.
func (s *Service) claimOAuthGrant(ctx context.Context, q *sqlcgen.Queries, workspaceID, userID, grantID, provider string) (OAuthToken, sqlcgen.SyncOauthGrant, error) {
	if !id.IsValid(id.PrefixOAuthGrant, grantID) {
		return OAuthToken{}, sqlcgen.SyncOauthGrant{}, ErrOAuthGrantExpired
	}
	grant, err := q.GetMailOAuthGrant(ctx, sqlcgen.GetMailOAuthGrantParams{WorkspaceID: workspaceID, ID: grantID})
	if errors.Is(err, sql.ErrNoRows) {
		return OAuthToken{}, grant, ErrOAuthGrantExpired
	}
	if err != nil {
		return OAuthToken{}, grant, err
	}
	if grant.TokenCipher == "" || grant.MailAccountID.Valid || grant.MailProvider != provider ||
		grant.ExpiresAt <= db.FormatTime(s.clock.Now().UTC()) {
		return OAuthToken{}, grant, ErrOAuthGrantExpired
	}
	raw, err := s.crypto.DecryptForUser(ctx, userID, grant.ID, mailOAuthTokenPurpose, grant.TokenCipher)
	if err != nil {
		return OAuthToken{}, grant, ErrOAuthGrantExpired
	}
	defer clear(raw)
	var token OAuthToken
	if err := json.Unmarshal(raw, &token); err != nil || token.AccessToken == "" {
		return OAuthToken{}, grant, ErrOAuthGrantExpired
	}
	return token, grant, nil
}

// checkOAuthSignIn signs in to the IMAP server, and the SMTP server when
// there is one, with a fresh token before it is saved.
func (s *Service) checkOAuthSignIn(ctx context.Context, workspaceID, accountID string, acct sqlcgen.MailAccount, token OAuthToken) error {
	creds := &AccountCredentials{OAuth: &token}
	imapCfg := IMAPConnectConfig{
		WorkspaceID:   workspaceID,
		AccountID:     accountID,
		Host:          acct.ImapHost,
		Port:          int(acct.ImapPort),
		Security:      acct.ImapSecurity,
		Username:      acct.ImapUsername,
		PinnedCertPEM: acct.TlsPinnedCertPem,
		oauth:         creds,
	}
	check := func() error {
		_, err := s.testIMAPConnection(ctx, imapCfg, false)
		return err
	}
	var err error
	if accountID != "" {
		// An existing account signs in on its one command connection.
		err = s.withCommandSlot(ctx, accountID, check)
	} else {
		err = check()
	}
	if err != nil {
		return err
	}
	if strings.TrimSpace(acct.SmtpHost) == "" {
		return nil
	}
	username := acct.SmtpUsername
	if username == "" {
		username = acct.ImapUsername
	}
	_, err = s.TestSMTPConnection(ctx, SMTPConnectConfig{
		Host:          acct.SmtpHost,
		Port:          int(acct.SmtpPort),
		Security:      acct.SmtpSecurity,
		Username:      username,
		PinnedCertPEM: acct.TlsPinnedCertPem,
		oauth:         creds,
	})
	return err
}

// reconnectOAuthAccount checks a new token against the account's servers,
// then saves it and resumes the account, as Reconnect does with a password.
func (s *Service) reconnectOAuthAccount(ctx context.Context, workspaceID, userID, accountID, appID string, token OAuthToken) (MailAccountResource, error) {
	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	if err != nil {
		return MailAccountResource{}, err
	}
	if row.AuthKind != authKindOAuth {
		return MailAccountResource{}, ErrAccountNotFound
	}
	if err := s.checkOAuthSignIn(ctx, workspaceID, accountID, row, token); err != nil {
		return MailAccountResource{}, err
	}
	cipher, err := s.SealAccountCredentials(ctx, userID, accountID, AccountCredentials{OAuth: &token})
	if err != nil {
		return MailAccountResource{}, err
	}
	return s.saveReconnectedCredentials(ctx, workspaceID, userID, row, cipher, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SetMailAccountOAuthApplication(ctx, sqlcgen.SetMailAccountOAuthApplicationParams{
			OauthApplicationID: sql.NullString{String: appID, Valid: true}, WorkspaceID: workspaceID, ID: accountID,
		})
	})
}
