package fakemail

import (
	"sync"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
)

// authState is an Account's changeable sign-in: the password the provider
// accepts now, a forced refusal, and how many IMAP sign-ins were tried.
type authState struct {
	mu       sync.Mutex
	password string
	// memPassword is the password the in-memory backend was created with.
	// Sign-ins are checked here first and then passed on with it.
	memPassword string
	failure     *imap.Error
	attempts    int
	smtpTries   int
	// accessToken is the one OAuth access token accepted (oauth.go).
	accessToken string
	tokensSeen  []string
}

// SetPassword changes the password the account accepts over IMAP and SMTP, as
// a User changing it at the provider or revoking an app password would.
func (a *Account) SetPassword(password string) {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	a.auth.password = password
}

// FailLogins makes every IMAP sign-in fail with resp until it is called again
// with nil. Use it for a provider that throttles or is down (NO [UNAVAILABLE])
// as well as for one that refuses the account (NO [AUTHENTICATIONFAILED]).
func (a *Account) FailLogins(resp *imap.Error) {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	a.auth.failure = resp
}

// LoginAttempts counts IMAP LOGIN commands for this username, successful or
// not, so a test can show a paused account stopped dialing.
func (a *Account) LoginAttempts() int {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	return a.auth.attempts
}

// SMTPAuthAttempts counts SMTP AUTH exchanges for this username, successful or
// not, so a test can show a paused account stopped sending.
func (a *Account) SMTPAuthAttempts() int {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	return a.auth.smtpTries
}

// checkSMTPAuth counts the attempt and reports whether password is accepted.
func (a *Account) checkSMTPAuth(password string) bool {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	a.auth.smtpTries++
	return password == a.auth.password
}

// Password returns the password the account accepts now.
func (a *Account) Password() string {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	return a.auth.password
}

// checkLogin counts the attempt and returns the error the provider answers
// with, or the backend password to sign in with.
func (a *Account) checkLogin(password string) (string, error) {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	a.auth.attempts++
	if a.auth.failure != nil {
		resp := *a.auth.failure
		return "", &resp
	}
	if password != a.auth.password {
		return "", imapserver.ErrAuthFailed
	}
	return a.auth.memPassword, nil
}
