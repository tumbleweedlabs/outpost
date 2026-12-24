package drive

import (
	"context"
	"database/sql"
	"errors"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

type NoteAttachment struct {
	Item
	WikiTarget string `json:"wiki_target,omitempty" doc:"Shortest unambiguous wikilink target for an item ID, if it can be represented in wiki syntax."`
}

// ResolveNoteAttachment resolves indexed Markdown paths or identifies a Drive
// item for insertion. The ordinary Drive content endpoints validate live bytes.
func (s *Service) ResolveNoteAttachment(ctx context.Context, workspaceID, noteID, itemID, target, syntax string) (NoteAttachment, error) {
	s.TouchWorkspace(workspaceID)
	unlock := s.rLockWorkspace(workspaceID)
	defer unlock()
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteAttachment{}, err
	}
	var result NoteAttachment
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		note, err := findVisibleItem(ctx, q, workspaceID, noteID)
		if err != nil {
			return err
		}
		if note.Kind != "file" || !IsMarkdownName(note.Name) {
			return ErrNotFound
		}

		if itemID == "" && syntax == "relative" {
			if !relativeAttachmentTarget(target) {
				return ErrNotFound
			}
			row, err := attachmentAtPath(ctx, q, workspaceID, path.Join(path.Dir(note.RelPath), target))
			result.Item = itemView(row)
			return err
		}

		folders, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		folder, _ := owningNoteFolder(note.RelPath, folders)
		if itemID == "" {
			row, err := resolveWikiAttachment(ctx, q, workspaceID, folder.RelPath, target)
			result.Item = itemView(row)
			return err
		}

		row, err := findVisibleItem(ctx, q, workspaceID, itemID)
		if err != nil {
			return err
		}
		if row.Kind != "file" {
			return ErrNotFound
		}
		result.Item = itemView(row)
		if strings.ContainsAny(row.RelPath, "[]#^|\\\r\n") || strings.TrimSpace(row.RelPath) != row.RelPath {
			return nil
		}
		parts := strings.Split(row.RelPath, "/")
		for start := len(parts) - 1; start >= 0; start-- {
			candidate := strings.Join(parts[start:], "/")
			if strings.TrimSpace(candidate) != candidate {
				continue
			}
			match, err := resolveWikiAttachment(ctx, q, workspaceID, folder.RelPath, candidate)
			if match.ID == row.ID {
				result.WikiTarget = candidate
				break
			}
			if err != nil && !errors.Is(err, ErrNotFound) {
				return err
			}
		}
		return nil
	})
	return result, err
}

func relativeAttachmentTarget(target string) bool {
	// A leading slash, URI scheme, or backslash cannot refer to a relative asset.
	first, _, _ := strings.Cut(target, "/")
	return target != "" && first != "" && !strings.Contains(first, ":") && !strings.ContainsAny(target, "\\\x00")
}

func attachmentAtPath(ctx context.Context, q *sqlcgen.Queries, workspaceID, relPath string) (sqlcgen.DriveItem, error) {
	if relPath == "." || relPath == ".." || strings.HasPrefix(relPath, "../") {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	row, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: relPath})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (row.Kind != "file" || row.Classification != visible || row.MissingSince != 0)) {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	return row, err
}

func resolveWikiAttachment(ctx context.Context, q *sqlcgen.Queries, workspaceID, folder, target string) (sqlcgen.DriveItem, error) {
	if target == "" || strings.ContainsAny(target, "\\\x00") {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	if strings.HasPrefix(target, "/") {
		return attachmentAtPath(ctx, q, workspaceID, strings.TrimPrefix(target, "/"))
	}
	if !relativeAttachmentTarget(target) || path.Clean(target) != target || target == ".." || strings.HasPrefix(target, "../") {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	params := sqlcgen.FindWikiAttachmentMatchesParams{WorkspaceID: workspaceID, Name: path.Base(target), Target: target}
	if folder != "" {
		params.FolderStart, params.FolderEnd = folder+"/", folder+"0"
		matches, err := q.FindWikiAttachmentMatches(ctx, params)
		if err != nil {
			return sqlcgen.DriveItem{}, err
		}
		if len(matches) == 1 {
			return matches[0], nil
		}
		if len(matches) > 1 {
			return sqlcgen.DriveItem{}, ErrNotFound
		}
		params.FolderStart = ""
	}
	matches, err := q.FindWikiAttachmentMatches(ctx, params)
	if err != nil {
		return sqlcgen.DriveItem{}, err
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	return sqlcgen.DriveItem{}, ErrNotFound
}
