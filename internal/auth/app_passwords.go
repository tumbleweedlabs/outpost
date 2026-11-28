package auth

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	AppPasswordReadOnly  = "read_only"
	AppPasswordReadWrite = "read_write"
	appPasswordScheme    = "op_dav_"
)

type AppPassword struct {
	ID         string     `json:"id"`
	Label      string     `json:"label"`
	Scope      string     `json:"scope" enum:"dav"`
	Access     string     `json:"access" enum:"read_only,read_write"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
}

type CreatedAppPassword struct {
	AppPassword
	Password string `json:"password"`
}

type DAVCredential struct {
	AppPasswordID string
	UserID        string
	WorkspaceID   string
	CanWrite      bool
}

func (s *Service) CreateAppPasswordTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, label, access, clientIP string) (CreatedAppPassword, error) {
	var out CreatedAppPassword
	label, err := validateAppPasswordLabel(label)
	if err != nil {
		return out, err
	}
	if access == "" {
		access = AppPasswordReadWrite
	}
	if access != AppPasswordReadWrite && access != AppPasswordReadOnly {
		return out, fmt.Errorf("%w: invalid DAV access", ErrValidation)
	}

	passwordID, err := id.New(id.PrefixAppPass)
	if err != nil {
		return out, err
	}
	var prefixBytes [12]byte
	if _, err := rand.Read(prefixBytes[:]); err != nil {
		return out, err
	}
	prefix := hex.EncodeToString(prefixBytes[:])
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return out, err
	}
	defer clear(secret[:])
	keyID, mac, err := s.crypto.Ring().AppPasswordHMAC(secret[:])
	if err != nil {
		return out, err
	}

	now := db.FormatTime(s.clock.Now())
	row, err := q.InsertAppPassword(ctx, sqlcgen.InsertAppPasswordParams{
		ID: passwordID, UserID: p.UserID, Prefix: prefix, SecretMac: mac,
		KeyID: keyID, Label: label, Access: access, CreatedAt: now,
	})
	if err != nil {
		return out, err
	}
	if err := insertAuditLog(ctx, q, now, appPasswordAudit(p, "auth.app_password_created", row.ID, clientIP)); err != nil {
		return out, err
	}
	return CreatedAppPassword{
		AppPassword: appPasswordView(row.ID, row.Label, row.Access, row.CreatedAt, row.LastUsedAt),
		Password:    appPasswordScheme + prefix + "_" + base64.RawURLEncoding.EncodeToString(secret[:]),
	}, nil
}

func (s *Service) ListAppPasswords(ctx context.Context, userID, cursor string, limit int) (pagination.Page[AppPassword], error) {
	var page pagination.Page[AppPassword]
	position, size, err := accountPage(cursor, limit, id.PrefixAppPass)
	if err != nil {
		return page, err
	}
	rows, err := s.store.Queries().ListAppPasswords(ctx, sqlcgen.ListAppPasswordsParams{
		UserID: userID, BeforeTime: position.Timestamp, BeforeID: position.ID, PageSize: int64(size + 1),
	})
	if err != nil {
		return page, err
	}
	return pageViews(rows, size, func(row sqlcgen.ListAppPasswordsRow) pagination.Cursor {
		return pagination.Cursor{Timestamp: row.CreatedAt, ID: row.ID}
	}, func(row sqlcgen.ListAppPasswordsRow) AppPassword {
		return appPasswordView(row.ID, row.Label, row.Access, row.CreatedAt, row.LastUsedAt)
	})
}

func (s *Service) RenameAppPassword(ctx context.Context, p *authctx.Principal, passwordID, label, clientIP string) (AppPassword, error) {
	var out AppPassword
	label, err := validateAppPasswordLabel(label)
	if err != nil {
		return out, err
	}
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		row, err := q.RenameAppPassword(ctx, sqlcgen.RenameAppPasswordParams{ID: passwordID, UserID: p.UserID, Label: label})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		out = appPasswordView(row.ID, row.Label, row.Access, row.CreatedAt, row.LastUsedAt)
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now()), appPasswordAudit(p, "auth.app_password_renamed", passwordID, clientIP))
	})
	return out, err
}

func (s *Service) RevokeAppPassword(ctx context.Context, p *authctx.Principal, passwordID, clientIP string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		n, err := q.DeleteAppPassword(ctx, sqlcgen.DeleteAppPasswordParams{ID: passwordID, UserID: p.UserID})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrNotFound
		}
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now()), appPasswordAudit(p, "auth.app_password_revoked", passwordID, clientIP))
	})
}

// VerifyDAVPassword authenticates App Passwords only. The DAV adapter must match
// the returned WorkspaceID against the requested resource and enforce CanWrite.
func (s *Service) VerifyDAVPassword(ctx context.Context, identifier, password string) (DAVCredential, error) {
	var out DAVCredential
	raw, ok := strings.CutPrefix(password, appPasswordScheme)
	prefix, encodedSecret, separated := strings.Cut(raw, "_")
	if !ok || !separated || len(prefix) != 24 || len(encodedSecret) != base64.RawURLEncoding.EncodedLen(32) {
		return out, authctx.ErrUnauthenticated
	}
	secret, err := base64.RawURLEncoding.Strict().DecodeString(encodedSecret)
	if err != nil || len(secret) != 32 {
		return out, authctx.ErrUnauthenticated
	}
	defer clear(secret)
	// The prefix and the credential format are public. Authenticate the secret
	// in constant time and serialize verification with suspension/revocation.
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetDAVCredential(ctx, sqlcgen.GetDAVCredentialParams{
			Prefix: prefix, Identifier: strings.ToLower(strings.TrimSpace(identifier)),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		valid, err := s.crypto.Ring().VerifyAppPasswordHMAC(secret, row.SecretMac, row.KeyID)
		if err != nil || !valid {
			return authctx.ErrUnauthenticated
		}
		if err := q.TouchAppPassword(ctx, sqlcgen.TouchAppPasswordParams{
			ID: row.ID, LastUsedAt: nullStr(db.FormatTime(s.clock.Now())),
		}); err != nil {
			return err
		}
		out = DAVCredential{AppPasswordID: row.ID, UserID: row.UserID, WorkspaceID: row.WorkspaceID, CanWrite: row.Access == AppPasswordReadWrite}
		return nil
	})
	return out, err
}

func validateAppPasswordLabel(label string) (string, error) {
	label = strings.TrimSpace(label)
	if len(label) == 0 || len(label) > 128 {
		return "", fmt.Errorf("%w: App Password label must be between 1 and 128 bytes", ErrValidation)
	}
	return label, nil
}

func appPasswordView(id, label, access, createdAt string, lastUsedAt sql.NullString) AppPassword {
	created, _ := parseTimestamp(createdAt)
	out := AppPassword{ID: id, Label: label, Scope: "dav", Access: access, CreatedAt: created}
	if at, err := parseTimestamp(lastUsedAt.String); err == nil {
		out.LastUsedAt = &at
	}
	return out
}

func appPasswordAudit(p *authctx.Principal, action, passwordID, clientIP string) auditEntry {
	return auditEntry{
		WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID,
		Action: action, TargetType: "app_password", TargetID: passwordID, ClientIP: clientIP,
	}
}

// AuthorizeDAVPasswordWrite checks that a verified App Password can still
// mutate its Workspace. The caller must use the same transaction for the write.
func (s *Service) AuthorizeDAVPasswordWrite(ctx context.Context, q *sqlcgen.Queries, cred DAVCredential) (bool, error) {
	access, err := q.GetActiveDAVAppPasswordAccess(ctx, sqlcgen.GetActiveDAVAppPasswordAccessParams{
		ID: cred.AppPasswordID, UserID: cred.UserID, WorkspaceID: cred.WorkspaceID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, authctx.ErrUnauthenticated
	}
	return access == AppPasswordReadWrite, err
}

func (s *Service) DAVHandle(ctx context.Context, userID, workspaceID string) (string, error) {
	return s.store.Queries().GetDAVPrincipal(ctx, sqlcgen.GetDAVPrincipalParams{
		UserID: userID, WorkspaceID: workspaceID,
	})
}
