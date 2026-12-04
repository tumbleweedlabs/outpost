package auth

import (
	"context"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// MaxDisplayNameLength is the most characters a display name may have.
const MaxDisplayNameLength = 128

// NormalizeDisplayName trims a display name and checks it is one line of 1 to
// 128 characters.
func NormalizeDisplayName(name string) (string, error) {
	name = strings.TrimSpace(name)
	switch {
	case name == "":
		return "", fmt.Errorf("%w: enter a display name", ErrValidation)
	case !utf8.ValidString(name):
		return "", fmt.Errorf("%w: display name is not valid text", ErrValidation)
	case utf8.RuneCountInString(name) > MaxDisplayNameLength:
		return "", fmt.Errorf("%w: display name must be at most %d characters", ErrValidation, MaxDisplayNameLength)
	case strings.IndexFunc(name, breaksLine) >= 0:
		return "", fmt.Errorf("%w: display name must be one line of text", ErrValidation)
	}
	return name, nil
}

// breaksLine reports control characters and the Unicode line and paragraph separators.
func breaksLine(r rune) bool {
	return unicode.IsControl(r) || unicode.In(r, unicode.Zl, unicode.Zp)
}

// UpdateDisplayName changes the signed-in User's own display name. Username
// and email stay with the Admin.
func (s *Service) UpdateDisplayName(ctx context.Context, p *authctx.Principal, name string) (User, error) {
	name, err := NormalizeDisplayName(name)
	if err != nil {
		return User{}, err
	}
	var user User
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		if err := q.UpdateUserDisplayName(ctx, sqlcgen.UpdateUserDisplayNameParams{
			DisplayName: name, UpdatedAt: db.FormatTime(s.clock.Now().UTC()), ID: p.UserID,
		}); err != nil {
			return err
		}
		row, err := q.GetUserWithWorkspaceByID(ctx, p.UserID)
		if err != nil {
			return err
		}
		user = userRecordFromByIDRow(row).toPublic()
		return nil
	})
	return user, err
}
