package settings

import (
	"context"
	"path/filepath"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

func (s *Service) WorkspaceStorage(ctx context.Context, userID string) (drive.WorkspaceStorage, error) {
	if s.drive == nil {
		return drive.WorkspaceStorage{}, drive.ErrUnavailable
	}
	workspaceID, err := findWorkspaceIDByUserID(ctx, s.store.Queries(), userID)
	if err != nil {
		return drive.WorkspaceStorage{}, err
	}
	return s.drive.WorkspaceStorage(ctx, workspaceID)
}

func (s *Service) UpdateWorkspaceStorageV2(ctx context.Context, p *authctx.Principal, userID string, update drive.WorkspaceStorageUpdate, clientIP string) (drive.WorkspaceStorage, error) {
	if s.drive == nil {
		return drive.WorkspaceStorage{}, drive.ErrUnavailable
	}
	if err := s.authorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
		return drive.WorkspaceStorage{}, err
	}
	workspaceID, err := findWorkspaceIDByUserID(ctx, s.store.Queries(), userID)
	if err != nil {
		return drive.WorkspaceStorage{}, err
	}
	// The General/Storage settings can stage a different default root or S3 prefix
	// for the next restart. An attachment must be disjoint from both default trees.
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	cfg := s.cfgFn()
	defaultUsers, err := filepath.Abs(filepath.Join(cfg.LocalStorageRoot(), "users"))
	if err != nil {
		return drive.WorkspaceStorage{}, err
	}
	var pendingS3 *config.S3Settings
	if cfg.StorageBackend == drive.StorageBackendS3 {
		cp := cfg.StorageS3
		pendingS3 = &cp
	}
	return s.drive.UpdateWorkspaceStorageV2(ctx, workspaceID, update, defaultUsers, pendingS3, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now()), auditEntry{
			ActorType: "user", ActorID: p.UserID, Action: "admin.workspace_storage_updated",
			TargetType: "workspace", TargetID: workspaceID, ClientIP: clientIP,
		})
	})
}
