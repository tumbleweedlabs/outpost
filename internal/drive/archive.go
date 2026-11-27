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

var ErrArchiveLimit = errors.New("drive: archive limit exceeded")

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
	root     *os.Root
	s3       *s3Client
	s3Target s3WorkspaceTarget
	entries  []archiveEntry
}

type archiveEntry struct {
	row      sqlcgen.DriveItem
	name     string
	version  string
	rawETag  string
	modified time.Time
	size     int64
}

func (s *Service) PrepareArchive(ctx context.Context, workspaceID string, ids []string, cfg *config.Config) (*Archive, error) {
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
				archive = &Archive{s3: s.newS3Client(target.cfg), s3Target: target}
			}
		}
	} else if err == nil {
		var root *os.Root
		root, rows, err = s.resolveReadItems(ctx, workspaceID, ids)
		if err == nil {
			archive = &Archive{root: root}
		}
	}
	unlock()
	if err != nil {
		return nil, err
	}
	plan := archivePlan{
		archive: archive, names: make(map[string]struct{}),
		maxEntries: cfg.DriveArchiveMaxEntries, bytesLeft: cfg.DriveArchiveMaxBytes,
	}
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for i, row := range rows {
			for j, other := range rows {
				if i != j && (row.RelPath == other.RelPath || strings.HasPrefix(row.RelPath, other.RelPath+"/")) {
					return ErrInvalidSelection
				}
			}
			current, err := findVisibleItem(ctx, q, workspaceID, row.ID)
			if err != nil {
				return err
			}
			if current.RelPath != row.RelPath || current.Kind != row.Kind {
				return ErrNotFound
			}
			if err := plan.add(ctx, q, current, "."); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		archive.Close()
		return nil, err
	}
	return archive, nil
}

type archivePlan struct {
	archive    *Archive
	names      map[string]struct{}
	maxEntries int
	bytesLeft  int64
}

func (p *archivePlan) add(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveItem, prefix string) error {
	if err := ctx.Err(); err != nil {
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
	var entry archiveEntry
	if p.archive.s3 != nil {
		meta, err := p.archive.inspectS3(ctx, row)
		if err != nil {
			return err
		}
		entry = archiveEntry{row: row, name: name, version: meta.version, rawETag: meta.rawETag, modified: meta.modified, size: meta.size}
	} else {
		info, err := p.archive.inspect(row)
		if err != nil {
			return err
		}
		entry = archiveEntry{row: row, name: name, version: selfWriteFingerprint(info), modified: info.ModTime()}
		if row.Kind == "file" {
			entry.size = info.Size()
		}
	}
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

func (a *Archive) inspect(row sqlcgen.DriveItem) (fs.FileInfo, error) {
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

func (a *Archive) Close() error {
	if a.root != nil {
		return a.root.Close()
	}
	return nil
}

// Write streams one entry at a time, reopening each live path and checking its
// planned version. A failed stream has no ZIP central directory.
func (a *Archive) Write(ctx context.Context, dst io.Writer) error {
	writer := zip.NewWriter(dst)
	for _, entry := range a.entries {
		if err := ctx.Err(); err != nil {
			return err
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
