package mail

import (
	"context"
	"errors"
)

// ReconnectAccountParams are the new credentials for a Mail Account whose
// sign-in the provider refused.
type ReconnectAccountParams struct {
	IMAPPassword string
	// SMTPPassword is nil to send with the IMAP password.
	SMTPPassword *string
	IfMatch      string
}

// ReconnectAccount checks new credentials against the account's servers,
// saves them, and resumes sync.
func (s *Service) ReconnectAccount(ctx context.Context, workspaceID, userID, accountID string, in ReconnectAccountParams) (MailAccountResource, error) {
	return MailAccountResource{}, errors.New("mail: reconnect is not built yet")
}
