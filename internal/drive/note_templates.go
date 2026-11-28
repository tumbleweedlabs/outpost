package drive

import (
	"context"
	"database/sql"
	"errors"
	"path"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	ErrNoteTemplateNotFound       = errors.New("drive: Markdown template is unavailable in the configured Templates folder")
	ErrDailyNoteFolderUnavailable = errors.New("drive: the configured Daily Note folder is unavailable")
)

type NoteTemplate struct {
	ID       string
	FolderID string
	At       time.Time
}

func noteDestination(ctx context.Context, q *sqlcgen.Queries, workspaceID, parentID string, options NoteCreateOptions) (string, []sqlcgen.DriveItem, error) {
	folders, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
	if err != nil {
		return "", nil, err
	}
	if parentID == "" {
		if options.DriveDestination {
			return ".", folders, nil
		}
		if len(folders) == 0 {
			return "", nil, ErrNoNoteFolder
		}
		return folders[0].RelPath, folders, nil
	}
	target, err := findVisibleItem(ctx, q, workspaceID, parentID)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return "", nil, err
	}
	_, registered := isWithinNoteFolder(target.RelPath, folders)
	if err == nil && target.Kind == "folder" && (registered || options.DriveDestination) {
		return target.RelPath, folders, nil
	}
	if options.openExisting {
		return "", nil, ErrDailyNoteFolderUnavailable
	}
	return "", nil, ErrNotFound
}

func (s *Service) OpenTodayNote(ctx context.Context, workspaceID, parentID string, template NoteTemplate, authorize func(context.Context, *sqlcgen.Queries) error) (NoteDocument, error) {
	name := template.At.Format(time.DateOnly) + ".md"
	doc, err := s.CreateNote(ctx, workspaceID, parentID, name, nil, NoteCreateOptions{
		openExisting: true,
		Template:     template,
		Before: func(ctx context.Context, q *sqlcgen.Queries) (*NoteDocument, error) {
			return nil, authorize(ctx, q)
		},
	})
	if !errors.Is(err, ErrReadOnly) {
		return doc, err
	}

	// A read-only S3 Workspace can still open an existing Daily Note.
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteDocument{}, err
	}
	q := s.store.Queries()
	if err := authorize(ctx, q); err != nil {
		return NoteDocument{}, err
	}
	target, remote, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if err != nil {
		return NoteDocument{}, err
	}
	if !remote {
		return NoteDocument{}, ErrReadOnly
	}
	destination, folders, err := noteDestination(ctx, q, workspaceID, parentID, NoteCreateOptions{openExisting: true})
	if err != nil {
		return NoteDocument{}, err
	}
	m := &storageMutation{workspaceID: workspaceID, queries: q, s3: &s3Mutation{target: target, client: s.newS3Client(target.cfg)}}
	existing, err := s.findDailyNote(ctx, m, destination, name, folders)
	if err != nil {
		return NoteDocument{}, err
	}
	if existing == nil {
		return NoteDocument{}, ErrReadOnly
	}
	return *existing, nil
}

func noteTemplateItem(ctx context.Context, q *sqlcgen.Queries, workspaceID string, template NoteTemplate) (sqlcgen.DriveItem, error) {
	folder, err := findVisibleItem(ctx, q, workspaceID, template.FolderID)
	if errors.Is(err, ErrNotFound) || err == nil && folder.Kind != "folder" {
		return sqlcgen.DriveItem{}, ErrNoteTemplateNotFound
	}
	if err != nil {
		return sqlcgen.DriveItem{}, err
	}
	source, err := findVisibleItem(ctx, q, workspaceID, template.ID)
	if errors.Is(err, ErrNotFound) || err == nil && (source.Kind != "file" || !IsMarkdownName(source.Name) || source.ParentID != folder.ID) {
		return sqlcgen.DriveItem{}, ErrNoteTemplateNotFound
	}
	return source, err
}

func (m *storageMutation) readNoteTemplate(ctx context.Context, template NoteTemplate) (string, error) {
	source, err := noteTemplateItem(ctx, m.queries, m.workspaceID, template)
	if err != nil {
		return "", err
	}
	doc, err := m.readIndexedNote(ctx, source, nil)
	if errors.Is(err, ErrNotFound) {
		return "", ErrNoteTemplateNotFound
	}
	return doc.Content, err
}

