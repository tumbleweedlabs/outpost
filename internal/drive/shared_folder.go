package drive

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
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
	target, isS3, err := s.resolveS3WorkspaceForRead(ctx, loc.WorkspaceID)
	if err != nil {
		return nil, root, item, err
	}
	if isS3 {
		return &readStorage{s3: s.newS3Client(target.cfg), s3Target: target}, root, item, nil
	}
	local, err := s.openWorkspaceStorage(ctx, q, loc.WorkspaceID)
	if err != nil {
		return nil, root, item, readPathError(err)
	}
	return &readStorage{root: local}, root, item, nil
}

func (a *readStorage) inspectSharedFolder(ctx context.Context, row sqlcgen.DriveItem) (time.Time, error) {
	if row.Kind != "folder" {
		return time.Time{}, ErrNotFound
	}
	if a.s3 != nil {
		prefix := a.s3Target.objectKey(row.RelPath) + "/"
		page, err := a.s3.ListObjectsV2(ctx, prefix, "", 1)
		if err != nil {
			return time.Time{}, err
		}
		if len(page.Objects) == 0 || !strings.HasPrefix(page.Objects[0].Key, prefix) {
			return time.Time{}, ErrNotFound
		}
		return time.Unix(0, row.ModifiedNs).UTC(), nil
	}
	folder, info, err := a.openSharedLocalFolder(row)
	if err != nil {
		return time.Time{}, err
	}
	_ = folder.Close()
	return info.ModTime().UTC(), nil
}

func (a *readStorage) openSharedLocalFolder(row sqlcgen.DriveItem) (*os.Root, fs.FileInfo, error) {
	folder, err := openRelativeDirectory(a.root, row.RelPath)
	if err != nil {
		return nil, nil, readPathError(err)
	}
	info, err := folder.Stat(".")
	if err != nil {
		_ = folder.Close()
		return nil, nil, readPathError(err)
	}
	if row.LocalIdentity != "" && !matchesLocalInode(row.LocalIdentity, localIdentityIn(folder, ".", info)) {
		_ = folder.Close()
		return nil, nil, ErrNotFound
	}
	return folder, info, nil
}

func (s *Service) InspectSharedFolder(ctx context.Context, loc SharedLocation) (name string, modified time.Time, err error) {
	s.TouchWorkspace(loc.WorkspaceID)
	unlock := s.lockWorkspace(loc.WorkspaceID)
	defer unlock()
	a, root, item, err := s.sharedStorage(ctx, loc)
	if err != nil {
		return "", time.Time{}, err
	}
	defer a.Close()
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
	defer a.Close()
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
		var size int64
		var err error
		switch {
		case row.Kind == "folder":
			_, err = a.inspectSharedFolder(ctx, row)
		case a.s3 != nil:
			var meta s3ObjectMeta
			meta, err = a.s3.HeadObject(ctx, a.s3Target.objectKey(row.RelPath))
			size = meta.Size
		default:
			var info fs.FileInfo
			info, err = a.inspect(row)
			if err == nil {
				size = info.Size()
			}
		}
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrUnsafePath) {
			continue
		}
		if err != nil {
			return pagination.Page[SharedEntry]{}, err
		}
		relative := strings.TrimPrefix(row.RelPath, root.RelPath+"/")
		result.Items = append(result.Items, SharedEntry{Name: row.Name, Kind: row.Kind, Path: relative, SizeBytes: size})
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
	defer a.Close()
	return a.openSharedFile(ctx, root, item, loc.Path)
}

func (a *readStorage) openSharedFile(ctx context.Context, root, item sqlcgen.DriveItem, relative string) (*Content, error) {
	if item.Kind != "file" {
		return nil, ErrNotFound
	}
	if a.s3 != nil {
		// A live object under the root's exact prefix establishes the root
		// and file's presence together.
		meta, err := a.s3.HeadObject(ctx, a.s3Target.objectKey(item.RelPath))
		if err != nil {
			return nil, err
		}
		return makeS3Content(ctx, a.s3, a.s3Target, item, meta), nil
	}
	// Pin the verified directory so swapping the Workspace path between
	// verification and the file open cannot switch the subtree being read.
	folder, _, err := a.openSharedLocalFolder(root)
	if err != nil {
		return nil, err
	}
	defer folder.Close()
	item.RelPath = relative
	return openLocalContent(folder, item)
}
