package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
)

// mailSettingsPath is where a provider sign-in returns the User.
const mailSettingsPath = "/settings/mail"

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
	apps, err := s.providerOAuth.ListApplicationsForPurpose(ctx, provideroauth.PurposeMail)
	if err != nil {
		return nil, err
	}
	choices := make([]OAuthApplicationChoice, 0, len(apps))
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
	accountID := ""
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
		accountID = row.ID
	}
	scopes, ok := oauthMailScopes[provider]
	if !ok {
		return "", fmt.Errorf("%w: choose Gmail or Microsoft 365 to sign in with OAuth", ErrInvalidAccount)
	}
	app, err := s.mailOAuthApplication(ctx, provider, appID)
	if err != nil {
		return "", err
	}
	res, err := s.providerOAuth.StartAuthorization(ctx, provideroauth.StartRequest{
		Purpose:                 provideroauth.PurposeMail,
		WorkspaceID:             workspaceID,
		UserID:                  userID,
		ApplicationID:           app.ID,
		Scopes:                  scopes,
		MailProvider:            provider,
		MailAccountID:           accountID,
		LoginHint:               in.LoginHint,
		RequireAbsoluteRedirect: true,
		BeforeWrite: func(ctx context.Context, q *sqlcgen.Queries) error {
			return ensureActiveWorkspaceTx(ctx, q, userID, workspaceID)
		},
	})
	if err != nil {
		switch {
		case errors.Is(err, provideroauth.ErrSecretUnreadable):
			return "", fmt.Errorf("%w: the OAuth application's secret could not be read; ask an Admin to enter it again", ErrInvalidAccount)
		case errors.Is(err, provideroauth.ErrRedirectURLRequired):
			return "", fmt.Errorf("%w: the Instance has no public address for the provider to return to", ErrInvalidAccount)
		case errors.Is(err, provideroauth.ErrApplicationNotFound), errors.Is(err, provideroauth.ErrProviderIneligible):
			return "", fmt.Errorf("%w: an Admin has not set up sign-in for %s yet", ErrInvalidAccount, providerDisplayName(provider))
		default:
			return "", err
		}
	}
	return res.AuthorizationURL, nil
}

// mailOAuthApplication picks the OAuth application a sign-in to provider
// uses: the one named, or the first set up for that provider.
func (s *Service) mailOAuthApplication(ctx context.Context, provider, appID string) (provideroauth.Application, error) {
	want := oauthAppProvider(provider)
	if appID != "" {
		app, err := s.providerOAuth.GetApplication(ctx, appID)
		if err == nil && app.Provider == want {
			return app, nil
		}
		if err != nil && !errors.Is(err, provideroauth.ErrApplicationNotFound) {
			return provideroauth.Application{}, err
		}
	} else {
		apps, err := s.providerOAuth.ListApplicationsForPurpose(ctx, provideroauth.PurposeMail)
		if err != nil {
			return provideroauth.Application{}, err
		}
		for _, app := range apps {
			if app.Provider == want {
				return app, nil
			}
		}
	}
	return provideroauth.Application{}, fmt.Errorf("%w: an Admin has not set up sign-in for %s yet", ErrInvalidAccount, providerDisplayName(provider))
}

func providerDisplayName(provider string) string {
	if preset, ok := LookupProviderPreset(provider); ok {
		return preset.Name
	}
	return provider
}

func mailOAuthFailurePage(reason string) string {
	return mailSettingsPath + "?" + url.Values{"oauth_error": {reason}}.Encode()
}

type mailOAuthCompleter struct {
	svc *Service
}

func (s *Service) oauthCompleter() provideroauth.Completer {
	return mailOAuthCompleter{svc: s}
}

func (c mailOAuthCompleter) FailureRedirect(reason string) string {
	return mailOAuthFailurePage(reason)
}

func (c mailOAuthCompleter) ExchangeScopes(grant provideroauth.Grant, app provideroauth.Application) ([]string, error) {
	scopes, ok := oauthMailScopes[grant.MailProvider]
	if !ok || app.Provider != oauthAppProvider(grant.MailProvider) {
		return nil, provideroauth.ErrProviderIneligible
	}
	return scopes, nil
}

func (c mailOAuthCompleter) Complete(ctx context.Context, cb provideroauth.CompletedCallback) string {
	s := c.svc
	if cb.Grant.MailAccountID == "" {
		err := s.providerOAuth.CompleteGrant(ctx, provideroauth.PurposeMail, cb.Grant.WorkspaceID, cb.Principal.UserID, cb.Grant.ID, cb.Grant.StateHash, cb.Token)
		if errors.Is(err, provideroauth.ErrGrantExpired) {
			return mailOAuthFailurePage("expired")
		}
		if err != nil {
			return mailOAuthFailurePage("unavailable")
		}
		return mailSettingsPath + "?" + url.Values{"oauth_grant": {cb.Grant.ID}, "provider": {cb.Grant.MailProvider}}.Encode()
	}

	// Reconnect: retire the state first, so the same return cannot be
	// replayed while the new sign-in is checked.
	if err := s.providerOAuth.RetireGrantState(ctx, provideroauth.PurposeMail, cb.Grant.WorkspaceID, cb.Grant.ID, cb.Grant.StateHash); err != nil {
		return mailOAuthFailurePage("expired")
	}
	defer s.providerOAuth.DeleteGrant(context.WithoutCancel(ctx), provideroauth.PurposeMail, cb.Grant.WorkspaceID, cb.Grant.ID)

	accountID := cb.Grant.MailAccountID
	if _, err := s.reconnectOAuthAccount(ctx, cb.Grant.WorkspaceID, cb.Principal.UserID, accountID, cb.Application.ID, cb.Token); err != nil {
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
func (s *Service) claimOAuthGrant(ctx context.Context, q *sqlcgen.Queries, workspaceID, userID, grantID, provider string) (OAuthToken, provideroauth.Grant, error) {
	claimed, err := s.providerOAuth.ClaimGrant(ctx, q, provideroauth.ClaimRequest{
		Purpose:      provideroauth.PurposeMail,
		WorkspaceID:  workspaceID,
		UserID:       userID,
		GrantID:      grantID,
		MailProvider: provider,
	})
	if errors.Is(err, provideroauth.ErrGrantExpired) || errors.Is(err, provideroauth.ErrGrantUnreadable) {
		return OAuthToken{}, provideroauth.Grant{}, ErrOAuthGrantExpired
	}
	if err != nil {
		return OAuthToken{}, provideroauth.Grant{}, err
	}
	return claimed.Token, claimed.Grant, nil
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
