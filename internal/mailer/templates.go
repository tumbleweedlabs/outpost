package mailer

import (
	"fmt"
	"strings"
	"time"
)

const emailExpiryLayout = "2006-01-02 15:04 UTC"

func normalizeInstanceName(instanceName string) string {
	name := cleanHeaderText(instanceName)
	if name == "" {
		return "Outpost"
	}
	return name
}

func formatExpiryUTC(expiresAt time.Time) string {
	return expiresAt.UTC().Format(emailExpiryLayout)
}

// ComposeInviteEmail builds a plain-text Instance invite email containing a
// single-use #token=... registration URL, its UTC expiry, and an ignore notice.
func ComposeInviteEmail(instanceName, recipientEmail, inviteURL string, expiresAt time.Time) Message {
	name := normalizeInstanceName(instanceName)
	expiry := formatExpiryUTC(expiresAt)
	body := fmt.Sprintf(
		"You have been invited to join %s.\n\n"+
			"Open this single-use link to set up your account:\n\n"+
			"%s\n\n"+
			"This link can only be used once and expires on %s.\n\n"+
			"If you were not expecting this invitation, you can safely ignore this email.\n",
		name,
		strings.TrimSpace(inviteURL),
		expiry,
	)
	return Message{
		To:       []string{recipientEmail},
		Subject:  fmt.Sprintf("You're invited to %s", name),
		TextBody: body,
	}
}

// ComposePasswordResetEmail builds a plain-text password reset email containing
// a single-use #token=... reset URL, its UTC expiry, and an ignore notice.
// When selfService is true, the body reflects a user-initiated forgot-password
// request instead of an administrator-created link.
func ComposePasswordResetEmail(instanceName, recipientEmail, resetURL string, expiresAt time.Time, selfService bool) Message {
	name := normalizeInstanceName(instanceName)
	expiry := formatExpiryUTC(expiresAt)
	var intro, ignore string
	if selfService {
		intro = fmt.Sprintf("Someone requested a password reset for your %s account.", name)
		ignore = "If you did not request this reset, you can safely ignore this email — your password has not changed."
	} else {
		intro = fmt.Sprintf("An administrator created a password reset link for your %s account.", name)
		ignore = "If you did not expect this email, you can safely ignore it — your password has not changed."
	}
	body := fmt.Sprintf(
		"%s\n\n"+
			"Open this single-use link to choose a new password:\n\n"+
			"%s\n\n"+
			"This link can only be used once and expires on %s.\n\n"+
			"%s\n",
		intro,
		strings.TrimSpace(resetURL),
		expiry,
		ignore,
	)
	return Message{
		To:       []string{recipientEmail},
		Subject:  fmt.Sprintf("Reset your %s password", name),
		TextBody: body,
	}
}

// ComposeTOTPResetEmail builds a plain-text two-step verification (2FA) reset
// email containing a single-use #token=... reset URL, its UTC expiry, and an
// ignore notice.
func ComposeTOTPResetEmail(instanceName, recipientEmail, resetURL string, expiresAt time.Time) Message {
	name := normalizeInstanceName(instanceName)
	expiry := formatExpiryUTC(expiresAt)
	body := fmt.Sprintf(
		"An administrator created a two-step verification (2FA) reset link for your %s account.\n\n"+
			"Open this single-use link to reset your two-step verification:\n\n"+
			"%s\n\n"+
			"This link can only be used once and expires on %s.\n\n"+
			"If you did not expect this email, you can safely ignore it — your two-step verification settings have not changed.\n",
		name,
		strings.TrimSpace(resetURL),
		expiry,
	)
	return Message{
		To:       []string{recipientEmail},
		Subject:  fmt.Sprintf("Reset your %s two-step verification", name),
		TextBody: body,
	}
}
