package auth

import (
	"context"
	"path/filepath"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

func (s *Service) WorkspaceStorage(ctx context.Context, userID string) (drive.WorkspaceStorage, error) {
	if s.drive == nil {
		return drive.WorkspaceStorage{}, drive.ErrUnavailable
	}
	row, err := findAccount(ctx, s.store.Queries(), userID)
	if err != nil {
		return drive.WorkspaceStorage{}, err
	}
	return s.drive.WorkspaceStorage(ctx, row.WorkspaceID)
}

func (s *Service) UpdateWorkspaceStorage(ctx context.Context, p *authctx.Principal, userID, path, clientIP string) (drive.WorkspaceStorage, error) {
	if s.drive == nil {
		return drive.WorkspaceStorage{}, drive.ErrUnavailable
	}
	row, err := findAccount(ctx, s.store.Queries(), userID)
	if err != nil {
		return drive.WorkspaceStorage{}, err
	}
	// The General setting can stage a different default root for the next
	// restart. An attachment must be disjoint from both default trees.
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	defaultUsers, err := filepath.Abs(filepath.Join(s.cfgFn().LocalStorageRoot(), "users"))
	if err != nil {
		return drive.WorkspaceStorage{}, err
	}
	return s.drive.UpdateWorkspaceStorage(ctx, row.WorkspaceID, path, defaultUsers, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now()), auditEntry{
			ActorType: "user", ActorID: p.UserID, Action: "admin.workspace_storage_updated",
			TargetType: "workspace", TargetID: row.WorkspaceID, ClientIP: clientIP,
		})
	})
}
