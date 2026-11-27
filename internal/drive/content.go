package drive

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"

	"golang.org/x/sys/unix"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var ErrContentChanged = errors.New("drive: content changed during read")

// Content is an opened representation of a live file. The caller owns Reader
// and must close it. Authorization for the Workspace and item stays with the
// caller, so previews and Share Links can apply their own access policies.
type Content struct {
	Name   string
	Size   int64
	ETag   string
	Reader io.ReadSeekCloser
}

func (s *Service) OpenContent(ctx context.Context, workspaceID, itemID string) (*Content, error) {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	root, rows, err := s.resolveReadItems(ctx, workspaceID, []string{itemID})
	if err != nil {
		return nil, err
	}
	defer root.Close()
	row := rows[0]
	if row.Kind != "file" {
		return nil, ErrNotFound
	}
	file, info, err := openIndexedFile(root, row)
	if err != nil {
		return nil, err
	}
	version := selfWriteFingerprint(info)
	return &Content{
		Name: row.Name, Size: info.Size(), ETag: contentETag(version),
		Reader: &contentReader{section: io.NewSectionReader(file, 0, info.Size()), file: file, version: version},
	}, nil
}

type contentReader struct {
	section *io.SectionReader
	file    *os.File
	version string
}

func (r *contentReader) Read(p []byte) (int, error) {
	n, err := r.section.Read(p)
	if n == 0 {
		return n, err
	}
	// Drop this chunk if an external in-place edit changed the file after
	// it was opened. A resumed range must never mix two file versions.
	info, statErr := r.file.Stat()
	if statErr != nil || selfWriteFingerprint(info) != r.version {
		return 0, errors.Join(ErrContentChanged, statErr)
	}
	return n, err
}

func (r *contentReader) Seek(offset int64, whence int) (int64, error) {
	return r.section.Seek(offset, whence)
}

func (r *contentReader) Close() error { return r.file.Close() }

func contentETag(version string) string {
	// Includes the storage identity and change time. Restoring the mtime
	// after a same-size edit must not validate an older byte range.
	return fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(version)))
}

// resolveReadItems pairs the index rows with their current storage binding.
// Callers hold the mutation lock and release it before reading any file bytes.
func (s *Service) resolveReadItems(ctx context.Context, workspaceID string, ids []string) (*os.Root, []sqlcgen.DriveItem, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return nil, nil, err
	}
	q := s.store.Queries()
	rows := make([]sqlcgen.DriveItem, 0, len(ids))
	for _, itemID := range ids {
		row, err := findVisibleItem(ctx, q, workspaceID, itemID)
		if err != nil {
			return nil, nil, err
		}
		rows = append(rows, row)
	}
	root, err := s.openWorkspaceStorage(ctx, q, workspaceID)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, ErrUnsafePath) {
		err = ErrUnavailable
	}
	return root, rows, err
}

func openIndexedParent(root *os.Root, row sqlcgen.DriveItem) (*os.Root, error) {
	if row.Name != path.Base(row.RelPath) || row.RelPath == "." || !fs.ValidPath(row.RelPath) {
		return nil, ErrUnsafePath
	}
	parent, err := openRelativeDirectory(root, path.Dir(row.RelPath))
	return parent, readPathError(err)
}

func readPathError(err error) error {
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
		return ErrNotFound
	}
	return err
}

func openIndexedFile(root *os.Root, row sqlcgen.DriveItem) (*os.File, fs.FileInfo, error) {
	parent, err := openIndexedParent(root, row)
	if err != nil {
		return nil, nil, err
	}
	defer parent.Close()
	before, err := liveItem(parent, row)
	if err != nil {
		return nil, nil, err
	}
	// Protect the final open against a symlink or FIFO swapped in after lstat.
	file, err := parent.OpenFile(row.Name, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, readPathError(err)
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(before, info) {
		file.Close()
		return nil, nil, ErrUnsafePath
	}
	return file, info, nil
}
