package drive

import (
	"context"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// ReconcileAfterRestore scans every Workspace's configured Storage Backend
// (local or S3) against the restored Drive index so files added, modified, or
// removed since the backup are reflected while Share Links stay attached to
// items whose path still matches.
//
// It inspects every Workspace even if one fails, returning the count of
// Workspaces scanned cleanly and a redacted error when any Workspace could not
// be fully reconciled (including partial or unstable scans) so the durable job
// retries before clearing the restore_reconcile marker.
func (s *Service) ReconcileAfterRestore(ctx context.Context) (int, error) {
	var scanned, failed int
	listErr := s.forEachWorkspace(ctx, func(workspace sqlcgen.ListDriveWorkspacesRow) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := s.reconcileWorkspaceAfterRestore(ctx, workspace); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			failed++
			if s.logger != nil {
				s.logger.WarnContext(ctx, "post-restore Workspace reconciliation failed",
					"workspace_id", workspace.WorkspaceID,
					scanErrorAttr(err),
				)
			}
			return nil
		}
		scanned++
		return nil
	})
	if listErr != nil {
		return scanned, fmt.Errorf("list workspaces for post-restore reconciliation: %w", listErr)
	}
	if failed > 0 {
		return scanned, fmt.Errorf("storage reconciliation failed for %d workspace(s)", failed)
	}
	return scanned, nil
}

func (s *Service) reconcileWorkspaceAfterRestore(ctx context.Context, workspace sqlcgen.ListDriveWorkspacesRow) error {
	if s.isS3Workspace(workspace.WorkspaceID, workspace.StorageSlug) {
		return s.reconcileS3WorkspaceAfterRestore(ctx, workspace)
	}
	unlock := s.lockWorkspace(workspace.WorkspaceID)
	if s.isS3Workspace(workspace.WorkspaceID, workspace.StorageSlug) {
		unlock()
		return s.reconcileS3WorkspaceAfterRestore(ctx, workspace)
	}
	outcome, err := s.scanAndReport(ctx, workspace, false, nil)
	unlock()
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		return err
	}
	if outcome.partial || outcome.unstable {
		return ErrUnavailable
	}
	s.ensureSearchIndexCurrent(ctx, workspace.WorkspaceID, false)
	return nil
}

func (s *Service) reconcileS3WorkspaceAfterRestore(ctx context.Context, workspace sqlcgen.ListDriveWorkspacesRow) error {
	outcome, err := s.scanS3Workspace(ctx, workspace)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		return err
	}
	if outcome.deferred || outcome.partial || outcome.unstable {
		return ErrUnavailable
	}
	s.ensureSearchIndexCurrent(ctx, workspace.WorkspaceID, false)
	if outcome.s3NoteTarget != nil {
		if noteErr := s.refreshS3NoteMetadata(ctx, workspace.WorkspaceID, *outcome.s3NoteTarget); noteErr != nil {
			return noteErr
		}
	}
	return nil
}
