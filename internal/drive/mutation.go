package drive

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"os"
	"path"
	"strings"
	"sync"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Lock the Workspace from filesystem inspection through index commit so a
// scan cannot index the storage half of a write before the commit records it.
type workspaceMutationLock struct {
	sync.Mutex
	users int // Holders and waiters, guarded by mutationLocksMu.
}

func (s *Service) lockWorkspace(workspaceID string) func() {
	s.mutationLocksMu.Lock()
	lock := s.mutationLocks[workspaceID]
	if lock == nil {
		lock = &workspaceMutationLock{}
		s.mutationLocks[workspaceID] = lock
	}
	lock.users++
	s.mutationLocksMu.Unlock()
	lock.Lock()
	return func() {
		lock.Unlock()
		s.mutationLocksMu.Lock()
		lock.users--
		if lock.users == 0 {
			delete(s.mutationLocks, workspaceID)
		}
		s.mutationLocksMu.Unlock()
	}
}

type storageMutation struct {
	root        *os.Root
	workspaceID string
	queries     *sqlcgen.Queries
	applied     []appliedMutation
	needsScan   bool
	finalize    func(context.Context, *sqlcgen.Queries, []Item) error
}

type appliedMutation struct {
	entries         []foundItem // Parent before children.
	move            *sqlcgen.DriveItem
	trashTransition string
	uploaded        bool
}

func (s *Service) mutate(ctx context.Context, workspaceID string, apply func(*storageMutation) error) ([]Item, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return nil, err
	}
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	m, err := s.openMutation(ctx, s.store.Queries(), workspaceID)
	if err != nil {
		return nil, err
	}
	defer m.root.Close()
	applyErr := apply(m)
	if len(m.applied) == 0 {
		if m.needsScan {
			return nil, errors.Join(ErrPartialMutation, applyErr, s.recoverMutation(ctx, m))
		}
		return nil, applyErr
	}

	// Finish indexing changes that reached disk, even after disconnection or
	// a failure later in a batch. No SQLite writer is held during file IO.
	indexCtx := context.WithoutCancel(ctx)
	items, err := s.commitMutation(indexCtx, m)
	if err != nil {
		clean, rollbackErr := s.rollbackMoves(indexCtx, m)
		s.logger.ErrorContext(indexCtx, "could not index committed Drive mutation", "workspace_id", workspaceID, "error", err)
		if !clean {
			return nil, errors.Join(ErrPartialMutation, applyErr, err, rollbackErr, s.recoverMutation(indexCtx, m))
		}
		return nil, errors.Join(applyErr, err)
	}
	if applyErr != nil {
		if m.needsScan {
			applyErr = errors.Join(applyErr, s.recoverMutation(indexCtx, m))
		}
		return items, errors.Join(ErrPartialMutation, applyErr)
	}
	return items, nil
}

func (s *Service) commitMutation(ctx context.Context, m *storageMutation) ([]Item, error) {
	// Capture hashes from the committed version before entering SQLite's
	// writer. If an external editor won the race, the original fingerprint
	// still lets the next scan report that edit.
	var folders []sqlcgen.DriveItem
	if s.noteMetadataEnabled {
		var err error
		folders, err = m.queries.ListRegisteredNoteFolders(ctx, m.workspaceID)
		if err != nil {
			return nil, err
		}
	}
	refreshNotes := false
	for _, op := range m.applied {
		refreshNotes = refreshNotes || op.move != nil
		for i := range op.entries {
			found := &op.entries[i]
			if !found.info.IsDir() {
				found.contentHash, _ = hashObservation(ctx, m.root, *found)
				if op.move == nil {
					s.prepareNoteMetadata(m.root, found, folders)
				}
			}
		}
	}
	var items []Item
	var changes []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		items, changes, err = s.indexMutation(ctx, q, m)
		if err != nil || m.finalize == nil {
			return err
		}
		return m.finalize(ctx, q, items)
	})
	if err == nil {
		s.notifyChanges(changes)
		for i, op := range m.applied {
			if op.uploaded {
				s.queueUploadedThumbnail(m.workspaceID, items[i])
			}
		}
		if refreshNotes {
			if refreshErr := s.refreshLocalNoteMetadata(ctx, m.root, m.workspaceID); refreshErr != nil {
				s.logger.WarnContext(ctx, "could not refresh Notes after Drive move", "error", refreshErr)
			}
		}
	}
	return items, err
}

