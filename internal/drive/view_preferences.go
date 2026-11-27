package drive

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// SetStars changes SQLite metadata by stable item ID. Both the selection and
// its change records commit together.
func (s *Service) SetStars(ctx context.Context, workspaceID string, ids []string, starred, showHidden bool, authorize func(context.Context, *sqlcgen.Queries) error) error {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return err
	}
	var changes []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		for _, id := range ids {
			row, err := findBrowsableItem(ctx, q, workspaceID, id, showHidden)
			if err != nil {
				return err
			}
			var changed int64
			if starred {
				changed, err = q.InsertDriveStar(ctx, sqlcgen.InsertDriveStarParams{WorkspaceID: workspaceID, ItemID: id})
			} else {
				changed, err = q.DeleteDriveStar(ctx, sqlcgen.DeleteDriveStarParams{WorkspaceID: workspaceID, ItemID: id})
			}
			if err != nil {
				return err
			}
			if changed != 0 {
				change, err := s.appendChange(ctx, q, workspaceID, id, row.ParentID, wsync.OpUpsert)
				if err != nil {
					return err
				}
				changes = append(changes, change)
			}
		}
		return nil
	})
	if err == nil {
		s.notifyChanges(changes)
	}
	return err
}

func (s *Service) SetFolderLayout(ctx context.Context, workspaceID, id, layout string, showHidden bool, authorize func(context.Context, *sqlcgen.Queries) error) error {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return err
	}
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		row, err := findBrowsableItem(ctx, q, workspaceID, id, showHidden)
		if err != nil {
			return err
		}
		if row.Kind != "folder" {
			return ErrNotFound
		}

		op := wsync.OpUpsert
		if layout == "default" {
			op = wsync.OpDelete
			err = q.DeleteDriveFolderLayout(ctx, sqlcgen.DeleteDriveFolderLayoutParams{WorkspaceID: workspaceID, ItemID: id})
		} else {
			err = q.SetDriveFolderLayout(ctx, sqlcgen.SetDriveFolderLayoutParams{WorkspaceID: workspaceID, ItemID: id, Layout: layout})
		}
		if err != nil {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID: workspaceID, Pillar: "drive", ResourceType: "folder_layout", ResourceID: id, ParentID: row.ParentID, Op: op,
		})
		return err
	})
	if err == nil {
		s.sync.NotifyChange(change)
	}
	return err
}
