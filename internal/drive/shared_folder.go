package drive

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// SharedLocation identifies an entry by its path relative to a live shared
// folder. An empty Path identifies the folder itself.
type SharedLocation struct {
	WorkspaceID string
	FolderID    string
	Path        string
}

// SharedEntry contains only recipient-visible metadata.
type SharedEntry struct {
	Name      string `json:"name"`
	Kind      string `json:"kind" enum:"file,folder"`
	Path      string `json:"path" doc:"Path relative to the shared folder."`
	SizeBytes int64  `json:"size_bytes"`
}

func shareablePath(rel string) bool {
	if rel == "." || !fs.ValidPath(rel) || strings.ContainsRune(rel, '\\') || strings.ContainsFunc(rel, unicode.IsControl) {
		return false
	}
	for part := range strings.SplitSeq(rel, "/") {
		if classify(part, true, visible) != visible {
			return false
		}
	}
	return true
}

// sharedRows resolves the current root by ID and the selection only by a
// canonical path beneath it. The caller supplies the index snapshot.
func sharedRows(ctx context.Context, q *sqlcgen.Queries, loc SharedLocation) (root, item sqlcgen.DriveItem, err error) {
	root, err = findVisibleItem(ctx, q, loc.WorkspaceID, loc.FolderID)
	if err != nil {
		return root, item, err
	}
	if root.Kind != "folder" || !shareablePath(root.RelPath) {
		return root, item, ErrNotFound
	}
	if loc.Path == "" {
		return root, root, nil
	}
	if !shareablePath(loc.Path) {
		return root, item, ErrNotFound
	}
	item, err = q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: loc.WorkspaceID, RelPath: root.RelPath + "/" + loc.Path,
	})
	if errors.Is(err, sql.ErrNoRows) || err == nil && (item.MissingSince != 0 || item.Classification != visible) {
		err = ErrNotFound
	}
	return root, item, err
}

// sharedStorage couples the visible index rows to the current storage binding.
// The caller holds the Workspace mutation lock through a local open.
func (s *Service) sharedStorage(ctx context.Context, loc SharedLocation) (*readStorage, sqlcgen.DriveItem, sqlcgen.DriveItem, error) {
	var root, item sqlcgen.DriveItem
	if err := s.workspaceStatus(loc.WorkspaceID); err != nil {
		return nil, root, item, err
	}
	q := s.store.Queries()
	root, item, err := sharedRows(ctx, q, loc)
	if err != nil {
		return nil, root, item, err
	}
	backend, err := s.openReadBackend(ctx, q, loc.WorkspaceID)
	if err != nil {
		return nil, root, item, readPathError(err)
	}
	return &readStorage{backend: backend}, root, item, nil
}

func (a *readStorage) inspectSharedFolder(ctx context.Context, row sqlcgen.DriveItem) (time.Time, error) {
	if row.Kind != "folder" {
		return time.Time{}, ErrNotFound
	}
	entry, err := a.backend.Stat(ctx, row.RelPath, storageStatOptions{
		Kind:                 "folder",
		LocalIdentity:        row.LocalIdentity,
		FallbackModifiedNs:   row.ModifiedNs,
		VerifyFolderPresence: true,
	})
	if err != nil {
		return time.Time{}, err
	}
	return entry.ModifiedAt, nil
}

func (s *Service) InspectSharedFolder(ctx context.Context, loc SharedLocation) (name string, modified time.Time, err error) {
	s.TouchWorkspace(loc.WorkspaceID)
	unlock := s.lockWorkspace(loc.WorkspaceID)
	defer unlock()
	a, root, item, err := s.sharedStorage(ctx, loc)
	if err != nil {
		return "", time.Time{}, err
	}
	defer func() { _ = a.Close() }()
	modified, err = a.inspectSharedFolder(ctx, root)
	if err == nil && item.ID != root.ID {
		modified, err = a.inspectSharedFolder(ctx, item)
	}
	return item.Name, modified, err
}

