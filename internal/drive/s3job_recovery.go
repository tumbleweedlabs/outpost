package drive

import (
	"context"
	"encoding/json"
	"errors"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// Roll back unpublished destination objects before reconciliation can expose
// half a copy. A published checkpoint means that all destination objects are
// recoverable and the original item identities already refer to them.
func (s *Service) reconcileFailedS3Copies(ctx context.Context, workspaceID string, target s3WorkspaceTarget, seen []foundItem) ([]foundItem, error) {
	rows, err := s.store.Queries().ListFailedS3CopyCleanups(ctx, jobText(workspaceID))
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return seen, nil
	}
	m := &s3StorageBackend{target: target, client: s.s3WriteClient(target)}
	for _, row := range rows {
		var payload s3MutationPayload
		if err := json.Unmarshal([]byte(row.PayloadJson), &payload); err != nil {
			return nil, err
		}
		if payload.Binding != target.bindingKey() || payload.Next >= len(payload.Plans) {
			continue
		}
		plan := payload.Plans[payload.Next]
		removed := make(map[string]bool)
		var cleanupErr error
		if s.cachedS3Permissions(target)&s3VerifiedDelete != 0 {
			removed, cleanupErr = m.rollbackS3Copy(ctx, plan, row.ID)
		} else {
			cleanupErr = ErrReadOnly
		}
		if cleanupErr != nil {
			s.logger.WarnContext(ctx, "S3 copy cleanup pending", "workspace_id", workspaceID, "job_id", row.ID, scanErrorAttr(cleanupErr))
			// The listing is older than cleanup. Hide the unfinished copy until
			// rollback or retry is possible. Existing index rows remain usable.
			for _, obj := range plan.Objects {
				removed[obj.Target] = true
			}
		} else if err := s.store.WriteQueries().FinishFailedS3CopyCleanup(ctx, sqlcgen.FinishFailedS3CopyCleanupParams{
			ID: row.ID, WorkspaceID: jobText(workspaceID),
		}); err != nil {
			return nil, err
		}
		if len(removed) != 0 {
			seen = withoutS3CopyObjects(seen, plan.Target, removed)
		}
	}
	return seen, nil
}

func (m *s3StorageBackend) rollbackS3Copy(ctx context.Context, plan s3MutationPlan, token string) (map[string]bool, error) {
	removed := make(map[string]bool)
	for _, obj := range plan.Objects {
		key := m.target.objectKey(obj.Target)
		meta, err := m.client.HeadObject(ctx, key)
		if errors.Is(err, ErrNotFound) {
			removed[obj.Target] = true
			continue
		}
		if err != nil {
			return removed, err
		}
		if meta.Mutation != token || meta.Size != obj.Size {
			continue
		}
		if obj.Source != "" {
			// An external tool can remove the original while a job is stopped.
			// Preserve the staged bytes if they may be the only remaining copy.
			source, err := m.client.HeadObject(ctx, m.target.objectKey(obj.Source))
			if errors.Is(err, ErrNotFound) || err == nil && source.ETag != obj.ETag {
				return removed, ErrSourceChanged
			}
			if err != nil {
				return removed, err
			}
		}
		if err := m.client.deleteObject(ctx, key, meta.ETag); err != nil && !errors.Is(err, ErrNotFound) {
			return removed, err
		}
		removed[obj.Target] = true
	}
	return removed, nil
}

func withoutS3CopyObjects(seen []foundItem, root string, removed map[string]bool) []foundItem {
	// S3 discovery emits folders before files. Walk backward to keep an
	// inferred folder if a surviving external object still needs it.
	touched := make(map[string]bool)
	for rel := range removed {
		for parent := path.Dir(strings.TrimSuffix(rel, "/")); parent != "."; parent = path.Dir(parent) {
			touched[parent] = true
		}
	}
	parents := make(map[string]bool)
	filtered := make([]foundItem, 0, len(seen))
	for i := len(seen) - 1; i >= 0; i-- {
		item := seen[i]
		within := item.relPath == root || strings.HasPrefix(item.relPath, root+"/")
		if within {
			removedFolder := removed[item.relPath+"/"] || !item.explicitFolder && touched[item.relPath]
			if item.isDir && !parents[item.relPath] && removedFolder || !item.isDir && removed[item.relPath] {
				continue
			}
		}
		if split := strings.LastIndexByte(item.relPath, '/'); split >= 0 {
			parents[item.relPath[:split]] = true
		}
		filtered = append(filtered, item)
	}
	for lo, hi := 0, len(filtered)-1; lo < hi; lo, hi = lo+1, hi-1 {
		filtered[lo], filtered[hi] = filtered[hi], filtered[lo]
	}
	return filtered
}
