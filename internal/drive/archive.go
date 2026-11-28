package drive

import (
	"archive/zip"
	"context"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"os"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const MaxArchiveSelection = 100

var (
	ErrArchiveLimit        = errors.New("drive: archive limit exceeded")
	ErrWorkspaceRootExport = errors.New("drive: Workspace root export is unavailable")
)

// ArchiveNameError identifies an indexed item that cannot be named safely in
// the ZIP. Path is relative to the Workspace.
type ArchiveNameError struct {
	Path  string
	Cause error
}

func (e *ArchiveNameError) Error() string { return e.Cause.Error() }
func (e *ArchiveNameError) Unwrap() error { return e.Cause }

// Archive is a bounded plan for a ZIP of already authorized Drive items.
// Close releases the pinned Workspace root after the response is finished.
type Archive struct {
	*readStorage
	entries       []archiveEntry
	validateEntry func(context.Context, archiveEntry) error
}

type readStorage struct {
	root     *os.Root
	s3       *s3Client
	s3Target s3WorkspaceTarget
}

type archiveEntry struct {
	row      sqlcgen.DriveItem
	name     string
	version  string
	rawETag  string
	modified time.Time
	size     int64
}

func (s *Service) PrepareArchive(ctx context.Context, workspaceID string, ids []string, cfg *config.Config, folderContents bool) (*Archive, error) {
	if len(ids) == 0 || len(ids) > MaxArchiveSelection {
		return nil, ErrInvalidSelection
	}
	s.TouchWorkspace(workspaceID)
	unlock := s.lockWorkspace(workspaceID)
	var archive *Archive
	var rows []sqlcgen.DriveItem
	target, isS3, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if err == nil && isS3 {
		if statusErr := s.workspaceStatus(workspaceID); statusErr != nil {
			err = statusErr
		} else {
			q := s.store.Queries()
			rows = make([]sqlcgen.DriveItem, 0, len(ids))
			for _, itemID := range ids {
				row, ferr := findVisibleItem(ctx, q, workspaceID, itemID)
				if ferr != nil {
					err = ferr
					break
				}
				rows = append(rows, row)
			}
			if err == nil {
				archive = &Archive{readStorage: &readStorage{s3: s.newS3Client(target.cfg), s3Target: target}}
			}
		}
	} else if err == nil {
		var root *os.Root
		root, rows, err = s.resolveReadItems(ctx, workspaceID, ids)
		if err == nil {
			archive = &Archive{readStorage: &readStorage{root: root}}
		}
	}
	unlock()
	if err != nil {
		return nil, err
	}
	if err := s.planArchive(ctx, workspaceID, archive, rows, cfg, false, folderContents); err != nil {
		archive.Close()
		return nil, err
	}
	return archive, nil
}

// PrepareSharedArchive uses the bounded Drive ZIP planner for one visible
// folder inside the shared root.
func (s *Service) PrepareSharedArchive(ctx context.Context, loc SharedLocation, cfg *config.Config) (*Archive, string, error) {
	s.TouchWorkspace(loc.WorkspaceID)
	unlock := s.lockWorkspace(loc.WorkspaceID)
	storage, root, folder, err := s.sharedStorage(ctx, loc)
	unlock()
	if err != nil {
		return nil, "", err
	}
	a := &Archive{readStorage: storage}
	if _, err = a.inspectSharedFolder(ctx, root); err == nil && folder.ID != root.ID {
		_, err = a.inspectSharedFolder(ctx, folder)
	}
	if err == nil {
		err = s.planArchive(ctx, loc.WorkspaceID, a, []sqlcgen.DriveItem{folder}, cfg, true, false)
	}
	if err != nil {
		a.Close()
		return nil, "", err
	}
	a.validateEntry = func(ctx context.Context, entry archiveEntry) error {
		current := loc
		if entry.row.ID == root.ID {
			current.Path = ""
		} else if relative, ok := strings.CutPrefix(entry.row.RelPath, root.RelPath+"/"); ok {
			current.Path = relative
		} else {
			return ErrNotFound
		}
		return s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			shared, item, err := sharedRows(ctx, q, current)
			if err != nil {
				return err
			}
			if shared.RelPath != root.RelPath || item.ID != entry.row.ID || item.Kind != entry.row.Kind {
				return ErrNotFound
			}
			return nil
		})
	}
	return a, folder.Name + ".zip", nil
}