func (s *Service) RenderNoteTemplate(ctx context.Context, workspaceID, itemID string, template NoteTemplate) (string, error) {
	var note, source sqlcgen.DriveItem
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		note, err = findVisibleItem(ctx, q, workspaceID, itemID)
		if err != nil {
			return err
		}
		if note.Kind != "file" || !IsMarkdownName(note.Name) {
			return ErrNotFound
		}
		source, err = noteTemplateItem(ctx, q, workspaceID, template)
		return err
	})
	if err != nil {
		return "", err
	}
	doc, err := s.GetNote(ctx, workspaceID, source.ID)
	if errors.Is(err, ErrNotFound) {
		return "", ErrNoteTemplateNotFound
	}
	if err != nil {
		return "", err
	}
	if path.Dir(doc.Path) != path.Dir(source.RelPath) {
		return "", ErrNoteTemplateNotFound
	}
	return expandNoteTemplate(doc.Content, noteTitle(note.Name), template.At)
}

type noteTemplateBuffer struct{ strings.Builder }

func (b *noteTemplateBuffer) WriteString(part string) (int, error) {
	if len(part) > MaxNoteBytes-b.Len() {
		return 0, ErrNoteTooLarge
	}
	return b.Builder.WriteString(part)
}

func expandNoteTemplate(source, title string, at time.Time) (string, error) {
	replacements := strings.NewReplacer("{{title}}", title, "{{date}}", at.Format(time.DateOnly), "{{time}}", at.Format("15:04"))
	var result noteTemplateBuffer
	_, err := replacements.WriteString(&result, source)
	return result.String(), err
}

// findDailyNote runs under the Workspace mutation lock and checks live storage
// so an external write that has yet to be indexed can still win the create.
func (s *Service) findDailyNote(ctx context.Context, m *storageMutation, parentPath, name string, folders []sqlcgen.DriveItem) (*NoteDocument, error) {
	existing, err := m.dailyNoteName(ctx, parentPath, name)
	if err != nil || existing == "" {
		return nil, err
	}
	key := sqlcgen.GetDriveItemByPathParams{WorkspaceID: m.workspaceID, RelPath: itemPath(parentPath, existing)}
	row, err := m.queries.GetDriveItemByPath(ctx, key)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (row.MissingSince != 0 || row.Kind != "file") {
		row, err = s.indexExistingDailyNote(ctx, m, key)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if row.MissingSince != 0 || row.Classification != visible || row.Kind != "file" {
		return nil, ErrNameTaken
	}
	doc, err := m.readIndexedNote(ctx, row, folders)
	if err != nil {
		return nil, err
	}
	return &doc, nil
}

func (m *storageMutation) dailyNoteName(ctx context.Context, parentPath, name string) (string, error) {
	if m.s3 != nil {
		child, err := m.s3.equivalentChild(ctx, parentPath, name, "")
		if err == nil && child.folder {
			return "", ErrNameTaken
		}
		return child.name, err
	}
	parent, err := m.openFolder(parentPath)
	if errors.Is(err, ErrNotFound) {
		return "", ErrDailyNoteFolderUnavailable
	}
	if err != nil {
		return "", err
	}
	defer parent.Close()
	existing, err := findEquivalentName(parent, name)
	if err != nil || existing == "" {
		return "", err
	}
	info, err := parent.Lstat(existing)
	if err != nil {
		return "", readPathError(err)
	}
	if !info.Mode().IsRegular() {
		return "", ErrNameTaken
	}
	return existing, nil
}

func (s *Service) indexExistingDailyNote(ctx context.Context, m *storageMutation, key sqlcgen.GetDriveItemByPathParams) (sqlcgen.DriveItem, error) {
	if m.s3 == nil {
		if _, err := s.scan(ctx, m.root, m.workspaceID, false, nil); err != nil {
			return sqlcgen.DriveItem{}, err
		}
		return m.queries.GetDriveItemByPath(ctx, key)
	}

	if err := s.RequireIdleS3StorageTx(ctx, m.queries, m.workspaceID); err != nil {
		return sqlcgen.DriveItem{}, err
	}
	meta, err := m.s3.client.HeadObject(ctx, m.s3.target.objectKey(key.RelPath))
	if err != nil {
		return sqlcgen.DriveItem{}, err
	}
	if meta.ETag == "" {
		return sqlcgen.DriveItem{}, ErrUnavailable
	}
	found := s3FileObservation(key.RelPath, s3Class(key.RelPath, false), meta)
	var row sqlcgen.DriveItem
	var changes []wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, changes, err = s.indexItemTx(ctx, q, m.workspaceID, 0, found, false)
		return err
	})
	if err == nil {
		s.notifyChanges(changes)
	}
	return row, err
}
