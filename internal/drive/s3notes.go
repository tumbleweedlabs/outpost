package drive

import (
	"context"
	"errors"
	"io"
	"path"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func (s *Service) getS3Note(ctx context.Context, workspaceID string, target s3WorkspaceTarget, row sqlcgen.DriveItem) (NoteDocument, error) {
	if row.Kind != "file" {
		return NoteDocument{}, ErrNotFound
	}
	if !IsMarkdownName(row.Name) {
		return NoteDocument{}, ErrNotMarkdown
	}
	folders, err := s.store.Queries().ListRegisteredNoteFolders(ctx, workspaceID)
	if err != nil {
		return NoteDocument{}, err
	}
	content, err := s.openS3Content(ctx, workspaceID, target, row)
	if err != nil {
		return NoteDocument{}, err
	}
	return readS3NoteContent(row, folders, content)
}

// readIndexedNote is used with the Workspace lock held. The ordinary S3 read
// path can acquire the lock again to record external changes.
func (m *storageMutation) readIndexedNote(ctx context.Context, row sqlcgen.DriveItem, folders []sqlcgen.DriveItem) (NoteDocument, error) {
	if m.s3 == nil {
		return readLocalNote(m.root, row, folders)
	}
	meta, err := m.s3.liveFile(ctx, row)
	if err != nil {
		return NoteDocument{}, err
	}
	content := &Content{
		Size: meta.Size, ModifiedAt: meta.LastModified, ETag: s3ContentETag(meta),
		Reader: newS3ContentReader(ctx, m.s3.client, m.s3.target.objectKey(row.RelPath), meta),
	}
	return readS3NoteContent(row, folders, content)
}

func readS3NoteContent(row sqlcgen.DriveItem, folders []sqlcgen.DriveItem, content *Content) (NoteDocument, error) {
	defer content.Reader.Close()
	if content.Size > MaxNoteBytes {
		return NoteDocument{}, ErrNoteTooLarge
	}
	raw, err := io.ReadAll(io.LimitReader(content.Reader, MaxNoteBytes+1))
	if err != nil {
		return NoteDocument{}, err
	}
	if len(raw) > MaxNoteBytes {
		return NoteDocument{}, ErrNoteTooLarge
	}
	if !utf8.Valid(raw) {
		return NoteDocument{}, ErrInvalidUTF8
	}
	summary, inFolder := noteSummaryView(row, folders)
	summary.SizeBytes, summary.ModifiedAt = int64(len(raw)), content.ModifiedAt
	return NoteDocument{NoteSummary: summary, ETag: content.ETag, InNoteFolder: inFolder, Content: string(raw)}, nil
}

func (s *Service) renameS3Note(ctx context.Context, m *storageMutation, row sqlcgen.DriveItem, source s3ObjectMeta, name string) (string, error) {
	if !s.s3Deletable(ctx, m.s3.target) {
		return "", ErrReadOnly
	}
	parent := path.Dir(row.RelPath)
	child, err := m.s3.equivalentChild(ctx, parent, name, row.Name)
	if err != nil {
		return "", err
	}
	if child.name != "" {
		return "", ErrNameTaken
	}
	target := itemPath(parent, name)
	obj := s3MutationObject{Source: row.RelPath, Target: target, ETag: source.ETag, Size: source.Size}
	meta, err := s.copyS3Object(ctx, m.s3, obj, uuid.NewString())
	if err != nil {
		return "", err
	}
	if err := m.s3.client.deleteObject(ctx, m.s3.target.objectKey(row.RelPath), source.ETag); err != nil {
		// Keep both copies until we know the source survived the failed DELETE.
		check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if _, headErr := m.s3.client.HeadObject(check, m.s3.target.objectKey(row.RelPath)); headErr == nil {
			if rollbackErr := m.s3.client.deleteObject(check, m.s3.target.objectKey(target), meta.ETag); rollbackErr != nil {
				m.needsScan = true
			}
		} else if !errors.Is(headErr, ErrNotFound) {
			m.needsScan = true
		} else {
			// The DELETE reached storage before the connection failed.
			found := s3FileObservation(target, s3Class(target, false), meta)
			m.applied = append(m.applied, appliedMutation{move: &row, entries: []foundItem{found}})
			return s3ContentETag(meta), nil
		}
		if errors.Is(err, errS3Condition) {
			return "", ErrSourceChanged
		}
		return "", err
	}
	found := s3FileObservation(target, s3Class(target, false), meta)
	m.applied = append(m.applied, appliedMutation{move: &row, entries: []foundItem{found}})
	return s3ContentETag(meta), nil
}
