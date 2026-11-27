package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const indexBatchSize = 128

type foundItem struct {
	relPath          string
	info             fs.FileInfo
	class            string
	preserveIdentity bool // A conditional write to an existing indexed file.
}

func (s *Service) scan(ctx context.Context, root *os.Root, workspaceID string, startup bool) error {
	generation, err := s.store.WriteQueries().AdvanceDriveScan(ctx, workspaceID)
	if err != nil {
		return err
	}
	batch := make([]foundItem, 0, indexBatchSize)
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for _, found := range batch {
				if _, _, err := s.indexItemTx(ctx, q, workspaceID, generation, found, false); err != nil {
					return err
				}
			}
			return nil
		})
		batch = batch[:0]
		return err
	}
	walk := discovery{
		visit: func(found foundItem) error {
			batch = append(batch, found)
			if len(batch) == cap(batch) {
				return flush()
			}
			return nil
		},
		skip: func(rel string, cause error) error {
			if rel == "." {
				return cause
			}
			s.logger.WarnContext(ctx, "Drive scan could not inspect path", "workspace_id", workspaceID, "path", rel, "error", cause)
			return s.retainSubtree(ctx, workspaceID, generation, rel)
		},
	}
	if startup {
		walk.reapTransient = s.reapLocalStage
	}
	err = walk.discover(ctx, root, ".", visible)
	if err != nil {
		return err
	}
	if err := flush(); err != nil {
		return err
	}

	// A failed or partial walk must never remove entries it did not reach.
	for {
		var count int
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			deleted, err := q.DeleteUnseenDriveItems(ctx, sqlcgen.DeleteUnseenDriveItemsParams{Workspace: workspaceID, ScanGeneration: generation})
			if err != nil {
				return err
			}
			count = len(deleted)
			for _, row := range deleted {
				if _, err := s.appendChange(ctx, q, workspaceID, row.ID, row.ParentID, wsync.OpDelete); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil || count == 0 {
			return err
		}
	}
}

// retainSubtree protects rows whose paths were not confirmed absent. The
// slash-delimited range covers descendants without matching adjacent names or
// interpreting characters in external filenames as SQL patterns.
func (s *Service) retainSubtree(ctx context.Context, workspaceID string, generation int64, rel string) error {
	for {
		count, err := s.store.WriteQueries().RetainDriveSubtree(ctx, sqlcgen.RetainDriveSubtreeParams{
			Workspace: workspaceID, ScanGeneration: generation, Subtree: rel,
			ChildStart: rel + "/", SubtreeEnd: rel + "0",
		})
		if err != nil || count < indexBatchSize {
			return err
		}
	}
}

type discovery struct {
	visit         func(foundItem) error
	skip          func(string, error) error
	reapTransient func(*os.Root, string, fs.FileInfo) error
}

func (d discovery) discover(ctx context.Context, root *os.Root, rel, inherited string) error {
	dir, err := root.Open(".")
	if err != nil {
		return d.skip(rel, err)
	}
	defer dir.Close()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		names, readErr := dir.Readdirnames(indexBatchSize)
		for _, name := range names {
			if !utf8.ValidString(name) || !filepath.IsLocal(name) {
				continue
			}
			childPath := itemPath(rel, name)
			info, err := root.Lstat(name)
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				if err := d.skip(childPath, err); err != nil {
					return err
				}
				continue
			}
			if !info.IsDir() && !info.Mode().IsRegular() {
				continue
			}
			class := classify(name, info.IsDir(), inherited)
			if class == transient && d.reapTransient != nil {
				if err := d.reapTransient(root, name, info); err != nil {
					if err := d.skip(childPath, err); err != nil {
						return err
					}
				}
			}
			if class == protected || class == transient {
				continue
			}
			found := foundItem{relPath: childPath, info: info, class: class}
			if info.IsDir() {
				err = d.discoverChild(ctx, root, found)
			} else {
				err = d.visit(found)
			}
			if err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return d.skip(rel, readErr)
		}
	}
}

