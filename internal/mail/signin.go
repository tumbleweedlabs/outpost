package mail

import (
	"errors"
	"fmt"
	"strings"

	"github.com/emersion/go-imap/v2"
)

// smtpAuthError is a 5xx reply to SMTP AUTH. It matches ErrSMTPAuthFailed, so
// the send is not retried, and keeps the code so only a refusal of the
// credentials (534, 535) pauses the account.
type smtpAuthError struct{ code int }

func (e *smtpAuthError) Error() string        { return ErrSMTPAuthFailed.Error() }
func (e *smtpAuthError) Is(target error) bool { return target == ErrSMTPAuthFailed }

// throttleWords mark a sign-in refusal that says to come back later.
var throttleWords = []string{
	"too many", "simultaneous", "try again", "later", "temporar", "rate limit", "throttl",
	"busy", "unavailable", "server error", "internal error", "maintenance", "overload", "timeout", "timed out",
}

// isPermanentSignInRejection reports whether a failed sign-in means the
// provider refused the saved credentials, so retrying cannot help and Outpost
// should pause the account until the User reconnects it.
//
// IMAP: a NO to LOGIN is a refusal when its response code says so
// (AUTHENTICATIONFAILED, AUTHORIZATIONFAILED, EXPIRED, CONTACTADMIN), or when
// it carries no code, or an ALERT, and its text does not ask to try later.
// UNAVAILABLE, INUSE, LIMIT, SERVERBUG and PRIVACYREQUIRED are temporary or a
// settings problem, and so are BAD, BYE, timeouts and network errors.
//
// SMTP: 535 (credentials invalid) and 534 (an app password or web sign-in is
// required) are refusals. Other 5xx replies to AUTH (530 needs TLS, 504 no
// such mechanism) fail the send without pausing, and 4xx replies are
// temporary.
func isPermanentSignInRejection(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errOAuthRevoked) {
		// The provider refused the OAuth refresh token (oauth.go).
		return true
	}
	var smtpErr *smtpAuthError
	if errors.As(err, &smtpErr) {
		return smtpErr.code == 534 || smtpErr.code == 535
	}
	var imapErr *imap.Error
	if !errors.As(err, &imapErr) || imapErr.Type != imap.StatusResponseTypeNo {
		return false
	}
	switch imapErr.Code {
	case imap.ResponseCodeAuthenticationFailed, imap.ResponseCodeAuthorizationFailed,
		imap.ResponseCodeExpired, imap.ResponseCodeContactAdmin:
		return true
	case "", imap.ResponseCodeAlert:
		text := strings.ToLower(imapErr.Text)
		for _, word := range throttleWords {
			if strings.Contains(text, word) {
				return false
			}
		}
		return true
	default:
		return false
	}
}

// classifyLoginError turns a failed IMAP LOGIN into the error the User sees:
// ErrMailAuthFailed for a refused password, otherwise a connection problem
// worth retrying. The server's own text is left out, since it can echo the
// username.
func classifyLoginError(err error, localBridge bool) error {
	if isPermanentSignInRejection(err) {
		return ErrMailAuthFailed
	}
	if errors.Is(err, ErrMailAuthFailed) || errors.Is(err, ErrMailConnectionFailed) || errors.Is(err, ErrAccountNotFound) {
		// Already classified: an OAuth token refresh that could not reach
		// the provider, or an account paused or removed meanwhile.
		return err
	}
	var imapErr *imap.Error
	if errors.As(err, &imapErr) && imapErr.Type == imap.StatusResponseTypeNo {
		return fmt.Errorf("%w: the mail server is not accepting sign-ins right now. Outpost will try again", ErrMailConnectionFailed)
	}
	return classifyDialError(err, localBridge)
}