func (s *Service) planArchive(ctx context.Context, workspaceID string, archive *Archive, rows []sqlcgen.DriveItem, cfg *config.Config, shared, folderContents bool) error {
	plan := archivePlan{
		archive: archive, names: make(map[string]struct{}),
		maxEntries: cfg.DriveArchiveMaxEntries, bytesLeft: cfg.DriveArchiveMaxBytes, shared: shared,
	}
	return s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for i, row := range rows {
			for j, other := range rows {
				if i != j && (row.RelPath == other.RelPath || strings.HasPrefix(row.RelPath, other.RelPath+"/")) {
					return ErrInvalidSelection
				}
			}
		}
		if !shared && len(rows) > 1 {
			if err := validateArchiveSelectionRoot(ctx, q, workspaceID, rows); err != nil {
				return err
			}
		}
		for _, row := range rows {
			current, err := findVisibleItem(ctx, q, workspaceID, row.ID)
			if err != nil {
				return err
			}
			if current.RelPath != row.RelPath || current.Kind != row.Kind {
				return ErrNotFound
			}
			if folderContents && len(rows) == 1 && current.Kind == "folder" {
				// Check the folder itself and count it against the existing
				// archive limit, even though its contents start at the ZIP root.
				if _, err := plan.inspect(ctx, current); err != nil {
					return err
				}
				if plan.maxEntries < 1 {
					return ErrArchiveLimit
				}
				plan.maxEntries--
				return plan.addChildren(ctx, q, current, ".")
			}
			if err := plan.add(ctx, q, current, "."); err != nil {
				return err
			}
		}
		return nil
	})
}

// Compare against the same visible Workspace root used by Drive listings,
// with a bounded query: a larger root cannot be covered by this selection.
func validateArchiveSelectionRoot(ctx context.Context, q *sqlcgen.Queries, workspaceID string, rows []sqlcgen.DriveItem) error {
	selected := make(map[string]struct{}, len(rows))
	for _, row := range rows {
		selected[row.ID] = struct{}{}
	}
	rootItems, err := q.ListDriveChildren(ctx, sqlcgen.ListDriveChildrenParams{
		WorkspaceID:  workspaceID,
		AfterSortKey: sql.NullString{Valid: true}, AfterItemID: sql.NullString{Valid: true},
		PageSize: int64(len(selected) + 1),
	})
	if err != nil {
		return err
	}
	for _, item := range rootItems {
		if _, ok := selected[item.ID]; !ok {
			return nil
		}
	}
	if len(rootItems) > 0 {
		return ErrWorkspaceRootExport
	}
	return nil
}

type archivePlan struct {
	archive    *Archive
	names      map[string]struct{}
	maxEntries int
	bytesLeft  int64
	shared     bool
}

func (p *archivePlan) add(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveItem, prefix string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.shared && !shareablePath(row.Name) {
		return nil
	}
	entry, err := p.inspect(ctx, row)
	if p.shared && prefix != "." && (errors.Is(err, ErrNotFound) || errors.Is(err, ErrUnsafePath)) {
		return nil
	}
	if err != nil {
		return err
	}
	if len(p.archive.entries) >= p.maxEntries {
		return ErrArchiveLimit
	}
	name, err := normalizeName(row.Name)
	if err != nil {
		return &ArchiveNameError{Path: row.RelPath, Cause: err}
	}
	name = itemPath(prefix, name)
	if len(name) > 4096 {
		return &ArchiveNameError{Path: row.RelPath, Cause: ErrInvalidName}
	}
	key := equivalentName(name)
	if _, exists := p.names[key]; exists {
		return &ArchiveNameError{Path: row.RelPath, Cause: ErrNameTaken}
	}
	p.names[key] = struct{}{}
	entry.name = name
	if row.Kind == "file" {
		if entry.size > p.bytesLeft {
			return ErrArchiveLimit
		}
		p.bytesLeft -= entry.size
	}
	p.archive.entries = append(p.archive.entries, entry)
	if row.Kind == "folder" {
		return p.addChildren(ctx, q, row, name)
	}
	return nil
}

