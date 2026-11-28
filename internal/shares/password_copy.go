package shares

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func (s *Service) encryptPasswordCopy(ctx context.Context, userID, shareID string, password *string) (sql.NullString, error) {
	if password == nil {
		return sql.NullString{}, nil
	}
	ciphertext, err := s.crypto.EncryptWithExistingUserDEK(ctx, userID, shareID, sharePasswordPurpose, []byte(*password))
	if err != nil {
		return sql.NullString{}, fmt.Errorf("shares: encrypt password copy: %w", err)
	}
	return sql.NullString{String: ciphertext, Valid: true}, nil
}

// RevealPassword returns a saved password only to the owner after recent session verification.
func (s *Service) RevealPassword(ctx context.Context, p *authctx.Principal, shareID string) (string, error) {
	if _, err := id.Parse(id.PrefixShareLink, shareID); err != nil {
		return "", ErrNotFound
	}
	row, err := s.store.Queries().GetShareLinkForWorkspace(ctx, sqlcgen.GetShareLinkForWorkspaceParams{
		WorkspaceID: p.WorkspaceID,
		ID:          shareID,
	})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && row.UserID != p.UserID) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	now := s.clock.Now()
	if p.AuthKind != authctx.AuthKindSession || !auth.IsStepUpValidAt(p, now) {
		return "", auth.ErrStepUpRequired
	}
	if row.RevokedAt.Valid || !row.PasswordHash.Valid || !row.PasswordCiphertext.Valid {
		return "", ErrPasswordCopyUnavailable
	}
	if shareHasExpired(row.ExpiresAt, now) {
		return "", ErrShareExpired
	}
	password, err := s.crypto.DecryptForUser(ctx, p.UserID, shareID, sharePasswordPurpose, row.PasswordCiphertext.String)
	if err != nil {
		return "", fmt.Errorf("shares: decrypt password copy: %w", err)
	}
	return string(password), nil
}
