package drive

import (
	"context"
	"database/sql"
	"errors"
	"io"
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
}

type appliedMutation struct {
	entries []foundItem // Parent before children.
	move    *sqlcgen.DriveItem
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
	// Capture hashes from the committed version before entering SQLite's
	// writer. If an external editor won the race, the original fingerprint
	// still lets the next scan report that edit.
	for _, op := range m.applied {
		for i := range op.entries {
			found := &op.entries[i]
			if !found.info.IsDir() {
				found.contentHash, _ = hashObservation(indexCtx, m.root, *found)
			}
		}
	}
	var items []Item
	var changes []wsync.Change
	err = s.store.WriteTx(indexCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		items, changes, err = s.indexMutation(ctx, q, m)
		return err
	})
	if err != nil {
		clean, rollbackErr := m.rollbackMoves()
		s.logger.ErrorContext(indexCtx, "could not index committed Drive mutation", "workspace_id", workspaceID, "error", err)
		if !clean {
			return nil, errors.Join(ErrPartialMutation, applyErr, err, rollbackErr, s.recoverMutation(indexCtx, m))
		}
		return nil, errors.Join(applyErr, err)
	}
	s.notifyChanges(changes)
	if applyErr != nil {
		if m.needsScan {
			applyErr = errors.Join(applyErr, s.recoverMutation(indexCtx, m))
		}
		return items, errors.Join(ErrPartialMutation, applyErr)
	}
	return items, nil
}

// Recover changed storage before releasing the mutation lock. A successful
// scan leaves the Workspace available. Persistent storage/index errors can
// still be retried by the next reconciliation or restart.
func (s *Service) recoverMutation(ctx context.Context, m *storageMutation) error {
	s.unavailable.Store(m.workspaceID, struct{}{})
	if _, err := s.scan(context.WithoutCancel(ctx), m.root, m.workspaceID, false, nil); err != nil {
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
		removed, err := s.removeStaleSubtree(ctx, q, m.workspaceID, target)
		if err != nil {
			return nil, nil, err
		}
		changes = append(changes, removed...)
		if op.move != nil {
			row, moved, err := s.relocateSubtree(ctx, q, m.workspaceID, *op.move, op.entries[0])
			if err != nil {
				return nil, nil, err
			}
			changes = append(changes, moved...)
			items = append(items, itemView(row))
			continue
		}
		for i, found := range op.entries {
			row, indexed, err := s.indexItemTx(ctx, q, m.workspaceID, 0, found, true)
			if err != nil {
				return nil, nil, err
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

func (s *Service) relocateSubtree(ctx context.Context, q *sqlcgen.Queries, workspaceID string, old sqlcgen.DriveItem, target foundItem) (sqlcgen.DriveItem, []wsync.Change, error) {
	rows, err := driveSubtree(ctx, q, workspaceID, old.RelPath)
	if err != nil {
		return old, nil, err
	}
	if len(rows) == 0 || rows[0].ID != old.ID {
		return old, nil, sql.ErrNoRows
	}
	parentID, err := parentItemID(ctx, q, workspaceID, target.relPath)
	if err != nil {
		return old, nil, err
	}
	classes := make(map[string]string, len(rows))
	var changes []wsync.Change
	for i, row := range rows {
		row.RelPath = target.relPath + strings.TrimPrefix(row.RelPath, old.RelPath)
		row.Name = path.Base(row.RelPath)
		if i == 0 {
			row.ParentID, row.Classification = parentID, target.class
			if row.Kind == "file" {
				row.SizeBytes, row.ModifiedNs = target.info.Size(), target.info.ModTime().UnixNano()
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
		rows[i] = row
		change, err := s.appendChange(ctx, q, workspaceID, row.ID, row.ParentID, wsync.OpUpsert)
		if err != nil {
			return old, nil, err
		}
		changes = append(changes, change)
	}
	return rows[0], changes, nil
}

func (s *Service) notifyChanges(changes []wsync.Change) {
	for _, change := range changes {
		s.sync.NotifyChange(change)
	}
}

// CreateFile is the create-only byte commit. Uploads can stage request bytes
// before entering mutate and reuse the same final scope, index and change
// commit. A conditional replace belongs beside this method.
func (s *Service) CreateFile(ctx context.Context, workspaceID, parentID, rawName string, source io.Reader) (Item, error) {
	name, err := normalizeName(rawName)
	if err != nil {
		return Item{}, err
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return Item{}, err
	}
	staging, err := s.openUploadStaging()
	if err != nil {
		return Item{}, err
	}
	defer staging.Close()
	stage, err := stageBytes(staging, cancelableCopy{ctx: ctx, input: source})
	if err != nil {
		return Item{}, err
	}
	defer staging.Remove(stage)

	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		parentPath, err := m.folderPath(ctx, parentID)
		if err != nil {
			return err
		}
		parent, err := m.openFolder(parentPath)
		if err != nil {
			return err
		}
		defer parent.Close()
		info, err := commitStagedFile(ctx, staging, parent, stage, name)
		if info != nil {
			m.recordNew(parentPath, name, info)
		}
		return err
	})
	return firstItem(items), err
}

func (s *Service) openUploadStaging() (*os.Root, error) {
	data, err := os.OpenRoot(s.dataDir)
	if err != nil {
		return nil, err
	}
	defer data.Close()
	if err := data.Mkdir("uploads", 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, err
	}
	return openDirectory(data, "uploads")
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