// ListSharedFolder pages through the current folder only. Each listed entry
// also has to exist on the live backend. A page can shrink if objects vanish
// before the scanner reconciles them.
func (s *Service) ListSharedFolder(ctx context.Context, loc SharedLocation, filter, cursor string, limit int) (pagination.Page[SharedEntry], error) {
	var result pagination.Page[SharedEntry]
	limit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return result, err
	}
	scope := fmt.Sprintf("%x:", sha256.Sum256([]byte(loc.FolderID+"\x00"+loc.Path+"\x00"+filter)))
	params := sqlcgen.ListSharedDriveChildrenParams{
		WorkspaceID: loc.WorkspaceID,
		NameFilter:  filter, PageSize: int64(limit + 1),
	}
	if cursor != "" {
		c, err := pagination.DecodeCursor(cursor)
		if err != nil {
			return result, err
		}
		key, ok := strings.CutPrefix(c.Timestamp, scope)
		if !ok || key == "" {
			return result, pagination.ErrInvalidCursor
		}
		params.AfterSortKey = sql.NullString{String: key, Valid: true}
		params.AfterName = sql.NullString{String: c.ID, Valid: true}
	} else {
		params.AfterSortKey.Valid, params.AfterName.Valid = true, true
	}

	s.TouchWorkspace(loc.WorkspaceID)
	unlock := s.lockWorkspace(loc.WorkspaceID)
	a, root, folder, err := s.sharedStorage(ctx, loc)
	if err != nil {
		unlock()
		return result, err
	}
	defer func() { _ = a.Close() }()
	if folder.Kind != "folder" {
		unlock()
		return result, ErrNotFound
	}
	params.ParentID = folder.ID
	rows, err := s.store.Queries().ListSharedDriveChildren(ctx, params)
	unlock()
	if err != nil {
		return result, err
	}
	if _, err := a.inspectSharedFolder(ctx, root); err != nil {
		return result, err
	}
	if folder.ID != root.ID {
		if _, err := a.inspectSharedFolder(ctx, folder); err != nil {
			return result, err
		}
	}
	page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.DriveItem) pagination.Cursor {
		return pagination.Cursor{Timestamp: scope + row.SortKey.String, ID: row.Name}
	})
	if err != nil {
		return result, err
	}
	result = pagination.Page[SharedEntry]{
		Items: make([]SharedEntry, 0, len(page.Items)), NextCursor: page.NextCursor, HasMore: page.HasMore,
	}
	for _, row := range page.Items {
		if row.RelPath != folder.RelPath+"/"+row.Name || !shareablePath(row.Name) {
			continue
		}
		entry, err := a.backend.Stat(ctx, row.RelPath, storageStatOptions{
			Kind:                 row.Kind,
			LocalIdentity:        row.LocalIdentity,
			FallbackModifiedNs:   row.ModifiedNs,
			VerifyFolderPresence: true,
		})
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrUnsafePath) {
			continue
		}
		if err != nil {
			return pagination.Page[SharedEntry]{}, err
		}
		relative := strings.TrimPrefix(row.RelPath, root.RelPath+"/")
		result.Items = append(result.Items, SharedEntry{Name: row.Name, Kind: row.Kind, Path: relative, SizeBytes: entry.Size})
	}
	return result, nil
}

// OpenSharedContent opens only a live file within the shared folder.
func (s *Service) OpenSharedContent(ctx context.Context, loc SharedLocation) (*Content, error) {
	s.TouchWorkspace(loc.WorkspaceID)
	unlock := s.lockWorkspace(loc.WorkspaceID)
	defer unlock()
	a, root, item, err := s.sharedStorage(ctx, loc)
	if err != nil {
		return nil, err
	}
	defer func() { _ = a.Close() }()
	return a.openSharedFile(ctx, root, item, loc.Path)
}

func (a *readStorage) openSharedFile(ctx context.Context, root, item sqlcgen.DriveItem, relative string) (*Content, error) {
	if item.Kind != "file" {
		return nil, ErrNotFound
	}
	res, err := a.backend.OpenRead(ctx, item.RelPath, storageReadOptions{
		ItemID:         item.ID,
		Name:           item.Name,
		LocalVersion:   item.LocalVersion,
		ContentHash:    item.ContentHash,
		SharedRoot:     &root,
		SharedRelative: relative,
	})
	if err != nil {
		return nil, err
	}
	return res.Content, nil
}
