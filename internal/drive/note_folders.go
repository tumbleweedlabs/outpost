package drive

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	ErrNoteFolderOverlap  = errors.New("drive: overlapping Note Folder")
	ErrNoteFolderPosition = errors.New("drive: invalid Note Folder position")
)

func (s *Service) RegisterNoteFolder(ctx context.Context, workspaceID, itemID string, authorize func(context.Context, *sqlcgen.Queries) error) error {
	if err := s.CheckWritable(ctx, workspaceID); err != nil {
		return err
	}
	return s.changeNoteMetadata(ctx, workspaceID, "note_folder", itemID, wsync.OpUpsert, authorize, func(ctx context.Context, q *sqlcgen.Queries) (bool, error) {
		folder, err := findVisibleItem(ctx, q, workspaceID, itemID)
		if err != nil {
			return false, err
		}
		if folder.Kind != "folder" || strings.HasPrefix(folder.RelPath, trashDirectory+"/") {
			return false, ErrNotFound
		}
		registered, err := q.NoteFolderRegistrationExists(ctx, sqlcgen.NoteFolderRegistrationExistsParams{
			WorkspaceID: workspaceID, ItemID: itemID,
		})
		if err != nil || registered {
			return false, err
		}
		overlaps, err := q.HasNoteFolderOverlap(ctx, sqlcgen.HasNoteFolderOverlapParams{
			WorkspaceID: workspaceID, FolderPath: folder.RelPath,
			ChildStart: folder.RelPath + "/", ChildEnd: folder.RelPath + "0",
		})
		if err != nil {
			return false, err
		}
		if overlaps {
			return false, ErrNoteFolderOverlap
		}
		return true, q.AppendNoteFolderRegistration(ctx, sqlcgen.AppendNoteFolderRegistrationParams{WorkspaceID: workspaceID, ItemID: itemID})
	})
}

func (s *Service) ReorderNoteFolder(ctx context.Context, workspaceID, itemID string, position int, authorize func(context.Context, *sqlcgen.Queries) error) error {
	return s.changeNoteMetadata(ctx, workspaceID, "note_folder", itemID, wsync.OpUpsert, authorize, func(ctx context.Context, q *sqlcgen.Queries) (bool, error) {
		folders, err := q.ListNoteFolderPositions(ctx, workspaceID)
		if err != nil {
			return false, err
		}
		from := slices.IndexFunc(folders, func(folder sqlcgen.ListNoteFolderPositionsRow) bool {
			return folder.ItemID == itemID
		})
		if from < 0 {
			return false, ErrNotFound
		}
		if position < 0 || position >= len(folders) {
			return false, ErrNoteFolderPosition
		}
		if from == position {
			return false, nil
		}
		// Reuse the active positions so registrations temporarily hidden by
		// storage changes keep their position when they reappear.
		ids := make([]string, 0, len(folders))
		for _, folder := range folders {
			ids = append(ids, folder.ItemID)
		}
		ids = slices.Insert(slices.Delete(ids, from, from+1), position, itemID)
		for i := min(from, position); i <= max(from, position); i++ {
			if err := q.UpdateNoteFolderPosition(ctx, sqlcgen.UpdateNoteFolderPositionParams{
				WorkspaceID: workspaceID, ItemID: ids[i], Position: folders[i].Position,
			}); err != nil {
				return false, err
			}
		}
		return true, nil
	})
}

func (s *Service) UnregisterNoteFolder(ctx context.Context, workspaceID, itemID string, authorize func(context.Context, *sqlcgen.Queries) error) error {
	return s.changeNoteMetadata(ctx, workspaceID, "note_folder", itemID, wsync.OpDelete, authorize, func(ctx context.Context, q *sqlcgen.Queries) (bool, error) {
		deleted, err := q.DeleteNoteFolderRegistration(ctx, sqlcgen.DeleteNoteFolderRegistrationParams{
			WorkspaceID: workspaceID, ItemID: itemID,
		})
		if err == nil && deleted == 0 {
			return false, ErrNotFound
		}
		if err == nil && deleted != 0 && s.noteMetadataEnabled {
			err = pruneUnregisteredNoteMetadataTx(ctx, q, workspaceID)
		}
		return deleted != 0, err
	})
}

func (s *Service) changeNoteMetadata(ctx context.Context, workspaceID, resourceType, itemID string, op wsync.Op,
	authorize func(context.Context, *sqlcgen.Queries) error,
	update func(context.Context, *sqlcgen.Queries) (bool, error),
) error {
	unlock := s.lockWorkspace(workspaceID)
	if err := s.workspaceStatus(workspaceID); err != nil {
		unlock()
		return err
	}
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		changed, err := update(ctx, q)
		if err != nil || !changed {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID: workspaceID, Pillar: "notes", ResourceType: resourceType, ResourceID: itemID, Op: op,
		})
		return err
	})
	if err == nil && change.Seq != 0 {
		s.sync.NotifyChange(change)
	}
	unlock()
	if err == nil && change.Seq != 0 && s.noteMetadataEnabled && resourceType == "note_folder" && op == wsync.OpUpsert {
		if refreshErr := s.refreshRegisteredNoteMetadata(context.WithoutCancel(ctx), workspaceID); refreshErr != nil {
			s.logger.WarnContext(ctx, "could not refresh Notes after changing Note Folders", "error", refreshErr)
		}
	}
	return err
}

func (s *Service) SetNotePinned(ctx context.Context, workspaceID, itemID string, pinned bool, authorize func(context.Context, *sqlcgen.Queries) error) error {
	op := wsync.OpUpsert
	if !pinned {
		op = wsync.OpDelete
	}
	return s.changeNoteMetadata(ctx, workspaceID, "note_pin", itemID, op, authorize, func(ctx context.Context, q *sqlcgen.Queries) (bool, error) {
		row, err := findVisibleItem(ctx, q, workspaceID, itemID)
		if err != nil {
			return false, err
		}
		if row.Kind != "file" || !IsMarkdownName(row.Name) {
			return false, ErrNotFound
		}
		folders, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return false, err
		}
		if _, ok := owningNoteFolder(row.RelPath, folders); !ok {
			return false, ErrNotFound
		}
		var changed int64
		if pinned {
			changed, err = q.InsertNotePin(ctx, sqlcgen.InsertNotePinParams{WorkspaceID: workspaceID, ItemID: itemID})
		} else {
			changed, err = q.DeleteNotePin(ctx, sqlcgen.DeleteNotePinParams{WorkspaceID: workspaceID, ItemID: itemID})
		}
		return changed != 0, err
	})
}
