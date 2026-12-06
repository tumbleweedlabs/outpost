package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// MailAccountPOP3 is a POP3 account's server retention: when Outpost deletes
// mail from the POP3 server once it has its own copy.
type MailAccountPOP3 struct {
	Retention          string `json:"retention" enum:"keep,days,immediate" doc:"keep leaves mail on the server (the default); days deletes it retention_days after Outpost downloads it; immediate deletes it once it is saved in Outpost."`
	RetentionDays      int64  `json:"retention_days" minimum:"1" maximum:"3650" doc:"Days mail stays on the server when retention is days."`
	DeleteOnEmptyTrash bool   `json:"delete_on_empty_trash" doc:"True when deleting a message for good in Outpost (emptying Trash or Spam) also deletes it from the server. Off by default."`
}

func pop3FromRow(r sqlcgen.MailAccount) *MailAccountPOP3 {
	if r.Protocol != protocolPOP3 {
		return nil
	}
	return &MailAccountPOP3{
		Retention:          r.Pop3Retention,
		RetentionDays:      r.Pop3RetentionDays,
		DeleteOnEmptyTrash: r.Pop3DeleteOnEmptyTrash,
	}
}

// UpdatePOP3RetentionParams is the body of PATCH .../accounts/{id}/pop3.
type UpdatePOP3RetentionParams struct {
	Retention          string
	RetentionDays      int64
	DeleteOnEmptyTrash bool
	IfMatch            string
}

// UpdatePOP3Retention saves a POP3 account's server retention.
func (s *Service) UpdatePOP3Retention(ctx context.Context, workspaceID, userID, accountID string, in UpdatePOP3RetentionParams) (MailAccountResource, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	switch in.Retention {
	case "keep", "days", "immediate":
	default:
		return MailAccountResource{}, fmt.Errorf("%w: retention must be keep, days or immediate", ErrInvalidAccount)
	}
	if in.RetentionDays < 1 || in.RetentionDays > 3650 {
		return MailAccountResource{}, fmt.Errorf("%w: retention_days must be 1 to 3650", ErrInvalidAccount)
	}
	var (
		resource MailAccountResource
		change   wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existing, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		}
		if err != nil {
			return err
		}
		if existing.Protocol != protocolPOP3 {
			return fmt.Errorf("%w: server retention applies only to POP3 accounts", ErrInvalidAccount)
		}
		currentETag := mailAccountETag(existing.ID, existing.Version)
		if in.IfMatch != "" && !etagMatches(in.IfMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		updated, err := q.UpdateMailAccountPOP3Retention(ctx, sqlcgen.UpdateMailAccountPOP3RetentionParams{
			Pop3Retention:          in.Retention,
			Pop3RetentionDays:      in.RetentionDays,
			Pop3DeleteOnEmptyTrash: in.DeleteOnEmptyTrash,
			UpdatedAt:              db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID:            workspaceID,
			ID:                     accountID,
		})
		if err != nil {
			return err
		}
		resource = accountFromRow(updated)
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   updated.ID,
			Op:           wsync.OpUpsert,
			ETag:         resource.ETag,
		})
		return err
	})
	if err != nil {
		return MailAccountResource{}, err
	}
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	return resource, nil
}
