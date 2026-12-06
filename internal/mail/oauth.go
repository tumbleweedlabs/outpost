package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-smtp"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
)

const (
	// OAuthCallbackPath is the one redirect URI an Admin registers for an
	// OAuth application. Calendar and Contacts sign-ins and Mail Account
	// sign-ins share it.
	OAuthCallbackPath = provideroauth.CallbackPath
	// OAuthProviderGoogle is the OAuth application provider for Gmail.
	OAuthProviderGoogle = provideroauth.ProviderGoogle
	// OAuthProviderMicrosoft365 is the OAuth application provider for
	// Microsoft 365 and Outlook.com mail.
	OAuthProviderMicrosoft365 = provideroauth.ProviderMicrosoft365

	authKindOAuth = "oauth"
)

// Mail scopes each provider's sign-in asks for. Gmail's one scope covers IMAP
// and SMTP; Microsoft needs one scope for each, plus offline_access for a
// refresh token.
var oauthMailScopes = map[string][]string{
	"gmail": {"https://mail.google.com/"},
	"microsoft365": {
		"https://outlook.office.com/IMAP.AccessAsUser.All",
		"https://outlook.office.com/SMTP.Send",
		"offline_access",
	},
}

// oauthAppProvider is the OAuth application provider a Mail provider signs in
// through.
func oauthAppProvider(mailProvider string) string {
	switch mailProvider {
	case "gmail":
		return OAuthProviderGoogle
	case "microsoft365":
		return OAuthProviderMicrosoft365
	default:
		return ""
	}
}

// errOAuthRevoked means the provider no longer accepts the account's refresh
// token: the User revoked Outpost's access, changed their password, or an
// Admin removed the OAuth application. It pauses the account until the User
// signs in again.
var errOAuthRevoked = errors.New("the provider no longer accepts Outpost's access to this account")

// OAuthToken is the provider token an OAuth Mail Account signs in with. It
// is sealed with the account's other credentials and never leaves the server.
type OAuthToken = provideroauth.Token

// oauthAccessToken returns an access token creds can sign in with,
// refreshing it first when it expires within provideroauth.DefaultRenewMargin.
// When refused is set, the server just refused that token, so it is refreshed
// even though it has not expired. creds is updated in place, including the
// sealed cipher a later pause compares against.
//
// It fails with an error wrapping errOAuthRevoked when the provider refuses
// the refresh token, and with a temporary connection error when the token
// endpoint cannot be reached or fails: only a revoked grant pauses the account.
func (s *Service) oauthAccessToken(ctx context.Context, creds *AccountCredentials, refused string) (string, error) {
	tok := creds.OAuth
	if tok == nil {
		return "", ErrMailAuthFailed
	}
	if creds.accountID == "" {
		// Not saved yet (a sign-in being checked): use the token as issued.
		return tok.AccessToken, nil
	}
	now := s.clock.Now()
	if refused == "" && !tok.ExpiresSoon(now, provideroauth.DefaultRenewMargin) {
		return tok.AccessToken, nil
	}
	unlock, err := s.providerOAuth.LockRefresh(ctx, creds.accountID)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrMailConnectionFailed, err)
	}
	defer unlock()

	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: creds.workspaceID, ID: creds.accountID})
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return "", ErrAccountNotFound
	case err != nil:
		return "", err
	case row.State == accountStatePaused || row.CredentialCipher == "":
		return "", errAccountPaused
	}
	if row.CredentialCipher != creds.sealed {
		// Another connection refreshed, or the User reconnected, meanwhile.
		current, err := s.openCredentials(ctx, creds.userID, creds.accountID, row.CredentialCipher)
		if err != nil {
			return "", err
		}
		current.workspaceID, current.userID, current.accountID = creds.workspaceID, creds.userID, creds.accountID
		*creds = current
		if creds.OAuth == nil {
			return "", ErrMailAuthFailed
		}
		if !creds.OAuth.ExpiresSoon(s.clock.Now(), provideroauth.DefaultRenewMargin) && creds.OAuth.AccessToken != refused {
			return creds.OAuth.AccessToken, nil
		}
	}
	return s.refreshOAuthToken(ctx, row, creds)
}

