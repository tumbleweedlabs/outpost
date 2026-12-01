package mail

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-smtp"
)

func TestIsPermanentSignInRejection(t *testing.T) {
	no := func(code imap.ResponseCode, text string) error {
		return fmt.Errorf("login: %w", &imap.Error{Type: imap.StatusResponseTypeNo, Code: code, Text: text})
	}
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"authentication failed", no(imap.ResponseCodeAuthenticationFailed, "Invalid credentials (Failure)"), true},
		{"authorization failed", no(imap.ResponseCodeAuthorizationFailed, "Not allowed"), true},
		{"expired password", no(imap.ResponseCodeExpired, "Password expired"), true},
		{"contact admin", no(imap.ResponseCodeContactAdmin, "Account disabled"), true},
		{"plain NO", no("", "LOGIN failed."), true},
		{"alert asking for an app password", no(imap.ResponseCodeAlert, "Application-specific password required"), true},
		// A throttle that still says AUTHENTICATIONFAILED pauses: retrying
		// would keep the provider's lockout going.
		{"auth code with throttle text", no(imap.ResponseCodeAuthenticationFailed, "Too many login failures"), true},

		{"unavailable", no(imap.ResponseCodeUnavailable, "Temporary authentication failure"), false},
		{"in use", no(imap.ResponseCodeInUse, "Mailbox locked"), false},
		{"limit", no(imap.ResponseCodeLimit, "Rate limited"), false},
		{"server bug", no(imap.ResponseCodeServerBug, "Internal error"), false},
		{"privacy required", no(imap.ResponseCodePrivacyRequired, "Use TLS"), false},
		{"alert too many connections", no(imap.ResponseCodeAlert, "Too many simultaneous connections. (Failure)"), false},
		{"plain NO try again", no("", "Server busy, try again later"), false},
		{"plain NO temporary", no("", "Temporary failure, please retry"), false},
		{"plain NO server error", no("", "Internal server error"), false},
		{"alert try later", no(imap.ResponseCodeAlert, "Please try later"), false},
		{"plain NO maintenance", no("", "System under maintenance"), false},
		{"plain NO timed out", no("", "Authentication backend timed out"), false},
		{"BAD", &imap.Error{Type: imap.StatusResponseTypeBad, Text: "syntax"}, false},
		{"BYE", &imap.Error{Type: imap.StatusResponseTypeBye, Text: "bye"}, false},
		{"timeout", context.DeadlineExceeded, false},
		{"connection refused", errors.New("dial tcp: connection refused"), false},
		{"nil", nil, false},

		{"SMTP 535", &smtpAuthError{code: 535}, true},
		{"SMTP 534", &smtpAuthError{code: 534}, true},
		{"SMTP 530 needs TLS", &smtpAuthError{code: 530}, false},
		{"SMTP 504 mechanism", &smtpAuthError{code: 504}, false},
		{"SMTP 454 throttle", &smtp.SMTPError{Code: 454, Message: "Too many login attempts"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isPermanentSignInRejection(tc.err); got != tc.want {
				t.Fatalf("isPermanentSignInRejection(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

func TestSMTPAuthErrorStillMatchesErrSMTPAuthFailed(t *testing.T) {
	err := fmt.Errorf("submit: %w", &smtpAuthError{code: 535})
	if !errors.Is(err, ErrSMTPAuthFailed) {
		t.Fatal("smtpAuthError should match ErrSMTPAuthFailed")
	}
	if sendErrorIsTemporary(err) {
		t.Fatal("a refused SMTP sign-in should not be retried")
	}
}

func TestClassifyLoginError(t *testing.T) {
	refused := &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeAuthenticationFailed, Text: "nope"}
	if err := classifyLoginError(refused, false); !errors.Is(err, ErrMailAuthFailed) {
		t.Fatalf("classifyLoginError(refused) = %v, want ErrMailAuthFailed", err)
	}
	busy := &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeUnavailable, Text: "busy"}
	err := classifyLoginError(busy, false)
	if !errors.Is(err, ErrMailConnectionFailed) || errors.Is(err, ErrMailAuthFailed) {
		t.Fatalf("classifyLoginError(busy) = %v, want ErrMailConnectionFailed", err)
	}
}
