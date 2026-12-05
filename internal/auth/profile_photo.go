package auth

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// ErrInvalidProfilePhoto rejects an upload that is not a square JPEG or PNG
// of at most 512 pixels per side and 1 MiB.
var ErrInvalidProfilePhoto = contacts.ErrInvalidPhoto

// ProfilePhoto is a User's own picture as it was uploaded.
type ProfilePhoto struct {
	ContentType string
	Data        []byte
	// ETag changes whenever the picture does. Clients use it as the HTTP
	// validator and as a cache-busting token.
	ETag string
}

// ProfilePhoto returns the User's photo, or ErrNotFound when none is set.
func (s *Service) ProfilePhoto(ctx context.Context, userID string) (ProfilePhoto, error) {
	row, err := s.store.Queries().GetUserPhoto(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return ProfilePhoto{}, ErrNotFound
	}
	if err != nil {
		return ProfilePhoto{}, err
	}
	return ProfilePhoto{ContentType: row.ContentType, Data: row.Data, ETag: row.Etag}, nil
}

// ProfilePhotoETag returns the tag of the User's photo without reading its
// bytes. It is empty when no photo is set.
func (s *Service) ProfilePhotoETag(ctx context.Context, userID string) (string, error) {
	etag, err := s.store.Queries().GetUserPhotoETag(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return etag, err
}

// SetProfilePhoto stores or replaces the signed-in User's own photo and
// returns its tag. The bytes are kept as uploaded: the client crops them.
func (s *Service) SetProfilePhoto(ctx context.Context, p *authctx.Principal, contentType string, data []byte) (string, error) {
	if err := contacts.ValidatePhotoCrop(contentType, data); err != nil {
		return "", ErrInvalidProfilePhoto
	}
	hash := sha256.New()
	hash.Write([]byte(contentType))
	hash.Write([]byte{0})
	hash.Write(data)
	etag := hex.EncodeToString(hash.Sum(nil)[:16])
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		return q.UpsertUserPhoto(ctx, sqlcgen.UpsertUserPhotoParams{
			UserID: p.UserID, ContentType: contentType, Data: data, Etag: etag,
			UpdatedAt: db.FormatTime(s.clock.Now().UTC()),
		})
	})
	return etag, err
}

// DeleteProfilePhoto removes the signed-in User's own photo. Removing a photo
// that is not set succeeds.
func (s *Service) DeleteProfilePhoto(ctx context.Context, p *authctx.Principal) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		return q.DeleteUserPhoto(ctx, p.UserID)
	})
}