// refreshOAuthToken asks the provider for a new access token and saves it.
// The caller holds the account's refresh lock and has checked that creds are
// the account's current credentials.
func (s *Service) refreshOAuthToken(ctx context.Context, row sqlcgen.MailAccount, creds *AccountCredentials) (string, error) {
	tok := *creds.OAuth
	if tok.RefreshToken == "" || !row.OauthApplicationID.Valid {
		return "", errOAuthRevoked
	}
	// A provider that rotates refresh tokens retires the old one as soon as it
	// answers, so the exchange and the save finish even when the caller gives
	// up; DefaultTokenTimeout still bounds them.
	refreshCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), provideroauth.DefaultTokenTimeout)
	defer cancel()

	renewed, err := s.providerOAuth.RefreshToken(refreshCtx, provideroauth.RefreshRequest{
		Purpose:       provideroauth.PurposeMail,
		ApplicationID: row.OauthApplicationID.String,
		Token:         tok,
	})
	if err != nil {
		switch {
		case errors.Is(err, provideroauth.ErrGrantRevoked):
			if !errors.Is(err, provideroauth.ErrApplicationNotFound) {
				s.logger.Info("mail: provider refused the account's refresh token", "account_id", row.ID)
			}
			return "", errOAuthRevoked
		case errors.Is(err, provideroauth.ErrSecretUnreadable):
			return "", fmt.Errorf("%w: the OAuth application's secret could not be read; ask an Admin to enter it again", ErrMailConnectionFailed)
		case errors.Is(err, provideroauth.ErrEmptyAccessToken):
			return "", fmt.Errorf("%w: the sign-in provider returned no access token. Outpost will try again", ErrMailConnectionFailed)
		case errors.Is(err, provideroauth.ErrTokenRefreshFailed):
			// The provider is down, slow or misconfigured: the next sign-in
			// tries again. The response body may echo secrets, so it is not logged.
			s.logger.Warn("mail: could not refresh the account's access token", "account_id", row.ID)
			return "", fmt.Errorf("%w: could not reach the sign-in provider to renew access. Outpost will try again", ErrMailConnectionFailed)
		default:
			return "", err
		}
	}
	next := *creds
	next.OAuth = &renewed
	cipher, err := s.SealAccountCredentials(refreshCtx, creds.userID, creds.accountID, next)
	if err != nil {
		return "", err
	}
	var n int64
	err = s.store.WriteTx(refreshCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err = q.SaveRefreshedMailCredentials(ctx, sqlcgen.SaveRefreshedMailCredentialsParams{
			CredentialCipher: cipher, WorkspaceID: creds.workspaceID, ID: creds.accountID, PreviousCipher: creds.sealed,
		})
		return err
	})
	if err != nil {
		return "", err
	}
	if n == 0 {
		// The account was paused, reconnected or removed while the provider
		// answered. A paused or removed account does not sign in; after a
		// Reconnect this token is still good for this one sign-in, and the
		// stored credentials win for the next.
		s.logger.Info("mail: account credentials changed during a token refresh", "account_id", creds.accountID)
		now, err := s.store.Queries().GetMailAccount(refreshCtx, sqlcgen.GetMailAccountParams{WorkspaceID: creds.workspaceID, ID: creds.accountID})
		switch {
		case errors.Is(err, sql.ErrNoRows):
			return "", ErrAccountNotFound
		case err != nil:
			return "", err
		case now.State == accountStatePaused || now.CredentialCipher == "":
			return "", errAccountPaused
		}
	} else {
		next.sealed = cipher
	}
	*creds = next
	return renewed.AccessToken, nil
}

// imapLogin signs in on an IMAP connection with the account's saved
// credentials: LOGIN with a password, or OAUTHBEARER / XOAUTH2 with an access
// token. A refused token is refreshed and tried once more on the same
// connection. Errors are raw, for loginFailed to classify; creds.sealed is
// the cipher a pause should compare against afterwards.
func (s *Service) imapLogin(ctx context.Context, client *imapclient.Client, username string, creds *AccountCredentials) error {
	if creds.OAuth == nil {
		return client.Login(username, creds.IMAPPassword).Wait()
	}
	mech := pickOAuthMechanism(func(m string) bool { return client.Caps().Has(imap.AuthCap(m)) })
	if mech == "" {
		return fmt.Errorf("%w: the mail server does not offer OAuth sign-in (OAUTHBEARER or XOAUTH2)", ErrMailConnectionFailed)
	}
	token, err := s.oauthAccessToken(ctx, creds, "")
	if err != nil {
		return err
	}
	err = imapAuthenticate(client, mech, username, token)
	if err == nil || !isPermanentSignInRejection(err) || creds.accountID == "" {
		return err
	}
	// The server refused a token that should still be good: the provider
	// may have revoked it early. A refresh tells a revoked grant apart.
	token, err = s.oauthAccessToken(ctx, creds, token)
	if err != nil {
		return err
	}
	err = imapAuthenticate(client, mech, username, token)
	if isPermanentSignInRejection(err) {
		// The provider renewed access, so the grant stands: the server
		// refusing the new token is its own problem, not one a Reconnect fixes.
		return fmt.Errorf("%w: the mail server refused a freshly renewed access token. Outpost will try again", ErrMailConnectionFailed)
	}
	return err
}

