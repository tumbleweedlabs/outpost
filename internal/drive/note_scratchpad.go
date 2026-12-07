package drive

import (
	"context"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const scratchpadFileName = "Scratchpad.md"

// OpenScratchpadNote resolves the Workspace's Scratchpad note by saved item ID
// when it is still visible in a registered Note Folder, or otherwise opens or
// creates Notes/Scratchpad.md in the Workspace's Notes folder and pins it.
func (s *Service) OpenScratchpadNote(
	ctx context.Context,
	workspaceID, scratchpadID string,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (NoteDocument, error) {
	if existing, err := s.openExistingScratchpad(ctx, workspaceID, scratchpadID, authorize); err != nil {
		return NoteDocument{}, err
	} else if existing != nil {
		return *existing, nil
	}

	var pinChange wsync.Change
	var pinnedInCreate bool
	doc, err := s.CreateNote(ctx, workspaceID, "", scratchpadFileName, nil, NoteCreateOptions{
		openExisting: true,
		Before: func(ctx context.Context, q *sqlcgen.Queries) (*NoteDocument, error) {
			if authorize != nil {
				if err := authorize(ctx, q); err != nil {
					return nil, err
				}
			}
			return nil, nil
		},
		Remember: func(ctx context.Context, q *sqlcgen.Queries, created NoteDocument) error {
			changed, err := q.InsertNotePin(ctx, sqlcgen.InsertNotePinParams{
				WorkspaceID: workspaceID,
				ItemID:      created.ID,
			})
			if err != nil {
				return err
			}
			pinnedInCreate = true
			if changed != 0 {
				pinChange, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
					WorkspaceID:  workspaceID,
					Pillar:       "notes",
					ResourceType: "note_pin",
					ResourceID:   created.ID,
					Op:           wsync.OpUpsert,
				})
				return err
			}
			return nil
		},
	})
	if err == nil {
		if pinnedInCreate {
			if pinChange.Seq != 0 {
				s.sync.NotifyChange(pinChange)
			}
			return doc, nil
		}
		if err := s.pinScratchpadNote(ctx, workspaceID, doc.ID); err != nil {
			return NoteDocument{}, err
		}
		return doc, nil
	}
	if errors.Is(err, ErrDailyNoteFolderUnavailable) {
		return NoteDocument{}, ErrNoNoteFolder
	}
	if !errors.Is(err, ErrReadOnly) {
		return NoteDocument{}, err
	}

	// A read-only S3 Workspace can still open an existing Scratchpad note.
	unlock := s.lockWorkspace(workspaceID)
	if err := s.workspaceStatus(workspaceID); err != nil {
		unlock()
		return NoteDocument{}, err
	}
	q := s.store.Queries()
	if authorize != nil {
		if err := authorize(ctx, q); err != nil {
			unlock()
			return NoteDocument{}, err
		}
	}
	target, remote, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if err != nil {
		unlock()
		return NoteDocument{}, err
	}
	if !remote {
		unlock()
		return NoteDocument{}, ErrReadOnly
	}
	destination, folders, err := noteDestination(ctx, q, workspaceID, "", NoteCreateOptions{})
	if err != nil {
		unlock()
		return NoteDocument{}, err
	}
	m := s.newS3Mutation(workspaceID, target, q)
	existing, err := s.findDailyNote(ctx, m, destination, scratchpadFileName, folders)
	unlock()
	if errors.Is(err, ErrDailyNoteFolderUnavailable) {
		return NoteDocument{}, ErrNoNoteFolder
	}
	if err != nil {
		return NoteDocument{}, err
	}
	if existing == nil {
		return NoteDocument{}, ErrReadOnly
	}
	if err := s.pinScratchpadNote(ctx, workspaceID, existing.ID); err != nil {
		return NoteDocument{}, err
	}
	return *existing, nil
}

func (s *Service) openExistingScratchpad(
	ctx context.Context,
	workspaceID, itemID string,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (*NoteDocument, error) {
	if itemID == "" {
		return nil, nil
	}
	unlock := s.lockWorkspace(workspaceID)
	if err := s.workspaceStatus(workspaceID); err != nil {
		unlock()
		return nil, err
	}
	q := s.store.Queries()
	if authorize != nil {
		if err := authorize(ctx, q); err != nil {
			unlock()
			return nil, err
		}
	}
	row, err := findVisibleItem(ctx, q, workspaceID, itemID)
	if errors.Is(err, ErrNotFound) {
		unlock()
		return nil, nil
	}
	if err != nil {
		unlock()
		return nil, err
	}
	if row.Kind != "file" || !IsMarkdownName(row.Name) {
		unlock()
		return nil, nil
	}
	folders, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
	if err != nil {
		unlock()
		return nil, err
	}
	if _, ok := owningNoteFolder(row.RelPath, folders); !ok {
		unlock()
		return nil, nil
	}
	backend, err := s.openReadBackend(ctx, q, workspaceID)
	unlock()
	if err != nil {
		return nil, err
	}
	defer backend.Close()

	var onOpen func(*Content, error)
	if backend.Kind() == StorageBackendS3 {
		onOpen = func(content *Content, openErr error) {
			s.reconcileS3ReadContent(ctx, workspaceID, row, content, openErr)
		}
	}
	doc, err := readNoteFromBackendWithHook(ctx, backend, row, folders, onOpen)
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &doc, nil
}

func (s *Service) pinScratchpadNote(ctx context.Context, workspaceID, itemID string) error {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	if err := s.workspaceStatus(workspaceID); err != nil {
		return err
	}
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changed, err := q.InsertNotePin(ctx, sqlcgen.InsertNotePinParams{
			WorkspaceID: workspaceID,
			ItemID:      itemID,
		})
		if err != nil || changed == 0 {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "notes",
			ResourceType: "note_pin",
			ResourceID:   itemID,
			Op:           wsync.OpUpsert,
		})
		return err
	})
	if err == nil && change.Seq != 0 {
		s.sync.NotifyChange(change)
	}
	return err
}