// Recover changed storage before releasing the mutation lock. A successful
// scan leaves the Workspace available. Persistent storage/index errors can
// still be retried by the next reconciliation or restart.
func (s *Service) recoverMutation(ctx context.Context, m *storageMutation) error {
	s.unavailable.Store(m.workspaceID, struct{}{})
	ctx = context.WithoutCancel(ctx)
	if _, err := s.scan(ctx, m.root, m.workspaceID, false, nil); err != nil {
		s.logger.ErrorContext(ctx, "could not recover Drive index after mutation", "workspace_id", m.workspaceID, "error", err)
		return err
	}
	s.unavailable.Delete(m.workspaceID)
	return nil
}

func (s *Service) openMutation(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (*storageMutation, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	root, err := s.openWorkspaceStorage(ctx, q, workspaceID)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	return &storageMutation{root: root, workspaceID: workspaceID, queries: q}, nil
}

func (m *storageMutation) folderPath(ctx context.Context, folderID string) (string, error) {
	if folderID == "" {
		return ".", nil
	}
	parent, err := findVisibleItem(ctx, m.queries, m.workspaceID, folderID)
	if err != nil {
		return "", err
	}
	if parent.Kind != "folder" {
		return "", ErrNotFound
	}
	return parent.RelPath, nil
}

func (m *storageMutation) openFolder(rel string) (*os.Root, error) {
	folder, err := openRelativeDirectory(m.root, rel)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNotFound
	}
	return folder, err
}

func (s *Service) indexMutation(ctx context.Context, q *sqlcgen.Queries, m *storageMutation) ([]Item, []wsync.Change, error) {
	items := make([]Item, 0, len(m.applied))
	var changes []wsync.Change
	for _, op := range m.applied {
		target := op.entries[0].relPath
		if !op.entries[0].preserveIdentity && op.trashTransition != trashMoving {
			removed, err := s.removeStaleSubtree(ctx, q, m.workspaceID, target)
			if err != nil {
				return nil, nil, err
			}
			changes = append(changes, removed...)
		}
		if op.move != nil {
			row, moved, err := s.relocateSubtree(ctx, q, m.workspaceID, *op.move, op.entries[0], op.trashTransition == trashMoving)
			if err != nil {
				return nil, nil, err
			}
			changes = append(changes, moved...)
			if op.trashTransition != "" {
				change, err := s.finishTrashMove(ctx, q, row, op.trashTransition)
				if err != nil {
					return nil, nil, err
				}
				changes = append(changes, change)
			}
			item, err := itemWithStar(ctx, q, row)
			if err != nil {
				return nil, nil, err
			}
			items = append(items, item)
			continue
		}
		for i, found := range op.entries {
			row, indexed, err := s.indexItemTx(ctx, q, m.workspaceID, 0, found, true)
			if err != nil {
				return nil, nil, err
			}
			if found.noteMetadata != nil {
				if _, err := writeNoteMetadataTx(ctx, q, m.workspaceID, row.ID, noteMetadataContentVersion(found), *found.noteMetadata); err != nil {
					return nil, nil, err
				}
			}
			changes = append(changes, indexed...)
			if i == 0 {
				items = append(items, itemView(row))
			}
		}
	}
	return items, changes, nil
}

func driveSubtree(ctx context.Context, q *sqlcgen.Queries, workspaceID, rel string) ([]sqlcgen.DriveItem, error) {
	return q.ListDriveSubtree(ctx, sqlcgen.ListDriveSubtreeParams{
		Workspace: workspaceID, RootPath: rel, ChildStart: rel + "/", ChildEnd: rel + "0",
	})
}

// A successful exclusive filesystem commit proved the destination was vacant.
// Old rows at that path must not donate their identities to the new contents.
func (s *Service) removeStaleSubtree(ctx context.Context, q *sqlcgen.Queries, workspaceID, rel string) ([]wsync.Change, error) {
	rows, err := q.ListDriveVacantSubtree(ctx, sqlcgen.ListDriveVacantSubtreeParams{
		Workspace: workspaceID, RootPath: rel, ChildStart: rel + "/", ChildEnd: rel + "0",
	})
	if err != nil {
		return nil, err
	}
	var changes []wsync.Change
	for i := len(rows) - 1; i >= 0; i-- {
		row := rows[i]
		deleted, err := s.expireDriveItem(ctx, q, row)
		if err != nil {
			return nil, err
		}
		changes = append(changes, deleted...)
	}
	return changes, nil
}

