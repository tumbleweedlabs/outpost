package drive

import (
	"context"
	"errors"
	"path"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var ErrNoteTemplateNotFound = errors.New("drive: Markdown template is unavailable in the configured Templates folder")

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
	return "", nil, ErrNotFound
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