func (d discovery) discoverChild(ctx context.Context, parent *os.Root, found foundItem) error {
	child, err := openDirectory(parent, path.Base(found.relPath))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return d.skip(found.relPath, err)
	}
	defer child.Close()
	info, err := child.Stat(".")
	if err != nil {
		return d.skip(found.relPath, err)
	}
	if !os.SameFile(found.info, info) {
		return d.skip(found.relPath, ErrUnsafePath)
	}
	if err := d.visit(found); err != nil {
		return err
	}
	return d.discover(ctx, child, found.relPath, found.class)
}

func (s *Service) indexItemTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, generation int64, found foundItem, selfWrite bool) (sqlcgen.DriveItem, []wsync.Change, error) {
	parentID, err := parentItemID(ctx, q, workspaceID, found.relPath)
	if err != nil {
		return sqlcgen.DriveItem{}, nil, err
	}
	row, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: found.relPath})
	created := errors.Is(err, sql.ErrNoRows)
	if err != nil && !created {
		return row, nil, err
	}
	kind := "file"
	size, modified := found.info.Size(), found.info.ModTime().UnixNano()
	if found.info.IsDir() {
		// Adding a child changes a directory mtime. The child's change record
		// already represents that operation.
		kind, size, modified = "folder", 0, 0
	}
	var changes []wsync.Change
	if !created && (selfWrite && !found.preserveIdentity || row.Kind != kind) {
		// A successful create-only commit proves the old path was vacant.
		// A different kind likewise cannot represent the old item.
		if err := q.DeleteDriveItem(ctx, sqlcgen.DeleteDriveItemParams{WorkspaceID: workspaceID, ID: row.ID}); err != nil {
			return row, nil, err
		}
		deleted, err := s.appendChange(ctx, q, workspaceID, row.ID, row.ParentID, wsync.OpDelete)
		if err != nil {
			return row, nil, err
		}
		changes = append(changes, deleted)
		row = sqlcgen.DriveItem{}
		created = true
	}
	fingerprint := selfWriteFingerprint(found.info)
	externalEdit := kind == "file" && strings.HasPrefix(row.SelfWrite, "v1:") && row.SelfWrite != fingerprint
	changed := created || selfWrite || externalEdit || row.SizeBytes != size || row.ModifiedNs != modified ||
		row.Classification != found.class || row.ParentID != parentID
	if created {
		row.ID, err = id.New(id.PrefixItem)
		if err != nil {
			return row, nil, err
		}
	}
	if generation == 0 {
		generation = row.ScanGeneration
	}
	row.WorkspaceID, row.RelPath, row.ParentID = workspaceID, found.relPath, parentID
	row.Name, row.Kind, row.SizeBytes, row.ModifiedNs = path.Base(found.relPath), kind, size, modified
	row.Classification, row.ScanGeneration = found.class, generation
	if selfWrite {
		row.SelfWrite = fingerprint
	} else if changed {
		row.SelfWrite = ""
	}
	if err := q.UpsertDriveItem(ctx, sqlcgen.UpsertDriveItemParams{
		ID: row.ID, WorkspaceID: workspaceID, RelPath: row.RelPath, ParentID: parentID,
		Name: row.Name, Kind: kind, SizeBytes: size, ModifiedNs: modified, Classification: row.Classification,
		ScanGeneration: generation, SelfWrite: row.SelfWrite,
	}); err != nil {
		return row, nil, err
	}
	if !changed {
		return row, nil, nil
	}
	change, err := s.appendChange(ctx, q, workspaceID, row.ID, parentID, wsync.OpUpsert)
	return row, append(changes, change), err
}

// selfWriteFingerprint describes the observed post-write state at the indexed
// path. A watcher can compare it under the mutation lock before suppressing
// an echo, instead of suppressing every event for a path or a time window.
func selfWriteFingerprint(info fs.FileInfo) string {
	return fmt.Sprintf("v1:%s:%d:%d:%s", info.Mode().Type(), info.Size(), info.ModTime().UnixNano(), localIdentity(info))
}

func (s *Service) appendChange(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, parentID string, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID: workspaceID, Pillar: "drive", ResourceType: "item", ResourceID: itemID, ParentID: parentID, Op: op,
	})
}