func (s *Service) relocateSubtree(ctx context.Context, q *sqlcgen.Queries, workspaceID string, old sqlcgen.DriveItem, target foundItem, toTrash bool) (sqlcgen.DriveItem, []wsync.Change, error) {
	rows, err := driveSubtree(ctx, q, workspaceID, old.RelPath)
	if err != nil {
		return old, nil, err
	}
	if len(rows) == 0 || rows[0].ID != old.ID {
		return old, nil, sql.ErrNoRows
	}
	var parentID string
	if !toTrash {
		parentID, err = parentItemID(ctx, q, workspaceID, target.relPath)
		if err != nil {
			return old, nil, err
		}
	}
	classes := make(map[string]string, len(rows))
	var changes []wsync.Change
	for i, row := range rows {
		previousParent := row.ParentID
		originalName, originalPath, originalClass := row.Name, row.RelPath, row.Classification
		preserveBody := true
		row.RelPath = target.relPath + strings.TrimPrefix(row.RelPath, old.RelPath)
		row.Name = path.Base(row.RelPath)
		if i == 0 {
			row.ParentID, row.Classification = parentID, target.class
			if row.Kind == "file" {
				size, modified := target.info.Size(), target.info.ModTime().UnixNano()
				preserveBody = row.SizeBytes == size && row.ModifiedNs == modified
				if row.ContentHash != "" && target.contentHash != "" {
					preserveBody = row.ContentHash == target.contentHash
				}
				row.SizeBytes, row.ModifiedNs = size, modified
			}
			row.SelfWrite = selfWriteFingerprint(target.info)
		} else {
			row.Classification = classify(row.Name, row.Kind == "folder", classes[row.ParentID])
		}
		classes[row.ID] = row.Classification
		updated, err := q.RelocateDriveItem(ctx, sqlcgen.RelocateDriveItemParams{
			RelPath: row.RelPath, ParentID: row.ParentID, Name: row.Name, SizeBytes: row.SizeBytes,
			ModifiedNs: row.ModifiedNs, Classification: row.Classification, SelfWrite: row.SelfWrite,
			WorkspaceID: workspaceID, ID: row.ID,
		})
		if err != nil {
			return old, nil, err
		}
		if updated != 1 {
			return old, nil, sql.ErrNoRows
		}
		if i == 0 {
			if err := setDriveObservation(ctx, q, workspaceID, row.ID, target); err != nil {
				return old, nil, err
			}
		}
		if toTrash {
			if i == 0 {
				if err := s.syncDriveFTSTx(ctx, q, workspaceID, row.ID, originalName, originalPath, row.Kind, originalClass, false, preserveBody); err != nil {
					return old, nil, err
				}
			} else {
				if err := s.deleteDriveFTSTx(ctx, q, workspaceID, row.ID); err != nil {
					return old, nil, err
				}
			}
		} else {
			if err := s.syncDriveFTSTx(ctx, q, workspaceID, row.ID, row.Name, row.RelPath, row.Kind, row.Classification, false, preserveBody); err != nil {
				return old, nil, err
			}
		}
		rows[i] = row
		op, eventParent := wsync.OpUpsert, row.ParentID
		if toTrash {
			op, eventParent = wsync.OpDelete, previousParent
		}
		change, err := s.appendChange(ctx, q, workspaceID, row.ID, eventParent, op)
		if err != nil {
			return old, nil, err
		}
		changes = append(changes, change)
	}
	if toTrash && s.onItemsInvalidated != nil {
		itemIDs := make([]string, len(rows))
		for i, row := range rows {
			itemIDs[i] = row.ID
		}
		extra, err := s.onItemsInvalidated(ctx, q, workspaceID, itemIDs, "trashed")
		if err != nil {
			return old, nil, err
		}
		changes = append(changes, extra...)
	}
	return rows[0], changes, nil
}

func (s *Service) notifyChanges(changes []wsync.Change) {
	for _, change := range changes {
		s.sync.NotifyChange(change)
	}
}

func (m *storageMutation) recordNew(parentPath, name string, info fs.FileInfo) {
	m.applied = append(m.applied, appliedMutation{entries: []foundItem{{
		relPath: itemPath(parentPath, name), info: info, class: classify(name, info.IsDir(), visible),
	}}})
}

func firstItem(items []Item) Item {
	if len(items) == 0 {
		return Item{}
	}
	return items[0]
}
