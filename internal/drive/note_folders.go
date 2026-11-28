package drive

import (
	"context"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const notesRoot = "Notes"

var ErrProtectedNotes = errors.New("The Workspace Notes folder is protected. Remove Notes from the selection and retry, or select items inside it.")

func (s *Service) recordNotesAvailability(workspaceID, location string, err error) {
	if err == nil {
		s.notesUnavailable.Delete(workspaceID)
		return
	}
	reason := "the folder could not be created"
	switch {
	case errors.Is(err, ErrNameTaken):
		reason = "the path is occupied"
	case errors.Is(err, ErrReadOnly):
		reason = "the storage assignment lacks Write permission"
	}
	s.notesUnavailable.Store(workspaceID, location+" is unavailable because "+reason+".")
}

func protectedNotes(row sqlcgen.DriveItem) bool {
	return row.Kind == "folder" && row.RelPath == notesRoot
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