func (p *archivePlan) inspect(ctx context.Context, row sqlcgen.DriveItem) (archiveEntry, error) {
	entry := archiveEntry{row: row}
	if p.archive.s3 != nil {
		if p.shared && row.Kind == "folder" {
			modified, err := p.archive.inspectSharedFolder(ctx, row)
			entry.modified = modified
			return entry, err
		}
		meta, err := p.archive.inspectS3(ctx, row)
		entry.version, entry.rawETag, entry.modified, entry.size = meta.version, meta.rawETag, meta.modified, meta.size
		return entry, err
	}
	info, err := p.archive.inspect(row)
	if err != nil {
		return entry, err
	}
	entry.version, entry.modified = selfWriteFingerprint(info), info.ModTime()
	if row.Kind == "file" {
		entry.size = info.Size()
	}
	return entry, nil
}

func (p *archivePlan) addChildren(ctx context.Context, q *sqlcgen.Queries, parent sqlcgen.DriveItem, prefix string) error {
	const pageSize = 64
	params := sqlcgen.ListDriveChildrenParams{
		WorkspaceID: parent.WorkspaceID, ParentID: parent.ID, FoldersOnly: false,
		AfterSortKey: sql.NullString{Valid: true}, AfterItemID: sql.NullString{Valid: true},
	}
	for {
		params.PageSize = int64(min(pageSize, p.maxEntries-len(p.archive.entries)+1))
		rows, err := q.ListDriveChildren(ctx, params)
		if err != nil {
			return err
		}
		for _, row := range rows {
			if row.RelPath != itemPath(parent.RelPath, row.Name) {
				return ErrUnsafePath
			}
			if err := p.add(ctx, q, row, prefix); err != nil {
				return err
			}
		}
		if len(rows) < int(params.PageSize) {
			return nil
		}
		last := rows[len(rows)-1]
		params.AfterSortKey = last.SortKey
		params.AfterItemID = sql.NullString{String: last.ID, Valid: true}
	}
}

func (a *readStorage) inspect(row sqlcgen.DriveItem) (fs.FileInfo, error) {
	if row.Kind == "file" {
		file, info, err := openIndexedFile(a.root, row)
		if err == nil {
			file.Close()
		}
		return info, err
	}
	parent, err := openIndexedParent(a.root, row)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	return liveItem(parent, row)
}

func (a *readStorage) Close() error {
	if a.root != nil {
		return a.root.Close()
	}
	return nil
}

// Write streams one entry at a time, reopening each live path and checking its
// planned version. A failed stream has no ZIP central directory.
func (a *Archive) Write(ctx context.Context, dst io.Writer) error {
	return a.WriteAuthorized(ctx, dst, nil)
}

// WriteAuthorized rechecks the authorization of a public archive between
// entries without holding a lock for the duration of a client download.
func (a *Archive) WriteAuthorized(ctx context.Context, dst io.Writer, authorize func(context.Context) error) error {
	writer := zip.NewWriter(dst)
	for _, entry := range a.entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if authorize != nil {
			if err := authorize(ctx); err != nil {
				return err
			}
		}
		if a.validateEntry != nil {
			if err := a.validateEntry(ctx, entry); err != nil {
				return err
			}
		}
		header := &zip.FileHeader{Name: entry.name, Modified: entry.modified.UTC(), Method: zip.Deflate}
		if entry.row.Kind == "folder" {
			if a.s3 == nil {
				info, err := a.inspect(entry.row)
				if err != nil || selfWriteFingerprint(info) != entry.version {
					return errors.Join(ErrContentChanged, err)
				}
			}
			header.Name += "/"
			header.SetMode(fs.ModeDir | 0o755)
			if _, err := writer.CreateHeader(header); err != nil {
				return err
			}
		} else if a.s3 != nil {
			if err := a.writeS3File(ctx, writer, header, entry); err != nil {
				return err
			}
		} else if err := a.writeFile(ctx, writer, header, entry); err != nil {
			return err
		}
	}
	return writer.Close()
}

func (a *Archive) writeFile(ctx context.Context, writer *zip.Writer, header *zip.FileHeader, entry archiveEntry) error {
	file, info, err := openIndexedFile(a.root, entry.row)
	if err != nil {
		return err
	}
	defer file.Close()
	if selfWriteFingerprint(info) != entry.version {
		return ErrContentChanged
	}
	header.SetMode(0o644)
	out, err := writer.CreateHeader(header)
	if err != nil {
		return err
	}
	if _, err := io.CopyN(out, cancelableCopy{ctx: ctx, input: file}, entry.size); err != nil {
		return err
	}
	after, err := file.Stat()
	if err != nil || selfWriteFingerprint(after) != entry.version {
		return errors.Join(ErrContentChanged, err)
	}
	return nil
}