// imapAuthenticate runs one AUTHENTICATE with an access token. A server that
// sent the token error challenge refused the token, whatever status it ends
// with, so that is reported as AUTHENTICATIONFAILED.
func imapAuthenticate(client *imapclient.Client, mech, username, token string) error {
	sc := newOAuthSASLClient(mech, username, token, "", 0)
	err := client.Authenticate(sc)
	var imapErr *imap.Error
	if err != nil && sc.refused && errors.As(err, &imapErr) && imapErr.Type == imap.StatusResponseTypeBad {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeAuthenticationFailed, Text: imapErr.Text}
	}
	return err
}

// smtpSignIn signs in on an SMTP connection: PLAIN or LOGIN with a
// password, or OAUTHBEARER / XOAUTH2 with an OAuth token, which is refreshed
// and tried once more when the server refuses it.
func (s *Service) smtpSignIn(ctx context.Context, c *smtp.Client, cfg SMTPConnectConfig) error {
	if cfg.oauth == nil {
		return smtpAuth(c, cfg)
	}
	if _, isTLS := c.TLSConnectionState(); !isTLS {
		return fmt.Errorf("%w: refusing to send the access token without TLS", ErrSMTPConnectionFailed)
	}
	mech := pickOAuthMechanism(func(m string) bool { return c.SupportsAuth(m) })
	if mech == "" {
		return fmt.Errorf("%w: the server offers no OAuth sign-in method (OAUTHBEARER or XOAUTH2)", ErrSMTPConnectionFailed)
	}
	token, err := s.oauthAccessToken(ctx, cfg.oauth, "")
	if err != nil {
		return smtpTokenError(err)
	}
	username := strings.TrimSpace(cfg.Username)
	err = smtpAuthenticate(c, mech, username, token)
	var refused *smtpAuthError
	if !errors.As(err, &refused) || cfg.oauth.accountID == "" {
		return err
	}
	if token, err = s.oauthAccessToken(ctx, cfg.oauth, token); err != nil {
		return smtpTokenError(err)
	}
	err = smtpAuthenticate(c, mech, username, token)
	if errors.As(err, &refused) {
		// As for IMAP: the grant stands, so this does not pause the account.
		return fmt.Errorf("%w: the server replied %d to a freshly renewed access token. Outpost will try again", ErrSMTPConnectionFailed, refused.code)
	}
	return err
}

func smtpAuthenticate(c *smtp.Client, mech, username, token string) error {
	if err := c.Auth(newOAuthSASLClient(mech, username, token, "", 0)); err != nil {
		var smtpErr *smtp.SMTPError
		if errors.As(err, &smtpErr) && smtpErr.Code >= 500 {
			return &smtpAuthError{code: smtpErr.Code}
		}
		if errors.As(err, &smtpErr) {
			return fmt.Errorf("%w: the server replied %d to the sign-in", ErrSMTPConnectionFailed, smtpErr.Code)
		}
		return err
	}
	return nil
}

// smtpTokenError names a failed token refresh the way SMTP callers expect: a
// revoked grant is a refused sign-in, anything else a connection problem.
func smtpTokenError(err error) error {
	switch {
	case errors.Is(err, errOAuthRevoked):
		return fmt.Errorf("%w (%w)", ErrSMTPAuthFailed, err)
	case errors.Is(err, ErrMailAuthFailed):
		return ErrSMTPAuthFailed
	case errors.Is(err, ErrMailConnectionFailed):
		detail := strings.TrimPrefix(err.Error(), ErrMailConnectionFailed.Error())
		return fmt.Errorf("%w%s", ErrSMTPConnectionFailed, detail)
	default:
		return err
	}
}
